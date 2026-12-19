import { NextRequest, NextResponse } from 'next/server';
import { requireUser, isResponse } from '@/lib/api';
import { askEvent, busyAsking, CHAT_ID, startAsk } from '@/lib/ask';
import { runStream, waitForRun } from '@/lib/runs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 3600;

// A question from a program: { question, chatId?, style?: "spoken" | "text", stream?: boolean }.
// Streamed, the reply is one JSON object per line: "run" (an id to reconnect with at
// /api/ask/runs/:id), "status" lines safe to speak, then "answer" or "error". Without streaming
// it is one { answer, sources, partial } once done.
export async function POST(req: NextRequest) {
  const user = requireUser(req);
  if (isResponse(user)) return user;
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'The request was not valid JSON.' }, { status: 400 });
  }
  const question = typeof body.question === 'string' ? body.question.trim() : '';
  if (!question) return NextResponse.json({ error: 'Send a question.' }, { status: 400 });
  if (question.length > 4000) return NextResponse.json({ error: 'The question is too long; keep it under 4,000 characters.' }, { status: 400 });
  if (body.chatId !== undefined && (typeof body.chatId !== 'string' || !CHAT_ID.test(body.chatId))) {
    return NextResponse.json({ error: 'chatId can be up to 80 letters, digits and . _ : - only.' }, { status: 400 });
  }
  if (busyAsking(user)) {
    return NextResponse.json({ error: 'A question is already being answered for this token. Wait for it to finish.' }, { status: 429, headers: { 'Retry-After': '10' } });
  }
  const id = startAsk({ user, question, chatId: body.chatId, spoken: body.style !== 'text' });
  if (body.stream) return runStream(id, user.name, askEvent)!;
  const end = askEvent(await waitForRun(id));
  if (end.type === 'error') return NextResponse.json({ error: end.text }, { status: 503 });
  if (end.type !== 'answer') return NextResponse.json({ error: 'No answer came back.' }, { status: 503 });
  return NextResponse.json({ answer: end.text, sources: end.sources, partial: end.partial, suggested: end.suggested });
}
