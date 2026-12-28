import { readBlobs, wikiLog, type Logged } from './history';
import { listPages, readPage } from './wiki';
import { segments } from './diff';
import { rejectedItems } from './proposals';
import { db } from './db';
import { missingFacts } from './keep';

// What the assistant can look up about the past: how a page came to read as it does, text that is no
// longer on the wiki, and suggestions people turned down. Reading only; bringing something back is an
// ordinary suggestion.

type Visible = (path: string) => boolean;
type Hunk = { removed: string[]; added: string[] };
type Touch = {
  log: Logged;
  kind: 'created' | 'edited' | 'moved' | 'removed';
  from: string;
  to: string;
  paths: string[]; // every place this page was or went to since; a reader must be allowed at all of them
  relinked: boolean; // only links changed, because another page moved
};

const DAY = (iso: string) => iso.slice(0, 10);
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '...' : s);

const moved = (p: string, from: string, to: string) => (p === from ? to : p.startsWith(from + '/') ? to + p.slice(from.length) : null);

// The whole move behind the renames of one change: "a/x to b/x" may have been the folder a moving to b,
// which is so when nothing was left under a. Widest first.
function moveRoot(renames: { from: string; to: string }[], left: Set<string>): [string, string] | null {
  if (!renames.length) return null;
  let best: [string, string] | null = null;
  const a = renames[0].from.split('/');
  const b = renames[0].to.split('/');
  for (let cut = 0; cut < Math.min(a.length, b.length); cut++) {
    if (cut && a[a.length - cut] !== b[b.length - cut]) break;
    const from = a.slice(0, a.length - cut).join('/');
    const to = b.slice(0, b.length - cut).join('/');
    const whole = renames.every((r) => moved(r.from, from, to) === r.to) && ![...left].some((p) => moved(p, from, to) !== null);
    if (whole) best = [from, to];
  }
  return best;
}

// Every change to every page, newest first, with the places each page has lived since. Access rules
// travel with a page when it moves, so its old address alone does not say who may read its past.
async function touches(): Promise<{ all: Touch[]; places: (path: string, since: string) => string[] }> {
  const live = new Set((await listPages()).map((p) => p.path));
  const later: { at: number; from: string; to: string }[] = []; // moves after the change being looked at, oldest first
  const out: Touch[] = [];
  const placesOf = (p: string, since = 0) => {
    const places = [p];
    for (const m of later) {
      if (m.at < since) continue;
      for (const q of [...places]) {
        const next = moved(q, m.from, m.to);
        if (next && !places.includes(next)) places.push(next);
      }
    }
    return places;
  };
  for (const log of await wikiLog()) {
    const renames = log.files.filter((f) => f.status === 'R');
    for (const f of log.files) {
      const kind: Touch['kind'] = f.status === 'A' ? 'created' : f.status === 'D' ? 'removed' : f.status === 'R' ? 'moved' : 'edited';
      const paths = [...new Set([f.from, ...placesOf(f.to)])];
      out.push({ log, kind, from: f.from, to: f.to, paths, relinked: kind === 'edited' && renames.length > 0 });
    }
    const root = moveRoot(renames, live);
    // Both the exact pages and the folder, so a page deleted from a folder that moved later counts too
    const at = Date.parse(log.at);
    later.unshift(...renames.map((r) => ({ at, from: r.from, to: r.to })), ...(root ? [{ at, from: root[0], to: root[1] }] : []));
    for (const f of log.files) {
      if (f.status !== 'M' && f.status !== 'D') live.delete(f.to);
      if (f.status === 'R' || f.status === 'D') live.add(f.from);
    }
  }
  // Changes are dated to the second, so a move in the same second counts as later
  return { all: out, places: (path, since) => placesOf(path, Math.floor(Date.parse(since) / 1000) * 1000) };
}

// What a change removed and added. A published change never alters, so each is worked out once.
const known = new Map<string, Hunk[]>();
const KNOWN_MAX = 5000;

async function hunksOf(list: Touch[]): Promise<Map<Touch, Hunk[]>> {
  const key = (t: Touch) => `${t.log.commit}:${t.to}`;
  const fresh = list.filter((t) => !known.has(key(t)));
  const before = (t: Touch) => (t.kind === 'created' ? null : `${t.log.commit}^:${t.from}.md`);
  const after = (t: Touch) => (t.kind === 'removed' ? null : `${t.log.commit}:${t.to}.md`);
  const blobs = await readBlobs([...new Set(fresh.flatMap((t) => [before(t), after(t)]).filter((r): r is string => r !== null))]);
  const text = (ref: string | null) => (ref ? blobs.get(ref) ?? '' : '');
  const out = new Map<Touch, Hunk[]>();
  for (const t of list) {
    const hunks = known.get(key(t)) ?? changesBetween(text(before(t)), text(after(t)));
    out.set(t, hunks);
    if (known.size < KNOWN_MAX) known.set(key(t), hunks);
  }
  return out;
}

