import { accessFor, accessForName, NOBODY, type Access } from './access';
import { db } from './db';
import { listPages, normalizePath, readPage } from './wiki';
import { pendingCounts } from './proposals';
import { structureOutline, summaryOf } from './structure';

// The librarian keeps the wiki organised beyond single edits. Before the assistant looks at a
// section, this survey works out what is worth its attention without a model: pages that share
// much of their wording, pages that read like another section, folders of pages with no overview,
// links to pages that do not exist, and which watched folders the pages were filed from. The
// assistant then reads the pages it needs and suggests moves, merges and overview pages through
// the normal suggestion tools. Everything it finds is a hint; nothing here changes the wiki.

// Most pages one tidy run may suggest changes to, unless changed on Settings; each page counts once
export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 50;
// The scope of a run over the whole wiki: its sections, the home page and the watched folders
export const WHOLE = '*';
// Who starts the runs the librarian schedules for itself
export const AUTO_USER = 'Librarian';

// A run someone started covers the pages that person can edit. The librarian's own runs have nobody
// behind them, so they only see what is open to anyone.
export function librarianAccess(user: string): Access {
  if (user === AUTO_USER) return accessFor(NOBODY);
  const access = accessForName(user);
  return { ...access, visible: (path) => access.can(path, 'edit') };
}

export const scopeName = (section: string) => (section === WHOLE ? 'the whole wiki' : `the ${section} section`);
// What a run is called in Background filing: Organise for the whole wiki, Tidy for a section
export const runName = (section: string) => (section === WHOLE ? 'Organise the wiki' : `Tidy of the ${section} section`);

