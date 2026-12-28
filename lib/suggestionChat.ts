import { getSource, opHead, pendingForPage, pendingOpsForPage, proposalHead, sourceLabel } from './proposals';
import { listFacts } from './keep';
import { readPage } from './wiki';
import type { SourceInfo } from './types';

// A small chat about one suggestion, opened from its Chat button. The assistant is given that
// suggestion and its page, and nothing else to look after; what it changes replaces the suggestion
// it is about, which stays waiting for review.

export type About = { kind: 'edit' | 'op'; id: number; path: string };
export type AboutSuggestion = About & { text: string };

const PAGE_MAX = 12_000;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n... (cut here; read_page has the rest)` : s);

function origin(s: SourceInfo | null): string {
  return s ? `It came from: ${sourceLabel(s)}.${s.note ? ` What was asked or noted then: "${s.note}"` : ''}` : '';
}

// The suggestion as it is now, following revisions made since the person opened it. Null when it has
// been decided or withdrawn. hunk is the change on the page the person clicked Chat on, if one of several.
export async function aboutSuggestion(kind: 'edit' | 'op', id: number, hunk?: number): Promise<AboutSuggestion | null> {
  const head = kind === 'edit' ? proposalHead(id) : opHead(id);
  if (!head) return null;
  const { path } = head;
  const page = await readPage(path);
  const lines = [`Page: ${path}`];
  if (kind === 'edit') {
    const set = (await pendingForPage(path)).find((s) => s.proposalId === head.id);
    if (!set) return null;
    lines.push(`Suggested: ${set.isNew ? 'a new page' : 'a change to the page'}. Reason given: "${set.summary}"`, origin(set.source));
    if (set.waitsFor) lines.push(`"${set.waitsFor.summary}" was suggested earlier for the same part of the page and is decided first.`);
    const changes = set.segments.flatMap((s) => (s.type === 'change' ? [s] : []));
    changes.forEach((c, i) => {
      const here = changes.length > 1 && c.index === hunk ? ' (the person opened this chat on this one; "this" means it)' : '';
      lines.push(`Change ${i + 1}${here}:`);
      if (c.removed.length) lines.push(`  Takes out:\n${c.removed.join('\n\n')}`);
      if (c.added.length) lines.push(`  Puts in:\n${c.added.join('\n\n')}`);
    });
  } else {
    const op = (await pendingOpsForPage(path)).find((o) => o.opId === head.id);
    if (!op) return null;
    lines.push(`Suggested: ${op.kind === 'move' ? `move the page to ${op.newPath}` : 'remove the page'}. Reason given: "${op.summary}"`, origin(op.source ?? getSource(null)));
    if (op.stale) lines.push(`It can no longer be applied: ${op.stale}`);
    if (op.waitsOn.length) lines.push(`Waiting on suggestions for: ${op.waitsOn.join(', ')}`);
    if (op.loses.length) lines.push(`Removing it would lose this, found on no other page:\n${listFacts(op.loses)}`);
  }
  if (page !== null) lines.push(`The page as it is now, without the suggestion:\n${clip(page, PAGE_MAX)}`);
  return { kind, id: head.id, path, text: lines.filter(Boolean).join('\n') };
}