function changesBetween(before: string, after: string): Hunk[] {
  return segments(before, after).flatMap((s) => (s.type === 'change' ? [{ removed: s.removed, added: s.added }] : []));
}

type Rejected = { at: string; by: string; path: string; paths: string[]; summary: string; kind: 'edit' | 'move' | 'remove'; newPath?: string; hunks: Hunk[] };

async function rejections(places: (path: string, since: string) => string[]): Promise<Rejected[]> {
  const text = db().prepare('SELECT new_content, base_content FROM proposals WHERE id = ?');
  return (await rejectedItems()).map((r) => {
    const row = r.table === 'proposal' ? (text.get(r.id) as { new_content: string; base_content: string | null }) : null;
    return {
      at: r.at,
      by: r.rejectedBy,
      path: r.pagePath,
      paths: [...places(r.pagePath, r.at), ...(r.newPath ? [r.newPath] : [])],
      summary: r.summary,
      kind: r.kind,
      newPath: r.newPath,
      hunks: row ? changesBetween(row.base_content ?? '', row.new_content) : [],
    };
  });
}

function showHunks(hunks: Hunk[], room: number): string[] {
  const each = Math.max(150, Math.floor(room / Math.max(1, hunks.length * 2)));
  const lines: string[] = [];
  for (const h of hunks.slice(0, 8)) {
    if (h.removed.length) lines.push(`   Removed: ${clip(h.removed.join(' / '), each)}`);
    if (h.added.length) lines.push(`   Added: ${clip(h.added.join(' / '), each)}`);
  }
  if (hunks.length > 8) lines.push(`   (and ${hunks.length - 8} more changes)`);
  return lines;
}

