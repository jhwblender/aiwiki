import { NextRequest, NextResponse } from 'next/server';
import { pendingMoveInto, decideAll, proposalPage } from '@/lib/proposals';
import { accessFor } from '@/lib/access';
import { denied, fail, requireUser, isResponse } from '@/lib/api';

export const runtime = 'nodejs';

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = requireUser(req);
    if (isResponse(user)) return user;
    const { id } = await ctx.params;
    const page = proposalPage(Number(id));
    const no = page === null ? null : denied(accessFor(user), page, 'approve');
    if (no) return no;
    // Approving here also brings the page that is suggested to move here, so that page must be theirs to approve too
    const into = page === null ? null : await pendingMoveInto(page);
    const noMove = into ? denied(accessFor(user), into.from, 'approve') : null;
    if (noMove) return noMove;
    const b = await req.json();
    if (b.action !== 'approve' && b.action !== 'reject') throw new Error('Invalid action');
    return NextResponse.json({ ok: true, ...(await decideAll(Number(id), b.action, user.displayName)) });
  } catch (e) {
    return fail(e);
  }
}
