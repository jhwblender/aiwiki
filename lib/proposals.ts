import { db } from './db';
import { moveRules } from './access';
import { changed } from './pulse';
import { deletePage, listPages, movePage, planMove, readPage, rewriteLinks, writePage, titleFor } from './wiki';
import { hunkCount, fromBlocks, merge, normalize, resolveHunk, segments, toBlocks } from './diff';
import type { PageSourceRef, PendingOp, PendingSet, RejectedItem, Segment, SourceInfo } from './types';
import { lostWithPage } from './keep';

const now = () => new Date().toISOString();

// ---------- sources ----------

export function createSource(input: {
  kind: 'chat' | 'file' | 'manual' | 'librarian';
  user: string;
  folderLabel?: string;
  relPath?: string;
  filename?: string;
  contentHash?: string;
  version?: number;
  storedPath?: string;
  note?: string;
}): number {
  const r = db()
    .prepare(
      `INSERT INTO sources (kind, user, folder_label, rel_path, filename, content_hash, version, stored_path, note, detected_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.kind,
      input.user,
      input.folderLabel ?? null,
      input.relPath ?? null,
      input.filename ?? null,
      input.contentHash ?? null,
      input.version ?? 1,
      input.storedPath ?? null,
      input.note ?? null,
      now(),
    );
  return Number(r.lastInsertRowid);
}

function rowToSource(r: any): SourceInfo | null {
  if (!r) return null;
  return {
    id: r.id,
    kind: r.kind,
    user: r.user,
    folderLabel: r.folder_label,
    relPath: r.rel_path,
    filename: r.filename,
    contentHash: r.content_hash,
    version: r.version,
    note: r.note,
    detectedAt: r.detected_at,
    hasFile: r.kind === 'file' && !!r.stored_path,
  };
}

export function getSource(id: number | null): SourceInfo | null {
  if (id == null) return null;
  return rowToSource(db().prepare('SELECT * FROM sources WHERE id = ?').get(id));
}

// ---------- staging (used by the AI tools) ----------

export function createChangeSet(sourceId: number, summary: string, createdBy: string, chatId?: string): number {
  const r = db()
    .prepare('INSERT INTO change_sets (source_id, summary, created_by, created_at, chat_id) VALUES (?, ?, ?, ?, ?)')
    .run(sourceId, summary, createdBy, now(), chatId ?? null);
  return Number(r.lastInsertRowid);
}

// A message with several files: the change set's first file is its main source, the rest are linked here
export function linkExtraSource(changeSetId: number, sourceId: number) {
  db().prepare('INSERT OR IGNORE INTO change_set_sources (change_set_id, source_id) VALUES (?, ?)').run(changeSetId, sourceId);
}

function extraSourceIds(changeSetId: number): number[] {
  return (db().prepare('SELECT source_id FROM change_set_sources WHERE change_set_id = ? ORDER BY source_id').all(changeSetId) as { source_id: number }[]).map(
    (r) => r.source_id,
  );
}

// The newest pending suggestion for a page made earlier in the same chat by the same person,
// brought up to date with the live page. null if there is none.
export async function chatPending(
  chatId: string,
  user: string,
  pagePath: string,
  excludeChangeSetId: number | null,
): Promise<{ proposalId: number; content: string; isNew: boolean } | null> {
  const row = db()
    .prepare(
      `SELECT p.id, p.new_content, p.base_content, p.replaces, p.is_new FROM proposals p
       JOIN change_sets cs ON cs.id = p.change_set_id JOIN sources s ON s.id = cs.source_id
       WHERE p.page_path = ? AND p.status = 'pending' AND cs.chat_id = ? AND s.user = ? AND cs.id IS NOT ?
       ORDER BY p.id DESC LIMIT 1`,
    )
    .get(pagePath, chatId, user, excludeChangeSetId) as (Suggested & { is_new: number }) | undefined;
  if (!row) return null;
  return { proposalId: row.id, content: current(row, await readPage(pagePath)), isNew: !!row.is_new };
}

// Retire a suggestion that a later message in the same chat replaced.
export function supersede(oldProposalId: number, newChangeSetId: number, pagePath: string, user: string) {
  changed();
  const d = db();
  const next = d.prepare('SELECT id FROM proposals WHERE change_set_id = ? AND page_path = ?').get(newChangeSetId, pagePath) as
    | { id: number }
    | undefined;
  // Text newer than the first version stays marked as newer on the revised one
  if (next) d.prepare('UPDATE proposals SET replaces = (SELECT replaces FROM proposals WHERE id = ?) WHERE id = ? AND replaces IS NULL').run(oldProposalId, next.id);
  d.prepare("UPDATE proposals SET status = 'superseded', superseded_by = ? WHERE id = ? AND status = 'pending'").run(next?.id ?? null, oldProposalId);
  d.prepare('INSERT INTO decisions (proposal_id, action, scope, user, at) VALUES (?, ?, ?, ?, ?)').run(oldProposalId, 'supersede', 'all', user, now());
}

// Sources of the suggestions this proposal replaced, oldest first.
function earlierSourceIds(proposalId: number): number[] {
  const out: number[] = [];
  let ids = [proposalId];
  for (let depth = 0; depth < 20 && ids.length; depth++) {
    const rows = db()
      .prepare(
        `SELECT p.id, cs.source_id FROM proposals p JOIN change_sets cs ON cs.id = p.change_set_id
         WHERE p.superseded_by IN (${ids.map(() => '?').join(',')}) ORDER BY p.id DESC`,
      )
      .all(...ids) as { id: number; source_id: number }[];
    out.unshift(...rows.map((r) => r.source_id).reverse());
    ids = rows.map((r) => r.id);
  }
  return [...new Set(out)];
}

// What this change set has staged for a page, or null if it has not touched it.
export function stagedContent(changeSetId: number, pagePath: string): string | null {
  const row = db()
    .prepare("SELECT new_content FROM proposals WHERE change_set_id = ? AND page_path = ? AND status = 'pending'")
    .get(changeSetId, pagePath) as { new_content: string } | undefined;
  return row ? row.new_content : null;
}

// Returns false when the text equals the live page, so there is nothing left to suggest
export async function stageContent(changeSetId: number, pagePath: string, newContent: string, summary?: string): Promise<boolean> {
  const live = await readPage(pagePath);
  const content = normalize(newContent);
  const d = db();
  if (live !== null && normalize(live) === content) {
    d.prepare('DELETE FROM proposals WHERE change_set_id = ? AND page_path = ?').run(changeSetId, pagePath);
    changed();
    return false;
  }
  d.prepare(
    `INSERT INTO proposals (change_set_id, page_path, new_content, base_content, is_new, status, created_at, summary)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
     ON CONFLICT (change_set_id, page_path) DO UPDATE SET new_content = excluded.new_content, status = 'pending'`,
  ).run(changeSetId, pagePath, content, normalize(live ?? ''), live === null ? 1 : 0, now(), summary ?? null);
  changed();
  return true;
}

type Suggested = { id: number; new_content: string; base_content: string | null; replaces: string | null };

// Bring a suggestion up to date with the live page (null: there is no page). Saves the result so later
// fingerprints match what the reviewer saw. It always fits: where the page changed in the same place
// since, the suggestion's text stands against the newer text, and that text is remembered so a
// reviewer is asked what to keep.
function current(p: Suggested, live: string | null): string {
  if (p.base_content === null || live === null || normalize(p.base_content) === normalize(live)) return p.new_content;
  const next = merge(p.base_content, p.new_content, live);
  if (next.replaced.length) p.replaces = JSON.stringify([...new Set([...newerText(p), ...next.replaced])]);
  p.new_content = next.content;
  p.base_content = normalize(live);
  db().prepare('UPDATE proposals SET new_content = ?, base_content = ?, replaces = ? WHERE id = ?').run(p.new_content, p.base_content, p.replaces, p.id);
  return p.new_content;
}

function newerText(p: Suggested): string[] {
  return p.replaces ? JSON.parse(p.replaces) : [];
}

// The suggestion against the live page, with the changes that would replace newer text marked
function changesOf(p: Suggested, live: string | null): Segment[] {
  const segs = segments(live ?? '', current(p, live)); // also brings the list of newer text up to date
  const newer = new Set(newerText(p));
  return segs.map((s) => (s.type === 'change' && s.added.length && s.removed.some((b) => newer.has(b)) ? { ...s, newer: true } : s));
}

// ---------- suggestions typed on the page ----------

// Someone at the Can suggest level saves through the page editor, and it waits for approval like any
// other suggestion. Their next save on the page replaces their waiting one, so a reviewer sees one
// suggestion per person, and approving it records every save in the chain as a source.
const PAGE_EDITS = 'page-editor';

export async function ownPageSuggestion(user: string, pagePath: string): Promise<string | null> {
  return (await chatPending(PAGE_EDITS, user, pagePath, null))?.content ?? null;
}

// Returns false when nothing is waiting afterwards, because the text matches the live page
export async function suggestEdit(pagePath: string, content: string, user: string): Promise<boolean> {
  const earlier = await chatPending(PAGE_EDITS, user, pagePath, null);
  const before = earlier ? earlier.content : ((await readPage(pagePath)) ?? '');
  if (normalize(before) === normalize(content)) return !!earlier;
  const changeSetId = createChangeSet(createSource({ kind: 'manual', user }), `Edit from ${user}`, `person:${user}`, PAGE_EDITS);
  const staged = await stageContent(changeSetId, pagePath, content);
  if (earlier) supersede(earlier.proposalId, changeSetId, pagePath, user);
  return staged;
}

// ---------- reading pending work ----------

export async function pendingForPage(pagePath: string): Promise<PendingSet[]> {
  const rows = db()
    .prepare(
      `SELECT p.id AS proposal_id, p.new_content, p.base_content, p.replaces, p.is_new, cs.id AS change_set_id, COALESCE(p.summary, cs.summary) AS summary, cs.created_by,
              cs.created_at, cs.source_id
       FROM proposals p JOIN change_sets cs ON cs.id = p.change_set_id
       WHERE p.page_path = ? AND p.status = 'pending' ORDER BY p.id`,
    )
    .all(pagePath) as any[];
  if (!rows.length) return [];
  const live = await readPage(pagePath);
  const arriving = live === null ? await pendingMoveInto(pagePath) : null;
  const out: PendingSet[] = [];
  const earlier: { proposalId: number; summary: string; content: string }[] = [];
  for (const r of rows) {
    const p: Suggested = { id: r.proposal_id, new_content: r.new_content, base_content: r.base_content, replaces: r.replaces };
    const segs = changesOf(p, live);
    if (hunkCount(segs) === 0) {
      db().prepare("UPDATE proposals SET status = 'resolved' WHERE id = ?").run(r.proposal_id);
      continue;
    }
    // Two suggestions for the same part of the page are decided oldest first, so the second one is
    // judged against what became of the first
    const first = earlier.find((e) => merge(live ?? '', p.new_content, e.content).met);
    earlier.push({ proposalId: r.proposal_id, summary: r.summary, content: p.new_content });
    out.push({
      proposalId: r.proposal_id,
      chatKey: `edit-${rootOf('proposals', r.proposal_id)}`,
      changeSetId: r.change_set_id,
      summary: r.summary,
      createdBy: r.created_by,
      createdAt: r.created_at,
      isNew: live === null,
      waitsFor: first ? { proposalId: first.proposalId, summary: first.summary } : null,
      source: getSource(r.source_id),
      earlierSources: earlierSourceIds(r.proposal_id).map((id) => getSource(id)!).filter(Boolean),
      alsoSources: extraSourceIds(r.change_set_id).map((id) => getSource(id)!).filter(Boolean),
      segments: segs,
      ...(arriving ? { movesFrom: arriving.from } : {}),
    });
  }
  return out;
}

export function pendingCounts(): Map<string, { count: number; isNew: boolean; title: string }> {
  const rows = db()
    .prepare(
      `SELECT page_path, COUNT(*) AS n, MAX(is_new) AS is_new, MAX(CASE WHEN is_new = 1 THEN new_content END) AS new_content
       FROM proposals WHERE status = 'pending' GROUP BY page_path`,
    )
    .all() as { page_path: string; n: number; is_new: number; new_content: string | null }[];
  const out = new Map(
    rows.map((r) => [r.page_path, { count: r.n, isNew: !!r.is_new, title: titleFor(r.new_content ?? '', r.page_path) }]),
  );
  const ops = db().prepare("SELECT page_path, COUNT(*) AS n FROM page_ops WHERE status = 'pending' GROUP BY page_path").all() as {
    page_path: string;
    n: number;
  }[];
  for (const o of ops) {
    const cur = out.get(o.page_path);
    if (cur) cur.count += o.n;
    else out.set(o.page_path, { count: o.n, isNew: false, title: titleFor('', o.page_path) });
  }
  return out;
}

export function sourcesForPage(pagePath: string): PageSourceRef[] {
  const rows = db()
    .prepare(
      `SELECT ps.approved_by, ps.approved_at, s.* FROM page_sources ps
       JOIN sources s ON s.id = ps.source_id
       WHERE ps.page_path = ? ORDER BY ps.approved_at DESC`,
    )
    .all(pagePath) as any[];
  const seen = new Set<number>();
  const out: PageSourceRef[] = [];
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push({ source: rowToSource(r)!, approvedBy: r.approved_by, approvedAt: r.approved_at });
  }
  return out;
}

export function sourceLabel(s: SourceInfo | null): string {
  if (!s) return 'unknown source';
  if (s.kind === 'chat') return `chat with ${s.user}`;
  if (s.kind === 'manual') return `edit by ${s.user}`;
  if (s.kind === 'librarian') {
    const note = s.note ? ` (${s.note.toLowerCase()})` : '';
    return s.user === 'Librarian' ? `librarian${note}, on its own` : `librarian${note}, started by ${s.user}`;
  }
  if (s.kind === 'file') {
    const where = s.folderLabel ? `${s.folderLabel}: ${s.relPath ?? s.filename}, ` : '';
    return `${s.filename ?? 'file'} (${where}version ${s.version}, from ${s.user}${s.contentHash ? `, content ${s.contentHash.slice(0, 12)}` : ''})`;
  }
  return s.user;
}

// ---------- moving pages ----------

// Move pages (a person's move, or an approved suggestion) and carry their pending
// suggestions and recorded sources along. Links inside pending suggestions are rewritten too,
// in both the suggested text and the text it was written against, so they still line up.
export async function movePageWithRecords(from: string, to: string, user: string, message: string) {
  const moves = await movePage(from, to, user, message);
  const d = db();
  for (const [oldPath, newPath] of moves) {
    d.prepare("UPDATE proposals SET page_path = ? WHERE page_path = ? AND status = 'pending'").run(newPath, oldPath);
    d.prepare('UPDATE page_sources SET page_path = ? WHERE page_path = ?').run(newPath, oldPath);
    d.prepare("UPDATE page_ops SET page_path = ? WHERE page_path = ? AND status = 'pending'").run(newPath, oldPath);
  }
  moveRules(from, to);
  const rows = d.prepare("SELECT id, new_content, base_content, replaces FROM proposals WHERE status = 'pending'").all() as Suggested[];
  for (const r of rows) {
    const next = rewriteLinks(r.new_content, from, to);
    const base = r.base_content === null ? null : rewriteLinks(r.base_content, from, to);
    if (next !== r.new_content || base !== r.base_content) {
      const replaces = r.replaces && JSON.stringify(newerText(r).map((b) => rewriteLinks(b, from, to)));
      d.prepare('UPDATE proposals SET new_content = ?, base_content = ?, replaces = ? WHERE id = ?').run(next, base, replaces, r.id);
    }
  }
  return moves;
}

// ---------- structural suggestions (move, remove) ----------

export function stageOp(changeSetId: number, kind: 'move' | 'remove', pagePath: string, newPath: string | null, summary?: string): number {
  changed();
  const r = db()
    .prepare("INSERT INTO page_ops (change_set_id, kind, page_path, new_path, status, created_at, summary) VALUES (?, ?, ?, ?, 'pending', ?, ?)")
    .run(changeSetId, kind, pagePath, newPath, now(), summary ?? null);
  return Number(r.lastInsertRowid);
}

// This chat's pending move or removal of a page, so a follow-up message can replace it
export function chatPendingOp(chatId: string, user: string, pagePath: string, excludeChangeSetId: number | null): number | null {
  const row = db()
    .prepare(
      `SELECT o.id FROM page_ops o JOIN change_sets cs ON cs.id = o.change_set_id JOIN sources s ON s.id = cs.source_id
       WHERE o.page_path = ? AND o.status = 'pending' AND cs.chat_id = ? AND s.user = ? AND cs.id IS NOT ?
       ORDER BY o.id DESC LIMIT 1`,
    )
    .get(pagePath, chatId, user, excludeChangeSetId) as { id: number } | undefined;
  return row?.id ?? null;
}

export function supersedeOp(opId: number, by: number) {
  changed();
  db().prepare("UPDATE page_ops SET status = 'superseded', superseded_by = ? WHERE id = ? AND status = 'pending'").run(by, opId);
}

// The suggestion that stands now in place of this one: itself, or the last to replace it. Null once decided.
function headOf(table: 'proposals' | 'page_ops', id: number): { id: number; path: string } | null {
  for (let next: number | null = id, hops = 0; next !== null && hops < 200; hops++) {
    const r = db().prepare(`SELECT id, page_path, status, superseded_by FROM ${table} WHERE id = ?`).get(next) as
      | { id: number; page_path: string; status: string; superseded_by: number | null }
      | undefined;
    if (r?.status === 'pending') return { id: r.id, path: r.page_path };
    next = r?.superseded_by ?? null;
  }
  return null;
}
export const proposalHead = (id: number) => headOf('proposals', id);
export const opHead = (id: number) => headOf('page_ops', id);

// The first suggestion this one goes back to, so a chat about it keeps its place through revisions
function rootOf(table: 'proposals' | 'page_ops', id: number): number {
  const r = db()
    .prepare(`WITH RECURSIVE before(id) AS (SELECT ? UNION SELECT t.id FROM ${table} t JOIN before ON t.superseded_by = before.id) SELECT MIN(id) AS id FROM before`)
    .get(id) as { id: number };
  return r.id;
}

// A waiting edit's text, brought up to date with the live page
export async function pendingText(proposalId: number): Promise<{ proposalId: number; content: string; isNew: boolean } | null> {
  const row = db().prepare("SELECT * FROM proposals WHERE id = ? AND status = 'pending'").get(proposalId) as (Suggested & { page_path: string }) | undefined;
  if (!row) return null;
  const live = await readPage(row.page_path);
  return { proposalId, content: current(row, live), isNew: live === null };
}

async function staleReason(kind: string, pagePath: string, newPath: string | null): Promise<string | null> {
  if (kind === 'remove') return (await readPage(pagePath)) === null ? 'This page no longer exists.' : null;
  try {
    await planMove(pagePath, newPath ?? '');
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

type OpRow = { id: number; change_set_id: number; kind: 'move' | 'remove'; page_path: string; new_path: string | null; status: string; summary: string | null };

// A pending move that would bring a page to this path, when no page is there yet. Edits written
// for the new path belong to the page that is moving there, so the tools edit it where it is now
// and approving such an edit approves the move with it; either order then ends the same way.
export async function pendingMoveInto(pagePath: string): Promise<{ opId: number; from: string } | null> {
  if ((await readPage(pagePath)) !== null) return null;
  const rows = db()
    .prepare("SELECT id, page_path, new_path FROM page_ops WHERE kind = 'move' AND status = 'pending' ORDER BY id DESC")
    .all() as { id: number; page_path: string; new_path: string }[];
  for (const r of rows) {
    const from = pagePath === r.new_path ? r.page_path : pagePath.startsWith(r.new_path + '/') ? r.page_path + pagePath.slice(r.new_path.length) : null;
    if (from && (await readPage(from)) !== null && !(await staleReason('move', r.page_path, r.new_path))) return { opId: r.id, from };
  }
  return null;
}

// Approving a suggestion for a page that only arrives with a pending move approves that move first.
// Where the two texts then differ, the reviewer chooses what to keep. Returns whether a page arrived.
async function arriveFirst(proposalId: number, user: string): Promise<boolean> {
  const into = await pendingMoveInto(loadProposal(proposalId).page_path);
  if (into) await decideOp(into.opId, 'approve', user);
  return !!into;
}

// Pages with suggestions that have to be decided before a page is removed: edits waiting on the page
// itself, and text the same suggestion adds elsewhere, which is usually where the page's content is
// going. When some of that text shares wording with the page, only those pages count.
async function removalWaitsOn(r: OpRow): Promise<string[]> {
  const text = await readPage(r.page_path);
  if (r.kind !== 'remove' || text === null) return [];
  const own = (await pendingForPage(r.page_path)).length ? [r.page_path] : [];
  // Later messages in a chat may have revised what the suggestion staged
  const rows = db()
    .prepare(
      `WITH RECURSIVE staged(id) AS (
         SELECT id FROM proposals WHERE change_set_id = ?
         UNION SELECT p.superseded_by FROM proposals p JOIN staged ON p.id = staged.id WHERE p.superseded_by IS NOT NULL)
       SELECT DISTINCT page_path FROM proposals WHERE id IN staged AND status = 'pending' AND page_path <> ? ORDER BY page_path`,
    )
    .all(r.change_set_id, r.page_path) as { page_path: string }[];
  const runs = wordRuns(text);
  const elsewhere: { path: string; shares: boolean }[] = [];
  for (const { page_path } of rows) {
    const added = (await pendingForPage(page_path)).flatMap((s) => s.segments.flatMap((g) => (g.type === 'change' ? g.added : [])));
    if (added.length) elsewhere.push({ path: page_path, shares: [...wordRuns(added.join('\n\n'))].some((w) => runs.has(w)) });
  }
  const shared = elsewhere.filter((e) => e.shares);
  return [...own, ...(shared.length ? shared : elsewhere).map((e) => e.path)];
}

function wordRuns(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return new Set(words.slice(0, -3).map((_, i) => words.slice(i, i + 4).join(' ')));
}

// Deleting a page by hand would leave the suggestions waiting on it with nowhere to show
export async function decideBeforeDeleting(pagePath: string): Promise<void> {
  const n = (await readPage(pagePath)) === null ? 0 : (await pendingForPage(pagePath)).length;
  if (n) throw new Error(`${n === 1 ? 'A suggestion is' : `${n} suggestions are`} still waiting on this page. Approve or reject ${n === 1 ? 'it' : 'them'} first, so nothing in ${n === 1 ? 'it' : 'them'} is lost.`);
}

export async function pendingOpsForPage(pagePath: string): Promise<PendingOp[]> {
  const rows = db()
    .prepare(
      `SELECT o.*, COALESCE(o.summary, cs.summary) AS summary, cs.created_by, cs.created_at AS cs_created, cs.source_id FROM page_ops o
       JOIN change_sets cs ON cs.id = o.change_set_id WHERE o.page_path = ? AND o.status = 'pending' ORDER BY o.id`,
    )
    .all(pagePath) as (OpRow & { summary: string; created_by: string; cs_created: string; source_id: number })[];
  const out: PendingOp[] = [];
  for (const r of rows) {
    const waitsOn = await removalWaitsOn(r);
    out.push({
      opId: r.id,
      chatKey: `op-${rootOf('page_ops', r.id)}`,
      changeSetId: r.change_set_id,
      kind: r.kind,
      newPath: r.new_path,
      summary: r.summary,
      createdBy: r.created_by,
      createdAt: r.cs_created,
      source: getSource(r.source_id),
      stale: await staleReason(r.kind, r.page_path, r.new_path),
      waitsOn,
      // Text still on its way to another page is not lost; that is decided first
      loses: r.kind === 'remove' && !waitsOn.length ? await lostWithPage(r.page_path) : [],
    });
  }
  return out;
}

function opMessage(r: OpRow, user: string): string {
  const cs = db().prepare('SELECT summary, source_id FROM change_sets WHERE id = ?').get(r.change_set_id) as any;
  const src = getSource(cs?.source_id ?? null);
  return `${r.summary ?? cs?.summary ?? (r.kind === 'move' ? 'Move page' : 'Remove page')}\n\nSource: ${sourceLabel(src)} (source #${src?.id ?? '?'})\nChange set: #${r.change_set_id}\nApproved by: ${user}`;
}

// A removal that takes information with it needs loseText: the reviewer saw what would be lost and wants it gone
export async function decideOp(opId: number, action: 'approve' | 'reject', user: string, loseText = false): Promise<{ path: string | null }> {
  const d = db();
  const r = d.prepare('SELECT * FROM page_ops WHERE id = ?').get(opId) as OpRow | undefined;
  if (!r) throw new Error('Suggestion not found');
  if (r.status !== 'pending') throw new Error('This change was already resolved');
  let path: string | null = r.page_path;
  if (action === 'approve') {
    const stale = await staleReason(r.kind, r.page_path, r.new_path);
    if (stale) throw new Error(`${stale} Reject this suggestion instead.`);
    if ((await removalWaitsOn(r)).length)
      throw new Error('Some text from this page, or for it, is still waiting in other suggestions. Approve or reject those first; the card on this page lists them.');
    if (r.kind === 'remove' && !loseText && (await lostWithPage(r.page_path)).length)
      throw new Error('This page says things no other page does, and they would be lost with it. Reload to see them listed, then keep the page or remove it anyway.');
  }
  // Record the decision before acting, so a failure part way cannot leave a done change without a record
  d.prepare('INSERT INTO op_decisions (op_id, action, user, at) VALUES (?, ?, ?, ?)').run(opId, action, user, now());
  if (action === 'approve') {
    const cs = d.prepare('SELECT source_id FROM change_sets WHERE id = ?').get(r.change_set_id) as { source_id: number };
    if (r.kind === 'move') {
      await movePageWithRecords(r.page_path, r.new_path!, user, opMessage(r, user));
      path = r.new_path;
    } else {
      await deletePage(r.page_path, user, opMessage(r, user));
      path = null;
    }
    if (path) d.prepare('INSERT INTO page_sources (page_path, source_id, approved_by, approved_at) VALUES (?, ?, ?, ?)').run(path, cs.source_id, user, now());
  }
  d.prepare("UPDATE page_ops SET status = 'resolved' WHERE id = ?").run(opId);
  changed();
  return { path };
}

// ---------- deciding ----------

type ProposalRow = {
  id: number;
  change_set_id: number;
  page_path: string;
  new_content: string;
  base_content: string | null;
  replaces: string | null;
  status: string;
  summary: string | null;
};

function loadProposal(id: number): ProposalRow {
  const r = db().prepare('SELECT * FROM proposals WHERE id = ?').get(id) as ProposalRow | undefined;
  if (!r) throw new Error('Proposal not found');
  if (r.status !== 'pending') throw new Error('This change was already resolved');
  return r;
}

function log(proposalId: number, action: 'approve' | 'reject', scope: 'hunk' | 'all', user: string) {
  db().prepare('INSERT INTO decisions (proposal_id, action, scope, user, at) VALUES (?, ?, ?, ?, ?)').run(
    proposalId, action, scope, user, now(),
  );
}

// Every message that shaped the suggestion: the ones it revised, then its own
function allSourceIds(p: ProposalRow): number[] {
  const cs = db().prepare('SELECT source_id FROM change_sets WHERE id = ?').get(p.change_set_id) as { source_id: number } | undefined;
  return [...new Set([...earlierSourceIds(p.id), ...(cs?.source_id ? [cs.source_id] : []), ...extraSourceIds(p.change_set_id)])];
}

function recordSource(p: ProposalRow, user: string) {
  for (const sourceId of allSourceIds(p)) {
    db()
      .prepare('INSERT INTO page_sources (page_path, source_id, approved_by, approved_at) VALUES (?, ?, ?, ?)')
      .run(p.page_path, sourceId, user, now());
  }
}

function commitMessage(p: ProposalRow, user: string): string {
  const cs = db().prepare('SELECT summary FROM change_sets WHERE id = ?').get(p.change_set_id) as any;
  const sources = allSourceIds(p)
    .map((id) => getSource(id))
    .map((src) => `Source: ${sourceLabel(src)} (source #${src?.id ?? '?'})`);
  return `${p.summary ?? cs?.summary ?? 'AI change'}\n\n${sources.join('\n') || 'Source: unknown'}\nChange set: #${p.change_set_id}\nApproved by: ${user}`;
}

// Which pages a decision touches, so a route can check the person may review there
export function proposalPage(id: number): string | null {
  return (db().prepare('SELECT page_path FROM proposals WHERE id = ?').get(id) as { page_path: string } | undefined)?.page_path ?? null;
}

export function opPages(id: number): string[] {
  const r = db().prepare('SELECT page_path, new_path FROM page_ops WHERE id = ?').get(id) as { page_path: string; new_path: string | null } | undefined;
  return r ? [r.page_path, ...(r.new_path ? [r.new_path] : [])] : [];
}

// Suggestions for the same part of a page are approved oldest first
async function inOrder(p: ProposalRow): Promise<void> {
  const first = (await pendingForPage(p.page_path)).find((s) => s.proposalId === p.id)?.waitsFor;
  if (first) throw new Error(`"${first.summary}" was suggested earlier for the same part of this page. Approve or reject it first, then this one.`);
}

// both: keep the page's newer text and put the suggestion's after it
export type HunkAction = 'approve' | 'reject' | 'both';

export async function decideHunk(proposalId: number, index: number, fp: string, action: HunkAction, user: string) {
  const publish = action !== 'reject';
  if (publish) await inOrder(loadProposal(proposalId));
  // The page moving here comes first; what was shown was written against no page, so the whole suggestion goes in
  if (publish && (await pendingMoveInto(loadProposal(proposalId).page_path))) return decideAll(proposalId, 'approve', user);
  const p = loadProposal(proposalId);
  const page = await readPage(p.page_path);
  const live = page ?? '';
  const content = current(p, page);
  const seg = segments(live, content).find((s) => s.type === 'change' && s.index === index);
  if (!seg || seg.type !== 'change' || seg.fp !== fp) throw new Error('This page changed since you loaded it. Reload and try again.');
  const r = resolveHunk(live, content, index, action);
  if (publish) {
    await writePage(p.page_path, r.current, user, commitMessage(p, user));
    recordSource(p, user);
  }
  const base = publish ? r.current : live;
  db().prepare('UPDATE proposals SET new_content = ?, base_content = ? WHERE id = ?').run(r.proposed, normalize(base), p.id);
  log(p.id, publish ? 'approve' : 'reject', 'hunk', user);
  if (hunkCount(segments(base, r.proposed)) === 0) db().prepare("UPDATE proposals SET status = 'resolved' WHERE id = ?").run(p.id);
  changed();
}

// Approving all never replaces text that is newer than the suggestion: those changes stay waiting, each
// with a choice of what to keep. Returns how many are left.
export async function decideAll(proposalId: number, action: 'approve' | 'reject', user: string): Promise<{ left: number }> {
  let left = 0;
  if (action === 'approve') {
    await inOrder(loadProposal(proposalId));
    const arrived = await arriveFirst(proposalId, user);
    if (arrived) await inOrder(loadProposal(proposalId));
    const p = loadProposal(proposalId);
    const live = await readPage(p.page_path);
    const segs = changesOf(p, live);
    left = segs.filter((s) => s.type === 'change' && s.newer).length;
    const next = fromBlocks(segs.flatMap((s) => (s.type === 'same' ? s.blocks : s.newer ? s.removed : s.added)));
    if (live === null || normalize(live) !== next) {
      await writePage(p.page_path, next, user, commitMessage(p, user));
      recordSource(p, user);
      if (left) {
        db().prepare('UPDATE proposals SET base_content = ? WHERE id = ?').run(next, p.id);
        log(p.id, 'approve', 'hunk', user);
      }
    } else if (left && !arrived) {
      throw new Error('The page has newer text in the same place. Choose what to keep for each change.');
    }
  }
  const { id } = loadProposal(proposalId);
  if (!left) {
    db().prepare("UPDATE proposals SET status = 'resolved' WHERE id = ?").run(id);
    log(id, action, 'all', user);
  }
  changed();
  return { left };
}

// ---------- rejected suggestions and taking a rejection back ----------
// A rejection publishes nothing, so the page history (which reads the wiki's journal) cannot show
// it; the decision tables hold it, and this is the list of them with the way back. Taking a
// rejection back only restores the suggestion to review on its page - never applies it.

export async function rejectedItems(page?: string): Promise<RejectedItem[]> {
  const pages = new Set((await listPages()).map((p) => p.path));
  const args = page ? [page, page, '/%'] : [];
  const proposalWhere = page
    ? 'AND (? = p.page_path OR p.page_path LIKE ? || ?)'
    : '';
  const opWhere = page
    ? 'AND (? = o.page_path OR o.page_path LIKE ? || ?)'
    : '';
  const rows: RejectedItem[] = [];

  for (const r of db()
    .prepare(
      `SELECT p.id, p.page_path, p.new_content, p.is_new, COALESCE(p.summary, cs.summary) AS summary,
        (SELECT d2.user FROM decisions d2 WHERE d2.proposal_id = p.id AND d2.action = 'reject' ORDER BY d2.at DESC LIMIT 1) AS user,
        (SELECT d3.at FROM decisions d3 WHERE d3.proposal_id = p.id AND d3.action = 'reject' ORDER BY d3.at DESC LIMIT 1) AS at
      FROM proposals p JOIN change_sets cs ON cs.id = p.change_set_id
      WHERE p.status = 'resolved'
        AND EXISTS (SELECT 1 FROM decisions d WHERE d.proposal_id = p.id AND d.action = 'reject')
        AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.proposal_id = p.id AND d.action = 'approve')
        ${proposalWhere}`,
    )
    .all(...args) as any[]) {
    rows.push({
      kind: 'edit',
      table: 'proposal',
      id: r.id,
      pagePath: r.page_path,
      title: titleFor(String(r.new_content ?? ''), r.page_path),
      isNew: !!r.is_new,
      summary: r.summary ?? '',
      rejectedBy: r.user ?? '',
      at: r.at ?? '',
      exists: pages.has(r.page_path),
    });
  }

  for (const r of db()
    .prepare(
      `SELECT o.id, o.kind, o.page_path, o.new_path, COALESCE(o.summary, cs.summary) AS summary,
        (SELECT d2.user FROM op_decisions d2 WHERE d2.op_id = o.id AND d2.action = 'reject' ORDER BY d2.at DESC LIMIT 1) AS user,
        (SELECT d3.at FROM op_decisions d3 WHERE d3.op_id = o.id AND d3.action = 'reject' ORDER BY d3.at DESC LIMIT 1) AS at
      FROM page_ops o JOIN change_sets cs ON cs.id = o.change_set_id
      WHERE o.status = 'resolved'
        AND EXISTS (SELECT 1 FROM op_decisions d WHERE d.op_id = o.id AND d.action = 'reject')
        AND NOT EXISTS (SELECT 1 FROM op_decisions d WHERE d.op_id = o.id AND d.action = 'approve')
        ${opWhere}`,
    )
    .all(...args) as any[]) {
    const kind = r.kind === 'move' ? 'move' : 'remove';
    rows.push({
      kind,
      table: 'op',
      id: r.id,
      pagePath: r.page_path,
      newPath: kind === 'move' ? r.new_path : undefined,
      title: titleFor('', r.page_path),
      summary: r.summary ?? '',
      rejectedBy: r.user ?? '',
      at: r.at ?? '',
      exists: pages.has(r.page_path),
    });
  }
  return rows.sort((a, b) => (a.at < b.at ? 1 : -1));
}

// Put a rejected suggestion back where it was: on the page, waiting for review. The suggestion
// itself is untouched; where the page changed since, the reviewer is asked what to keep.
export async function unReject(kind: 'op' | 'proposal', id: number, user: string): Promise<void> {
  if (kind === 'op') {
    const r = db().prepare('SELECT status FROM page_ops WHERE id = ?').get(id) as { status: string } | undefined;
    if (!r || r.status !== 'resolved' || !db().prepare("SELECT 1 FROM op_decisions WHERE op_id = ? AND action = 'reject'").get(id))
      throw new Error('Only a suggestion a person rejected can be brought back.');
    db().prepare("UPDATE page_ops SET status = 'pending' WHERE id = ?").run(id);
    db().prepare('INSERT INTO op_decisions (op_id, action, user, at) VALUES (?, ?, ?, ?)').run(id, 'unreject', user, now());
  } else {
    const r = db().prepare('SELECT status FROM proposals WHERE id = ?').get(id) as { status: string } | undefined;
    if (!r || r.status !== 'resolved' || !db().prepare("SELECT 1 FROM decisions WHERE proposal_id = ? AND action = 'reject'").get(id))
      throw new Error('Only a suggestion a person rejected can be brought back.');
    db().prepare("UPDATE proposals SET status = 'pending' WHERE id = ?").run(id);
    db().prepare('INSERT INTO decisions (proposal_id, action, scope, user, at) VALUES (?, ?, ?, ?, ?)').run(id, 'unreject', 'all', user, now());
  }
  changed();
}

export { titleFor };
