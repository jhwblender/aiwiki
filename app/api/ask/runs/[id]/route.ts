import { NextRequest, NextResponse } from 'next/server';
import { requireUser, isResponse } from '@/lib/api';
import { askEvent } from '@/lib/ask';
import { runStream } from '@/lib/runs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 3600;

// Reconnect to a question: everything so far, then live status lines until the answer
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const user = requireUser(req);
  if (isResponse(user)) return user;
  const { id } = await ctx.params;
  return runStream(id, user.name, askEvent) ?? NextResponse.json({ error: 'That question is no longer known. The wiki may have restarted.' }, { status: 404 });
}
