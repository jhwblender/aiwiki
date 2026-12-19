import { NextRequest, NextResponse } from 'next/server';
import { roleRank, sessionUser, COOKIE_NAME } from '@/lib/auth';
import type { SessionUser } from '@/lib/auth';
import type { Access, Level } from '@/lib/access';
import { addressHeld, overPace, tokenUser, wrongToken } from '@/lib/tokens';

export function fail(e: unknown, status = 400) {
  const message = e instanceof Error ? e.message : String(e);
  return NextResponse.json({ error: message }, { status });
}

// Every route calls this first. The minimum role is checked; the returned user name is what
// edits and suggestions are recorded under, so nobody can post under someone else's name.
// A program signs in with a token instead of the cookie and becomes the same person, so every access
// rule applies unchanged. Tokens only read: they reach the routes below and nothing else.
export function requireUser(req: NextRequest, minRole: 'viewer' | 'editor' | 'admin' = 'viewer'): SessionUser | NextResponse {
  const bearer = req.headers.get('authorization')?.match(/^Bearer\s+(\S+)\s*$/i)?.[1];
  const user = bearer ? programUser(req, bearer) : sessionUser(req);
  if (isResponse(user)) return user;
  if (!user) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  if (roleRank(user.role) < roleRank(minRole)) {
    return NextResponse.json({ error: `Needs the ${minRole} role.` }, { status: 403 });
  }
  return user;
}

// What a token may reach: reading pages and search, asking questions, and the MCP tools
const PROGRAM_ROUTES: [string, RegExp][] = [
  ['GET', /^\/api\/(search|pages|page|structure|me)$/],
  ['POST', /^\/api\/ask$/],
  ['GET', /^\/api\/ask\/runs\/[^/]+$/],
  ['*', /^\/api\/mcp$/],
];

function programUser(req: NextRequest, bearer: string): SessionUser | NextResponse {
  const address = clientAddress(req) || 'direct';
  if (addressHeld(address)) {
    return NextResponse.json({ error: 'Too many wrong tokens from this address. Wait 15 minutes, then try again.' }, { status: 429, headers: { 'Retry-After': '900' } });
  }
  const user = tokenUser(bearer);
  if (!user) {
    wrongToken(address);
    return NextResponse.json({ error: 'This token is not valid, or it was revoked. Make a new one on the wiki.' }, { status: 401 });
  }
  const path = req.nextUrl.pathname;
  if (!PROGRAM_ROUTES.some(([method, route]) => (method === '*' || method === req.method) && route.test(path))) {
    return NextResponse.json({ error: 'A token can only read the wiki and ask questions; this needs signing in on the wiki itself.' }, { status: 403 });
  }
  const wait = overPace(user.token.id);
  if (wait) return NextResponse.json({ error: `Too many requests with this token. Wait ${wait} seconds.` }, { status: 429, headers: { 'Retry-After': String(wait) } });
  return user;
}

// What a route says when this person may not do this on this page. A page they cannot read looks
// the same whether or not it exists.
export function denied(access: Access, path: string, need: Level): NextResponse | null {
  if (access.can(path, need)) return null;
  if (!access.visible(path)) return NextResponse.json({ error: 'This page is not available to you.' }, { status: 404 });
  const what = need === 'suggest' ? 'suggest changes to this page' : need === 'edit' ? 'edit this page' : need === 'approve' ? 'review suggestions on this page' : 'change who can use this page';
  return NextResponse.json({ error: `You do not have permission to ${what}.` }, { status: 403 });
}

export function isResponse(v: unknown): v is NextResponse {
  return v instanceof NextResponse;
}

// The address a request came from. Behind Cloudflare or a reverse proxy the socket is the proxy, so
// its forwarding headers say who it is; these can be made up by someone reaching the server
// directly, which only matters to the per-address limits (the per-account limit still holds).
// Through Tailscale Serve (a *.ts.net address) the device's own tailnet address is the last
// X-Forwarded-For entry, which Tailscale writes itself; a Cloudflare header there would come from
// the device, so it is not believed.
export function clientAddress(req: NextRequest): string {
  const host = (req.headers.get('host') ?? '').split(':')[0].toLowerCase();
  const forwarded = (req.headers.get('x-forwarded-for') ?? '').split(',').map((a) => a.trim()).filter(Boolean);
  if (host.endsWith('.ts.net')) return forwarded.at(-1) ?? '';
  return (req.headers.get('cf-connecting-ip') ?? forwarded[0] ?? req.headers.get('x-real-ip') ?? '').trim();
}

// On an https address the cookie is only ever sent over https; on plain http (inside the LAN) it
// could not be sent at all if it were marked that way
function secure(req: NextRequest): boolean {
  return req.nextUrl.protocol === 'https:' || req.headers.get('x-forwarded-proto')?.split(',')[0].trim() === 'https';
}

export function sessionCookie(req: NextRequest, res: NextResponse, token: string, maxAgeSeconds: number) {
  res.cookies.set(COOKIE_NAME, token, { httpOnly: true, sameSite: 'lax', secure: secure(req), maxAge: maxAgeSeconds, path: '/' });
  return res;
}

export function clearSessionCookie(req: NextRequest, res: NextResponse) {
  res.cookies.set(COOKIE_NAME, '', { httpOnly: true, sameSite: 'lax', secure: secure(req), maxAge: 0, path: '/' });
  return res;
}

export function fileResponse(f: { filename: string; mime: string }, data: Buffer) {
  // Only images and PDFs open in the browser; anything else downloads
  const inline = /^image\/|^application\/pdf$/.test(f.mime);
  return new NextResponse(new Uint8Array(data), {
    headers: {
      'Content-Type': f.mime,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.filename)}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
    },
  });
}
