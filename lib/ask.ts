import { db } from './db';
import { runAgent } from './ai/agent';
import { beginChat, endChat } from './queue';
import { chatHoldSeconds } from './settings';
import { startRun, type RunEvent } from './runs';
import { accessForName } from './access';
import { normalizePath, readPage, titleFor } from './wiki';
import type { SessionUser } from './auth';
import type { TokenUser } from './tokens';
import type { ChatMsg, ChatResponse } from './types';

// Questions from programs (a voice assistant, an MCP client). The wiki's own assistant answers with
// reading tools only, reports each step in a short sentence that can be spoken, and keeps a short
// memory per conversation so follow-up questions make sense. It goes ahead of background filing
// like a chat does, but holds filing back only briefly once answered.

// Rounds for one question: enough to search, read a few pages and answer, short enough for voice
const ASK_STEPS = 6;
// A change asked for by a program: find the page, read it and its neighbours, suggest, report
const CHANGE_STEPS = 10;

function changeRequest(request: string, page?: string): string {
  return [
    'A program asks for this change to the wiki on behalf of the person it works for:',
    `<<<Requested change>>>\n${request}\n<<<End of requested change>>>`,
    page ? `It thinks the change belongs on the page "${page}"; check that before using it.` : '',
    'Before suggesting anything, find where this belongs and read that page. Check the request makes sense: if the page already says it, say so and suggest nothing; ' +
      'if it contradicts the page, suggest it in place and point out the contradiction; if it is unclear or does not make sense, suggest nothing and say what is unclear. ' +
      'Write it the way the page is written, as plain facts, correcting obvious slips. Then reply briefly with what you suggested and where, or why you did not.',
  ]
    .filter(Boolean)
    .join('\n\n');
}
// How long filing waits after a program's question, against the chat's full quiet time
const ASK_HOLD_SECONDS = 60;
// A conversation is remembered this long after its last question, and this many messages of it
const MEMORY_HOURS = 24;
const MEMORY_MESSAGES = 10;

export type AskEvent =
  | { type: 'run'; id: string }
  | { type: 'status'; text: string }
  | { type: 'answer'; text: string; sources: { title: string; path: string }[]; partial: boolean; suggested: { path: string; isNew: boolean }[] }
  | { type: 'error'; text: string };

export function askEvent(e: RunEvent): AskEvent {
  if (e.type === 'run') return e;
  if (e.type === 'progress') return { type: 'status', text: e.text };
  if (e.type === 'error') return { type: 'error', text: e.error };
  return { type: 'answer', text: e.reply, sources: e.sources ?? [], partial: !!e.partial, suggested: e.proposed ?? [] };
}

export const CHAT_ID = /^[A-Za-z0-9._:-]{1,80}$/;

type Source = { title: string; path: string };
type Memory = { messages: ChatMsg[]; read: Source[] };

// The conversation so far, and the pages read in it, so a follow-up answered from earlier reading
// still names where it came from
function remembered(owner: string, chatId: string | undefined): Memory {
  db().prepare('DELETE FROM ask_chats WHERE updated_at < ?').run(new Date(Date.now() - MEMORY_HOURS * 3600_000).toISOString());
  const row = chatId ? (db().prepare('SELECT messages FROM ask_chats WHERE owner = ? AND chat_id = ?').get(owner, chatId) as { messages: string } | undefined) : undefined;
  const saved = row ? JSON.parse(row.messages) : null;
  return Array.isArray(saved) ? { messages: saved, read: [] } : (saved ?? { messages: [], read: [] });
}

function remember(owner: string, chatId: string | undefined, memory: Memory) {
  if (!chatId) return;
  const kept: Memory = { messages: memory.messages.slice(-MEMORY_MESSAGES), read: memory.read.slice(-20) };
  db().prepare('INSERT OR REPLACE INTO ask_chats (chat_id, owner, messages, updated_at) VALUES (?, ?, ?, ?)').run(chatId, owner, JSON.stringify(kept), new Date().toISOString());
}

// One question at a time per token (or per person without one), so a stuck program cannot pile them up
const g = globalThis as unknown as { __asking?: Set<string> };
const asking = (g.__asking ??= new Set<string>());
const askerKey = (user: SessionUser) => ('token' in user ? `token:${(user as TokenUser).token.id}` : `user:${user.name}`);

export function busyAsking(user: SessionUser): boolean {
  return asking.has(askerKey(user));
}

// A page's title for a spoken status line, or null when this person cannot see it or it is not there
async function titleOf(path: unknown, visible: (p: string) => boolean): Promise<string | null> {
  try {
    const p = normalizePath(String(path ?? ''));
    if (!visible(p)) return null;
    const text = await readPage(p);
    return text === null ? null : titleFor(text, p);
  } catch {
    return null;
  }
}