// Who did it, in words: an approved suggestion, or a person's own edit
function byWhom(l: Logged): string {
  if (!l.changeSet) return `by ${l.approver}`;
  const from = l.body.match(/^Source: (.+?) \(source #/m)?.[1];
  return `approved by ${l.approver}: "${l.summary}"${from ? `, suggested from ${from}` : ''}`;
}

const PAST = 'This is the past, not what the wiki says now. Use read_page for the current text, and give dates when you mention any of this.';
const PER_CALL = 8;

export async function pageHistory(path: string, skip: number, visible: Visible): Promise<string> {
  const { all, places: placesSince } = await touches();
  // Follow the page back through its moves
  const mine: Touch[] = [];
  const places = [path];
  let at = path;
  for (const t of all) {
    if (t.to !== at && t.from !== at) continue;
    if (t.paths.every(visible) && !t.relinked) mine.push(t);
    if (t.kind === 'moved' && t.to === at) places.push((at = t.from));
  }
  const refused = (await rejections(placesSince)).filter((r) => (places.includes(r.path) || r.paths.includes(path)) && r.paths.every(visible));
  if (!mine.length && !refused.length) return `Nothing is recorded about the past of "${path}". Try search_history with words from the text.`;

  const shown = mine.slice(skip, skip + PER_CALL);
  const hunks = await hunksOf(shown);
  const lines = shown.flatMap((t) => {
    const what = { created: 'Page created', edited: 'Edited', removed: 'Page removed', moved: `Moved from "${t.from}" to "${t.to}"` }[t.kind];
    const changes = hunks.get(t) ?? [];
    return [`- ${DAY(t.log.at)} ${what}, ${byWhom(t.log)}`, ...showHunks(changes, 900)];
  });
  const left = mine.length - skip - shown.length;
  const gone = (await listPages()).some((p) => p.path === path) ? '' : ` There is no page at "${path}" now.`;
  const parts = [`${PAST}${gone}`];
  if (lines.length) parts.push(`Changes to "${path}", newest first:\n${lines.join('\n')}`);
  if (left > 0) parts.push(`${left} older change${left === 1 ? '' : 's'}: call page_history again with skip ${skip + shown.length}.`);
  if (!skip && refused.length) {
    parts.push(
      'Suggestions people rejected here, never published:\n' +
        refused.slice(0, 5).flatMap((r) => [`- ${describeRejected(r)}`, ...showHunks(r.hunks, 500)]).join('\n') +
        (refused.length > 5 ? `\n(and ${refused.length - 5} older)` : ''),
    );
  }
  return parts.join('\n\n');
}

function describeRejected(r: Rejected): string {
  const what = r.kind === 'move' ? `move "${r.path}" to "${r.newPath}"` : r.kind === 'remove' ? `remove "${r.path}"` : `change "${r.path}"`;
  return `${DAY(r.at)} rejected by ${r.by || 'someone'}: ${what}, "${r.summary}"`;
}

// Words match from their start, as in the page search
function matcher(query: string): { count: number; score: (text: string) => number } {
  const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 8);
  const tests = words.map((w) => new RegExp(`(?<![\\p{L}\\p{N}])${w}`, 'iu'));
  return { count: words.length, score: (text) => tests.filter((t) => t.test(text)).length };
}

export async function searchHistory(query: string, visible: Visible): Promise<string> {
  const m = matcher(query);
  if (!m.count) return 'Give two or three words to look for.';
  const { all, places } = await touches();
  const readable = all.filter((t) => !t.relinked && (t.kind === 'edited' || t.kind === 'removed') && t.paths.every(visible));
  const hits: { score: number; gone: boolean; at: string; text: string }[] = [];
  for (const [t, hunks] of await hunksOf(readable)) {
    for (const h of hunks) {
      const removed = h.removed.join('\n\n');
      const score = m.score(removed);
      if (!score) continue;
      const now = t.paths[t.paths.length - 1];
      const where = t.kind === 'removed' ? `with the page "${t.from}"` : `from "${t.from}"${now !== t.from ? ` (now "${now}")` : ''}`;
      hits.push({
        score,
        gone: m.score(h.added.join('\n\n')) < score, // the words themselves went, rather than the text around them
        at: t.log.at,
        text: `- ${DAY(t.log.at)} removed ${where}, ${byWhom(t.log)}\n   Was: ${clip(removed, 600)}${h.added.length ? `\n   Replaced by: ${clip(h.added.join(' / '), 250)}` : ''}`,
      });
    }
  }
  for (const r of (await rejections(places)).filter((r) => r.paths.every(visible))) {
    const added = r.hunks.map((h) => h.added.join('\n\n')).join('\n\n');
    const score = m.score(`${r.summary}\n${added}`);
    if (score) hits.push({ score, gone: true, at: r.at, text: `- ${describeRejected(r)}${added ? `\n   Would have added: ${clip(added, 400)}` : ''}` });
  }
  // Like the page search: everything with all the words, or else the best partial matches
  const full = hits.filter((h) => h.score === m.count);
  const best = (full.length ? full : hits).sort((a, b) => b.score - a.score || Number(b.gone) - Number(a.gone) || Date.parse(b.at) - Date.parse(a.at));
  if (!best.length) return 'No removed text or rejected suggestion mentions that. Try fewer or other words.';
  const more = best.length > PER_CALL ? `\n(${best.length - PER_CALL} more; use more specific words to narrow it down)` : '';
  return `${PAST} Some of it may still be on another page; check with search_pages.\n\n${best.slice(0, PER_CALL).map((h) => h.text).join('\n')}${more}`;
}

// Four-word runs of a text, to tell whether its wording survives somewhere, however the paragraphs were cut
function runsOf(text: string): string[] {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length < 4) return words.length ? [words.join(' ')] : [];
  return words.slice(0, -3).map((_, i) => words.slice(i, i + 4).join(' '));
}

