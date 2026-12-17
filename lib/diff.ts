import { diffArrays } from 'diff';
import crypto from 'node:crypto';
import type { Segment } from './types';

// The wiki diffs at paragraph level (blocks separated by blank lines).
// A "hunk" is one run of removed and/or added blocks, and is the unit a reviewer approves or rejects.

export function toBlocks(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((b) => b.replace(/^\n+|\n+$/g, ''))
    .filter((b) => b.trim().length > 0);
}

export function fromBlocks(blocks: string[]): string {
  return blocks.length ? blocks.join('\n\n') + '\n' : '';
}

export function normalize(text: string): string {
  return fromBlocks(toBlocks(text));
}

function fingerprint(removed: string[], added: string[]): string {
  return crypto
    .createHash('sha1')
    .update(removed.join('\u0000') + '\u0001' + added.join('\u0000'))
    .digest('hex')
    .slice(0, 10);
}

export function segments(oldText: string, newText: string): Segment[] {
  const parts = diffArrays(toBlocks(oldText), toBlocks(newText));
  const out: Segment[] = [];
  let cur: Extract<Segment, { type: 'change' }> | null = null;
  let idx = 0;
  for (const p of parts) {
    if (p.added || p.removed) {
      if (!cur) {
        cur = { type: 'change', index: idx++, fp: '', removed: [], added: [] };
        out.push(cur);
      }
      (p.added ? cur.added : cur.removed).push(...(p.value as string[]));
    } else {
      cur = null;
      out.push({ type: 'same', blocks: p.value as string[] });
    }
  }
  for (const s of out) if (s.type === 'change') s.fp = fingerprint(s.removed, s.added);
  return out;
}

export function hunkCount(segs: Segment[]): number {
  return segs.filter((s) => s.type === 'change').length;
}

// Apply or discard a single hunk. Returns the new live content and the remaining proposal.
export function resolveHunk(
  oldText: string,
  newText: string,
  index: number,
  mode: 'approve' | 'reject' | 'both',
): { current: string; proposed: string } {
  const cur: string[] = [];
  const prop: string[] = [];
  for (const s of segments(oldText, newText)) {
    if (s.type === 'same') {
      cur.push(...s.blocks);
      prop.push(...s.blocks);
    } else {
      const target = s.index === index;
      const both = [...s.removed, ...s.added];
      cur.push(...(!target || mode === 'reject' ? s.removed : mode === 'both' ? both : s.added));
      prop.push(...(!target || mode === 'approve' ? s.added : mode === 'both' ? both : s.removed));
    }
  }
  return { current: fromBlocks(cur), proposed: fromBlocks(prop) };
}

// ---------- keeping suggestions current ----------
// A suggestion is written against the page as it was then (its base). When the page changes
// underneath it, replay the suggestion's own changes onto the live page so approving it never
// undoes someone else's edit.

type Span = { start: number; end: number; added: string[] }; // replaces base[start, end)

function spans(base: string[], next: string[]): Span[] {
  const out: Span[] = [];
  let pos = 0;
  let cur: Span | null = null;
  for (const p of diffArrays(base, next)) {
    const n = p.value.length;
    if (p.added || p.removed) {
      if (!cur) {
        cur = { start: pos, end: pos, added: [] };
        out.push(cur);
      }
      if (p.removed) {
        cur.end += n;
        pos += n;
      } else cur.added.push(...(p.value as string[]));
    } else {
      cur = null;
      pos += n;
    }
  }
  return out;
}

type Owned = Span & { ours: boolean };

// What a merge leaves where both sides changed the same paragraphs. The suggestion's text stands there
// against the page's, so a reviewer sees both; text the suggestion never knew about is kept, not removed.
function meet(base: string[], onPage: string[], suggested: string[]): { blocks: string[]; replaced: string[] } {
  const blocks: string[] = [];
  const replaced: string[] = [];
  for (const s of segments(fromBlocks(onPage), fromBlocks(suggested))) {
    if (s.type === 'same') blocks.push(...s.blocks);
    else if (s.added.length) {
      blocks.push(...s.added);
      replaced.push(...s.removed);
    } else blocks.push(...s.removed.filter((b) => !base.includes(b)));
  }
  return { blocks, replaced };
}

// Replays a suggestion's own changes onto the live page. Where both changed the same paragraphs, met is
// true and replaced lists the page's paragraphs the suggestion would replace without having seen them.
export function merge(baseText: string, proposedText: string, liveText: string): { content: string; met: boolean; replaced: string[] } {
  const base = toBlocks(baseText);
  const items: Owned[] = [
    ...spans(base, toBlocks(liveText)).map((s) => ({ ...s, ours: false })),
    ...spans(base, toBlocks(proposedText)).map((s) => ({ ...s, ours: true })),
  ].sort((a, b) => a.start - b.start || a.end - b.end); // text added before a paragraph comes before a change to it; the page's goes first
  const groups: { start: number; end: number; items: Owned[] }[] = [];
  for (const s of items) {
    const g = groups[groups.length - 1];
    // Two texts added at the same spot sit side by side, except when both wrote the whole page
    if (g && (s.start < g.end || !base.length)) {
      g.items.push(s);
      g.end = Math.max(g.end, s.end);
    } else groups.push({ start: s.start, end: s.end, items: [s] });
  }
  const side = (g: (typeof groups)[number], ours: boolean) => {
    const out: string[] = [];
    let at = g.start;
    for (const s of g.items.filter((x) => x.ours === ours)) {
      out.push(...base.slice(at, s.start), ...s.added);
      at = s.end;
    }
    return [...out, ...base.slice(at, g.end)];
  };
  const out: string[] = [];
  const replaced: string[] = [];
  let met = false;
  let pos = 0;
  let before: Span | null = null; // what the page added at a spot, so the same addition is not made twice
  for (const g of groups) {
    out.push(...base.slice(pos, g.start));
    pos = g.end;
    const both = g.items.some((s) => s.ours) && g.items.some((s) => !s.ours);
    if (!both) {
      const only = g.items[0];
      const twice = only.ours && before && only.start === only.end && before.start === before.end && before.start === only.start ? before.added : [];
      out.push(...side(g, only.ours).filter((b) => !twice.includes(b)));
      if (!only.ours) before = only;
      continue;
    }
    const onPage = side(g, false);
    const suggested = side(g, true);
    if (onPage.join('\u0000') === suggested.join('\u0000')) {
      out.push(...onPage); // the identical change is already on the page
      continue;
    }
    met = true;
    const m = meet(base.slice(g.start, g.end), onPage, suggested);
    out.push(...m.blocks);
    replaced.push(...m.replaced);
  }
  out.push(...base.slice(pos));
  return { content: fromBlocks(out), met, replaced };
}

// The same replay for undoing an approval, which only goes ahead when nothing newer is in the way
export function rebase(baseText: string, proposedText: string, liveText: string): string | null {
  const m = merge(baseText, proposedText, liveText);
  return m.met ? null : m.content;
}
