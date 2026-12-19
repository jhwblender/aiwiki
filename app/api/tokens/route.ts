import { NextRequest, NextResponse } from 'next/server';
import { fail, requireUser, isResponse } from '@/lib/api';
import { createToken, listTokens, revokeToken, setTokenOptions } from '@/lib/tokens';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Tokens for programs, managed by admins on the Settings page. A new token's value is in the reply
// to its creation and nowhere else, ever.
export async function GET(req: NextRequest) {
  const user = requireUser(req, 'admin');
  if (isResponse(user)) return user;
  return NextResponse.json(listTokens());
}

export async function POST(req: NextRequest) {
  try {
    const user = requireUser(req, 'admin');
    if (isResponse(user)) return user;
    const b = await req.json();
    return NextResponse.json(createToken({ user: String(b.user ?? ''), label: String(b.label ?? ''), personal: b.personal === true, suggest: b.suggest === true, by: user.name }));
  } catch (e) {
    return fail(e);
  }
}

// Switch a token's options: { id, suggest?, personal? }
export async function PATCH(req: NextRequest) {
  try {
    const user = requireUser(req, 'admin');
    if (isResponse(user)) return user;
    const b = await req.json();
    const flag = (v: unknown) => (typeof v === 'boolean' ? v : undefined);
    return NextResponse.json(setTokenOptions(Number(b.id), { suggest: flag(b.suggest), personal: flag(b.personal), by: user.name }));
  } catch (e) {
    return fail(e);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const user = requireUser(req, 'admin');
    if (isResponse(user)) return user;
    revokeToken(Number(req.nextUrl.searchParams.get('id')));
    return NextResponse.json({ ok: true });
  } catch (e) {
    return fail(e);
  }
}