function setting(key: string): string | undefined {
  return (db().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}

// When the librarian's own runs may start and how long they wait, by the server's clock. Values not
// set on Settings come from the environment, then the defaults.
export type LibrarianSchedule = {
  days: number[]; // 0 is Sunday
  from: number; // hour the window opens; the same as to means any time, later than to runs overnight
  to: number;
  quietMinutes: number; // how long a part must go unchanged before it is looked at
  wholeHours: number; // least time between runs over the whole wiki
  sectionHours: number; // and between runs over one section
};

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

function envSeconds(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

function stored(key: string, fallback: number): number {
  const v = setting(key);
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function librarianSchedule(): LibrarianSchedule {
  const days = setting('librarian.days');
  return {
    days: days === undefined ? ALL_DAYS : ALL_DAYS.filter((d) => days.split(',').includes(String(d))),
    from: stored('librarian.from', 0),
    to: stored('librarian.to', 0),
    quietMinutes: stored('librarian.quietMinutes', envSeconds('LIBRARIAN_QUIET_SECONDS', 30 * 60) / 60),
    wholeHours: stored('librarian.wholeHours', envSeconds('LIBRARIAN_WHOLE_GAP_SECONDS', 24 * 60 * 60) / 3600),
    sectionHours: stored('librarian.sectionHours', envSeconds('LIBRARIAN_SECTION_GAP_SECONDS', 2 * 60 * 60) / 3600),
  };
}

// Whether a moment falls in the window. An overnight window belongs to the day it opened on, so
// Friday 22 to 6 also covers the early hours of Saturday.
export function inSchedule(s: LibrarianSchedule, at = new Date()): boolean {
  const h = at.getHours();
  const overnight = s.from > s.to;
  const inHours = s.from === s.to || (overnight ? h >= s.from || h < s.to : h >= s.from && h < s.to);
  const day = overnight && h < s.to ? (at.getDay() + 6) % 7 : at.getDay();
  return inHours && s.days.includes(day);
}

// The limit per run, whether the librarian tidies on its own after the wiki changes (on unless
// turned off), and when it may do so
export function librarianSettings(): { limit: number; auto: boolean; schedule: LibrarianSchedule } {
  const limit = Number(setting('librarian.limit'));
  return {
    limit: Number.isInteger(limit) && limit >= 1 ? Math.min(limit, MAX_LIMIT) : DEFAULT_LIMIT,
    auto: setting('librarian.auto') !== '0',
    schedule: librarianSchedule(),
  };
}

export function saveLibrarianSettings(input: { limit?: number; auto?: boolean; schedule?: Partial<LibrarianSchedule> }) {
  const put = db().prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');
  if (input.limit !== undefined) {
    const n = Math.floor(Number(input.limit));
    if (!(n >= 1 && n <= MAX_LIMIT)) throw new Error(`The limit must be a number from 1 to ${MAX_LIMIT}.`);
    put.run('librarian.limit', String(n));
  }
  if (input.auto !== undefined) put.run('librarian.auto', input.auto ? '1' : '0');
  const s = input.schedule;
  if (s) {
    // Check everything before saving anything, so a refused schedule leaves the old one whole
    const rows: [string, string][] = [];
    if (s.days !== undefined) {
      const days = Array.isArray(s.days) ? ALL_DAYS.filter((d) => s.days!.map(Number).includes(d)) : [];
      if (!days.length) throw new Error('Pick at least one day for the librarian to run on.');
      rows.push(['librarian.days', days.join(',')]);
    }
    for (const [key, name] of [['from', 'starting hour'], ['to', 'ending hour']] as const) {
      if (s[key] === undefined) continue;
      const n = Number(s[key]);
      if (!(Number.isInteger(n) && n >= 0 && n <= 23)) throw new Error(`The ${name} must be a whole hour from 0 to 23.`);
      rows.push([`librarian.${key}`, String(n)]);
    }
    for (const [key, most, what] of [
      ['quietMinutes', 24 * 60, 'The wait after a change must be from 0 to 1440 minutes.'],
      ['wholeHours', 30 * 24, 'The time between runs over the whole wiki must be from 0 to 720 hours.'],
      ['sectionHours', 30 * 24, 'The time between runs over a section must be from 0 to 720 hours.'],
    ] as const) {
      if (s[key] === undefined) continue;
      const n = Number(s[key]);
      if (!(Number.isFinite(n) && n >= 0 && n <= most)) throw new Error(what);
      rows.push([`librarian.${key}`, String(n)]);
    }
    db().transaction(() => rows.forEach(([k, v]) => put.run(k, v)))();
  }
  return librarianSettings();
}

type Page = { path: string; title: string; content: string; words: Set<string>; shingles: Set<string> };

const STOP = new Set(
  ('also been being both could does each from have here into just like made make many more most much must only ' +
    'other over same should some such than that their them then there these they this those through very what when ' +
    'where which while will with would your about after before under until upon page pages wiki').split(' '),
);

function plain(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_w, t: string, label?: string) => label ?? t)
    .replace(/\]\([^)]*\)/g, ']')
    .replace(/[#*_>`|[\]-]+/g, ' ')
    .toLowerCase();
}

function wordsOf(md: string): string[] {
  return plain(md).match(/[\p{L}\p{N}]{4,}/gu)?.filter((w) => !STOP.has(w)) ?? [];
}

// Three-word runs, so copied passages stand out from pages that only share a topic
function shinglesOf(words: string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 2 < words.length; i++) out.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return out;
}

function shared(a: Set<string>, b: Set<string>): number {
  let n = 0;
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) n++;
  return n;
}

const jaccard = (a: Set<string>, b: Set<string>) => {
  const n = shared(a, b);
  return n ? n / (a.size + b.size - n) : 0;
};
// Share of the smaller page that also appears in the other
const overlap = (a: Set<string>, b: Set<string>) => (Math.min(a.size, b.size) ? shared(a, b) / Math.min(a.size, b.size) : 0);

const top = (p: string) => p.split('/')[0];
const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : null);
const inSection = (p: string, section: string) => p === section || p.startsWith(section + '/');
const related = (a: string, b: string) => a.startsWith(b + '/') || b.startsWith(a + '/');
const pct = (x: number) => `${Math.round(x * 100)}%`;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 3) + '...' : s);

type Visible = (path: string) => boolean;

async function loadPages(visible: Visible = () => true): Promise<Page[]> {
  const out: Page[] = [];
  for (const { path, title } of (await listPages()).filter((p) => visible(p.path))) {
    const content = (await readPage(path)) ?? '';
    const words = wordsOf(content);
    out.push({ path, title, content, words: new Set(words), shingles: shinglesOf(words) });
  }
  return out;
}

