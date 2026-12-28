import { listPages, readPage } from './wiki';
import { wikiLog } from './history';
import { rejectedItems } from './proposals';

// Keeping what the wiki knows when its pages are rearranged. missingFacts tells, without a model, which
// parts of a text are found nowhere else, so a page is never removed on the claim that its content was
// merged. settledAgainst knows what people already decided, so the librarian does not go back and forth.

const SMALL = new Set('a an and are as at be been by for from has have in into is it its of on or so that the their them then there these this those to was were which with'.split(' '));

function wordsIn(text: string): string[] {
  return [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !SMALL.has(w)))];
}

// Links between pages count by their words; the address of one is not information about the subject
const unlinked = (s: string) =>
  s
    .replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, '$1')
    .replace(/\[\[[^\]]+\]\]/g, ' ')
    .replace(/\[([^\]]*)\]\(<?\/wiki\/[^)]*\)/g, '$1');

const FENCE = /^\s*(```|~~~)/;
const RULE = /^\s*\|?[\s:|-]+$/; // the line under a table's header, or a divider

// The separate things a text says: each sentence, list item, table row and line of code
function factsOf(md: string): string[] {
  const out: string[] = [];
  const lines = md.split('\n');
  let code = false;
  lines.forEach((line, i) => {
    if (FENCE.test(line)) {
      code = !code;
      return;
    }
    if (code) {
      out.push(line.trim());
      return;
    }
    if (/^\s*#{1,6}\s/.test(line) || RULE.test(line)) return;
    if (line.includes('|') && lines[i + 1]?.includes('-') && RULE.test(lines[i + 1])) return; // a table's header
    // A list item or table row is one fact; running text is one per sentence
    out.push(...(/^\s*([-*+|]|\d+\.)/.test(line) ? [unlinked(line)] : unlinked(line).split(/(?<=[.!?])\s+/)).map((s) => s.trim()));
  });
  return [...new Set(out)].filter((f) => wordsIn(f).length);
}

// A page as the words under each heading, with the headings above it, so a fact only counts as kept
// when its words stand together
function sectionsOf(md: string): Set<string>[] {
  const out: string[][] = [[]];
  let above: { level: number; text: string }[] = [];
  let code = false;
  for (const line of md.split('\n')) {
    if (FENCE.test(line)) code = !code;
    const h = code ? null : line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (h) {
      above = [...above.filter((a) => a.level < h[1].length), { level: h[1].length, text: h[2] }];
      out.push(above.map((a) => a.text));
    } else out[out.length - 1].push(unlinked(line));
  }
  return out.map((s) => new Set(wordsIn(s.join('\n'))));
}

// What a text says that none of the other texts do. Only a long sentence may
// miss a word, and never a number: two devices are often described in nearly the same words, and calling
// a kept fact lost costs a reviewer a glance, while the other way round costs the fact.
export function missingFacts(text: string, others: string[]): string[] {
  const sections = others.flatMap(sectionsOf);
  return factsOf(text).filter((fact) => {
    const words = wordsIn(fact);
    const least = Math.ceil(words.length * 0.9);
    const numbers = words.filter((w) => /\p{N}/u.test(w));
    return !sections.some((s) => numbers.every((n) => s.has(n)) && words.filter((w) => s.has(w)).length >= least);
  });
}

// What the wiki would no longer say anywhere if a page went, as the wiki is now
export async function lostWithPage(path: string): Promise<string[]> {
  const text = await readPage(path);
  if (text === null) return [];
  const others: string[] = [];
  for (const p of await listPages()) if (p.path !== path) others.push((await readPage(p.path)) ?? '');
  return missingFacts(text, others);
}

export function listFacts(facts: string[], most = 12): string {
  return facts.slice(0, most).map((f) => `- ${f.length > 200 ? f.slice(0, 200) + '...' : f}`).join('\n') + (facts.length > most ? `\n(and ${facts.length - most} more)` : '');
}

const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const day = (iso: string) => iso.slice(0, 10);

// Why the librarian should leave something as it is: people rejected this before, or it would put back
// what was changed before. Null when nothing speaks against it. A person can still ask for it in chat.
export async function settledAgainst(kind: 'remove' | 'move' | 'create', path: string, newPath?: string): Promise<string | null> {
  const sameParent = newPath !== undefined && parentOf(newPath) === parentOf(path);
  const refused = (await rejectedItems(path)).find((r) => {
    if (r.pagePath !== path) return false;
    if (kind === 'create') return r.kind === 'edit' && !!r.isNew;
    return r.kind === kind && (kind === 'remove' || r.newPath === newPath || (!sameParent && parentOf(r.newPath ?? '') === parentOf(newPath ?? '')));
  });
  if (refused) return `people rejected this on ${day(refused.at)}`;

  const log = await wikiLog();
  if (kind === 'move') {
    let at = path;
    for (const c of log) {
      const f = c.files.find((x) => x.status === 'R' && x.to === at);
      if (!f) continue;
      at = f.from;
      if (at === newPath || (!sameParent && parentOf(at) === parentOf(newPath ?? ''))) return `the page was moved away from there on ${day(c.at)}`;
    }
    return null;
  }
  const gone = log.find((c) => c.files.some((f) => f.status === 'D' && f.from === path));
  if (!gone) return null;
  return kind === 'create'
    ? `a page here was removed on ${day(gone.at)}, and its content was put elsewhere or dropped on purpose`
    : `this page was removed on ${day(gone.at)} and then brought back, so people want it`;
}