// How much of a paragraph's vocabulary another text uses: a small fix ("two hooks" to "three hooks")
// keeps nearly all of it
function wordsKept(text: string, other: string): number {
  const words = new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  const theirs = new Set(other.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
  return words.size ? [...words].filter((w) => theirs.has(w)).length / words.size : 1;
}

function share(runs: string[], within: Set<string>): number {
  return runs.length ? runs.filter((r) => within.has(r)).length / runs.length : 1;
}

// Headings, dividers, a lone link and other scraps are not information that can be lost
const wordCount = (block: string) => (block.match(/[\p{L}\p{N}]+/gu) ?? []).length;
const SHORT = 5;
// A short list item or "name: value" line is information too, such as "Favorite color: green"
const SCRAP = (block: string) =>
  block.trim().startsWith('#') || (wordCount(block) < SHORT && !(/^\s*[-*]\s|:\s/.test(block) && wordCount(block) > 1 && missingFacts(block, []).length));

type Lost = { at: string; page: string; text: string; how: string };

// The whole check in one go, worked out without a model: every paragraph ever removed, with removed pages,
// whose wording is on no page now, and rejected suggestions not on the wiki either. A paragraph replaced
// by one that keeps much of its wording was updated, not lost, and is only counted.
export async function lostText(section: string, skip: number, visible: Visible): Promise<string> {
  const inScope = (p: string) => !section || p === section || p.startsWith(section + '/');
  const now = new Set<string>();
  const texts: string[] = [];
  for (const { path } of await listPages()) if (visible(path)) texts.push((await readPage(path)) ?? '');
  for (const t of texts) for (const r of runsOf(t)) now.add(r);
  // Runs of four words say nothing about a shorter text, so that is looked up as a fact
  const isOnAPage = (block: string) => (wordCount(block) < SHORT ? !missingFacts(block, texts).length : share(runsOf(block), now) >= 0.6);
  const { all, places } = await touches();
  const readable = all.filter((t) => !t.relinked && (t.kind === 'edited' || t.kind === 'removed') && t.paths.every(visible) && t.paths.some(inScope));
  const lost: Lost[] = [];
  const seen = new Set<string>();
  let updated = 0;
  let kept = 0;
  for (const [t, hunks] of await hunksOf(readable)) {
    for (const h of hunks) {
      for (const block of h.removed) {
        const runs = runsOf(block);
        const key = runs.join('|');
        if (SCRAP(block) || seen.has(key)) continue;
        seen.add(key); // newest first, so a paragraph removed more than once is told once, at its last removal
        if (isOnAPage(block)) kept++;
        else if (h.added.some((a) => wordsKept(block, a) >= 0.6)) updated++;
        else {
          const at = t.paths[t.paths.length - 1];
          const page =
            t.kind === 'removed'
              ? `the page "${t.from}" was removed`
              : `taken out of "${t.from}"${at !== t.from ? ` (now "${at}")` : ''}, a page that is still there`;
          lost.push({ at: t.log.at, page, text: block, how: byWhom(t.log) });
        }
      }
    }
  }
  const turnedDown: Lost[] = [];
  for (const r of (await rejections(places)).filter((r) => r.paths.every(visible) && r.paths.some(inScope))) {
    const missing = r.hunks.flatMap((h) => h.added).filter((b) => !SCRAP(b) && !isOnAPage(b));
    if (missing.length) turnedDown.push({ at: r.at, page: `"${r.path}"`, text: missing.join(' / '), how: describeRejected(r).replace(/^\S+ /, '') });
  }
  const where = section ? ` in "${section}"` : '';
  const lines = [
    `Checked every change to the wiki${where} that this person may see: ${lost.length} removed paragraph${lost.length === 1 ? '' : 's'} with wording found on no page now, ` +
      `${turnedDown.length} rejected suggestion${turnedDown.length === 1 ? '' : 's'} not on the wiki, ${updated} updated in place (replaced by a newer version of the same text) ` +
      `and ${kept} removed but still on a page. Most removals are on purpose; say which of these look like real losses, and offer to suggest putting back what should stay.`,
  ];
  const shown = lost.slice(skip, skip + 15);
  if (shown.length) lines.push(`Not found on any page now, newest first:\n${shown.map((l) => `- ${DAY(l.at)} ${l.page}, ${l.how}\n   "${clip(l.text, 300)}"`).join('\n')}`);
  if (lost.length > skip + shown.length) lines.push(`${lost.length - skip - shown.length} more: call find_lost_text again with skip ${skip + shown.length}.`);
  if (!skip && turnedDown.length) {
    lines.push(`Rejected on purpose, so likely not losses:\n${turnedDown.slice(0, 8).map((l) => `- ${DAY(l.at)} ${l.page}, ${l.how}\n   "${clip(l.text, 200)}"`).join('\n')}${turnedDown.length > 8 ? `\n(and ${turnedDown.length - 8} more)` : ''}`);
  }
  return lines.join('\n\n');
}

// A short reminder beside a page's text, so something people turned down is not suggested again unasked
export async function rejectedHere(path: string, visible: Visible): Promise<string[]> {
  const here = (await rejectedItems(path)).filter((r) => r.pagePath === path);
  if (!here.length) return [];
  const { places } = await touches();
  return here
    .filter((r) => places(path, r.at).every(visible))
    .slice(0, 3)
    .map((r) => `- ${DAY(r.at)}, by ${r.rejectedBy || 'someone'}: "${r.summary}"`);
}