// How close a page is to a group, by vocabulary with the closest few pages of the group, so one
// big section does not drown out a small one
function closeness(p: Page, group: Page[]): number {
  const scores = group.filter((q) => q.path !== p.path && !related(p.path, q.path)).map((q) => jaccard(p.words, q.words));
  if (!scores.length) return 0;
  const best = scores.sort((x, y) => y - x).slice(0, 3);
  return best.reduce((s, x) => s + x, 0) / best.length;
}

// Pairs of pages that repeat each other, best matches first; skip leaves out pairs not of interest
function duplicatePairs(from: Page[], all: Page[], skip: (a: Page, b: Page) => boolean) {
  const out: { a: Page; b: Page; why: string; score: number }[] = [];
  for (const a of from) {
    for (const b of all) {
      if (a.path === b.path || related(a.path, b.path) || skip(a, b)) continue;
      const sameTitle = a.title.toLowerCase() === b.title.toLowerCase();
      const copied = a.shingles.size >= 8 && b.shingles.size >= 8 ? overlap(a.shingles, b.shingles) : 0;
      const topic = a.words.size >= 12 && b.words.size >= 12 ? jaccard(a.words, b.words) : 0;
      const reasons: string[] = [];
      if (sameTitle) reasons.push('same title');
      if (copied >= 0.3) reasons.push(`${pct(copied)} of the shorter page's wording also appears in the other`);
      else if (topic >= 0.4) reasons.push(`${pct(topic)} of their vocabulary is shared`);
      if (reasons.length) out.push({ a, b, why: reasons.join('; '), score: copied + topic + (sameTitle ? 0.5 : 0) });
    }
  }
  return out.sort((x, y) => y.score - x.score);
}

function bySectionOf(all: Page[]): Map<string, Page[]> {
  const out = new Map<string, Page[]>();
  for (const p of all) {
    if (p.path === 'index') continue;
    if (!out.has(top(p.path))) out.set(top(p.path), []);
    out.get(top(p.path))!.push(p);
  }
  return out;
}

