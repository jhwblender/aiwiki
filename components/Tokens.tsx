'use client';

import { useEffect, useState } from 'react';

type Token = { id: number; user: string; display: string; label: string; scopes: string[]; created: string; lastUsed: string | null };

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'never');

// Tokens let programs such as a voice assistant or an MCP client read the wiki as one account.
// Admins make and revoke them; a new token is shown once and never again.
export default function Tokens() {
  const [me, setMe] = useState<string>('');
  const [tokens, setTokens] = useState<Token[] | null>(null);
  const [users, setUsers] = useState<{ name: string; display: string; role: string }[]>([]);
  const [user, setUser] = useState('');
  const [label, setLabel] = useState('');
  const [personal, setPersonal] = useState(false);
  const [suggest, setSuggest] = useState(false);
  const [made, setMade] = useState<{ token: string; label: string } | null>(null);
  const [error, setError] = useState('');

  function load() {
    fetch('/api/tokens', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setTokens(Array.isArray(d) ? d : null))
      .catch(() => setTokens(null));
  }
  useEffect(() => {
    load();
    fetch('/api/users', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : []))
      .then((d) => Array.isArray(d) && setUsers(d))
      .catch(() => {});
    fetch('/api/me', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d?.name && (setMe(d.name), setUser((u) => u || d.name)))
      .catch(() => {});
  }, []);

  async function create() {
    setError('');
    const r = await fetch('/api/tokens', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user, label, personal: personal && user === me, suggest }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return setError(d.error || 'That did not work.');
    setMade({ token: d.token, label: d.info.label });
    setLabel('');
    setPersonal(false);
    setSuggest(false);
    load();
  }

  async function setOption(t: Token, option: 'suggest' | 'personal', on: boolean) {
    setError('');
    const r = await fetch('/api/tokens', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: t.id, [option]: on }) });
    if (!r.ok) setError((await r.json().catch(() => ({}))).error || 'That did not work.');
    load();
  }

  async function revoke(t: Token) {
    if (!window.confirm(`Revoke "${t.label}"? Programs using it stop working right away.`)) return;
    const r = await fetch(`/api/tokens?id=${t.id}`, { method: 'DELETE' });
    if (!r.ok) setError((await r.json().catch(() => ({}))).error || 'That did not work.');
    load();
  }

  if (!tokens) return null;
  const role = users.find((u) => u.name === user)?.role;

  return (
    <section className="card">
      <h2>Program access</h2>
      <p className="muted small-text">
        A token lets a program, such as a voice assistant or Claude Code, read the wiki and ask its assistant as one account. It sees only what that
        account can read and never changes anything itself, whatever the account&apos;s role. With Can suggest changes it can also propose edits, which wait on
        the page for someone to approve, like the assistant&apos;s. For a program, a separate viewer account works best.
      </p>
      {made && (
        <div className="token-made">
          <p className="small-text">
            Copy the token for &quot;{made.label}&quot; now. It is not shown again; if it gets lost, revoke it and make a new one.
          </p>
          <code className="token-value">{made.token}</code>
          <div className="editor-bar">
            <button className="btn small" onClick={() => navigator.clipboard?.writeText(made.token)}>Copy</button>
            <button className="btn small" onClick={() => setMade(null)}>Done</button>
          </div>
        </div>
      )}
      {tokens.length > 0 && (
        <table className="people-table token-table">
          <tbody>
            {tokens.map((t) => (
              <tr key={t.id}>
                <td className="people-name">{t.label}</td>
                <td className="muted small-text">as {t.display}</td>
                <td className="small-text token-options">
                  <label>
                    <input type="checkbox" checked={t.scopes.includes('suggest')} onChange={(e) => setOption(t, 'suggest', e.target.checked)} /> Can suggest changes
                  </label>
                  {(t.user === me || t.scopes.includes('personal')) && (
                    <label>
                      <input
                        type="checkbox"
                        checked={t.scopes.includes('personal')}
                        disabled={t.user !== me && !t.scopes.includes('personal')}
                        onChange={(e) => setOption(t, 'personal', e.target.checked)}
                      />{' '}
                      Can read {t.user === me ? 'my' : 'their'} personal documents
                    </label>
                  )}
                </td>
                <td className="muted small-text">last used {when(t.lastUsed)}</td>
                <td>
                  <button className="btn small" onClick={() => revoke(t)}>Revoke</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="editor-bar add-person">
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Name, such as Voice assistant" maxLength={60} className="people-name-input" />
        <select value={user} onChange={(e) => setUser(e.target.value)} aria-label="Account">
          {users.map((u) => (
            <option key={u.name} value={u.name}>
              {u.display} ({u.role})
            </option>
          ))}
        </select>
        <label className="small-text">
          <input type="checkbox" checked={suggest} onChange={(e) => setSuggest(e.target.checked)} /> Can suggest changes
        </label>
        {user === me && (
          <label className="small-text">
            <input type="checkbox" checked={personal} onChange={(e) => setPersonal(e.target.checked)} /> Can read my personal documents
          </label>
        )}
        <button className="btn primary" disabled={!label.trim() || !user} onClick={create}>
          Make token
        </button>
      </div>
      {role && role !== 'viewer' && <p className="muted small-text">This account is an {role}; the token still only reads{suggest ? ' and suggests' : ''}.</p>}
      {error && <span className="login-error">{error}</span>}
    </section>
  );
}