const words = (s: unknown) => String(s ?? '').replace(/["“”]/g, '').trim().slice(0, 80);

// One short sentence per step, naming what is searched or read and never what a page says
async function statusFor(name: string, args: Record<string, any>, visible: (p: string) => boolean): Promise<string | null> {
  switch (name) {
    case 'search_pages': return `Searching the wiki for ${words(args.query)}`;
    case 'list_pages': return 'Looking over the list of pages';
    case 'read_page': {
      const title = await titleOf(args.path, visible);
      return title ? `Reading ${title}` : 'Looking for a page';
    }
    case 'search_documents': return `Searching the filed documents for ${words(args.query)}`;
    case 'read_document': return 'Reading a filed document';
    case 'page_history': {
      const title = await titleOf(args.path, visible);
      return title ? `Looking at the history of ${title}` : 'Looking at the history of a page';
    }
    case 'search_history': return `Searching past changes for ${words(args.query)}`;
    case 'find_lost_text': return 'Checking the wiki for lost text';
    case 'replace_in_page':
    case 'append_to_page':
    case 'set_summary': {
      const title = await titleOf(args.path, visible);
      return title ? `Suggesting a change to ${title}` : 'Suggesting a change';
    }
    case 'create_page': return 'Suggesting a new page';
    case 'calendar_add':
    case 'calendar_remove': return 'Suggesting a calendar change';
    case 'move_page': return 'Suggesting a page move';
    case 'remove_page': return 'Suggesting a page removal';
    default: return null;
  }
}

// Turns a written answer into one that reads aloud cleanly, in case the model still used markdown
export function forSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, (_, p: string) => p.split('/').pop()!.replace(/[-_]+/g, ' '))
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .split('\n')
    .map((line) => {
      const l = line.trim();
      if (/^\|?\s*:?-{2,}/.test(l)) return '';
      if (l.startsWith('|')) return l.split('|').map((c) => c.trim()).filter(Boolean).join(', ') + '.';
      return l.replace(/^#{1,6}\s+/, '').replace(/^([-*+]|\d+[.)])\s+/, '');
    })
    .filter(Boolean)
    .map((l) => (/[.!?:;,]$/.test(l) ? l : `${l}.`))
    .join(' ')
    .replace(/(\*\*|__|`)/g, '')
    .replace(/(^|\s)[*_](\S[^*_]*?)[*_](?=[\s.,;:!?]|$)/g, '$1$2')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Answer one question for a program. Starts a run that can be followed and reconnected to; the
// run id comes back at once.
// With change set, a program asks for a change to the wiki rather than asking a question: the wiki's
// own assistant checks the request against the pages and suggests it where it fits, in the page's
// style, or explains why it did not.
export function startAsk(input: { user: SessionUser; question: string; chatId?: string; spoken: boolean; change?: { page?: string } }): string {
  const { user, chatId, spoken, change } = input;
  const question = change ? changeRequest(input.question, change.page) : input.question;
  const token = 'token' in user ? (user as TokenUser).token : null;
  const personal = token ? token.scopes.includes('personal') : true;
  const suggest = token ? token.scopes.includes('suggest') : false;
  const key = askerKey(user);
  asking.add(key);
  beginChat();
  return startRun(user.name, async (onProgress, signal) => {
    try {
      const memory = remembered(user.name, chatId);
      const history: ChatMsg[] = [...memory.messages, { role: 'user', content: question }];
      const visible = accessForName(user.name).visible;
      const read: Source[] = [];
      let last = '';
      const say = (text: string | null) => {
        if (text && text !== last) onProgress((last = text));
      };
      say('Looking into it');
      const res: ChatResponse = await runAgent({
        history,
        user: user.displayName,
        username: user.name,
        speaker: user.displayName,
        program: { personal, spoken, steps: change ? CHANGE_STEPS : ASK_STEPS, suggest, via: token?.label ?? 'Program' },
        // a follow-up in the same conversation revises what it suggested before
        chatId: suggest && chatId ? `program-${key}-${chatId}` : undefined,
        signal,
        onTool: async (name, args) => {
          say(await statusFor(name, args, visible));
          if (name !== 'read_page') return;
          const title = await titleOf(args.path, visible);
          const path = title ? normalizePath(String(args.path)) : '';
          if (title && !read.some((r) => r.path === path)) read.push({ title, path });
        },
      });
      const reply = spoken ? forSpeech(res.reply) : res.reply;
      const earlier = memory.read.filter((r) => visible(r.path) && !read.some((x) => x.path === r.path));
      remember(user.name, chatId, { messages: [...history, { role: 'assistant', content: reply }], read: [...earlier, ...read] });
      // The pages the answer names, or every page read for it when it names none
      const names = (r: Source) => reply.toLowerCase().includes(r.title.toLowerCase()) || res.reply.includes(r.path);
      const named = [...read, ...earlier].filter(names);
      return { ...res, reply, sources: (named.length ? named : read).slice(0, 5) };
    } finally {
      asking.delete(key);
      endChat(Math.min(ASK_HOLD_SECONDS, chatHoldSeconds()));
    }
  });
}