// Text of a page without its title and headings, to tell an empty overview from a real one
const bodyChars = (md: string) => md.replace(/^#{1,6}\s.*$/gm, '').replace(/\s+/g, ' ').trim().length;

// Top-level sections with how many pages sit in each, for the Tidy buttons on Settings
export async function listSections(visible: Visible = () => true): Promise<{ section: string; title: string; pages: number }[]> {
  const pages = (await listPages()).filter((p) => visible(p.path));
  const titles = new Map(pages.map((p) => [p.path, p.title]));
  const counts = new Map<string, number>();
  for (const p of pages) {
    if (p.path === 'index') continue;
    counts.set(top(p.path), (counts.get(top(p.path)) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([section, n]) => ({ section, title: titles.get(section) ?? section.replace(/[-_]/g, ' ').replace(/^\w/, (c) => c.toUpperCase()), pages: n }))
    .sort((a, b) => a.title.localeCompare(b.title));
}

function linksIn(md: string): string[] {
  const out: string[] = [];
  for (const m of md.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) out.push(m[1]);
  for (const m of md.matchAll(/\]\(\/wiki\/([^)\s#]+)/g)) out.push(decodeURIComponent(m[1]));
  return out;
}

function safePath(target: string): string | null {
  try {
    return normalizePath(target);
  } catch {
    return null;
  }
}

// Where each page's approved content came from in the watched folders: folder label and the
// folder inside it (never a server path)
function folderOrigins(): Map<string, Set<string>> {
  const rows = db()
    .prepare(
      `SELECT ps.page_path AS page, s.folder_label AS label, s.rel_path AS rel FROM page_sources ps
       JOIN sources s ON s.id = ps.source_id WHERE s.kind = 'file' AND s.folder_label IS NOT NULL`,
    )
    .all() as { page: string; label: string; rel: string | null }[];
  const out = new Map<string, Set<string>>();
  for (const r of rows) {
    const dir = r.rel && r.rel.includes('/') ? r.rel.slice(0, r.rel.lastIndexOf('/')) : '';
    const where = dir ? `${r.label}: ${dir}/` : `${r.label} (top level)`;
    if (!out.has(r.page)) out.set(r.page, new Set());
    out.get(r.page)!.add(where);
  }
  return out;
}

function pendingOpsIn(section: string): { kind: string; path: string; newPath: string | null; summary: string }[] {
  const rows = db()
    .prepare(
      `SELECT o.kind, o.page_path AS path, o.new_path AS newPath, COALESCE(o.summary, cs.summary) AS summary FROM page_ops o
       JOIN change_sets cs ON cs.id = o.change_set_id WHERE o.status = 'pending' ORDER BY o.id`,
    )
    .all() as { kind: string; path: string; newPath: string | null; summary: string }[];
  return section ? rows.filter((r) => inSection(r.path, section) || (r.newPath && inSection(r.newPath, section))) : rows;
}

const FOLDER_MAP_HEADER =
  'How the watched folders group the documents: the watched folders as trees with document counts (how many are not filed yet, so still coming, and other files such as models or raw data that the wiki cannot read), and where in the wiki the pages filed from each folder ended up (-> section (pages)). ' +
  'Use it to see what belongs together; organise the wiki by topic for a reader rather than copying the folder layout:';

// The watched folders that feed the wiki, as compact trees with file counts, and where in the
// wiki the pages filed from each folder now live. Built from what the watcher and the approvals
// recorded; nothing is read from disk, and only folder labels and relative paths appear.
function folderMap(known: Set<string>, onlyLabels?: Set<string>, maxDirs = 40): string[] {
  const folders = (db().prepare("SELECT id, label FROM watched_folders WHERE visibility = 'wiki' ORDER BY label").all() as { id: number; label: string }[]).filter(
    (f) => !onlyLabels || onlyLabels.has(f.label),
  );
  if (!folders.length) return [];
  // folder label -> folder path -> wiki place -> pages; a page counts for its folder and every folder above it
  const placed = new Map<string, Map<string, Map<string, number>>>();
  const rows = db()
    .prepare(
      `SELECT DISTINCT ps.page_path AS page, s.folder_label AS label, s.rel_path AS rel FROM page_sources ps
       JOIN sources s ON s.id = ps.source_id WHERE s.kind = 'file' AND s.folder_label IS NOT NULL`,
    )
    .all() as { page: string; label: string; rel: string | null }[];
  const seen = new Set<string>();
  for (const r of rows) {
    if (!known.has(r.page)) continue;
    const place = r.page.split('/').slice(0, 2).join('/');
    const parts = (r.rel ?? '').split('/').slice(0, -1);
    for (let i = 0; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join('/') || '.';
      const key = `${r.label}\n${dir}\n${r.page}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!placed.has(r.label)) placed.set(r.label, new Map());
      const byDir = placed.get(r.label)!;
      if (!byDir.has(dir)) byDir.set(dir, new Map());
      byDir.get(dir)!.set(place, (byDir.get(dir)!.get(place) ?? 0) + 1);
    }
  }
  const where = (label: string, dir: string) => {
    const m = placed.get(label)?.get(dir);
    if (!m) return '';
    const tops = [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
    return ` -> ${tops.map(([p, n]) => `${p} (${n})`).join(', ')}${m.size > 3 ? ', ...' : ''}`;
  };
  const lines: string[] = [];
  for (const f of folders) {
    const files = (db().prepare('SELECT rel_path FROM watched_files WHERE folder_id = ?').all(f.id) as { rel_path: string }[]).map((r) => r.rel_path);
    // Files the wiki has not filed yet are what is still coming
    const filed = new Set(
      (db().prepare('SELECT rel_path FROM documents WHERE folder_label = ? AND personal = 0').all(f.label) as { rel_path: string | null }[]).map((r) => r.rel_path),
    );
    const total = new Map<string, number>();
    const coming = new Map<string, number>();
    // files the wiki cannot read still show what a folder is for (models, raw data, code)
    const other = new Map<string, number>();
    for (const { rel_path } of db().prepare('SELECT rel_path FROM folder_other_files WHERE folder_id = ?').all(f.id) as { rel_path: string }[]) {
      const parts = rel_path.split('/').slice(0, -1);
      for (let i = 0; i <= Math.min(parts.length, 3); i++) {
        const d = parts.slice(0, i).join('/') || '.';
        other.set(d, (other.get(d) ?? 0) + 1);
        if (!total.has(d)) total.set(d, 0);
      }
    }
    for (const file of files) {
      const parts = file.split('/').slice(0, -1);
      for (let i = 0; i <= Math.min(parts.length, 3); i++) {
        const d = parts.slice(0, i).join('/') || '.';
        total.set(d, (total.get(d) ?? 0) + 1);
        if (!filed.has(file)) coming.set(d, (coming.get(d) ?? 0) + 1);
      }
    }
    const count = (d: string) => {
      const n = total.get(d) ?? 0;
      const c = coming.get(d) ?? 0;
      const o = other.get(d) ?? 0;
      const files = `${n} document${n === 1 ? '' : 's'}${o ? `, ${o} other files the wiki cannot read` : ''}`;
      return !c ? files : c === n ? `${files}, none filed yet` : `${files}, ${c} not filed yet`;
    };
    lines.push(`- "${f.label}" (${count('.')})${where(f.label, '.')}`);
    total.delete('.');
    // the shallowest folders first when the tree is large, shown in tree order
    const dirs = [...total.keys()]
      .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))
      .slice(0, maxDirs)
      .sort();
    for (const d of dirs) lines.push(`${'  '.repeat(d.split('/').length)}- ${d.split('/').pop()}/ (${count(d)})${where(f.label, d)}`);
    if (total.size > dirs.length) lines.push(`  ...and ${total.size - dirs.length} more folders`);
  }
  return lines;
}

export type Survey = { section: string; pages: number; findings: number; report: string };

// A plain-text report on one section (or the whole wiki) for the assistant, kept short enough for a local model
export async function surveySection(sectionInput: string, visible?: Visible): Promise<Survey> {
  if (isWhole(sectionInput)) return surveyWiki(visible);
  const section = normalizePath(sectionInput);
  const all = await loadPages(visible);
  const known = new Set(all.map((p) => p.path));
  const pending = pendingCounts();
  const suggestedNew = new Set([...pending.entries()].filter(([, v]) => v.isNew).map(([p]) => p));
  const mine = all.filter((p) => inSection(p.path, section));
  const lines: string[] = [];
  let findings = 0;

  if (!mine.length) {
    return { section, pages: 0, findings: 0, report: `There are no pages in "${section}".` };
  }

  // What the section is for, as Organise set it, then the tree with sizes
  const own = mine.find((p) => p.path === section);
  const purpose = own ? summaryOf(own.content) : null;
  lines.push(
    `Section "${section}": ${mine.length} page${mine.length > 1 ? 's' : ''}.`,
    purpose ? `What belongs here (its summary): ${purpose}` : 'This section has no summary saying what belongs in it.',
    '',
    'Pages:',
  );
  const TREE_MAX = 60;
  const shallowest = Math.min(...mine.map((p) => p.path.split('/').length));
  for (const p of mine.slice(0, TREE_MAX)) {
    const depth = p.path.split('/').length - shallowest;
    const n = pending.get(p.path)?.count ?? 0;
    lines.push(`${'  '.repeat(depth)}- ${p.path} "${p.title}" (${p.content.length} chars${n ? `, ${n} pending suggestion${n > 1 ? 's' : ''}` : ''})`);
  }
  if (mine.length > TREE_MAX) lines.push(`  ...and ${mine.length - TREE_MAX} more`);

  // Pages that repeat each other, inside the section or with a page elsewhere; each pair once
  const dupes = duplicatePairs(mine, all, (a, b) => inSection(b.path, section) && b.path < a.path);
  if (dupes.length) {
    lines.push('', 'Possible duplicates or overlapping pages (read both before deciding; a merge keeps one page and removes the other):');
    for (const d of dupes.slice(0, 8)) lines.push(`- ${d.a.path} and ${d.b.path}: ${d.why}`);
    findings += Math.min(dupes.length, 8);
  }

  // Pages that read more like another section than their own
  const bySection = bySectionOf(all);
  const misplaced: string[] = [];
  const homeOf = (p: Page) => (inSection(p.path, section) ? section : top(p.path));
  const groupFor = (name: string) => (name === section ? mine : bySection.get(name) ?? []);
  const candidates = [
    ...mine.filter((p) => p.path !== section),
    // pages elsewhere that look like they belong here
    ...all.filter((p) => !inSection(p.path, section) && p.path !== 'index' && !section.startsWith(p.path + '/')),
  ];
  for (const p of candidates) {
    if (p.words.size < 12) continue;
    const home = homeOf(p);
    const own = closeness(p, groupFor(home));
    let best: { name: string; score: number } | null = null;
    for (const name of new Set([...bySection.keys(), section])) {
      if (name === home || name === top(home) || home.startsWith(name + '/')) continue;
      // only pairs that involve this section are of interest in this run
      if (home !== section && name !== section) continue;
      const score = closeness(p, groupFor(name));
      if (!best || score > best.score) best = { name, score };
    }
    if (best && best.score >= 0.12 && best.score > own * 1.5) {
      misplaced.push(
        home === section
          ? `- ${p.path} reads more like "${best.name}" (${pct(best.score)} shared vocabulary) than its neighbours here (${pct(own)})`
          : `- ${p.path} (in "${home}") reads more like this section (${pct(best.score)} shared vocabulary) than its own (${pct(own)})`,
      );
    }
  }
  if (misplaced.length) {
    lines.push('', 'Pages that may be in the wrong place (a hint only; check what each page is about):');
    lines.push(...misplaced.slice(0, 6));
    findings += Math.min(misplaced.length, 6);
  }

  // Folders of pages with no page of their own, or an overview with almost nothing on it
  const overview: string[] = [];
  const prefixes = new Map<string, number>();
  for (const p of mine) {
    for (let q = parentOf(p.path); q && inSection(q, section); q = parentOf(q)) prefixes.set(q, (prefixes.get(q) ?? 0) + 1);
  }
  for (const [prefix, below] of prefixes) {
    const page = all.find((p) => p.path === prefix);
    const kids = mine.filter((p) => parentOf(p.path) === prefix).length;
    // a folder with a single page does not need an overview
    if (!page && below >= 2 && !suggestedNew.has(prefix)) {
      overview.push(`- ${prefix} has ${below} page${below > 1 ? 's' : ''} under it but no page of its own`);
    } else if (page && kids >= 2 && bodyChars(page.content) < 120) {
      overview.push(`- ${prefix} has ${kids} sub-pages but almost no text of its own (${bodyChars(page.content)} chars besides headings)`);
    }
  }
  if (overview.length) {
    lines.push('', 'Missing or empty overview pages (an overview says in a few sentences what the pages below cover and links to them; sub-pages are listed automatically):');
    lines.push(...overview.slice(0, 8));
    findings += Math.min(overview.length, 8);
  }

  // Pages with nothing on them. A short page is not a fault: folding short pages into a parent only
  // for a later run to split them out again is how information gets lost.
  const stubs = mine.filter((p) => p.path !== section && bodyChars(p.content) < 20 && !mine.some((q) => parentOf(q.path) === p.path));
  if (stubs.length) {
    lines.push('', 'Empty pages (nothing on them besides headings):');
    for (const p of stubs.slice(0, 6)) lines.push(`- ${p.path} (${bodyChars(p.content)} chars of text)`);
    findings += Math.min(stubs.length, 6);
  }

  // Links to pages that do not exist, with the likeliest intended page
  const broken: string[] = [];
  for (const p of mine) {
    for (const raw of linksIn(p.content)) {
      const target = safePath(raw);
      if (!target || known.has(target) || suggestedNew.has(target)) continue;
      const last = target.split('/').pop()!;
      const guess = all.find((q) => q.path.split('/').pop() === last) ?? all.find((q) => q.title.toLowerCase() === last.replace(/-/g, ' '));
      broken.push(`- ${p.path} links to "${raw}", which does not exist${guess ? `; probably meant ${guess.path}` : ''}`);
    }
  }
  if (broken.length) {
    lines.push('', 'Broken links (fix the link with replace_in_page, or remove it if nothing fits):');
    lines.push(...[...new Set(broken)].slice(0, 10));
    findings += Math.min(broken.length, 10);
  }

  // Where the pages were filed from. Pages from the same folder that ended up in different
  // sections are often worth a look; the folder layout is a hint, not a structure to copy.
  const origins = folderOrigins();
  const fromHere = mine.filter((p) => origins.has(p.path));
  if (fromHere.length) {
    lines.push('', 'Watched folders these pages were filed from (a hint about what belongs together, not a layout to copy):');
    for (const p of fromHere.slice(0, 15)) lines.push(`- ${p.path}: ${clip([...origins.get(p.path)!].join(', '), 160)}`);
    const dirs = new Set(fromHere.flatMap((p) => [...origins.get(p.path)!]));
    const elsewhere = [...origins.entries()].filter(([page, ds]) => !inSection(page, section) && known.has(page) && [...ds].some((d) => dirs.has(d)));
    if (elsewhere.length) {
      lines.push('Pages in other sections filed from the same folders:');
      for (const [page, ds] of elsewhere.slice(0, 8)) lines.push(`- ${page}: ${clip([...ds].filter((d) => dirs.has(d)).join(', '), 160)}`);
      findings += Math.min(elsewhere.length, 8);
    }
    const labels = new Set(fromHere.flatMap((p) => [...origins.get(p.path)!].map((d) => d.replace(/(: .*| \(top level\))$/, ''))));
    const map = folderMap(known, labels, 30);
    if (map.length) lines.push('', FOLDER_MAP_HEADER, ...map);
  }

  const ops = pendingOpsIn(section);
  if (ops.length) {
    lines.push('', 'Already suggested and waiting for review (do not suggest these again):');
    for (const o of ops.slice(0, 10)) lines.push(`- ${o.kind === 'move' ? `move ${o.path} to ${o.newPath}` : `remove ${o.path}`}: "${clip(o.summary, 100)}"`);
  }

  if (!findings) lines.push('', 'The survey found nothing obvious. Look at the page list for anything that is clearly out of place; if nothing is, say the section is tidy.');
  return { section, pages: mine.length, findings, report: lines.join('\n') };
}

export const isWhole = (s: string) => [WHOLE, '', 'all', 'whole', 'whole wiki', 'the whole wiki', 'wiki', 'index'].includes(s.trim().toLowerCase());

// The shape of the whole wiki: its sections and what they hold, the home page, sections that are
// too small to stand alone, pages that repeat or belong in another section, and the watched folders
export async function surveyWiki(visible?: Visible): Promise<Survey> {
  const all = await loadPages(visible);
  const known = new Set(all.map((p) => p.path));
  const bySection = bySectionOf(all);
  const lines: string[] = [];
  let findings = 0;
  if (!bySection.size) return { section: WHOLE, pages: all.length, findings: 0, report: 'The wiki only has its home page.' };
  const names = [...bySection.keys()].sort();


  lines.push(
    `The whole wiki: ${all.length} pages in ${bySection.size} top-level sections.`,
    '',
    'Current structure (generated from the pages; each line is a page or folder with its summary, the opening paragraph that says what belongs there):',
    await structureOutline(150),
  );

  // Sections that do not say what belongs in them, so filing has to guess
  const unsummarised: string[] = [];
  const folders = new Set(all.flatMap((p) => p.path.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
  for (const f of [...folders].sort()) {
    const page = all.find((p) => p.path === f);
    if (!page) unsummarised.push(`- ${f} has no page of its own, so nothing says what belongs in it`);
    else if (!summaryOf(page.content)) unsummarised.push(`- ${f} has no summary`);
  }
  for (const name of names) if (!folders.has(name) && !summaryOf(bySection.get(name)![0].content)) unsummarised.push(`- ${name} has no summary`);
  if (unsummarised.length) {
    lines.push('', 'Sections without a summary (set_summary gives each one; filing relies on them):', ...unsummarised.slice(0, 20));
    findings += Math.min(unsummarised.length, 20);
  }

  // Sections too small to stand alone, with the section they read most like
  const small: string[] = [];
  for (const name of names) {
    const pages = bySection.get(name)!;
    if (pages.length > 2) continue;
    let best: { name: string; score: number } | null = null;
    for (const other of names) {
      if (other === name) continue;
      const score = Math.max(...pages.map((p) => closeness(p, bySection.get(other)!)));
      if (!best || score > best.score) best = { name: other, score };
    }
    small.push(`- ${name} (${pages.length} page${pages.length > 1 ? 's' : ''})${best && best.score >= 0.08 ? `; reads most like "${best.name}" (${pct(best.score)} shared vocabulary)` : ''}`);
  }
  if (small.length && names.length > 1) {
    lines.push('', 'Small sections (fold each into a better home with move_page if one fits; a section can also stand on its own if it is a real topic):', ...small.slice(0, 10));
    findings += Math.min(small.length, 10);
  }

  // Pages that repeat a page in another section
  const dupes = duplicatePairs(all.filter((p) => p.path !== 'index'), all, (a, b) => b.path === 'index' || top(a.path) === top(b.path) || b.path < a.path);
  if (dupes.length) {
    lines.push('', 'Possible duplicates across sections (read both before deciding; a merge keeps one page and removes the other):');
    for (const d of dupes.slice(0, 10)) lines.push(`- ${d.a.path} and ${d.b.path}: ${d.why}`);
    findings += Math.min(dupes.length, 10);
  }

  // Pages that read more like another section than their own
  const misplaced: { line: string; gap: number }[] = [];
  for (const p of all) {
    if (p.path === 'index' || p.words.size < 12 || bySection.get(top(p.path))!.length < 2) continue;
    const own = closeness(p, bySection.get(top(p.path))!);
    let best: { name: string; score: number } | null = null;
    for (const name of names) {
      if (name === top(p.path)) continue;
      const score = closeness(p, bySection.get(name)!);
      if (!best || score > best.score) best = { name, score };
    }
    if (best && best.score >= 0.12 && best.score > own * 1.5) {
      misplaced.push({ line: `- ${p.path} reads more like "${best.name}" (${pct(best.score)}) than its own section (${pct(own)})`, gap: best.score - own });
    }
  }
  if (misplaced.length) {
    lines.push('', 'Pages that may be in the wrong section (a hint only; check what each page is about):');
    lines.push(...misplaced.sort((a, b) => b.gap - a.gap).slice(0, 10).map((m) => m.line));
    findings += Math.min(misplaced.length, 10);
  }

  const map = folderMap(known);
  if (map.length) lines.push('', FOLDER_MAP_HEADER, ...map.slice(0, 160));

  const ops = pendingOpsIn('');
  if (ops.length) {
    lines.push('', 'Already suggested and waiting for review (do not suggest these again):');
    for (const o of ops.slice(0, 15)) lines.push(`- ${o.kind === 'move' ? `move ${o.path} to ${o.newPath}` : `remove ${o.path}`}: "${clip(o.summary, 100)}"`);
  }
  if (!findings) lines.push('', 'The survey found nothing obvious at the top level. If the sections already make sense, say the wiki is tidy.');
  return { section: WHOLE, pages: all.length, findings, report: lines.join('\n') };
}

// What the tidy run asks the assistant to do; the survey follows it
export function tidyInstruction(section: string, limit: number, survey: string): string {
  if (section === WHOLE) {
    return (
      `Organise the whole wiki. Design the layout first, then suggest the moves and summaries that get there; you can suggest changes to up to ${limit} pages in this run. ` +
      'Do not stop at faults: ask whether this is the arrangement you would build for a reader, given what is in the wiki and what the folders show is coming.\n\n' +
      `<<<Survey>>>\n${survey}\n<<<End of survey>>>`
    );
  }
  return (
    `Librarian pass over the "${section}" section of the wiki. You can suggest changes to up to ${limit} pages in this run; work through what helps readers most first. ` +
    'Read every page you change, and both pages before a merge. Leave alone anything that is already tidy, and say so. A page is not a fault for being short, and suggesting nothing is a good result.\n\n' +
    `<<<Survey>>>\n${survey}\n<<<End of survey>>>`
  );
}
