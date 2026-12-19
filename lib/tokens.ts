import { createHash, randomBytes } from 'node:crypto';
import { db } from '@/lib/db';
import { getUser, shownName, type Role, type SessionUser } from '@/lib/auth';

// Tokens let programs (a voice assistant, Claude Code, any MCP client) use the wiki as one person.
// A token is a long random value, shown once when it is made and stored only as a hash, so the
// database never holds anything that works as a token. It reaches what its account can read and
// no more: tokens only read, whatever the account's role, and personal documents stay out of reach
// unless the account's owner made the token for themselves with that allowed. A token given
// "suggest" may also propose changes the way the wiki's chat does: they wait for review on the page
// like any other suggestion, and nothing it does is published by itself.

export type TokenScope = 'personal' | 'suggest';

export type TokenInfo = { id: number; user: string; display: string; label: string; scopes: TokenScope[]; created: string; lastUsed: string | null };

type Row = { id: number; user_name: string; label: string; scopes: string; created_at: string; last_used_at: string | null; revoked_at: string | null };

const PREFIX = 'aiwiki_';
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
const scopesOf = (s: string): TokenScope[] => s.split(',').filter((x): x is TokenScope => x === 'personal' || x === 'suggest');

export function createToken(input: { user: string; label: string; personal?: boolean; suggest?: boolean; by: string }): { token: string; info: TokenInfo } {
  const owner = getUser(input.user);
  if (!owner) throw new Error(`No account named ${input.user}.`);
  const label = input.label.trim().slice(0, 60);
  if (!label) throw new Error('Give the token a name, such as "Voice assistant", so you can tell it apart later.');
  // Personal documents are private to their owner, so only the owner can open them to a program
  if (input.personal && input.by !== owner.name) throw new Error('Only the account owner can let a token reach their personal documents.');
  const token = PREFIX + randomBytes(32).toString('base64url');
  const now = new Date().toISOString();
  const scopes = [input.personal && 'personal', input.suggest && 'suggest'].filter(Boolean).join(',');
  const id = Number(
    db().prepare('INSERT INTO api_tokens (user_name, label, hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)').run(owner.name, label, hashOf(token), scopes, now).lastInsertRowid,
  );
  return { token, info: { id, user: owner.name, display: shownName(owner), label, scopes: scopesOf(scopes), created: now, lastUsed: null } };
}

export function listTokens(): TokenInfo[] {
  return (
    db()
      .prepare(
        `SELECT t.*, u.display_name FROM api_tokens t JOIN users u ON u.name = t.user_name
         WHERE t.revoked_at IS NULL ORDER BY t.created_at DESC`,
      )
      .all() as (Row & { display_name: string | null })[]
  ).map((r) => ({
    id: r.id,
    user: r.user_name,
    display: shownName({ name: r.user_name, display_name: r.display_name }),
    label: r.label,
    scopes: scopesOf(r.scopes),
    created: r.created_at,
    lastUsed: r.last_used_at,
  }));
}

// Switch a token's options without replacing it; the program keeps using the same token
export function setTokenOptions(id: number, input: { personal?: boolean; suggest?: boolean; by: string }): TokenInfo {
  const row = db().prepare('SELECT * FROM api_tokens WHERE id = ? AND revoked_at IS NULL').get(id) as Row | undefined;
  if (!row) throw new Error('That token is not in use.');
  const scopes = new Set(scopesOf(row.scopes));
  if (input.personal !== undefined) {
    if (input.personal && input.by !== row.user_name) throw new Error('Only the account owner can let a token reach their personal documents.');
    if (input.personal) scopes.add('personal');
    else scopes.delete('personal');
  }
  if (input.suggest !== undefined) {
    if (input.suggest) scopes.add('suggest');
    else scopes.delete('suggest');
  }
  db().prepare('UPDATE api_tokens SET scopes = ? WHERE id = ?').run([...scopes].sort().join(','), id);
  const info = listTokens().find((t) => t.id === id);
  if (!info) throw new Error('That token is not in use.');
  return info;
}

export function revokeToken(id: number): void {
  if (db().prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(new Date().toISOString(), id).changes === 0) {
    throw new Error('That token is not in use.');
  }
}

export type TokenUser = SessionUser & { token: { id: number; label: string; scopes: TokenScope[] } };

const lastNoted = new Map<number, number>();

// The account behind a bearer token, or null for anything that is not a live token
export function tokenUser(token: string): TokenUser | null {
  if (!token.startsWith(PREFIX)) return null;
  const row = db()
    .prepare(
      `SELECT t.id, t.label, t.scopes, u.name, u.role, u.display_name FROM api_tokens t JOIN users u ON u.name = t.user_name
       WHERE t.hash = ? AND t.revoked_at IS NULL`,
    )
    .get(hashOf(token)) as { id: number; label: string; scopes: string; name: string; role: Role; display_name: string | null } | undefined;
  if (!row) return null;
  // When it was last used, written at most once a minute
  if (Date.now() - (lastNoted.get(row.id) ?? 0) > 60_000) {
    lastNoted.set(row.id, Date.now());
    db().prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
  }
  return { name: row.name, role: row.role, displayName: shownName(row), token: { id: row.id, label: row.label, scopes: scopesOf(row.scopes) } };
}

// ---------- limits ----------
// A wrong token cannot be pinned on an account, so wrong tokens are counted per address: twenty in
// a row hold that address for 15 minutes. A working token is limited to a steady pace, so a stuck
// program cannot keep the wiki busy.

const HOLD_MS = 15 * 60 * 1000;
const WRONG_PER_ADDRESS = 20;
export const CALLS_PER_MINUTE = 120;
const g = globalThis as unknown as { __tokenMisses?: Map<string, { count: number; last: number }>; __tokenCalls?: Map<number, number[]> };
const misses = (g.__tokenMisses ??= new Map<string, { count: number; last: number }>());
const calls = (g.__tokenCalls ??= new Map<number, number[]>());

export function addressHeld(address: string): boolean {
  const m = misses.get(address);
  if (!m) return false;
  if (Date.now() - m.last > HOLD_MS) {
    misses.delete(address);
    return false;
  }
  return m.count >= WRONG_PER_ADDRESS;
}

export function wrongToken(address: string): void {
  const m = misses.get(address);
  const fresh = !m || Date.now() - m.last > HOLD_MS;
  misses.set(address, { count: fresh ? 1 : m.count + 1, last: Date.now() });
}

// Seconds to wait when this token is over its pace, or 0 when the call may go ahead
export function overPace(id: number): number {
  const now = Date.now();
  const recent = (calls.get(id) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= CALLS_PER_MINUTE) {
    calls.set(id, recent);
    return Math.max(1, Math.ceil((60_000 - (now - recent[0])) / 1000));
  }
  recent.push(now);
  calls.set(id, recent);
  return 0;
}
