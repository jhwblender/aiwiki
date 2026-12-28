import { NextRequest, NextResponse } from 'next/server';
import { runAgent } from '@/lib/ai/agent';
import { accessFor } from '@/lib/access';
import { denied, requireUser, isResponse } from '@/lib/api';
import { opPages, proposalPage } from '@/lib/proposals';
import { aboutSuggestion, type AboutSuggestion } from '@/lib/suggestionChat';
import { beginChat, endChat } from '@/lib/queue';
import { runStream, startRun } from '@/lib/runs';
import type { ChatMsg } from '@/lib/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 3600;

// With { stream: true } the reply is newline-delimited JSON: a "run" event with an id the chat can
// reconnect to (/api/chat/runs/:id), progress events while the assistant works, then one "done"
// (or "error") event with the full result. Leaving the page does not stop the run.
export async function POST(req: NextRequest) {
  const chatter = requireUser(req);
  if (isResponse(chatter)) return chatter;
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ reply: '', trace: [], proposed: [], error: 'The request was not valid.' }, { status: 400 });
  }
  const history: ChatMsg[] = (Array.isArray(body.messages) ? body.messages : [])
    .filter((m: any) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-20);
  if (!history.length || history[history.length - 1].role !== 'user') {
    return NextResponse.json({ reply: '', trace: [], proposed: [], error: 'Send a message first.' }, { status: 400 });
  }
  // A chat about one suggestion: for people who may decide on it, since its answers can replace it
  let about: AboutSuggestion | undefined;
  if (body.about) {
    const kind = body.about.kind === 'op' ? 'op' : 'edit';
    const id = Number(body.about.id);
    const pages = Number.isInteger(id) ? (kind === 'op' ? opPages(id) : [proposalPage(id)].filter((p): p is string => !!p)) : [];
    const access = accessFor(chatter);
    const found = pages.length ? await aboutSuggestion(kind, id, Number.isInteger(body.about.hunk) ? body.about.hunk : undefined) : null;
    for (const p of [...pages, ...(found ? [found.path] : [])]) {
      const no = denied(access, p, 'approve');
      if (no) return no;
    }
    if (!found) return NextResponse.json({ reply: '', trace: [], proposed: [], error: 'This suggestion has already been decided, so there is nothing left to change here.' }, { status: 409 });
    about = found;
  }
  const run = (onProgress?: (text: string) => void, signal?: AbortSignal) =>
    runAgent({
      history,
      providerId: body.provider,
      user: chatter.displayName,
      username: chatter.name,
      speaker: chatter.displayName,
      about,
      currentPath: about ? about.path : typeof body.currentPath === 'string' ? body.currentPath : undefined,
      attachments: Array.isArray(body.attachments)
        ? body.attachments.map(Number).filter((n: number) => Number.isInteger(n) && n > 0).slice(0, 10)
        : undefined,
      chatId: typeof body.chatId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(body.chatId) ? body.chatId : undefined,
      onProgress,
      signal,
    });

  // A person waiting on the chat goes first: the background queue steps aside while this runs
  beginChat();
  if (!body.stream) {
    try {
      return NextResponse.json(await run());
    } catch (e: any) {
      return NextResponse.json({ reply: '', trace: [], proposed: [], error: e?.message ?? String(e) }, { status: 500 });
    } finally {
      endChat();
    }
  }

  // Streamed: the work runs on the server whether or not this browser stays connected
  const id = startRun(chatter.name, (onProgress, signal) => run(onProgress, signal).finally(endChat), body.runId);
  return runStream(id, chatter.name)!;
}
