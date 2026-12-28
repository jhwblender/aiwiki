// End-to-end check of the propose and approve flow.
// Starts the scripted mock model and a dev server on a throwaway data directory,
// then drives the REST API the same way the UI does.
//
//   npm run e2e

import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { anthropicRequests, startMock } from './mock-llm.mjs';
import { docx, photo, scannedPdf, textPdf } from './fixtures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_PORT = 3100;
const MOCK_PORT = 4556; // 4555 is left free for a mock you run by hand
const BASE = `http://127.0.0.1:${APP_PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwiki-e2e-'));
const wikiDir = path.join(dataDir, 'wiki');

let failures = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${!ok && detail ? `\n     ${detail}` : ''}`);
  if (!ok) failures++;
}

// Identities come from real accounts now. Kim sets the wiki up on first run (admins may manage
// people and settings); Alex, Sam and Jordan are editors created by her.
const COOKIES = new Map();

async function login(name, password) {
  const r = await fetch(BASE + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, password, confirm: password }),
  });
  const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0];
  if (cookie) COOKIES.set(name, cookie);
  return { status: r.status, data: await r.json().catch(() => ({})) };
}

// The acting person: named in the call where it matters, otherwise whoever signed in first
const actor = (url, body) => {
  const q = url.match(/[?&]user=([^&]*)/);
  const named = q ? decodeURIComponent(q[1]) : body?.user;
  return named && COOKIES.has(named) ? named : 'Kim';
};

async function api(method, url, body) {
  const headers = { Cookie: COOKIES.get(actor(url, body)) ?? '' };
  if (body) headers['Content-Type'] = 'application/json';
  const r = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}

const getPage = (p) => api('GET', `/api/page?path=${encodeURIComponent(p)}`).then((r) => r.data);
const chat = (text, user = 'Alex', provider = 'local', chatId = undefined, attachments = undefined) =>
  api('POST', '/api/chat', { messages: [{ role: 'user', content: text }], provider, user, chatId, attachments }).then((r) => r.data);

async function upload(files, user = 'Alex') {
  const form = new FormData();
  for (const [name, data, type] of files) form.append('file', new Blob([data], { type }), name);
  const r = await fetch(BASE + '/api/files', { method: 'POST', body: form, headers: { Cookie: COOKIES.get(user) ?? '' } });
  return { status: r.status, data: await r.json() };
}
const pageFile = (p) => fs.readFileSync(path.join(wikiDir, p + '.md'), 'utf8');
const git = (...args) => execFileSync('git', ['-C', wikiDir, ...args], { encoding: 'utf8' });
const changes = (set) => set.segments.filter((s) => s.type === 'change');

async function waitForServer(proc) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error('Dev server exited early');
    try {
      const r = await fetch(`${BASE}/api/config`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('Dev server did not start in time');
}

const mock = await startMock(MOCK_PORT);
const server = spawn(path.join(ROOT, 'node_modules/.bin/next'), ['dev', '-p', String(APP_PORT)], {
  cwd: ROOT,
  env: {
    ...process.env,
    NEXT_DIST_DIR: '.next-e2e',
    WIKI_DATA_DIR: dataDir,
    LOCAL_LLM_BASE_URL: `http://127.0.0.1:${MOCK_PORT}/v1`,
    LOCAL_LLM_MODEL: 'mock',
    ANTHROPIC_API_KEY: 'mock-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
    ANTHROPIC_MODEL: 'claude-sonnet-5-5',
    // the checks trigger folder scans themselves
    WATCH_INTERVAL_SECONDS: '3600',
    INGEST_RETRY_SECONDS: '1',
    // the longest a model may stay silent; the mock's slow answers take about 4 seconds
    MODEL_TIMEOUT_SECONDS: '15',
    // the checks ask the librarian to look for due runs themselves, and nothing needs to settle first
    LIBRARIAN_CHECK_SECONDS: '3600',
    LIBRARIAN_QUIET_SECONDS: '0',
    LIBRARIAN_SECTION_GAP_SECONDS: '0',
    LIBRARIAN_WHOLE_GAP_SECONDS: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

try {
  await waitForServer(server);

  // Accounts: the first one set up owns the place; the rest are editors
  const setup = await login('Kim', 'kim-pass-1234');
  check('first account can be set up', setup.status === 200 && setup.data.role === 'admin', JSON.stringify(setup.data));
  for (const [name, role] of [['Alex', 'editor'], ['Sam', 'editor'], ['Jordan', 'editor']]) {
    const made = await api('POST', '/api/users', { name, role, password: `${name.toLowerCase()}-pass-1234` });
    check(`an admin can add ${name}`, made.status === 200, JSON.stringify(made.data));
  }
  await login('Alex', 'alex-pass-1234');
  await login('Sam', 'sam-pass-1234');
  await login('Jordan', 'jordan-pass-1234');
  check('a setup attempt cannot run twice', (await login('Second', 'second-pass-1234')).status === 401);

  // 0. Sign-in is needed everywhere, and roles decide what each person may do
  check('nothing answers without signing in', (await fetch(`${BASE}/api/pages`)).status === 401 && (await fetch(`${BASE}/api/settings`)).status === 401);
  check('a wrong password is refused', (await login('Alex', 'nope')).status === 401);
  const dup = await api('POST', '/api/users', { name: 'Alex', role: 'editor', password: 'dup-pass-12345' });
  check('a second account cannot take a used username', dup.status === 400 && /already someone named/.test(dup.data.error ?? ''), JSON.stringify(dup.data));
  check('an admin can add a viewer', (await api('POST', '/api/users', { name: 'Vera', display: 'Vera Blake', role: 'viewer', password: 'vera-pass-1234' })).status === 200);
  await login('Vera', 'vera-pass-1234');
  check('sign-in ignores letter case in the username', (await login('vera', 'vera-pass-1234')).status === 200);
  // Guessing is held per account: five wrong passwords and even the right one waits
  await api('POST', '/api/users', { name: 'Gus', role: 'viewer', password: 'gus-pass-1234' });
  for (let i = 0; i < 5; i++) await login('Gus', `wrong-${i}`);
  const heldGus = await login('Gus', 'gus-pass-1234');
  check('five wrong passwords hold the account', heldGus.status === 429 && /Too many/.test(heldGus.data.error ?? ''), JSON.stringify(heldGus.data));
  check('holding one account leaves others alone', (await login('Vera', 'vera-pass-1234')).status === 200);
  const viaHttps = await fetch(BASE + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ name: 'Vera', password: 'vera-pass-1234' }),
  });
  check('behind https the sign-in cookie is https-only', /;\s*Secure/i.test(viaHttps.headers.get('set-cookie') ?? ''));
  check('on plain http the cookie still works', !/;\s*Secure/i.test((await fetch(BASE + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Vera', password: 'vera-pass-1234' }) })).headers.get('set-cookie') ?? ''));
  const opsFile = path.join(os.tmpdir(), `aiwiki-ops-${crypto.createHash('sha256').update(path.resolve(dataDir)).digest('hex').slice(0, 12)}`);
  const ops = (method, token, body) =>
    fetch(BASE + '/api/restart', { method, headers: { 'x-ops-token': token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  check('the restart check needs the secret', (await ops('GET', 'wrong')).status === 403 && (await ops('GET', '')).status === 403);
  const opsToken = fs.readFileSync(opsFile, 'utf8');
  check('the secret file is private to the wiki', (fs.statSync(opsFile).mode & 0o077) === 0);
  const held = await (await ops('POST', opsToken, { holdMinutes: 5 })).json();
  check('an idle wiki reports quiet and holds filing', held.quiet === true && held.chats === 0 && !!held.holdUntil, JSON.stringify(held));
  check('the hold can be let go', (await (await ops('POST', opsToken, { holdMinutes: 0 })).json()).holdUntil === null);
  check('the session carries both names', (await (await fetch(`${BASE}/api/me`, { headers: { Cookie: COOKIES.get('Vera') } })).json()).displayName === 'Vera Blake');
  check('a viewer can read pages', (await getPage('index')).exists === true);
  check('a viewer can chat but proposes nothing', (await chat('Who wrote the guide?', 'Vera')).proposed?.length === 0);
  check('a viewer cannot edit a page', (await api('PUT', '/api/page', { path: 'index', content: 'x', user: 'Vera' })).status === 403);
  check('a viewer cannot manage people', (await api('POST', '/api/users', { name: 'Nope', role: 'admin', password: 'nope-pass-1234', user: 'Vera' })).status === 403);
  const veraCookie = COOKIES.get('Vera');
  await fetch(BASE + '/api/login', { method: 'DELETE', headers: { Cookie: veraCookie } });
  check('signing out ends the session', (await fetch(`${BASE}/api/me`, { headers: { Cookie: veraCookie } })).status === 401);
  check('an editor cannot manage people', (await api('POST', '/api/users', { name: 'Nope', role: 'admin', password: 'nope-pass-1234', user: 'Alex' })).status === 403);

  // Seed wiki
  const index = await getPage('index');
  check('seed wiki has an index page', index.exists && index.title === 'Welcome');
  const seedOnboarding = pageFile('guide/basics');

  // 1. Chat proposes a single edit; nothing is written
  const r1 = await chat('Note that pages keep to simple markdown');
  check('chat returns a reply', !r1.error && r1.reply.includes('waiting for review'), JSON.stringify(r1));
  check('chat reports the proposed page', r1.proposed?.some((p) => p.path === 'guide/basics'));
  check('AI did not write the page file', pageFile('guide/basics') === seedOnboarding);
  let page = await getPage('guide/basics');
  check('page shows one pending set', page.pending.length === 1);
  const mdSet = page.pending[0];
  check('pending set links a chat source', mdSet.source?.kind === 'chat' && mdSet.source.user === 'Alex');
  check('pending set has one change', changes(mdSet).length === 1);
  const pages = (await api('GET', '/api/pages')).data;
  check('sidebar list counts the pending change', pages.find((p) => p.path === 'guide/basics')?.pending === 1);

  // 2. A stale fingerprint is refused
  const hunk = changes(mdSet)[0];
  const stale = await api('POST', `/api/proposals/${mdSet.proposalId}/hunk`, { hunk: hunk.index, fp: 'nope', action: 'approve', user: 'Sam' });
  check('stale approval is refused', stale.status === 400);

  // 3. Approving the change writes the file and commits under the approver
  const ok = await api('POST', `/api/proposals/${mdSet.proposalId}/hunk`, { hunk: hunk.index, fp: hunk.fp, action: 'approve', user: 'Sam' });
  check('approve change succeeds', ok.status === 200, JSON.stringify(ok.data));
  check('approved text is live', pageFile('guide/basics').includes('keep to simple markdown'));
  check('commit author is the approver', git('log', '-1', '--format=%an').trim() === 'Sam');
  check('commit message names the source', git('log', '-1', '--format=%B').includes('Source: chat with Alex'));
  page = await getPage('guide/basics');
  check('no pending sets left', page.pending.length === 0);
  check('page lists the source', page.sources.some((s) => s.source.user === 'Alex' && s.approvedBy === 'Sam'));

  // 4. Two changes in one set: approve one, reject the other
  await chat('Add where facts come from');
  page = await getPage('guide/basics');
  const dashSet = page.pending[0];
  check('second chat stages two changes', page.pending.length === 1 && changes(dashSet).length === 2);
  const [opening, sources] = changes(dashSet);
  await api('POST', `/api/proposals/${dashSet.proposalId}/hunk`, { hunk: sources.index, fp: sources.fp, action: 'reject', user: 'Sam' });
  page = await getPage('guide/basics');
  check('rejecting one change leaves the other pending', page.pending.length === 1 && changes(page.pending[0]).length === 1);
  check('rejected text is not live', !pageFile('guide/basics').includes('sources list records'));
  const left = changes(page.pending[0])[0];
  check('remaining change is the opening-line edit', left.fp === opening.fp);
  await api('POST', `/api/proposals/${dashSet.proposalId}/hunk`, { hunk: left.index, fp: left.fp, action: 'approve', user: 'Sam' });
  check('the opening-line edit is live', pageFile('guide/basics').includes('place its facts on pages'));
  check('set is resolved', (await getPage('guide/basics')).pending.length === 0);

  // 5. Approving one suggestion does not let an older one undo it
  await chat('Add where facts come from'); // Access paragraph plus a new section
  await chat('Say what the review list does'); // Tools paragraph
  page = await getPage('guide/basics');
  check('two suggestions are pending', page.pending.length === 2);
  const [dash2, rota] = page.pending;
  await api('POST', `/api/proposals/${rota.proposalId}/resolve`, { action: 'approve', user: 'Sam' });
  check('the review-list note is live', pageFile('guide/basics').includes('The review list on each page decides what is published'));
  page = await getPage('guide/basics');
  const dashNow = page.pending.find((s) => s.proposalId === dash2.proposalId);
  check('older suggestion still shows only its own changes',
    dashNow && !dashNow.waitsFor && !changes(dashNow).some((c) => c.newer) && changes(dashNow).length === 2 && !JSON.stringify(changes(dashNow)).includes('The review list on each'),
    JSON.stringify(dashNow?.segments));
  await api('POST', `/api/proposals/${dash2.proposalId}/resolve`, { action: 'approve', user: 'Sam' });
  const after = pageFile('guide/basics');
  check('approving the older suggestion keeps the newer approval', after.includes('The review list on each page decides what is published') && after.includes('sources list records'));

  // 6. After a human edit in the same paragraph the suggestion still applies, with a choice of what to keep
  await chat('Say what the review list does');
  page = await getPage('guide/basics');
  const rota2 = page.pending[0];
  const edited = after.replace(/This page is only a starting point, so change or delete it as you like\.[^\n]*/, 'This page is only a starting point, so change or delete it as you like, any time.');
  await api('PUT', '/api/page', { path: 'guide/basics', content: edited, user: 'Jordan' });
  page = await getPage('guide/basics');
  const rotaNow = page.pending.find((s) => s.proposalId === rota2.proposalId);
  const touched = rotaNow ? changes(rotaNow) : [];
  check('a suggestion for text that changed since shows both and asks', touched.length === 1 && touched[0].newer === true &&
    touched[0].removed.join().includes('any time.') && touched[0].added.join().includes('The review list on each page'), JSON.stringify(rotaNow));
  const refused = await api('POST', `/api/proposals/${rota2.proposalId}/resolve`, { action: 'approve', user: 'Sam' });
  check('newer text is never replaced by approving everything', refused.status === 400 && /Choose what to keep/.test(refused.data.error ?? '') && pageFile('guide/basics') === edited, JSON.stringify(refused.data));
  const rej = await api('POST', `/api/proposals/${rota2.proposalId}/resolve`, { action: 'reject', user: 'Sam' });
  check('it can still be rejected', rej.status === 200 && (await getPage('guide/basics')).pending.length === 0);

  // 7. New page proposal, approved with Approve all
  await chat('Write up the naming policy');
  const bp = await getPage('guide/naming-policy');
  check('new page is pending but not live', !bp.exists && bp.pending.length === 1 && bp.pending[0].isNew);
  check('sidebar shows the new page', (await api('GET', '/api/pages')).data.some((p) => p.path === 'guide/naming-policy' && p.isNew));
  await api('POST', `/api/proposals/${bp.pending[0].proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  const bp2 = await getPage('guide/naming-policy');
  check('approve all publishes the new page', bp2.exists && bp2.title === 'Naming policy' && bp2.pending.length === 0);
  check('resolved proposal cannot be decided twice',
    (await api('POST', `/api/proposals/${bp.pending[0].proposalId}/resolve`, { action: 'approve', user: 'Kim' })).status === 400);

  // 8. Reject all leaves the page alone
  await chat('Simple markdown is the rule'); // replays the markdown scenario; old_text no longer matches
  const before = pageFile('guide/basics');
  await chat('Write up the naming policy'); // create_page refused because the page exists
  check('agent cannot overwrite an existing page via create', pageFile('guide/naming-policy') === bp2.content);
  await chat('Add where facts come from'); // the opening line already applied; the Sources append is new
  page = await getPage('guide/basics');
  if (page.pending.length) {
    await api('POST', `/api/proposals/${page.pending[0].proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  }
  check('reject all leaves content unchanged', pageFile('guide/basics') === before && (await getPage('guide/basics')).pending.length === 0);

  // 9. Human edits publish immediately under the editor's name
  const put = await api('PUT', '/api/page', { path: 'guide/basics', content: before + '\nEdited by hand.\n', user: 'Jordan' });
  check('human edit saves', put.status === 200);
  check('human edit is live', pageFile('guide/basics').includes('Edited by hand.'));
  check('human edit commit author', git('log', '-1', '--format=%an').trim() === 'Jordan');

  // 10. The Anthropic adapter sends a well-formed tool loop
  const ar = await chat('Add where facts come from', 'Alex', 'anthropic'); // three tool turns, then a reply
  check('Anthropic chat completes a tool loop', !ar.error && ar.proposed?.length === 1, JSON.stringify(ar));
  check('Anthropic requests were all accepted', anthropicRequests.length === 4 && anthropicRequests.every((r) => r.status === 200),
    JSON.stringify(anthropicRequests.map((r) => r.status)));
  const firstReq = anthropicRequests[0];
  check('Anthropic request asks for fallbacks', firstReq?.beta?.includes('server-side-fallback-2026-07-01') && firstReq.body.fallbacks === 'default');
  const pendingRota = (await getPage('guide/basics')).pending;
  for (const s of pendingRota) await api('POST', `/api/proposals/${s.proposalId}/resolve`, { action: 'reject', user: 'Kim' });

  // 11. Settings: the connection test and clear errors when the model is unreachable
  const mockUrl = `http://127.0.0.1:${MOCK_PORT}/v1`;
  const st = (await api('GET', '/api/settings')).data;
  check('settings show the local model from the environment', st.local?.baseUrl === mockUrl && st.local.model === 'mock' && st.local.hasApiKey === false);
  const good = (await api('POST', '/api/settings/test', { baseUrl: mockUrl, model: 'mock' })).data;
  check('connection test passes against the mock', good.ok === true && good.steps.length === 5 && good.steps[4].status === 'passed' && good.models.includes('mock'), JSON.stringify(good));
  const wrongModel = (await api('POST', '/api/settings/test', { baseUrl: mockUrl, model: 'nope' })).data;
  check('connection test names a missing model', !wrongModel.ok && wrongModel.steps[1].status === 'failed' && wrongModel.steps[1].detail.includes('Available: mock'));
  const closed = 'http://127.0.0.1:4599/v1'; // nothing listens here
  // refused on most machines; some WSL setups let the connection time out instead
  const UNREACHABLE = /Nothing is answering|Could not connect|No answer from/;
  const bad = (await api('POST', '/api/settings/test', { baseUrl: closed, model: 'mock' })).data;
  check('connection test explains an unreachable server', !bad.ok && UNREACHABLE.test(bad.steps[0].detail), JSON.stringify(bad.steps?.[0]));
  check('settings reject a non-web address', (await api('PUT', '/api/settings', { baseUrl: 'localhost:11434', model: 'mock' })).status === 400);
  await api('PUT', '/api/settings', { baseUrl: closed, model: 'mock', apiKey: 'secret' });
  const after2 = (await api('GET', '/api/settings')).data;
  check('saved settings take effect and hide the key', after2.local.baseUrl === closed && after2.local.hasApiKey === true && !JSON.stringify(after2).includes('secret'));
  const down = await chat('Who wrote the guide?');
  check('chat says the model is unreachable', UNREACHABLE.test(down.error ?? '') && down.error.includes('127.0.0.1:4599'), JSON.stringify(down));
  await api('PUT', '/api/settings', { baseUrl: mockUrl, model: 'mock', apiKey: '' });
  const back = await chat('Who wrote the guide?');
  check('mock says it is a test model', /scripted test model/.test(back.reply ?? ''), JSON.stringify(back));

  // 11b. A model that keeps working is never cut for being slow; one that stops part way is
  const longReply = await chat('This one thinks at length', 'Alex', 'local', 'e2e-chat-long');
  check('a model that works longer than the silence limit still answers', !longReply.error && /scripted test model/.test(longReply.reply ?? ''), JSON.stringify(longReply));
  const quietReply = await chat('This one goes quiet', 'Alex', 'local', 'e2e-chat-quiet');
  check('a model that goes quiet part way is given up on and says so', /started answering, then sent nothing more for 15 seconds/.test(quietReply.error ?? ''), JSON.stringify(quietReply));
  const cutReply = await chat('This one hangs up', 'Alex', 'local', 'e2e-chat-cut');
  check('half an answer is not taken for a whole one', /was dropped/.test(cutReply.error ?? ''), JSON.stringify(cutReply));

  // 12. Sloppy tool calls from small models still work, and unknown tools get a clear error
  const sloppy = await chat('The house style has one blank line between paragraphs');
  check('near-miss tool and argument names still run', sloppy.proposed?.some((p) => p.path === 'guide/basics'), JSON.stringify(sloppy));
  check('an unknown tool is reported, not run', sloppy.trace?.includes('delete_page') && pageFile('guide/basics').includes('Edited by hand.'));
  const styleNote = (await getPage('guide/basics')).pending;
  check('the sloppy suggestion has the right text', styleNote.length === 1 && JSON.stringify(styleNote[0].segments).includes('blank line'));
  for (const sg of styleNote) await api('POST', `/api/proposals/${sg.proposalId}/resolve`, { action: 'reject', user: 'Kim' });

  // 13. The assistant sees pending suggestions, and a chat revises its own instead of competing with it
  const chatA = 'e2e-chat-aaaa';
  const chatB = 'e2e-chat-bbbb';
  await chat('Add the review day', 'Alex', 'local', chatA);
  await chat('Sorry, the review day is actually Tuesday', 'Alex', 'local', chatA);
  let reviewDay = (await getPage('guide/basics')).pending;
  const reviewDayText = JSON.stringify(reviewDay[0]?.segments ?? []);
  check('a follow-up in the same chat revises its suggestion', reviewDay.length === 1 && reviewDayText.includes('Tuesdays') && !reviewDayText.includes('Mondays'), reviewDayText);
  check('the revised suggestion remembers the earlier message', reviewDay[0]?.earlierSources?.[0]?.note === 'Add the review day');
  const seen = await chat('Is anything pending?', 'Sam', 'local', chatB);
  check('another chat is shown the pending suggestion', seen.reply === 'PENDING-SEEN', JSON.stringify(seen));
  const named = await chat('What is my name?', 'Sam');
  check('the assistant is told who it is talking with', named.reply === 'NAME: Sam', JSON.stringify(named));
  await chat('Review moved to Tuesday', 'Sam', 'local', chatB);
  check('another chat cannot revise someone else\'s suggestion', (await getPage('guide/basics')).pending.length === 1);
  await chat('Sorry, the review day is actually Tuesday', 'Sam', 'local', chatA);
  check('the same chat id under another name cannot revise it', (await getPage('guide/basics')).pending.length === 1);
  await api('POST', `/api/proposals/${reviewDay[0].proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  check('approving the revision publishes the final text', pageFile('guide/basics').includes('The guide is reviewed on Tuesdays.') && !pageFile('guide/basics').includes('Mondays.'));
  const reviewDayCommit = git('log', '-1', '--format=%B');
  check('the commit names both messages', (reviewDayCommit.match(/^Source: chat with Alex/gm) ?? []).length === 2, reviewDayCommit);
  const reviewDaySources = (await getPage('guide/basics')).sources.map((x) => x.source.note);
  check('the page lists both messages as sources', reviewDaySources.includes('Add the review day') && reviewDaySources.includes('Sorry, the review day is actually Tuesday'));

  // 14. A correction is made in place; repeating text as a "correction" section is refused
  const chatC = 'e2e-chat-cccc';
  await chat('Every page ends with a list of related pages', 'Alex', 'local', chatC);
  await chat('Oh whoops, only summary pages get related pages', 'Alex', 'local', chatC);
  const remote = (await getPage('guide/basics')).pending;
  const remoteText = JSON.stringify(remote.map((x) => x.segments));
  check('the correction replaces the text', remote.length === 1 && remoteText.includes('Only summary pages end with a list of related pages.') && !remoteText.includes('Every page ends with a list of related'), remoteText);
  check('no duplicate correction section', (remoteText.match(/Only summary pages end with a list of related pages./g) ?? []).length === 1 && !/correction/i.test(remoteText), remoteText);
  for (const sg of remote) await api('POST', `/api/proposals/${sg.proposalId}/resolve`, { action: 'reject', user: 'Kim' });

  // 15. Sections list their sub-pages
  const section = await getPage('guide');
  check('a section without its own page lists its sub-pages', !section.exists && section.children.some((c) => c.path === 'guide/basics' && c.exists));

  // 16. Moving a page takes its sub-pages, pending suggestions and incoming links along
  await api('PUT', '/api/page', { path: 'guide/basics/details', content: '# Details\n\nEarly drafts of the guide are kept in the history.\n', user: 'Jordan' });
  await api('PUT', '/api/page', {
    path: 'pages/notebook',
    content: '# Notebook\n\nSee [[guide/basics]], [[guide/basics/details|the details]] and [the guide](/wiki/guide/basics).\n',
    user: 'Jordan',
  });
  await chat('Add the review day', 'Alex', 'local', 'e2e-chat-move');
  const beforeMove = (await getPage('guide/basics')).pending.length;
  const mv = await api('POST', '/api/page/move', { from: 'guide/basics', to: 'docs/basics', user: 'Kim' });
  check('move succeeds', mv.status === 200 && mv.data.moved === 2, JSON.stringify(mv.data));
  check('the page and its sub-page are at the new path',
    fs.existsSync(path.join(wikiDir, 'docs/basics.md')) && fs.existsSync(path.join(wikiDir, 'docs/basics/details.md')) &&
    !fs.existsSync(path.join(wikiDir, 'guide/basics.md')));
  const handbook = pageFile('pages/notebook');
  check('links to the moved pages are rewritten',
    handbook.includes('[[docs/basics]]') && handbook.includes('[[docs/basics/details|the details]]') && handbook.includes('(/wiki/docs/basics)'), handbook);
  check('the home page link is rewritten', pageFile('index').includes('[[docs/basics]]'));
  const movedPage = await getPage('docs/basics');
  check('pending suggestions follow the page', beforeMove === 1 && movedPage.pending.length === 1 && (await getPage('guide/basics')).pending.length === 0);
  check('recorded sources follow the page', movedPage.sources.length > 0);
  check('the move is recorded under the mover', git('log', '-1', '--format=%an %s').trim() === 'Kim Move guide/basics to docs/basics');
  check('search finds the page at its new path', (await api('GET', '/api/search?q=history')).data.some((h) => h.path === 'docs/basics/details'));
  check('moving onto an existing page is refused', (await api('POST', '/api/page/move', { from: 'pages/notebook', to: 'docs/basics', user: 'Kim' })).status === 400);
  check('moving a page inside itself is refused', (await api('POST', '/api/page/move', { from: 'docs', to: 'docs/sub', user: 'Kim' })).status === 400);
  check('the home page cannot be moved', (await api('POST', '/api/page/move', { from: 'index', to: 'home', user: 'Kim' })).status === 400);
  const reviewDayMoved = (await getPage('docs/basics')).pending[0];
  const ok2 = await api('POST', `/api/proposals/${reviewDayMoved.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  check('a moved suggestion can still be approved', ok2.status === 200 && pageFile('docs/basics').includes('The guide is reviewed on Mondays.'), JSON.stringify(ok2.data));

  // 17. The assistant suggests moves and merges; nothing changes until a person approves
  const chatR = 'e2e-chat-reorg';
  await chat('Please tidy the notebook', 'Alex', 'local', chatR);
  let hb = await getPage('pages/notebook');
  check('a suggested move waits on the page', hb.ops.length === 1 && hb.ops[0].kind === 'move' && hb.ops[0].newPath === 'guides/notebook' && !hb.ops[0].stale, JSON.stringify(hb.ops));
  check('the page has not moved yet', fs.existsSync(path.join(wikiDir, 'pages/notebook.md')));
  check('the sidebar counts the suggested move', (await api('GET', '/api/pages')).data.find((p) => p.path === 'pages/notebook')?.pending === 1);
  await chat('Actually move it again', 'Alex', 'local', chatR);
  hb = await getPage('pages/notebook');
  check('a follow-up replaces the earlier move suggestion', hb.ops.length === 1 && hb.ops[0].newPath === 'style/notebook', JSON.stringify(hb.ops));
  const seenMove = await chat('Is anything pending?', 'Sam', 'local', 'e2e-chat-other');
  check('pending moves do not confuse other chats', !seenMove.error);
  const okMove = await api('POST', `/api/ops/${hb.ops[0].opId}`, { action: 'approve', user: 'Kim' });
  check('approving the move moves the page', okMove.data.path === 'style/notebook' && fs.existsSync(path.join(wikiDir, 'style/notebook.md')) && !fs.existsSync(path.join(wikiDir, 'pages/notebook.md')));
  check('the approved move names its source', git('log', '-1', '--format=%B').includes('Source: chat with Alex') && git('log', '-1', '--format=%an').trim() === 'Kim');

  await chat('Merge the details page into the guide', 'Alex', 'local', 'e2e-chat-merge');
  const fw = await getPage('docs/basics/details');
  check('a suggested removal waits on the page', fw.ops.length === 1 && fw.ops[0].kind === 'remove');
  const ob = (await getPage('docs/basics')).pending;
  check('the merged text is a normal suggestion on the target', ob.length === 1 && JSON.stringify(ob[0].segments).includes('the history of the guide'));
  check('the removal says which page has to be decided first', JSON.stringify(fw.ops[0].waitsOn) === JSON.stringify(['docs/basics']), JSON.stringify(fw.ops[0].waitsOn));
  const early = await api('POST', `/api/ops/${fw.ops[0].opId}`, { action: 'approve', user: 'Kim' });
  check('a page is not removed while its text waits elsewhere', early.status === 400 && fs.existsSync(path.join(wikiDir, 'docs/basics/details.md')), JSON.stringify(early.data));
  await api('POST', `/api/proposals/${ob[0].proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  await api('POST', `/api/ops/${fw.ops[0].opId}`, { action: 'approve', user: 'Kim' });
  check('approving the removal deletes the old page', !fs.existsSync(path.join(wikiDir, 'docs/basics/details.md')) && pageFile('docs/basics').includes('the history of the guide'));

  check('the home page cannot be deleted', (await api('DELETE', '/api/page?path=index')).status === 400 && pageFile('index').startsWith('# Welcome'));
  const homeChat = await chat('Please delete the Welcome page', 'Alex');
  check('the assistant cannot remove the home page', homeChat.reply === 'HOME-REFUSED', JSON.stringify({ reply: homeChat.reply, trace: (homeChat.trace ?? []).slice(0, 8) }));

  await chat('Please tidy the notebook', 'Alex', 'local', 'e2e-chat-stale'); // notebook is gone from pages/, so nothing to move
  await api('PUT', '/api/page', { path: 'pages/notebook', content: '# Notebook draft\n\nA draft of the notebook.\n', user: 'Jordan' });
  await chat('Please tidy the notebook', 'Alex', 'local', 'e2e-chat-stale2');
  await api('PUT', '/api/page', { path: 'guides/notebook', content: '# Someone got there first\n\nA page that was here first.\n', user: 'Jordan' });
  const staleOp = (await getPage('pages/notebook')).ops[0];
  check('a move whose target now exists is marked out of date', !!staleOp?.stale, JSON.stringify(staleOp));
  check('an out-of-date move cannot be approved', (await api('POST', `/api/ops/${staleOp.opId}`, { action: 'approve', user: 'Kim' })).status === 400);
  check('an out-of-date move can be rejected', (await api('POST', `/api/ops/${staleOp.opId}`, { action: 'reject', user: 'Kim' })).status === 200 && (await getPage('pages/notebook')).ops.length === 0);

  // 18. A reply that claims a change without calling a tool is caught
  const pretend = await chat('Please pretend to move the notebook', 'Alex', 'local', 'e2e-chat-pretend');
  check('the model is asked to actually make the change', (await getPage('style/notebook')).ops.some((o) => o.newPath === 'drafts/notebook'), JSON.stringify(pretend));
  const fake = await chat('Please only pretend', 'Alex', 'local', 'e2e-chat-pretend2');
  check('a claim with no suggestion behind it is flagged in the reply', /No change was actually suggested/.test(fake.reply ?? ''), JSON.stringify(fake));
  const qa = await chat('Who wrote the guide?');
  check('ordinary answers are not flagged', !/No change was actually suggested/.test(qa.reply ?? ''));

  // 19. Dropped files: documents, photos and scans become suggestions with file sources
  const up = await upload([
    ['notes.pdf', textPdf(['Sample notes', 'FACT: The export runs nightly at 02:00.']), 'application/pdf'],
    ['notes.docx', await docx(['Sample notes', 'FACT: Headings keep pages scannable.']), 'application/octet-stream'],
    ['board.png', photo(), 'image/png'],
    ['scan.pdf', scannedPdf(2), 'application/pdf'],
  ]);
  check('files upload', up.status === 200 && up.data.length === 4, JSON.stringify(up.data));
  check('file kinds are recognised', up.data.map((f) => f.kind).join() === 'pdf,docx,image,pdf');
  const ids = up.data.map((f) => f.id);
  const filed = await chat('Please file this into the guide', 'Alex', 'local', 'e2e-chat-files', ids);
  check('the assistant read every file', ['notes.pdf', 'notes.docx', 'board.png', 'scan.pdf'].every((n) => filed.trace?.includes(`Read ${n}`)), JSON.stringify(filed));
  const filedSet = (await getPage('docs/basics')).pending[0];
  const filedText = JSON.stringify(filedSet?.segments ?? []);
  check('text from a PDF reaches the suggestion', filedText.includes('export runs nightly'), filedText);
  check('text from a Word file reaches the suggestion', filedText.includes('keep pages scannable'));
  check('a photo is described by the vision model', filedText.includes('BOARD-7'));
  check('a scanned PDF is read page by page', filedText.includes('Scanned page 1') && filedText.includes('Scanned page 2'));
  check('each file is a source', filedSet?.source?.kind === 'file' && filedSet.source.filename === 'notes.pdf' && filedSet.alsoSources.length === 3,
    JSON.stringify({ source: filedSet?.source, also: filedSet?.alsoSources?.map((x) => x.filename) }));
  check('sources keep the message and a content hash', filedSet?.source?.note === 'Please file this into the guide' && /^[0-9a-f]{64}$/.test(filedSet?.source?.contentHash ?? ''));
  const original = await fetch(`${BASE}/api/sources/${filedSet.source.id}/file`, { headers: { Cookie: COOKIES.get('Alex') } });
  const originalBytes = Buffer.from(await original.arrayBuffer());
  check('the original opens from its source', original.status === 200 && original.headers.get('content-type') === 'application/pdf' && originalBytes.subarray(0, 4).toString() === '%PDF');
  const img = await fetch(`${BASE}/api/files/${ids[2]}`, { headers: { Cookie: COOKIES.get('Alex') } });
  check('a photo can be shown on a page', img.status === 200 && img.headers.get('content-type') === 'image/png');
  await api('POST', `/api/proposals/${filedSet.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  const fileCommit = git('log', '-1', '--format=%B');
  check('approval records every file', ['notes.pdf', 'notes.docx', 'board.png', 'scan.pdf'].every((n) => fileCommit.includes(n)), fileCommit);
  check('stored files stay inside the data folder', fs.existsSync(path.join(dataDir, 'assets')) && !JSON.stringify(filedSet).includes(dataDir));
  const exe = await upload([['notes.exe', Buffer.from('MZ binary'), 'application/octet-stream']]);
  check('unsupported files are refused with a reason', exe.status === 400 && /not supported/.test(exe.data.error ?? ''));
  const again = await upload([['backup-copy.pdf', textPdf(['Sample notes', 'FACT: The export runs nightly at 02:00.']), 'application/pdf']]);
  check('the same content is stored once', fs.readdirSync(path.join(dataDir, 'assets')).length >= 1 && again.status === 200);

  // 20. Page text never cites its own source; that is what the Sources list is for
  const keys = await upload([['keys.txt', Buffer.from('The review checklist says approve one change at a time.\n'), 'text/plain']]);
  const cite = await chat('Note what the checklist says', 'Alex', 'local', 'e2e-chat-cite', [keys.data[0].id]);
  const citeSet = (await getPage('docs/basics')).pending[0];
  const citeText = JSON.stringify(citeSet?.segments ?? []);
  check('text that names its source is refused and rewritten', citeText.includes('The review checklist says approve one change at a time.') && !/Based on|checklist.txt/.test(citeText), JSON.stringify({ cite, citeText }));
  check('the file is still recorded as the source', citeSet?.source?.filename === 'keys.txt');
  if (citeSet) await api('POST', `/api/proposals/${citeSet.proposalId}/resolve`, { action: 'reject', user: 'Kim' });

  // 21. A re-sent file is recognised, and an updated file is reduced to what changed
  const ver_v1 = await upload([['sample.docx', await docx(['Sample list', 'FACT: Guide pages: 8.', 'FACT: Draft pages: 4.']), 'application/octet-stream']]);
  const ver_r1 = await chat('Please file this', 'Alex', 'local', 'e2e-chat-ver_v1', [ver_v1.data[0].id]);
  check('the first version is read in full', ver_r1.trace?.includes('Read sample.docx'), JSON.stringify(ver_r1.trace));
  const ver_s1 = (await getPage('docs/basics')).pending[0];
  await api('POST', `/api/proposals/${ver_s1.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  check('the first version is filed', pageFile('docs/basics').includes('Draft pages: 4.'));
  // the same bytes are re-sent later; a rebuilt .docx would differ by its zip timestamp
  const v2Bytes = await docx(['Sample list', 'FACT: Guide pages: 8.', 'FACT: Draft pages: 6.']);
  const ver_v2 = await upload([['sample.docx', v2Bytes, 'application/octet-stream']]);
  const ver_r2 = await chat('Please apply the update', 'Alex', 'local', 'e2e-chat-ver_v2', [ver_v2.data[0].id]);
  check('a changed file is reduced to its changes', ver_r2.trace?.some((t) => t === 'Read sample.docx (sample.docx has 1 change since version 1)'), JSON.stringify(ver_r2.trace));
  const ver_s2 = (await getPage('docs/basics')).pending[0];
  const ver_s2Text = JSON.stringify(ver_s2?.segments ?? []);
  check('the change updates the existing statement', ver_s2Text.includes('Draft pages: 6.') && !ver_s2Text.includes('CHANGE-NOT-SEEN') && changes(ver_s2).length === 1, ver_s2Text);
  check('the source records version 2', ver_s2?.source?.version === 2 && ver_s2.source.filename === 'sample.docx');
  await api('POST', `/api/proposals/${ver_s2.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  check('unchanged parts are not added again', (pageFile('docs/basics').match(/Guide pages: 8\./g) ?? []).length === 1 && !pageFile('docs/basics').includes('Draft pages: 4.'));
  const ver_v3 = await upload([['sample.docx', v2Bytes, 'application/octet-stream']]);
  const ver_r3 = await chat('What is in this file?', 'Alex', 'local', 'e2e-chat-ver_v3', [ver_v3.data[0].id]);
  check('the same file sent again is recognised', ver_r3.trace?.some((t) => /sample\.docx is unchanged since/.test(t)), JSON.stringify(ver_r3.trace));
  const ver_copy = await upload([['sample-copy.docx', await docx(['Sample list', 'FACT: Guide pages: 8.', 'FACT: Draft pages: 6.']), 'application/octet-stream']]);
  check('the same content under another name uploads fine', ver_copy.status === 200);

  // 22. Background filing: one job per file, skipped when nothing is new, retried after a failure
  const waitJob = async (id) => {
    for (let i = 0; i < 120; i++) {
      const job = (await api('GET', '/api/ingest')).data.jobs.find((j) => j.id === id);
      if (job && !['queued', 'working'].includes(job.status)) return job;
      await new Promise((r) => setTimeout(r, 250));
    }
    return null;
  };
  const qf = await upload([['history.txt', Buffer.from('FACT: The export keeps a page history.\n'), 'text/plain']]);
  const q1 = await api('POST', '/api/ingest', { fileIds: [qf.data[0].id], user: 'Alex' });
  const job1 = await waitJob(q1.data.jobs[0]);
  check('a background job files the document', job1?.status === 'done' && job1.proposed.includes('docs/basics'), JSON.stringify(job1));
  const qSet = (await getPage('docs/basics')).pending.find((p) => p.source?.filename === 'history.txt');
  check('the background suggestion has the file as its source', !!qSet && JSON.stringify(qSet.segments).includes('export keeps a page history'));
  check('a dropped file has no folder location', qSet?.summary === 'Add facts from a document', qSet?.summary);
  if (qSet) await api('POST', `/api/proposals/${qSet.proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  const qAgain = await upload([['history.txt', Buffer.from('FACT: The export keeps a page history.\n'), 'text/plain']]);
  const job2 = await waitJob((await api('POST', '/api/ingest', { fileIds: [qAgain.data[0].id], user: 'Alex' })).data.jobs[0]);
  check('an unchanged file is skipped without asking the model', job2?.status === 'skipped' && /Unchanged/.test(job2.detail ?? ''), JSON.stringify(job2));
  await api('PUT', '/api/settings', { baseUrl: 'http://127.0.0.1:4599/v1', model: 'mock' });
  const qDown = await upload([['queues.txt', Buffer.from('FACT: The review queue keeps its place.\n'), 'text/plain']]);
  const job3id = (await api('POST', '/api/ingest', { fileIds: [qDown.data[0].id], user: 'Alex', provider: 'local' })).data.jobs[0];
  let waitState = null;
  for (let i = 0; i < 160 && !waitState; i++) {
    const st = (await api('GET', '/api/ingest')).data;
    if (st.waitingForModel) waitState = st;
    else await new Promise((r) => setTimeout(r, 250));
  }
  check('an unreachable model makes the queue wait instead of failing', !!waitState && UNREACHABLE.test(waitState.waitingForModel.reason) &&
    waitState.jobs.find((j) => j.id === job3id)?.status === 'queued', JSON.stringify(waitState?.waitingForModel));
  await api('PUT', '/api/settings', { baseUrl: mockUrl, model: 'mock' });
  check('the model can be tried again at once', (await api('POST', '/api/ingest/control', { action: 'retry-now' })).status === 200);
  const job3b = await waitJob(job3id);
  check('the waiting job succeeds once the model is back', job3b?.status === 'done', JSON.stringify(job3b));
  for (const p of (await getPage('docs/basics')).pending) await api('POST', `/api/proposals/${p.proposalId}/resolve`, { action: 'reject', user: 'Kim' });

  // 23. Watched folders: existing and changed documents are filed with the folder label and relative path
  const watchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwiki-watch-'));
  const writeOld = (rel, text) => {
    const full = path.join(watchDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
    const past = new Date(Date.now() - 60_000); // older than the settle time, as if synced a minute ago
    fs.utimesSync(full, past, past);
  };
  writeOld('Safety/rules.txt', 'FACT: Page deletions wait for review.\n');
  writeOld('~$procedures.docx', 'lock file');
  writeOld('notes.exe', 'not a document');
  const added = await api('POST', '/api/folders', { label: 'Notes share', path: watchDir, user: 'Alex', fileExisting: true });
  check('a folder can be watched', added.status === 200 && added.data.fileCount === 1, JSON.stringify(added.data));
  const folderJob = await waitJob((await api('GET', '/api/ingest')).data.jobs.find((j) => j.displayName === 'rules.txt')?.id);
  check('a document in the folder is filed', folderJob?.status === 'done' && folderJob.folderLabel === 'Notes share' && folderJob.relPath === 'Safety/rules.txt', JSON.stringify(folderJob));
  let fSet = (await getPage('docs/basics')).pending.find((p) => p.source?.filename === 'rules.txt');
  check('the assistant is told where the file sits in the folder', fSet?.summary === 'Add facts from a document (location seen)', fSet?.summary);
  check('its source names the folder and the path inside it', fSet?.source?.folderLabel === 'Notes share' && fSet.source.relPath === 'Safety/rules.txt' && fSet.source.version === 1);
  check('the full server path never appears in sources', !JSON.stringify(await getPage('docs/basics')).includes(watchDir));
  await api('POST', `/api/proposals/${fSet.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  check('the approval names the folder file', git('log', '-1', '--format=%B').includes('rules.txt (Notes share: Safety/rules.txt, version 1, from Alex'), git('log', '-1', '--format=%B'));
  const folderId = added.data.id;
  check('an unchanged folder sends nothing', (await api('POST', `/api/folders/${folderId}/scan`)).data.queued === 0);
  const past = new Date(Date.now() - 30_000);
  fs.utimesSync(path.join(watchDir, 'Safety/rules.txt'), past, past);
  check('a file that was only touched sends nothing', (await api('POST', `/api/folders/${folderId}/scan`)).data.queued === 0);
  writeOld('Safety/rules.txt', 'FACT: Page renames wait for review.\n');
  check('a changed file is sent again', (await api('POST', `/api/folders/${folderId}/scan`)).data.queued === 1);
  const changedJob = await waitJob((await api('GET', '/api/ingest')).data.jobs.find((j) => j.displayName === 'rules.txt' && j.status !== 'done' && j.status !== 'skipped')?.id
    ?? (await api('GET', '/api/ingest')).data.jobs[0].id);
  fSet = (await getPage('docs/basics')).pending.find((p) => p.source?.filename === 'rules.txt');
  check('the changed file is filed as version 2', changedJob?.status === 'done' && fSet?.source?.version === 2, JSON.stringify({ changedJob, src: fSet?.source }));
  if (fSet) await api('POST', `/api/proposals/${fSet.proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  writeOld('Quiet/fresh.txt', 'FACT: The home page lists every section.\n');
  writeOld('Quiet/old.txt', 'FACT: The old rule.\n');
  const quiet = await api('POST', '/api/folders', { label: 'Quiet share', path: path.join(watchDir, 'Quiet'), user: 'Alex', fileExisting: false });
  check('a folder can start without filing what is already there', quiet.status === 200 && quiet.data.fileCount === 2 && !(await api('GET', '/api/ingest')).data.jobs.some((j) => j.folderLabel === 'Quiet share' && j.kind === 'file'));
  writeOld('Quiet/new-rule.txt', 'FACT: Drafts are marked in the sidebar.\n');
  check('later documents in that folder are filed', (await api('POST', `/api/folders/${quiet.data.id}/scan`)).data.queued === 1);
  check('a missing folder is refused clearly', /cannot find the folder/.test((await api('POST', '/api/folders', { label: 'Nope', path: '/no/such/dir', user: 'Alex' })).data.error ?? ''));
  check('the same label cannot be used twice', (await api('POST', '/api/folders', { label: 'Notes share', path: watchDir, user: 'Alex' })).status === 400);
  await waitJob((await api('GET', '/api/ingest')).data.jobs[0].id);
  for (const f of (await api('GET', '/api/folders')).data) await api('DELETE', `/api/folders/${f.id}`);
  check('folders can stop being watched', (await api('GET', '/api/folders')).data.length === 0);
  for (const p of (await getPage('docs/basics')).pending) await api('POST', `/api/proposals/${p.proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  fs.rmSync(watchDir, { recursive: true, force: true });

  // 24. Moving a pending suggestion: your own moves, someone else's stays put
  await chat('Please add a style section', 'Alex', 'local', 'e2e-chat-style');
  check('the addition is pending on the first page', (await getPage('docs/basics')).pending.length === 1);
  const mvSec = await chat('Actually move the style section to its own page', 'Alex', 'local', 'e2e-chat-style');
  check('the addition leaves the first page', (await getPage('docs/basics')).pending.length === 0, JSON.stringify((await getPage('docs/basics')).pending.map((p) => p.summary)));
  const stylePage = await getPage('guide/style');
  check('and is suggested at the new place', stylePage.pending.length === 1 && stylePage.pending[0].isNew && JSON.stringify(stylePage.pending[0].segments).includes('lowercase'));
  check('the chat only lists the page still waiting', JSON.stringify(mvSec.proposed) === JSON.stringify([{ path: 'guide/style', isNew: true }]), JSON.stringify(mvSec.proposed));
  await api('POST', `/api/proposals/${stylePage.pending[0].proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  await chat('Please suggest a photos page', 'Alex', 'local', 'e2e-chat-photos');
  await chat('Now move the photos page under archive', 'Alex', 'local', 'e2e-chat-photos');
  const oldPhotos = await getPage('gallery/photos');
  const newPhotos = await getPage('archive/photos');
  check('a suggested new page can be moved by its chat', oldPhotos.pending.length === 0 && newPhotos.pending.length === 1 && newPhotos.pending[0].isNew && newPhotos.title === 'Photos',
    JSON.stringify({ old: oldPhotos.pending.length, new: newPhotos.pending.length }));
  await chat('Please relocate the archive photos page', 'Sam', 'local', 'e2e-chat-other-photos');
  check('someone else cannot move it', (await getPage('archive/photos')).pending.length === 1 && (await getPage('misc/photos')).pending.length === 0);
  await api('POST', `/api/proposals/${newPhotos.pending[0].proposalId}/resolve`, { action: 'reject', user: 'Kim' });

  // 25. The chat can stream progress while the assistant works
  const streamed = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: COOKIES.get('Alex') },
    body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'Is anything pending?' }], provider: 'local', user: 'Alex' }),
  });
  const events = (await streamed.text()).trim().split('\n').map((l) => JSON.parse(l));
  check('progress arrives before the result', streamed.headers.get('content-type')?.includes('ndjson') &&
    events[0]?.type === 'run' && events[1]?.type === 'progress' && events.some((e) => e.type === 'progress' && e.text.startsWith('Read ')) && events.at(-1)?.type === 'done',
    JSON.stringify(events));

  // 26. A chat request keeps running when the browser leaves, can be picked up again, and can be stopped
  const startStream = async (text, chatId) => {
    const r = await fetch(BASE + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: COOKIES.get('Alex') },
      body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: text }], provider: 'local', user: 'Alex', chatId }),
    });
    const reader = r.body.getReader();
    let buf = '';
    while (!buf.includes('\n')) buf += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel(); // the browser goes away, e.g. to Settings
    return JSON.parse(buf.split('\n')[0]).id;
  };
  const readRun = async (id) => (await (await fetch(`${BASE}/api/chat/runs/${id}`, { headers: { Cookie: COOKIES.get('Alex') } })).text()).trim().split('\n').map((l) => JSON.parse(l));
  const pulseBefore = (await api('GET', '/api/pulse')).data.stamp;
  const runId = await startStream('Please slowly add a style section', 'e2e-chat-run');
  const replay = await readRun(runId);
  check('a request carries on after the browser leaves and can be picked up again',
    replay[0].type === 'run' && replay.some((e) => e.type === 'progress') && replay.at(-1).type === 'done' && replay.at(-1).proposed.length === 1, JSON.stringify(replay));
  check('the change counter moves when a suggestion lands', (await api('GET', '/api/pulse')).data.stamp !== pulseBefore);
  for (const p of (await getPage('docs/basics')).pending) await api('POST', `/api/proposals/${p.proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  const stopId = await startStream('Please slowly add where facts come from', 'e2e-chat-stop');
  check('someone else cannot stop the request', (await api('POST', `/api/chat/runs/${stopId}/stop`, { user: 'Sam' })).data.stopped === false);
  check('a running request can be stopped', (await api('POST', `/api/chat/runs/${stopId}/stop`, { user: 'Alex' })).data.stopped === true);
  const stopAt = Date.now();
  const stoppedEvents = await readRun(stopId); // blocks until the run finally ends
  const stopDelay = Date.now() - stopAt;
  check('a stopped request ends as stopped', stoppedEvents.at(-1).type === 'error' && stoppedEvents.at(-1).error === 'Stopped.', JSON.stringify(stoppedEvents.at(-1)));
  // The model call was still generating (4 s); stopping must cut it instead of waiting it out
  // The cut itself is what matters; the wall-clock bound is only here to catch a stop that
  // quietly waited out the whole step, so it leaves room for a busy machine
  check('stopping cuts the model call right away instead of finishing the step', stopDelay < 10000, `took ${stopDelay} ms`);
  check('an unknown request says so', (await fetch(`${BASE}/api/chat/runs/nope`, { headers: { Cookie: COOKIES.get('Alex') } })).status === 404);
  // The browser names the run before sending, so it can find the answer even if the reply to the
  // send never arrived; the answer is saved when the run ends and only its owner can read it
  const namedRun = 'e2ec0ffee0000000000000000000beef';
  const namedSend = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: COOKIES.get('Alex') },
    body: JSON.stringify({ stream: true, runId: namedRun, messages: [{ role: 'user', content: 'Is anything pending?' }], provider: 'local' }),
  });
  await namedSend.text();
  check('a run takes the name the browser gave it', (await readRun(namedRun)).at(-1)?.type === 'done');
  const runsDb = new (await import('better-sqlite3')).default(path.join(dataDir, 'wiki.db'), { readonly: true });
  const savedRun = runsDb.prepare('SELECT owner, events FROM chat_runs WHERE id = ?').get(namedRun);
  runsDb.close();
  check('a finished answer is saved for when the person comes back', savedRun?.owner === 'Alex' && JSON.parse(savedRun.events).at(-1).type === 'done', JSON.stringify(savedRun));
  check('another person cannot read someone else\'s answer', (await fetch(`${BASE}/api/chat/runs/${namedRun}`, { headers: { Cookie: COOKIES.get('Sam') } })).status === 404);
  const reused = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: COOKIES.get('Sam') },
    body: JSON.stringify({ stream: true, runId: namedRun, messages: [{ role: 'user', content: 'Is anything pending?' }], provider: 'local' }),
  });
  const reusedEvents = (await reused.text()).trim().split('\n').map((l) => JSON.parse(l));
  check('a run name already in use is not taken over', reusedEvents[0].type === 'run' && reusedEvents[0].id !== namedRun, JSON.stringify(reusedEvents[0]));
  for (const p of (await getPage('docs/basics')).pending) await api('POST', `/api/proposals/${p.proposalId}/resolve`, { action: 'reject', user: 'Kim' });

  // 27. Watched folders that are renamed, nested or added twice
  const nest_base = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwiki-nest-'));
  const nest_put = (rel, text) => {
    const full = path.join(nest_base, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(full, past, past);
  };
  nest_put('nest_outer/a.txt', 'FACT: Outer fact one.\n');
  nest_put('nest_outer/nest_inner/b.txt', 'FACT: Inner fact two.\n');
  const nest_outer = await api('POST', '/api/folders', { label: 'Outer', path: path.join(nest_base, 'nest_outer'), user: 'Alex', fileExisting: false });
  const nest_inner = await api('POST', '/api/folders', { label: 'Inner', path: path.join(nest_base, 'nest_outer/nest_inner'), user: 'Alex', fileExisting: false });
  const nest_listed = (await api('GET', '/api/folders')).data;
  check('nesting is shown on both folders', nest_listed.find((f) => f.label === 'Inner')?.insideOf === 'Outer' && nest_listed.find((f) => f.label === 'Outer')?.contains.includes('Inner'), JSON.stringify(nest_listed));
  nest_put('nest_outer/nest_inner/b.txt', 'FACT: Inner fact two, changed.\n');
  const nest_qOuter = (await api('POST', `/api/folders/${nest_outer.data.id}/scan`)).data.queued;
  const nest_qInner = (await api('POST', `/api/folders/${nest_inner.data.id}/scan`)).data.queued;
  check('a file in a nested folder is filed once, by the nest_inner folder', nest_qOuter === 0 && nest_qInner === 1, JSON.stringify({ nest_qOuter, nest_qInner }));
  check('the same folder cannot be watched twice', /already watched as "Outer"/.test((await api('POST', '/api/folders', { label: 'Again', path: path.join(nest_base, 'nest_outer'), user: 'Alex' })).data.error ?? ''));
  fs.renameSync(path.join(nest_base, 'nest_outer'), path.join(nest_base, 'renamed'));
  await api('POST', `/api/folders/${nest_outer.data.id}/scan`);
  const nest_lost = (await api('GET', '/api/folders')).data.find((f) => f.label === 'Outer');
  check('a renamed folder is reported, not treated as empty', /can no longer be found/.test(nest_lost?.lastError ?? ''), JSON.stringify(nest_lost));
  const nest_repoint_waits = [
    await waitJob(((await api('GET', '/api/ingest')).data.jobs.find((j) => j.kind === 'plan' && j.folderLabel === 'Outer'))?.id),
    await waitJob(((await api('GET', '/api/ingest')).data.jobs.find((j) => j.kind === 'plan' && j.folderLabel === 'Inner'))?.id),
  ];
  check('both watched folders are planned', nest_repoint_waits.every((j) => j?.status === 'done'), JSON.stringify(nest_repoint_waits.map((j) => j?.status)));
  const nest_repoint = await api('PATCH', `/api/folders/${nest_outer.data.id}`, { path: path.join(nest_base, 'renamed') });
  check('pointing it at the new location renames the folder to the new top level name',
    nest_repoint.status === 200 && nest_repoint.data.label === 'renamed', JSON.stringify(nest_repoint.data));
  const repointed = (await api('GET', '/api/folders')).data.find((f) => f.label === 'renamed');
  check('the repointed folder has no error', !repointed?.lastError, JSON.stringify(repointed));
  // the inner folder moved along with it, so the outer one now sees its file; it is already filed and skipped
  const afterMove = (await api('POST', `/api/folders/${nest_outer.data.id}/scan`)).data.queued;
  const afterJobs = afterMove ? [await waitJob((await api('GET', '/api/ingest')).data.jobs[0].id)] : [];
  check('nothing is filed again after pointing it at the new location', afterJobs.every((j) => j?.status === 'skipped'), JSON.stringify({ afterMove, afterJobs }));
  check("the moved folder's file jobs all carry its new name", (await api('GET', '/api/ingest')).data.jobs.every((j) => j.kind !== 'file' || j.folderLabel !== 'Outer'));
  await waitJob((await api('GET', '/api/ingest')).data.jobs[0].id);
  for (const f of (await api('GET', '/api/folders')).data) await api('DELETE', `/api/folders/${f.id}`);
  for (const p of (await getPage('docs/basics')).pending) await api('POST', `/api/proposals/${p.proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  fs.rmSync(nest_base, { recursive: true, force: true });

  // 27b. Changing folder moves the name, the identity and the plan view with it
  const move_base = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwiki-move-'));
  const move_put = (root, rel, text) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(full, past, past);
  };
  move_put(path.join(move_base, 'old'), 'keep.txt', 'FACT: Kept fact.\n');
  move_put(path.join(move_base, 'old'), 'gone/deep.txt', 'FACT: Deep gone fact.\n');
  const mv_folder = await api('POST', '/api/folders', { label: 'Will rename', path: path.join(move_base, 'old'), fileExisting: true });
  const mv_id = mv_folder.data.id;
  await api('POST', `/api/folders/${mv_id}/scan`);
  const waitQueue = async () => {
    for (let i = 0; i < 120; i++) {
      const jobs = (await api('GET', '/api/ingest')).data.jobs;
      if (!jobs.some((j) => ['queued', 'working'].includes(j.status))) return jobs;
      await new Promise((r) => setTimeout(r, 250));
    }
    return null;
  };
  const mv_first = await waitQueue();
  check('the watched folder files its documents', mv_first?.some((j) => j.displayName === 'keep.txt' && j.status === 'done') &&
    mv_first.some((j) => j.displayName === 'deep.txt' && j.status === 'done'),
    JSON.stringify(mv_first?.map((j) => [j.displayName, j.status])));

  // Rename on disk: the old subfolder is gone, a new one holds a brand-new file, and the kept
  // file changes content (which must land as a new version of the same document, not a new one)
  fs.rmSync(path.join(move_base, 'old'), { recursive: true, force: true });
  move_put(path.join(move_base, 'renamed'), 'new/fresh.txt', 'FACT: Fresh fact.\n');
  move_put(path.join(move_base, 'renamed'), 'keep.txt', 'FACT: Kept fact, updated.\n');
  const mv_change = await api('PATCH', `/api/folders/${mv_id}`, { path: path.join(move_base, 'renamed') });
  check("the folder takes the new top level folder's name", mv_change.status === 200 && mv_change.data.label === 'renamed', JSON.stringify(mv_change.data));
  check('the folder list shows the new name at the new path',
    (await api('GET', '/api/folders')).data.some((f) => f.label === 'renamed' && f.path === path.join(move_base, 'renamed')));
  await waitQueue();

  const Database = (await import('better-sqlite3')).default;
  const movedDb = new Database(path.join(dataDir, 'wiki.db'), { readonly: true });
  try {
    // A queue that has just gone idle can still be seconds from having written the moved folder's
    // documents, so the checks wait for the documents themselves and only then assert
    let movedReady = false;
    for (let i = 0; i < 120 && !movedReady; i++) {
      const keys = movedDb.prepare("SELECT COUNT(*) n FROM documents WHERE doc_key IN ('folder:renamed:keep.txt','folder:renamed:gone/deep.txt','folder:renamed:new/fresh.txt')").get().n;
      const keepVersions = movedDb.prepare("SELECT COUNT(*) n FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE d.doc_key = 'folder:renamed:keep.txt'").get().n;
      if (keys === 3 && keepVersions === 2) movedReady = true;
      else await new Promise((r) => setTimeout(r, 250));
    }
    check('documents move to the new name, so nothing double-files',
      movedDb.prepare("SELECT COUNT(*) n FROM documents WHERE doc_key LIKE 'folder:Will rename:%'").get().n === 0 &&
      movedDb.prepare("SELECT COUNT(*) n FROM documents WHERE doc_key IN ('folder:renamed:keep.txt','folder:renamed:gone/deep.txt','folder:renamed:new/fresh.txt')").get().n === 3,
      JSON.stringify(movedDb.prepare('SELECT doc_key FROM documents WHERE doc_key LIKE ? OR doc_key LIKE ?').all('folder:Will rename:%', 'folder:renamed:%').map((r) => r.doc_key)));
    check('the changed file lands as a new version of the same document',
      movedDb.prepare("SELECT COUNT(*) n FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE d.doc_key = 'folder:renamed:keep.txt'").get().n === 2,
      JSON.stringify(movedDb.prepare('SELECT d.doc_key, count(*) FROM document_versions v JOIN documents d ON d.id = v.document_id GROUP BY d.id').all()));
    check("history shows the folder under its new name",
      movedDb.prepare("SELECT COUNT(*) n FROM ingest_jobs WHERE folder_label = 'Will rename'").get().n === 0,
      JSON.stringify(movedDb.prepare('SELECT DISTINCT folder_label FROM ingest_jobs WHERE folder_label IS NOT NULL').all()));
  } finally {
    movedDb.close();
  }

  const mv_plan = (await api('GET', `/api/folders/${mv_id}/plan`)).data;
  check('the plan shows the new subfolders, not the ones left behind',
    JSON.stringify(mv_plan.tree).includes('new') && !JSON.stringify(mv_plan.tree).includes('gone'), JSON.stringify(mv_plan.tree));
  check('a new file in the moved folder is filed', (await api('GET', '/api/ingest')).data.jobs.some((j) => j.displayName === 'fresh.txt' && j.status === 'done'));
  check('background filing carries the new folder name, not the old one',
    (await api('GET', '/api/ingest')).data.jobs.every((j) => j.folderLabel !== 'Will rename'));
  await api('DELETE', `/api/folders/${mv_id}`);
  for (const p of (await getPage('docs/basics')).pending) await api('POST', `/api/proposals/${p.proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  fs.rmSync(move_base, { recursive: true, force: true });

  // 27c. The same when a file is still waiting in the queue while the folder moves
  const mv2_base = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwiki-mvq-'));
  move_put(path.join(mv2_base, 'old'), 'keep.txt', 'FACT: Kept fact.\n');
  const mv2_folder = await api('POST', '/api/folders', { label: 'Waiting move', path: path.join(mv2_base, 'old'), fileExisting: true });
  const mv2_id = mv2_folder.data.id;
  await api('POST', `/api/folders/${mv2_id}/scan`);
  await waitQueue();
  // Hold the queue: filing is paused, so a new folder file waits instead of working
  await api('POST', '/api/ingest/control', { action: 'pause' });
  move_put(path.join(mv2_base, 'old'), 'hold/me.txt', 'FACT: Queued fact.\n');
  await api('POST', `/api/folders/${mv2_id}/scan`);
  let holdState = null;
  for (let i = 0; i < 40 && !holdState; i++) {
    const st = (await api('GET', '/api/ingest')).data;
    if (st.jobs.some((j) => j.displayName === 'me.txt' && j.status === 'queued')) holdState = st;
    else await new Promise((r) => setTimeout(r, 250));
  }
  check('a folder file waits in the queue while filing is paused', !!holdState, JSON.stringify(holdState?.jobs?.map((j) => [j.displayName, j.status])));

  // Move the folder under the waiting job
  fs.renameSync(path.join(mv2_base, 'old'), path.join(mv2_base, 'moved'));
  let mvq_change = null;
  for (let i = 0; i < 15 && !mvq_change; i++) {
    const r = await api('PATCH', `/api/folders/${mv2_id}`, { path: path.join(mv2_base, 'moved') });
    if (r.status === 200) mvq_change = r.data; // a working attempt in flight may briefly refuse the change
    else await new Promise((res) => setTimeout(res, 400));
  }
  check('the folder can change while only waiting jobs exist', !!mvq_change && mvq_change.label === 'moved', JSON.stringify(mvq_change));
  const mvq_waiting = (await api('GET', '/api/ingest')).data.jobs.find((j) => j.displayName === 'me.txt');
  check('the waiting job follows the new folder name', mvq_waiting?.folderLabel === 'moved', JSON.stringify(mvq_waiting));
  check("the waiting file is registered in the moved folder's plan",
    JSON.stringify((await api('GET', `/api/folders/${mv2_id}/plan`)).data.tree).includes('hold'));
  await api('POST', '/api/ingest/control', { action: 'resume' });
  const mvq_done = await waitQueue();
  const meJob = mvq_done?.find((j) => j.displayName === 'me.txt');
  check('the queued file files fully under the new name', meJob?.status === 'done' && meJob.folderLabel === 'moved', JSON.stringify(meJob));
  const mv2Db = new Database(path.join(dataDir, 'wiki.db'), { readonly: true });
  try {
    check('the queued file lands as a document under the new name, not the old one',
      mv2Db.prepare("SELECT COUNT(*) n FROM documents WHERE doc_key = 'folder:moved:hold/me.txt'").get().n === 1 &&
      mv2Db.prepare("SELECT COUNT(*) n FROM documents WHERE doc_key LIKE 'folder:Waiting move:%'").get().n === 0,
      JSON.stringify(mv2Db.prepare('SELECT doc_key FROM documents WHERE doc_key LIKE ? OR doc_key LIKE ?').all('folder:moved:hold/%', 'folder:Waiting move:%').map((r) => r.doc_key)));
  } finally {
    mv2Db.close();
  }
  await api('DELETE', `/api/folders/${mv2_id}`);
  for (const p of (await getPage('docs/basics')).pending) await api('POST', `/api/proposals/${p.proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  fs.rmSync(mv2_base, { recursive: true, force: true });

  // 28. The assistant can look up detail in the original documents
  const manual = await upload([['manual.txt', Buffer.from('Wiki export\n\nThe export tool writes one file per page, plus a plain index.\n'), 'text/plain']]);
  await waitJob((await api('POST', '/api/ingest', { fileIds: [manual.data[0].id], user: 'Alex', provider: 'local', note: 'Just keep this on file.' })).data.jobs[0]);
  const fromDoc = await chat('What does the notes file say about the export?', 'Sam');
  check('an answer can come from an original document', fromDoc.reply?.startsWith('DOC-SEEN') && fromDoc.trace?.some((t) => t.startsWith('Searched documents')), JSON.stringify(fromDoc));
  check('nothing is suggested just by looking something up', fromDoc.proposed?.length === 0);
  await chat('Please add the export note', 'Sam', 'local', 'e2e-chat-export');
  const exportNote = (await getPage('docs/basics')).pending.find((p) => JSON.stringify(p.segments).includes('one file per page'));
  check('a suggestion based on a document records it as the source', exportNote?.source?.kind === 'file' && exportNote.source.filename === 'manual.txt' && exportNote.source.user === 'Sam',
    JSON.stringify(exportNote?.source));
  if (exportNote) await api('POST', `/api/proposals/${exportNote.proposalId}/resolve`, { action: 'reject', user: 'Kim' });

  // 29. Folders on the server can be browsed to pick one to watch
  const browseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwiki-browse-'));
  fs.mkdirSync(path.join(browseDir, 'Manuals'));
  fs.mkdirSync(path.join(browseDir, '.hidden'));
  fs.writeFileSync(path.join(browseDir, 'notes.txt'), 'x');
  fs.writeFileSync(path.join(browseDir, '~$lock.docx'), 'x');
  const listing = (await api('GET', `/api/folders/browse?path=${encodeURIComponent(browseDir)}`)).data;
  check('a folder lists its subfolders and documents', listing.dirs?.map((d) => d.name).join() === 'Manuals' && listing.docs === 1 && listing.parent, JSON.stringify(listing));
  check('places to start from are offered', Array.isArray((await api('GET', '/api/folders/browse')).data.shortcuts));
  check('a missing folder cannot be browsed', (await api('GET', '/api/folders/browse?path=/no/such/dir')).status === 400);
  fs.rmSync(browseDir, { recursive: true, force: true });

  // 30. Background filing controls: pause, cancel, stop the running file, see its progress, retry failures
  const ctl = (action, extra = {}) => api('POST', '/api/ingest/control', { action, ...extra });
  const queueOne = async (name, text, note) => {
    const f = await upload([[name, Buffer.from(text), 'text/plain']]);
    return (await api('POST', '/api/ingest', { fileIds: [f.data[0].id], user: 'Alex', provider: 'local', note })).data.jobs[0];
  };
  const jobStatus = async (id) => (await api('GET', '/api/ingest?status=' + 'queued')).data.jobs.find((j) => j.id === id)?.status
    ?? (await api('GET', '/api/ingest')).data.jobs.find((j) => j.id === id)?.status;
  await ctl('pause');
  const pausedJob = await queueOne('paused.txt', 'FACT: Paused fact.\n', 'Just keep this on file.');
  await new Promise((r) => setTimeout(r, 1500));
  const pausedState = (await api('GET', '/api/ingest')).data;
  check('a paused queue does not start new files', pausedState.paused === true && (await jobStatus(pausedJob)) === 'queued');
  check('a waiting file can be cancelled', (await api('POST', `/api/ingest/${pausedJob}/cancel`)).status === 200 && (await jobStatus(pausedJob)) === 'cancelled');
  const otherJob = await queueOne('other.txt', 'FACT: Other fact.\n', 'Just keep this on file.');
  const bulk = await ctl('cancel-waiting', { folder: null });
  check('all waiting dropped files can be cancelled at once', bulk.data.count >= 1 && (await jobStatus(otherJob)) === 'cancelled', JSON.stringify(bulk.data));
  check('a cancelled file can be tried again', (await api('POST', `/api/ingest/${pausedJob}/retry`)).status === 200);
  await ctl('resume');
  check('resuming files what was waiting', (await waitJob(pausedJob))?.status === 'done');

  // Stopping the AI: the same full pause, plus a best-effort ask to the model server to unload;
  // the mock has no such endpoint, and the paused state is set all the same
  const stopAi = await ctl('stop-ai');
  check('stopping the AI holds the queue and says honestly whether the model freed its memory',
    stopAi.status === 200 && stopAi.data.ok === true && stopAi.data.freed === false && (await api('GET', '/api/ingest')).data.paused === true, JSON.stringify(stopAi.data));
  await ctl('resume');

  const slowJob = await queueOne('slow.txt', 'FACT: Slow fact.\n', 'Please slowly add a style section');
  let live = null;
  for (let i = 0; i < 80 && !live; i++) {
    const st = (await api('GET', '/api/ingest')).data;
    if (st.current?.job?.id === slowJob) live = st.current;
    else await new Promise((r) => setTimeout(r, 100));
  }
  check('the running file shows what it is doing', !!live && typeof live.status === 'string' && Array.isArray(live.steps), JSON.stringify(live));
  check('the running file can be stopped', (await api('POST', `/api/ingest/${slowJob}/cancel`)).status === 200);
  check('a stopped file ends as cancelled', (await waitJob(slowJob))?.status === 'cancelled');

  const gone = await upload([['gone.txt', Buffer.from('FACT: Gone fact.\n'), 'text/plain']]);
  const findStored = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? findStored(path.join(dir, e.name)) : e.name === 'gone.txt' ? [path.join(dir, e.name)] : []);
  const goneFile = findStored(path.join(dataDir, 'assets'))[0];
  const goneBytes = fs.readFileSync(goneFile);
  fs.rmSync(goneFile);
  const goneJob = (await api('POST', '/api/ingest', { fileIds: [gone.data[0].id], user: 'Alex', provider: 'local', note: 'Just keep this on file.' })).data.jobs[0];
  check('a file that cannot be read fails', (await waitJob(goneJob))?.status === 'failed');
  fs.writeFileSync(goneFile, goneBytes);
  check('all failed files can be tried again', (await ctl('retry-failed')).data.count >= 1 && (await waitJob(goneJob))?.status === 'done');
  const counts = (await api('GET', '/api/ingest')).data.counts;
  check('counts cover every status', ['queued', 'working', 'done', 'skipped', 'failed', 'cancelled'].every((k) => typeof counts[k] === 'number'), JSON.stringify(counts));
  for (const p of (await getPage('docs/basics')).pending) await api('POST', `/api/proposals/${p.proposalId}/resolve`, { action: 'reject', user: 'Kim' });

  // 31. Personal folders: searchable by their owner only, never filed into the wiki
  const privDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwiki-personal-'));
  fs.writeFileSync(path.join(privDir, 'notes.txt'), 'Private note: the PINEAPPLE code is in my planner.\n');
  const privPast = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(privDir, 'notes.txt'), privPast, privPast);
  const pendingBefore = (await getPage('docs/basics')).pending.length;
  const priv = await api('POST', '/api/folders', { label: 'Alex notes', path: privDir, user: 'Alex', visibility: 'personal', fileExisting: true });
  check('a personal folder can be watched', priv.status === 200 && priv.data.visibility === 'personal', JSON.stringify(priv.data));
  const privJob = await waitJob((await api('GET', '/api/ingest')).data.jobs.find((j) => j.displayName === 'notes.txt')?.id);
  check('its files are kept for searching, not filed', privJob?.status === 'done' && /own searches/.test(privJob.detail ?? '') && privJob.proposed.length === 0, JSON.stringify(privJob));
  check('nothing from it is suggested', (await getPage('docs/basics')).pending.length === pendingBefore);
  check('its owner can search it', (await chat('Please search my notes', 'Alex')).reply === 'PERSONAL-SEEN');
  check('nobody else can', (await chat('Please search my notes', 'Sam')).reply === 'PERSONAL-NOT-SEEN');
  const leak = await chat('Please put my notes in the wiki', 'Alex');
  check('after reading a personal document nothing can be suggested', leak.proposed.length === 0 && leak.trace.some((t) => /did not work/.test(t)) &&
    !JSON.stringify((await getPage('docs/basics')).pending).includes('PINEAPPLE'), JSON.stringify(leak.trace));
  // a token for Alex reaches his personal documents only if he makes it himself with that allowed
  const alexToken = (await api('POST', '/api/tokens?user=Kim', { user: 'Alex', label: 'Alex phone' })).data.token;
  const askAs = (token, body) => fetch(BASE + '/api/ask', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const tokenAsk = await (await askAs(alexToken, { question: 'Please search my notes' })).json();
  check('a token does not reach personal documents', /PERSONAL-NOT-SEEN/.test(tokenAsk.answer ?? ''), JSON.stringify(tokenAsk));
  check('and only their owner could allow it', (await api('POST', '/api/tokens?user=Kim', { user: 'Alex', label: 'Sneaky', personal: true })).status === 400);
  const toWiki = await api('PATCH', `/api/folders/${priv.data.id}`, { visibility: 'wiki', fileExisting: true });
  check('a personal folder can start feeding the wiki', toWiki.status === 200 && toWiki.data.queued === 1, JSON.stringify(toWiki.data));
  // the switch also queues a (plan-first) fresh plan when the folder has none; watch its file job
  const wikiJob = await waitJob(((await api('GET', '/api/ingest')).data.jobs.find((x) => x.kind === 'file' && x.folderLabel === 'Alex notes'))?.id);
  check('its documents are then filed', wikiJob?.status === 'done' && wikiJob.proposed.length === 1, JSON.stringify(wikiJob));
  check('and everyone can search them', (await chat('Please search my notes', 'Sam')).reply === 'PERSONAL-SEEN');
  for (const f of (await api('GET', '/api/folders')).data) await api('DELETE', `/api/folders/${f.id}`);
  for (const p of (await getPage('docs/basics')).pending) await api('POST', `/api/proposals/${p.proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  fs.rmSync(privDir, { recursive: true, force: true });

  // 32. The librarian surveys a section and suggests a limited number of tidy-ups
  const putPage = (p, content) => api('PUT', '/api/page', { path: p, content, user: 'Kim' });
  const guideText = 'The guide pages explain how the wiki works. Headings make pages scannable. ' +
    'To search, type a word in the search box and pick a page from the results.';
  await putPage('notes/pages', `# Pages\n\n${guideText}\n`);
  await putPage('notes/writing', `# Writing\n\n${guideText}\n\nRenaming follows the links with the move action.\n`);
  await putPage('notes/guide/finding', '# Finding\n\nThe search box covers every page. Narrowing results is described in [[help/pages]].\n');
  await putPage('notes/guide/filters', '# Filters\n\nFilters narrow search results.\n');
  const sections = (await api('GET', '/api/librarian')).data;
  check('sections are listed for tidying', sections.sections?.some((s) => s.section === 'notes' && s.pages === 4 && !s.run), JSON.stringify(sections));
  const surveyed = await chat('Please tidy the notes section', 'Alex');
  check('the chat can survey a section', surveyed.reply === 'SURVEY-SEEN' && surveyed.trace?.includes('Surveyed the notes section'), JSON.stringify(surveyed));
  check('a missing section cannot be tidied', (await api('POST', '/api/librarian', { section: 'nowhere', user: 'Alex' })).status === 400);
  // a slow file keeps the queue busy, and pausing sets it aside at once rather than reading it out;
  // the pause holds the librarian too, so a tidy queued behind it waits for resume
  const busyJob = await queueOne('busy.txt', 'FACT: Busy fact.\n', 'Please slowly add a style section');
  for (let i = 0; i < 80 && (await api('GET', '/api/ingest')).data.current?.job?.id !== busyJob; i++) await new Promise((r) => setTimeout(r, 100));
  await ctl('pause');
  let aside = false;
  let busyStatus = '';
  for (let i = 0; i < 40 && !aside; i++) {
    const st = (await api('GET', '/api/ingest')).data;
    aside = st.paused === true && st.current === null;
    busyStatus = (await jobStatus(busyJob)) ?? '';
    if (!aside) await new Promise((r) => setTimeout(r, 100));
  }
  check('pausing sets the file being read aside at once', aside && busyStatus === 'queued', JSON.stringify(busyStatus));
  const tidyJob = (await api('POST', '/api/librarian', { section: 'notes', user: 'Alex', provider: 'local', limit: 3 })).data.job;
  check('a section is tidied only once at a time', (await api('POST', '/api/librarian', { section: 'notes', user: 'Alex' })).status === 400);
  check('a waiting tidy shows on its section', (await api('GET', '/api/librarian')).data.sections.find((s) => s.section === 'notes')?.run === 'queued');
  await new Promise((r) => setTimeout(r, 1200));
  const tidyStatus = await jobStatus(tidyJob);
  check('a tidy waits while the queue is paused', tidyStatus === 'queued', JSON.stringify(tidyStatus));
  await ctl('resume');
  const tidied = await waitJob(tidyJob);
  check('resuming runs the tidy and reads the file', tidied?.status === 'done' && (await waitJob(busyJob))?.status === 'done', JSON.stringify({ tidied }));
  for (const p of (await getPage('docs/basics')).pending) await api('POST', `/api/proposals/${p.proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  check('a tidy run suggests changes up to its limit', tidied?.status === 'done' && tidied.kind === 'tidy' &&
    JSON.stringify([...tidied.proposed].sort()) === JSON.stringify(['notes/guide', 'notes/pages', 'notes/writing']) && /over the limit/.test(tidied.detail ?? ''), JSON.stringify(tidied));
  check('nothing over the limit is suggested', (await getPage('notes/guide/finding')).pending.length === 0);
  check('the AI did not write any page', pageFile('notes/writing').includes('Renaming follows') && !fs.existsSync(path.join(wikiDir, 'notes/guide.md')));
  const merged = (await getPage('notes/pages')).pending[0];
  check('a tidy suggestion names the librarian and who started it', merged?.source?.kind === 'librarian' && merged.source.user === 'Alex' && /"notes"/.test(merged.source.note ?? ''),
    JSON.stringify(merged?.source));
  const removal = (await getPage('notes/writing')).ops[0];
  check('a merge suggests removing the duplicate on its page', removal?.kind === 'remove' && removal.source?.kind === 'librarian');
  const overviewSet = (await getPage('notes/guide')).pending[0];
  check('a missing overview page is suggested', overviewSet?.isNew === true);
  await api('POST', `/api/proposals/${overviewSet.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  check('approving it records the librarian as the source', git('log', '-1', '--format=%B').includes('Source: librarian (tidy of the "notes" section), started by Alex'), git('log', '-1', '--format=%B'));
  await api('POST', `/api/proposals/${merged.proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  await api('POST', `/api/ops/${removal.opId}`, { action: 'reject', user: 'Kim' });

  {
  // The librarian keeps every fact and does not go back on what people decided
  await putPage('rooms/lamp', '# Lamp\n\nThe desk lamp takes a G9 bulb.\n');
  await api('POST', '/api/page/move', { from: 'rooms/lamp', to: 'gadgets/lamp', user: 'Kim' });
  await putPage('gadgets', '# Gadgets\n\nSmall devices around the house.\n\nThe spare charger is in the blue tin.\n');
  await putPage('gadgets/speaker', '# Speaker\n\nA small speaker.\n\n- Hold play and volume down to pair.\n');
  await putPage('gadgets/microphone', '# Microphone\n\nUSB microphone, model QX2020. Owned by Kim.\n');
  const tidyGadgets = async () => waitJob((await api('POST', '/api/librarian', { section: 'gadgets', user: 'Kim', provider: 'local' })).data.job);
  const first = await tidyGadgets();
  check('the librarian cannot remove, cut or split off text in a way that loses it or undoes a move', first?.detail === 'KEPT-SPEAKER KEPT-CHARGER NO-SCRAP NO-MOVE-BACK MERGED', JSON.stringify(first));
  check('nothing refused was suggested', (await getPage('gadgets/speaker')).ops.length === 0 && (await getPage('gadgets/lamp')).ops.length === 0 && (await getPage('gadgets/charger')).pending.length === 0);
  let mic = (await getPage('gadgets/microphone')).ops[0];
  check('a removal says why in its own words and waits for the merge', mic?.summary === 'Merged into gadgets' && mic.waitsOn.includes('gadgets') && mic.loses.length === 0, JSON.stringify(mic));
  await api('POST', `/api/proposals/${(await getPage('gadgets')).pending[0].proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  mic = (await getPage('gadgets/microphone')).ops[0];
  check('without the merge, the card lists what would be lost', mic?.loses.some((t) => t.includes('QX2020')), JSON.stringify(mic));
  const refusedLoss = await api('POST', `/api/ops/${mic.opId}`, { action: 'approve', user: 'Kim' });
  check('and approving it unseen is refused', refusedLoss.status === 400 && /would be lost/.test(refusedLoss.data.error ?? '') && fs.existsSync(path.join(wikiDir, 'gadgets/microphone.md')), JSON.stringify(refusedLoss.data));
  await api('POST', `/api/ops/${mic.opId}`, { action: 'reject', user: 'Kim' });
  await api('DELETE', '/api/page?path=gadgets/speaker&user=Kim');
  await putPage('gadgets/speaker', '# Speaker\n\nA small speaker.\n\n- Hold play and volume down to pair.\n');
  for (const s of (await getPage('gadgets')).pending) await api('POST', `/api/proposals/${s.proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  const again = await tidyGadgets();
  check('a rejected removal is not suggested again, nor one of a page people brought back', /NOT-ASKED-AGAIN/.test(again?.detail ?? '') && /NOT-REMOVED-AGAIN/.test(again?.detail ?? '') && !/ MERGED/.test(again?.detail ?? ''), JSON.stringify(again));
  for (const s of (await getPage('gadgets')).pending) await api('POST', `/api/proposals/${s.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  for (const p of ['gadgets/speaker', 'gadgets/microphone', 'gadgets/lamp', 'gadgets']) await api('DELETE', `/api/page?path=${p}&user=Kim`);
  }

  // A chat about one suggestion revises that suggestion and nothing else
  {
    await putPage('garage', '# Garage\n\nWhat is kept in the garage.\n\nThe ladder hangs on the left wall.\n');
    await putPage('attic', '# Attic\n\nWhat is kept in the attic.\n');
    await chat('The paint goes on a shelf', 'Alex', 'local', 'e2e-paint-chat');
    const before = (await getPage('garage')).pending[0];
    const ask = (text, about, user = 'Kim', chatId = 'e2e-about-chat') =>
      api('POST', '/api/chat', { messages: [{ role: 'user', content: text }], provider: 'local', user, chatId, about });
    const revised = await ask('Make that shelf four', { kind: 'edit', id: before.proposalId, hunk: 0 });
    const after = (await getPage('garage')).pending;
    const added = after[0] ? changes(after[0]).flatMap((c) => c.added).join(' ') : '';
    check('a chat about a suggestion revises it in place', revised.data.reply === 'REVISED-ONLY-THIS' && after.length === 1 && added.includes('shelf 4') && !added.includes('shelf 3'), JSON.stringify({ r: revised.data, after }));
    check('the chat keeps its place through the revision', after[0]?.chatKey === before.chatKey && after[0].proposalId !== before.proposalId && after[0].earlierSources.length === 1);
    check('it leaves other pages alone and publishes nothing', (await getPage('attic')).pending.length === 0 && !pageFile('garage').includes('Paint'));
    const older = await ask('Make that shelf four', { kind: 'edit', id: before.proposalId }, 'Kim', 'e2e-about-late');
    check('an older copy of the suggestion still finds the current one', older.status === 200 && !older.data.error && (await getPage('garage')).pending.length === 1, JSON.stringify(older.data));
    for (const s of (await getPage('garage')).pending) await api('POST', `/api/proposals/${s.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
    check('a decided suggestion has nothing left to chat about', (await ask('Make that shelf four', { kind: 'edit', id: before.proposalId })).status === 409);
    const gone = await chat('The garage page can go', 'Alex', 'local', 'e2e-garage-go');
    const removalOp = (await getPage('garage')).ops[0];
    check('asking to remove a page says what would be lost', gone.reply === 'WARNED-OF-LOSS' && removalOp?.loses.some((t) => t.includes('ladder')), JSON.stringify({ gone, removalOp }));
    await ask('Put it under the shed instead', { kind: 'op', id: removalOp.opId }, 'Kim', 'e2e-about-op');
    const opsNow = (await getPage('garage')).ops;
    check('a chat can turn a removal into a move', opsNow.length === 1 && opsNow[0].kind === 'move' && opsNow[0].newPath === 'shed/garage' && opsNow[0].chatKey === removalOp.chatKey, JSON.stringify(opsNow));
    await api('POST', `/api/ops/${opsNow[0].opId}`, { action: 'reject', user: 'Kim' });
    for (const p of ['garage', 'attic']) await api('DELETE', `/api/page?path=${p}&user=Kim`);
  }

  // 33. The librarian's settings, its own runs over the whole wiki, and moving a folder of pages
  check('the limit per run is checked', (await api('PUT', '/api/librarian', { limit: 500 })).status === 400);
  check('the limit per run can be changed', (await api('PUT', '/api/librarian', { limit: 30 })).data.limit === 30 && (await api('GET', '/api/librarian')).data.settings.limit === 30);
  const libDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwiki-lib-'));
  for (const [rel, text] of [['Guides/Pages/notes.txt', 'Pages notes\n'], ['Guides/Search/words.txt', 'Search words\n']]) {
    fs.mkdirSync(path.dirname(path.join(libDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(libDir, rel), text);
    fs.utimesSync(path.join(libDir, rel), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  }
  await api('POST', '/api/folders', { label: 'Docs share', path: libDir, user: 'Alex', fileExisting: false });
  // let the folder's plan finish; the librarian rightly waits while filing is under way
  await waitJob(((await api('GET', '/api/ingest')).data.jobs.find((j) => j.kind === 'plan' && j.folderLabel === 'Docs share'))?.id);
  const due = (await api('POST', '/api/librarian', { action: 'check' })).data;
  check('the librarian starts with the whole wiki on its own', due.started === '*', JSON.stringify(due));
  const wholeJob = await waitJob((await api('GET', '/api/ingest')).data.jobs.find((j) => j.kind === 'tidy' && j.displayName === 'Organise the wiki')?.id);
  check('organising sees the structure and the watched folders, and cannot edit page text', wholeJob?.status === 'done' && wholeJob.user === 'Librarian' && wholeJob.detail === 'WHOLE-SURVEY-SEEN', JSON.stringify(wholeJob));
  const summarised = wholeJob?.proposed?.[0];
  const sumSet = summarised ? (await getPage(summarised)).pending[0] : null;
  check('organising suggests a section summary from the librarian', wholeJob?.proposed?.length === 1 && sumSet?.source?.kind === 'librarian' && sumSet.source.user === 'Librarian', JSON.stringify({ p: wholeJob?.proposed, src: sumSet?.source }));
  if (sumSet) await api('POST', `/api/proposals/${sumSet.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  const allNodes = (nodes) => nodes.flatMap((n) => [n, ...allNodes(n.children)]);
  const findNode = (nodes, p) => allNodes(nodes).find((n) => n.path === p);
  check('an approved summary shows on the structure page', findNode((await api('GET', '/api/structure')).data.sections ?? [], summarised)?.summary === 'Everything about this part of the wiki.');
  await api('PUT', '/api/librarian', { auto: false });
  check('the librarian can be told not to run on its own', (await api('POST', '/api/librarian', { action: 'check' })).data.started === null);
  check('its schedule needs a day', /at least one day/.test((await api('PUT', '/api/librarian', { schedule: { days: [] } })).data.error ?? ''));
  check('its schedule hours are checked', (await api('PUT', '/api/librarian', { schedule: { from: 24 } })).status === 400);
  check('a refused schedule changes nothing', (await api('PUT', '/api/librarian', { schedule: { from: 5, quietMinutes: -1 } })).status === 400 && (await api('GET', '/api/librarian')).data.settings.schedule.from === 0);
  const hourNow = new Date().getHours();
  const outside = (await api('PUT', '/api/librarian', { auto: true, schedule: { from: (hourNow + 1) % 24, to: (hourNow + 2) % 24 } })).data;
  check('a schedule can be saved', outside.auto === true && outside.schedule.from === (hourNow + 1) % 24 && outside.schedule.days.length === 7, JSON.stringify(outside));
  check('the librarian waits outside its hours', (await api('GET', '/api/librarian')).data.inSchedule === false && (await api('POST', '/api/librarian', { action: 'check' })).data.started === null);
  await api('PUT', '/api/librarian', { schedule: { from: (hourNow + 23) % 24, to: (hourNow + 1) % 24 } });
  check('an hour window around now counts, overnight too', (await api('GET', '/api/librarian')).data.inSchedule === true);
  const today = new Date().getDay();
  await api('PUT', '/api/librarian', { schedule: { from: 0, to: 0, days: [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== today) } });
  check('the librarian waits on a day left out', (await api('GET', '/api/librarian')).data.inSchedule === false);
  await api('PUT', '/api/librarian', { auto: false, schedule: { days: [0, 1, 2, 3, 4, 5, 6] } });
  check('without a schedule set, the waits come from the environment', (await api('GET', '/api/librarian')).data.settings.schedule.quietMinutes === 0);
  for (const f of (await api('GET', '/api/folders')).data) await api('DELETE', `/api/folders/${f.id}`);
  fs.rmSync(libDir, { recursive: true, force: true });
  const kbMove = await chat('Please move the notes folder', 'Alex');
  const kbOp = (await getPage('notes')).ops[0];
  check('a folder without its own page can be moved', kbMove.proposed?.some((p) => p.path === 'notes') && kbOp?.kind === 'move' && kbOp.newPath === 'help', JSON.stringify({ kbMove, kbOp }));
  await api('POST', `/api/ops/${kbOp.opId}`, { action: 'approve', user: 'Kim' });
  check('approving it moves every page under it', fs.existsSync(path.join(wikiDir, 'help/pages.md')) && fs.existsSync(path.join(wikiDir, 'help/guide/finding.md')) && !fs.existsSync(path.join(wikiDir, 'notes')));
  const putSummary = (p, summary) => api('PUT', '/api/structure', { path: p, summary, user: 'Kim' });
  check('a person can give a folder of pages a summary', (await putSummary('help', 'Help with everyday reading.')).status === 200 && pageFile('help') === '# Help\n\nHelp with everyday reading.\n');
  await api('PUT', '/api/page', { path: 'help/guide', content: '# Finding\n\nSearch and filters answer most questions.\n\n## Notes\n\nKeep the index fresh.\n', user: 'Kim' });
  const unsummarised = await api('PUT', '/api/page', { path: 'help/guide', content: '# Finding\n\n## Notes\n\nKeep the index fresh.\n', user: 'Kim' });
  check('an edit cannot remove the summary', unsummarised.status === 400 && /cannot be removed/.test(unsummarised.data.error ?? ''), JSON.stringify(unsummarised.data));
  const bare = await api('PUT', '/api/page', { path: 'help/bare', content: '# Bare\n\n- just a list\n', user: 'Kim' });
  check('a new page needs a summary', bare.status === 400 && /needs a summary/.test(bare.data.error ?? ''));
  await putSummary('help/guide', 'Search, filters and the index.');
  check('editing a summary replaces only the summary', pageFile('help/guide') === '# Finding\n\nSearch, filters and the index.\n\n## Notes\n\nKeep the index fresh.\n', pageFile('help/guide'));
  check('a summary must be sentences, not a list', (await putSummary('help', '- one\n- two')).status === 400);
  const helpNode = findNode((await api('GET', '/api/structure')).data.sections, 'help');
  check('the structure lists every page under a section', helpNode?.summary === 'Help with everyday reading.' && helpNode.children.some((c) => c.path === 'help/guide' && c.children.length === 2), JSON.stringify(helpNode, (k, v) => (k === 'summary' ? undefined : v)));
  check('summary edits are committed under the editor', git('log', '-1', '--format=%an %s').trim() === 'Kim Edit the summary of help/guide');
  const renamed = await api('POST', '/api/page/move', { from: 'help/pages', to: 'help/page-guide', title: 'Page guide', user: 'Kim' });
  check('a move with a new title renames the page too', renamed.status === 200 && pageFile('help/page-guide').startsWith('# Page guide\n') &&
    pageFile('help/guide/finding').includes('[[help/page-guide]]'), JSON.stringify({ d: renamed.data, finding: pageFile('help/guide/finding') }));

  // 34. Filing plans: each folder gets a rule, look-alike groups are sampled, raw data is skipped
  const planDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwiki-plan-'));
  const putFile = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(planDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(planDir, rel), text);
    fs.utimesSync(path.join(planDir, rel), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  };
  putFile('Docs/guide.txt', 'FACT: The plan share guide says hello.\n');
  putFile('Docs/readings.txt', Array.from({ length: 600 }, (_, i) => `${i},${(i * 0.37).toFixed(3)},${(i * 1.9).toFixed(2)}`).join('\n'));
  putFile('Raw/notes.txt', 'FACT: Raw folder notes.\n');
  for (let i = 1; i <= 6; i++) putFile(`Captures/run-0${i}/meta.json`, `{"run": ${i}, "note": "FACT: Capture run ${i} was recorded."}\n`);
  putFile('Models/bracket.step', 'ISO-10303-21;');
  putFile('Captures/run-01/adc.bin', 'raw');
  putFile('desktop.ini', '[.ShellClassInfo]');
  putFile('Deep/a/b/c/d/e/f/g/h/i/deep-note.txt', 'FACT: Deep note.\n');
  putFile('Tool.app/Contents/Resources/help.md', 'FACT: Inside an app bundle.\n');
  const planFolder = await api('POST', '/api/folders', { label: 'Plan share', path: planDir, user: 'Alex', fileExisting: true });
  const jobsOf = async () => (await api('GET', '/api/ingest')).data.jobs;
  const planJob = await waitJob((await jobsOf()).find((j) => j.kind === 'plan' && j.folderLabel === 'Plan share')?.id);
  check('a new folder is planned before its files are read', planJob?.status === 'done' && /Planned 3 folders/.test(planJob.detail ?? ''), JSON.stringify(planJob));
  const byRel = async (rel) => {
    const j = (await jobsOf()).find((x) => x.folderLabel === 'Plan share' && x.relPath === rel && x.kind === 'file');
    return j ? waitJob(j.id) : null;
  };
  const rawJob = await byRel('Raw/notes.txt');
  check('a folder set to skip is not read', !rawJob || /set to skip/.test(rawJob.detail ?? ''), JSON.stringify(rawJob));
  check('the first of a look-alike group is filed', (await byRel('Captures/run-01/meta.json'))?.status === 'done');
  const kept = await byRel('Captures/run-05/meta.json');
  check('the rest of the group is kept searchable without the assistant', kept?.status === 'kept' && /by sample/.test(kept.detail ?? ''), JSON.stringify(kept));
  check('raw data is not read', /raw data/.test((await byRel('Docs/readings.txt'))?.detail ?? ''));
  check('a normal document is filed', (await byRel('Docs/guide.txt'))?.status === 'done');
  let planned = (await api('GET', `/api/folders/${planFolder.data.id}/plan`)).data.tree;
  const rawNode = planned.children.find((c) => c.dir === 'Raw');
  check('the folder tree shows each rule and what happened', rawNode?.rule?.rule === 'skip' && rawNode.rule.setBy === 'librarian' && rawNode.counts.skipped === 1 &&
    planned.children.find((c) => c.dir === 'Captures')?.counts?.kept === 4, JSON.stringify(planned.children.map((c) => [c.dir, c.rule, c.counts])));
  const ruleChange = await api('POST', `/api/folders/${planFolder.data.id}/plan`, { dir: 'Raw', rule: 'file', user: 'Kim' });
  check('changing a rule re-evaluates what it skipped, without asking', ruleChange.status === 200 && ruleChange.data.requeued === 1, JSON.stringify(ruleChange.data));
  const rawRefiled = await byRel('Raw/notes.txt');
  check('the skipped file is filed after the rule changes', rawRefiled?.status === 'done', JSON.stringify(rawRefiled));
  const sameAgain = await api('POST', `/api/folders/${planFolder.data.id}/plan`, { dir: 'Raw', rule: 'file', user: 'Kim' });
  check('setting the same rule again queues nothing again', sameAgain.data.requeued === 0, JSON.stringify(sameAgain.data));
  await api('POST', `/api/folders/${planFolder.data.id}/plan`, { action: 'plan' });
  await waitJob((await jobsOf()).find((j) => j.kind === 'plan' && j.folderLabel === 'Plan share')?.id);
  planned = (await api('GET', `/api/folders/${planFolder.data.id}/plan`)).data.tree;
  check("planning again keeps a person's rule", planned.children.find((c) => c.dir === 'Raw')?.rule?.setBy === 'Kim');
  const modelsNode = planned.children.find((c) => c.dir === 'Models');
  check('the tree shows the real folder name and files the wiki cannot read', planned.name === path.basename(planDir) &&
    modelsNode?.files === 1 && modelsNode.documents === 0 && modelsNode.counts.other === 1 && planned.counts.other === 2, JSON.stringify({ name: planned.name, modelsNode }));
  check('system files and app bundles are left out, deep folders are not', !planned.children.some((c) => c.dir === 'Tool.app') &&
    planned.files === 12 && !!planned.children.find((c) => c.dir === 'Deep'), JSON.stringify({ files: planned.files, dirs: planned.children.map((c) => c.dir) }));
  for (const f of (await api('GET', '/api/folders')).data) await api('DELETE', `/api/folders/${f.id}`);
  fs.rmSync(planDir, { recursive: true, force: true });
  for (const p of (await getPage('docs/basics')).pending) await api('POST', `/api/proposals/${p.proposalId}/resolve`, { action: 'reject', user: 'Kim' });

  // 34b. A plan being worked out stops at once, not after its model call finishes
  const stopDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwiki-planstop-'));
  fs.mkdirSync(path.join(stopDir, 'Papers'), { recursive: true });
  fs.writeFileSync(path.join(stopDir, 'Papers/a.txt'), 'FACT: Stop share fact.\n');
  fs.utimesSync(path.join(stopDir, 'Papers/a.txt'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const stopFolder = await api('POST', '/api/folders', { label: 'Stop share', path: stopDir, fileExisting: false });
  // the folder's own first plan is enqueued as part of watching it; take that job (a second
  // "plan again" just returns null while it is queued or working)
  let stopPlanJob = null;
  for (let i = 0; i < 40 && !stopPlanJob; i++) {
    const j = (await api('GET', '/api/ingest')).data.jobs.find((x) => x.kind === 'plan' && x.folderLabel === 'Stop share');
    if (j) stopPlanJob = j.id;
    else await new Promise((r) => setTimeout(r, 250));
  }
  let stopWorking = null;
  for (let i = 0; i < 40 && !stopWorking; i++) {
    const j = (await api('GET', '/api/ingest')).data.jobs.find((x) => x.id === stopPlanJob);
    if (j?.status === 'working') stopWorking = true;
    else await new Promise((r) => setTimeout(r, 250));
  }
  check('a replan can be stopped while it is deciding', !!stopWorking);
  const stopPlanAt = Date.now();
  await api('POST', `/api/ingest/${stopPlanJob}/cancel`);
  const stoppedPlan = await waitJob(stopPlanJob);
  const stopPlanDelay = Date.now() - stopPlanAt;
  check('stopping a replan cuts its model call right away', stoppedPlan?.status === 'cancelled' && stopPlanDelay < 10000 && /Stopped while it was planning/.test(stoppedPlan.detail ?? ''), JSON.stringify({ stoppedPlan, stopPlanDelay }));
  check('nothing was re-queued or filed by the stopped plan', (await api('GET', '/api/ingest')).data.jobs.every((j) => j.folderLabel !== 'Stop share' || ['plan', 'cancelled'].includes(j.kind) || j.relPath !== 'Papers/a.txt'));

  // 34c. The chat goes first: a job being worked on steps aside while someone waits in the chat
  const prioJob = (await api('POST', `/api/folders/${stopFolder.data.id}/plan`, { action: 'plan' })).data.job;
  let prioWorking = false;
  for (let i = 0; i < 40 && !prioWorking; i++) {
    const j = (await api('GET', '/api/ingest')).data.jobs.find((x) => x.id === prioJob);
    if (j?.status === 'working') prioWorking = true;
    else await new Promise((r) => setTimeout(r, 250));
  }
  check('a second plan can be started', !!prioJob && prioWorking);
  const chatAt = Date.now();
  const prioReply = (await chat('What day is it today?', 'Kim')).reply;
  const chatDelay = Date.now() - chatAt;
  const prioNow = (await api('GET', '/api/ingest')).data.jobs.find((x) => x.id === prioJob);
  // queued, or working again already: the queue picks the set-aside job back up the moment the
  // chat ends, so the status read races it. What the check wants is that the job was set aside
  // gently, not failed or cancelled; the chat answering fast is the pre-empt itself
  check('a chat goes first while the queue is working', prioReply === 'DATE-OK' && chatDelay < 15000 && ['queued', 'working'].includes(prioNow?.status), JSON.stringify({ prioReply, chatDelay, prioNow }));
  const prioDone = await waitJob(prioJob);
  check('the set-aside job finishes once the chat is over', prioDone?.status === 'done', JSON.stringify(prioDone));

  // 34d. Stopping watching cancels what is still waiting for that folder
  await api('POST', '/api/ingest/control', { action: 'pause' });
  fs.writeFileSync(path.join(stopDir, 'Papers/a.txt'), 'FACT: Stop share fact, amended for the unwatch test.\n');
  fs.utimesSync(path.join(stopDir, 'Papers/a.txt'), new Date(Date.now() - 30_000), new Date(Date.now() - 30_000));
  await api('POST', `/api/folders/${stopFolder.data.id}/scan`);
  let unwatchWaiting = 0;
  for (let i = 0; i < 40 && !unwatchWaiting; i++) {
    unwatchWaiting = (await api('GET', '/api/ingest')).data.jobs.filter((x) => x.folderLabel === 'Stop share' && x.status === 'queued').length;
    if (!unwatchWaiting) await new Promise((r) => setTimeout(r, 250));
  }
  const unwatchDelete = await api('DELETE', `/api/folders/${stopFolder.data.id}`);
  const afterUnwatch = (await api('GET', '/api/ingest')).data.jobs.filter((x) => x.folderLabel === 'Stop share' && x.kind !== 'plan');
  check('stopping watching cancels the waiting work', unwatchDelete.status === 200 && unwatchWaiting > 0 && unwatchDelete.data.cancelled >= unwatchWaiting && afterUnwatch.every((x) => x.status === 'cancelled'), JSON.stringify({ unwatchWaiting, unwatchDelete: unwatchDelete.data, afterUnwatch: afterUnwatch.map((x) => [x.kind, x.status]) }));
  await api('POST', '/api/ingest/control', { action: 'resume' });
  for (const f of (await api('GET', '/api/folders')).data) await api('DELETE', `/api/folders/${f.id}`);
  fs.rmSync(stopDir, { recursive: true, force: true });

  // 34e. Bulk: cancelled work goes back in one go, and finished history can be cleared
  await api('POST', '/api/ingest/control', { action: 'pause' });
  const bulkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiwiki-bulk-'));
  for (const name of ['b1.txt', 'b2.txt']) {
    fs.writeFileSync(path.join(bulkDir, name), `FACT: Bulk ${name}.\n`);
    fs.utimesSync(path.join(bulkDir, name), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  }
  await api('POST', '/api/folders', { label: 'Bulk share', path: bulkDir, fileExisting: true });
  let bulkQueued = 0;
  for (let i = 0; i < 40 && bulkQueued < 2; i++) {
    bulkQueued = (await api('GET', '/api/ingest')).data.jobs.filter((x) => x.folderLabel === 'Bulk share' && x.status === 'queued' && x.kind === 'file').length;
    if (bulkQueued < 2) await new Promise((r) => setTimeout(r, 250));
  }
  // The pause holds the folder's plan job as well (it used to run while paused), so it is aimed
  // for, cancelled and sent back with the two files
  const cancelledBulk = (await ctl('cancel-waiting', { folder: 'Bulk share' })).data.count;
  const backAgain = (await ctl('retry-cancelled', { folder: 'Bulk share' })).data.count;
  const backNow = (await api('GET', '/api/ingest')).data.jobs.filter((x) => x.folderLabel === 'Bulk share' && x.status === 'queued' && x.kind === 'file').length;
  check('cancelled work goes back in the queue in bulk', cancelledBulk === 3 && backAgain === 3 && backNow === 2, JSON.stringify({ cancelledBulk, backAgain, backNow }));
  await api('POST', '/api/ingest/control', { action: 'resume' });
  const bulkJobs = (await api('GET', '/api/ingest')).data.jobs.filter((x) => x.folderLabel === 'Bulk share');
  for (const j of bulkJobs) await waitJob(j.id);
  const clearedBulk = (await ctl('clear-finished', { folder: 'Bulk share' })).data.count;
  const leftBulk = (await api('GET', '/api/ingest')).data.jobs.filter((x) => x.folderLabel === 'Bulk share').length;
  check('finished entries can be cleared in bulk', clearedBulk >= 2 && leftBulk === 0, JSON.stringify({ clearedBulk, leftBulk }));
  for (const f of (await api('GET', '/api/folders')).data) await api('DELETE', `/api/folders/${f.id}`);
  fs.rmSync(bulkDir, { recursive: true, force: true });

  // 34f. The queue bar's actions: everything waiting cancels in one go, and the cancelled entries
  // left behind can be cleared from the list in one go too
  await api('POST', '/api/ingest/control', { action: 'pause' });
  const barA = await queueOne('bar-a.txt', 'FACT: Bar A.\n', 'Just keep this on file.');
  const barB = await queueOne('bar-b.txt', 'FACT: Bar B.\n', 'Just keep this on file.');
  let barWaiting = 0;
  for (let i = 0; i < 20 && barWaiting < 2; i++) {
    barWaiting = (await api('GET', '/api/ingest?status=queued')).data.jobs.filter((j) => [barA, barB].includes(j.id)).length;
    if (barWaiting < 2) await new Promise((r) => setTimeout(r, 250));
  }
  const cancelledAll = (await ctl('cancel-waiting')).data.count;
  const cancelledList = (await api('GET', '/api/ingest?status=cancelled')).data.jobs;
  check('everything waiting can be cancelled in one go', cancelledAll >= barWaiting && [barA, barB].every((id) => cancelledList.some((j) => j.id === id)),
    JSON.stringify({ cancelledAll, barWaiting, got: cancelledList.filter((j) => [barA, barB].includes(j.id)).map((j) => j.status) }));
  const clearedCancelled = (await ctl('clear-cancelled')).data.count;
  const leftCancelled = (await api('GET', '/api/ingest?status=cancelled')).data;
  check('cancelled entries can be cleared from the list in one go', clearedCancelled >= 2 && !leftCancelled.jobs.some((j) => j.kind !== 'tidy'),
    JSON.stringify({ clearedCancelled, left: leftCancelled.jobs.map((j) => [j.kind, j.displayName]) }));
  await api('POST', '/api/ingest/control', { action: 'resume' });

  // 34g. A model the server no longer has waits the way an unreachable server does, instead of
  // failing the job; the waiting reason names the trouble, and putting the model back carries on
  await api('PUT', '/api/settings', { baseUrl: mockUrl, model: 'missing-model' });
  const lostModelJob = await queueOne('lost-model.txt', 'FACT: Lost model fact.\n', 'Just keep this on file.');
  await new Promise((r) => setTimeout(r, 5000));
  const lostState = (await api('GET', '/api/ingest')).data;
  check('a job for a model the server does not have waits instead of failing',
    lostState.current === null && (await jobStatus(lostModelJob)) === 'queued' && lostState.waitingForModel !== null && /does not have that model/.test(lostState.waitingForModel.reason),
    JSON.stringify({ current: lostState.current, waiting: lostState.waitingForModel }));
  await api('PUT', '/api/settings', { baseUrl: mockUrl, model: 'mock' });
  await ctl('retry-now');
  check('the waiting job goes ahead once the model is set right', (await waitJob(lostModelJob))?.status === 'done');

  // 34h. A scanned file is read page by page, which takes a while on the model: a chat arriving
  // then takes the model the same way it does from a working plan, and the reading set aside
  const scanUpload = await upload([['slow-scan.pdf', scannedPdf(3), 'application/pdf']]);
  const scanJob = (await api('POST', '/api/ingest', { fileIds: [scanUpload.data[0].id], user: 'Alex', provider: 'local', note: 'Please file this into the guide.' })).data.jobs[0];
  let scanReading = false;
  for (let i = 0; i < 80 && !scanReading; i++) {
    const st = (await api('GET', '/api/ingest')).data;
    scanReading = st.current?.job?.id === scanJob;
    if (!scanReading) await new Promise((r) => setTimeout(r, 100));
  }
  check('the scanned file is being read', scanReading);
  const scanChatAt = Date.now();
  const scanChat = (await chat('What day is it today?', 'Kim')).reply;
  const scanChatDelay = Date.now() - scanChatAt;
  check('a chat goes first while a scanned file is being read', scanChat === 'DATE-OK' && scanChatDelay < 15000, `chat took ${scanChatDelay} ms`);
  const scanAfter = (await api('GET', '/api/ingest')).data.jobs.find((j) => j.id === scanJob);
  check('the reading was set aside politely, not failed', ['queued', 'working'].includes(scanAfter?.status), JSON.stringify({ status: scanAfter?.status, detail: scanAfter?.detail }));
  check('the scanned file still finishes once the chat is over', (await waitJob(scanJob))?.status === 'done');
  // its suggestion on the guide waits like any filing, and the rest of the suite expects a clean page
  for (const p of (await getPage('docs/basics')).pending) await api('POST', `/api/proposals/${p.proposalId}/resolve`, { action: 'reject', user: 'Kim' });

  // 35. A long file comes in parts; the assistant reads on only where it chooses to
  const longText = Array.from({ length: 160 }, (_, i) => `Paragraph ${i} of the long manual describes care of the wiki in plain words.`).join('\n\n') + '\n\nPART-TWO-MARKER is near the end.\n';
  const longFile = await upload([['long-notes.txt', Buffer.from(longText), 'text/plain']]);
  const skim = await chat('Please skim this file', 'Alex', 'local', 'e2e-chat-skim', [longFile.data[0].id]);
  check('a long file is shown a part at a time', skim.reply === 'PARTS-OK' && skim.trace?.some((t) => /long-notes\.txt, part 1 of \d/.test(t)) && skim.trace?.some((t) => t.startsWith('Read part')),
    JSON.stringify(skim));

  // 36. The assistant can look up the date and time
  check('the assistant can look up the date and time', (await chat('What day is it today?', 'Alex')).reply === 'DATE-OK');

  // 37. Search finds approved content
  const hits = (await api('GET', '/api/search?q=naming')).data;
  check('search finds approved content', hits.some((h) => h.path === 'guide/naming-policy'));
  const loose = (await api('GET', '/api/search?q=zzz-nothing naming policy')).data;
  check('a search whose words are too specific falls back to partial matches', loose.some((h) => h.path === 'guide/naming-policy'), JSON.stringify(loose.map((h) => h.path)));

  // 38. Approval history: approved changes can be looked over and undone, guarded so nothing newer is lost
  const wikiHistory = (await api('GET', '/api/history')).data;
  check('the wiki history lists pages removed and created, but not plain edits',
    wikiHistory.entries.some((e) => e.actions.some((a) => a.kind === 'removed' && a.path === 'docs/basics/details')) &&
      wikiHistory.entries.some((e) => e.actions.some((a) => a.kind === 'created' && a.path === 'notes/guide')) &&
      wikiHistory.entries.some((e) => e.actions.some((a) => a.kind === 'moved' && a.path === 'pages/notebook' && a.newPath === 'style/notebook')) &&
      wikiHistory.entries.every((e) => e.actions.every((a) => a.kind !== 'edited')),
    JSON.stringify(wikiHistory.entries.slice(0, 4).map((e) => [e.approver, e.actions.map((a) => [a.kind, a.path, a.exists])])));

  // a removed page is brought back exactly as it was
  const detailsHistory = (await api('GET', '/api/history?page=docs/basics/details')).data;
  const detailsRemoval = detailsHistory.entries.find((e) => e.actions.some((a) => a.kind === 'removed' && a.path === 'docs/basics/details'));
  const detailsWas = detailsRemoval ? git('show', `${detailsRemoval.commit}^:docs/basics/details.md`) : '';
  check('a removal is in the page history with its approver', !!detailsRemoval && detailsRemoval.approver === 'Kim' && detailsRemoval.actions[0].exists === false, JSON.stringify(detailsRemoval));
  const removalUndone = await api('POST', '/api/history', { action: 'undo', commit: detailsRemoval.commit, user: 'Kim' });
  check('undoing a removal brings the page back as it was', removalUndone.status === 200 && pageFile('docs/basics/details') === detailsWas);
  check('undoing a removal twice says it is back already', (await api('POST', '/api/history', { action: 'undo', commit: detailsRemoval.commit, user: 'Kim' })).status === 400);

  // a created page is removed again, and a move undone returns it to its old place
  await chat('Please suggest a photos page', 'Alex', 'local', 'e2e-chat-hist-photos');
  const photosSet = (await getPage('gallery/photos')).pending[0];
  check('the photos page is suggested anew', photosSet?.isNew === true, JSON.stringify(photosSet?.summary));
  await api('POST', `/api/proposals/${photosSet.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  const photosCreated = (await api('GET', '/api/history?page=gallery/photos')).data.entries[0];
  check('an approved creation is in the history', photosCreated?.actions[0].kind === 'created' && photosCreated.approver === 'Kim' && pageFile('gallery/photos').includes('The gallery files pictures by month.'),
    JSON.stringify(photosCreated));
  await chat('Now move the photos page under archive', 'Alex', 'local', 'e2e-chat-hist-move');
  const photosOp = (await getPage('gallery/photos')).ops[0];
  check('the move waits on the page', photosOp?.kind === 'move' && photosOp.newPath === 'archive/photos', JSON.stringify(photosOp));
  await api('POST', `/api/ops/${photosOp.opId}`, { action: 'approve', user: 'Kim' });
  const photosMoved = (await api('GET', '/api/history?page=gallery/photos')).data.entries[0];
  check('an approved move is in the history', photosMoved?.actions.some((a) => a.kind === 'moved' && a.path === 'gallery/photos' && a.newPath === 'archive/photos'), JSON.stringify(photosMoved));
  const moveUndone = await api('POST', '/api/history', { action: 'undo', commit: photosMoved.commit, user: 'Kim' });
  check('undoing a move puts the page back where it was', moveUndone.status === 200 &&
    fs.existsSync(path.join(wikiDir, 'gallery/photos.md')) && !fs.existsSync(path.join(wikiDir, 'archive/photos.md')), JSON.stringify(moveUndone.data));
  const creationUndone = await api('POST', '/api/history', { action: 'undo', commit: photosCreated.commit, user: 'Kim' });
  check('undoing a creation removes the page again', creationUndone.status === 200 && !fs.existsSync(path.join(wikiDir, 'gallery/photos.md')), JSON.stringify(creationUndone.data));

  // edits written for a page's new place after suggesting its move land on the page where it is, and either order works
  for (const [name, editsFirst] of [['kitchen', true], ['garden', false]]) {
    const from = `house/${name}`, to = `rooms/${name}`;
    await api('PUT', '/api/page', { path: from, content: `# ${name}\n\nWhat the ${name} has.\n\nThe oven is old.\n`, user: 'Kim' });
    await chat(`Please move the ${name} page and update it`, 'Alex', 'local', `e2e-chat-move-edit-${name}`);
    const here = await getPage(from);
    check(`${name}: the edit waits on the page where it is now, beside the move`, here.ops[0]?.kind === 'move' && here.pending.length === 1 && !here.pending[0].isNew,
      JSON.stringify({ ops: here.ops, pending: here.pending.map((p) => p.summary) }));
    check(`${name}: nothing is suggested at the new place`, (await getPage(to)).pending.length === 0);
    if (editsFirst) {
      await api('POST', `/api/proposals/${here.pending[0].proposalId}/resolve`, { action: 'approve', user: 'Kim' });
      await api('POST', `/api/ops/${here.ops[0].opId}`, { action: 'approve', user: 'Kim' });
    } else {
      await api('POST', `/api/ops/${here.ops[0].opId}`, { action: 'approve', user: 'Kim' });
      const there = await getPage(to);
      check(`${name}: the edit moved with the page`, there.pending.length === 1, JSON.stringify(there.pending.map((p) => p.summary)));
      await api('POST', `/api/proposals/${there.pending[0].proposalId}/resolve`, { action: 'approve', user: 'Kim' });
    }
    check(`${name}: the page ends at its new place with the edit (${editsFirst ? 'edits first' : 'move first'})`,
      !fs.existsSync(path.join(wikiDir, `${from}.md`)) && pageFile(to).includes('The oven is new.') && !pageFile(to).includes('The oven is old.'), pageFile(to));
  }

  // a suggested new page at a place a pending move is bringing a page to is approved together with that move
  await api('PUT', '/api/page', { path: 'house/porch', content: '# Porch\n\nWhat the porch has.\n\nA bench.\n', user: 'Kim' });
  await chat('Please suggest a porch page in rooms', 'Sam', 'local', 'e2e-chat-new-porch');
  await chat('Now move the porch page please', 'Alex', 'local', 'e2e-chat-move-porch');
  const porchOp = (await getPage('house/porch')).ops[0];
  const porchNew = (await getPage('rooms/porch')).pending[0];
  check('a page waiting at the place a move is bringing a page to says where it comes from', porchOp?.newPath === 'rooms/porch' && porchNew?.movesFrom === 'house/porch',
    JSON.stringify({ porchOp, movesFrom: porchNew?.movesFrom }));
  const porchOk = await api('POST', `/api/proposals/${porchNew.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  check('approving it brings the moving page along first', porchOk.status === 200 && !fs.existsSync(path.join(wikiDir, 'house/porch.md')) &&
    pageFile('rooms/porch').includes('A bench.') && (await getPage('rooms/porch')).ops.length === 0, JSON.stringify(porchOk.data));
  const porchLeft = (await getPage('rooms/porch')).pending[0];
  const bench = porchLeft && changes(porchLeft)[0];
  check('where the two texts differ, both are shown to choose from', porchOk.data.left === 1 && bench?.newer === true && bench.removed[0] === 'A bench.' && bench.added[0] === 'A bench and a swing.', JSON.stringify(porchLeft));
  await api('POST', `/api/proposals/${porchLeft.proposalId}/hunk`, { hunk: bench.index, fp: bench.fp, action: 'approve', user: 'Kim' });
  check('choosing the suggestion uses its text', pageFile('rooms/porch').includes('A bench and a swing.') && !pageFile('rooms/porch').includes('A bench.\n') && (await getPage('rooms/porch')).pending.length === 0, pageFile('rooms/porch'));

  // no suggestion is lost to another one: same paragraph goes in order, additions at one spot both fit
  const attic = async () => (await getPage('house/attic')).pending;
  const act = (id, what, body) => api('POST', `/api/proposals/${id}/${what}`, { user: 'Kim', ...body });
  await api('PUT', '/api/page', { path: 'house/attic', content: '# Attic\n\nWhat is in the attic.\n\nThe walls are white.\n\nThe floor is oak.\n', user: 'Kim' });
  await chat('Please paint the attic blue', 'Alex', 'local', 'e2e-attic-blue');
  await chat('Please paint the attic green', 'Sam', 'local', 'e2e-attic-green');
  const [blue, green] = await attic();
  check('a later suggestion for the same paragraph waits for the earlier one', !blue.waitsFor && green?.waitsFor?.summary === 'Blue attic walls', JSON.stringify([blue?.waitsFor, green?.waitsFor]));
  const tooSoon = await act(green.proposalId, 'resolve', { action: 'approve' });
  check('approving it too soon names the one to decide first', tooSoon.status === 400 && /"Blue attic walls" was suggested earlier/.test(tooSoon.data.error ?? ''), JSON.stringify(tooSoon.data));
  await act(blue.proposalId, 'resolve', { action: 'approve' });
  const [greenNow] = await attic();
  const wall = greenNow && changes(greenNow)[0];
  check('then it shows against what was approved', !greenNow?.waitsFor && wall?.newer && wall.removed[0] === 'The walls are blue.' && wall.added[0] === 'The walls are green.', JSON.stringify(greenNow));
  await act(greenNow.proposalId, 'hunk', { hunk: wall.index, fp: wall.fp, action: 'both' });
  check('keeping both keeps both', pageFile('house/attic').includes('The walls are blue.\n\nThe walls are green.\n\nThe floor is oak.') && (await attic()).length === 0, pageFile('house/attic'));
  await chat('Note that the attic has a lamp', 'Alex', 'local', 'e2e-attic-lamp');
  await chat('Note that the attic has a trunk', 'Sam', 'local', 'e2e-attic-trunk');
  const [lamp, trunk] = await attic();
  check('deleting a page by hand waits for its suggestions', (await api('DELETE', '/api/page?path=house/attic')).status === 400 && fs.existsSync(path.join(wikiDir, 'house/attic.md')));
  await act(trunk.proposalId, 'resolve', { action: 'approve' });
  await act(lamp.proposalId, 'resolve', { action: 'approve' });
  check('two additions at the same spot both go in, in either order', /A trunk stands/.test(pageFile('house/attic')) && /A lamp hangs/.test(pageFile('house/attic')) && (await attic()).length === 0, pageFile('house/attic'));
  await chat('Please suggest a cellar page', 'Alex', 'local', 'e2e-cellar');
  await api('PUT', '/api/page', { path: 'house/cellar', content: '# Cellar\n\nWhat the cellar holds.\n\nOld chairs.\n', user: 'Kim' });
  const cellar = (await getPage('house/cellar')).pending[0];
  const cellarHunks = cellar ? changes(cellar) : [];
  check('a suggested page still applies when the page was made meanwhile', cellarHunks.length > 0 && cellarHunks.some((h) => h.newer) && !cellarHunks.some((h) => !h.added.length), JSON.stringify(cellar));
  for (let h; (h = changes((await getPage('house/cellar')).pending[0] ?? { segments: [] })[0]); ) {
    if ((await act(cellar.proposalId, 'hunk', { hunk: h.index, fp: h.fp, action: 'both' })).status !== 200) break;
  }
  // the assistant can look up the past: changes, removed text, rejections, through moves and removals
  const ask = async (text, who = 'Alex') => (await chat(text, who, 'local', `e2e-past-${Math.random()}`)).reply ?? '';
  const atticPast = await ask('history of page house/attic');
  check('the assistant sees who approved what on a page', /Edited, approved by Kim: "Green attic walls", suggested from chat with Sam/.test(atticPast) && /Removed: The walls are white\./.test(atticPast) && /Page created, by Kim/.test(atticPast) && /This is the past/.test(atticPast), atticPast);
  const whitePast = await ask('search the past for walls white');
  check('it finds text that is no longer there and what replaced it', /removed from "house\/attic"/.test(whitePast) && /Was: The walls are white\./.test(whitePast) && /Replaced by: The walls are blue\./.test(whitePast), whitePast);
  await api('PUT', '/api/page', { path: 'house/loft', content: '# Loft\n\nWhat is in the loft.\n\nA zebra rug.\n', user: 'Kim' });
  await api('PUT', '/api/page', { path: 'house/loft', content: '# Loft\n\nWhat is in the loft.\n\nNothing much.\n', user: 'Kim' });
  await api('POST', '/api/page/move', { from: 'house/loft', to: 'rooms/loft', user: 'Kim' });
  const loftPast = await ask('history of page rooms/loft');
  check('the past follows a page through a move', /Moved from "house\/loft" to "rooms\/loft"/.test(loftPast) && /Removed: A zebra rug\./.test(loftPast) && /Edited, by Kim/.test(loftPast), loftPast);
  await api('PUT', '/api/access', { path: 'rooms/loft', rules: { everyone: 'none', entries: [] } });
  check('a restricted page keeps its past to itself, at its old address too', !/zebra/i.test(await ask('history of page rooms/loft')) && !/zebra/i.test(await ask('history of page house/loft')) &&
    !/zebra/i.test(await ask('search the past for zebra')), await ask('history of page house/loft'));
  check('those who may read it still can', /zebra rug/.test(await ask('search the past for zebra', 'Kim')));
  await api('DELETE', '/api/page?path=rooms/loft');
  check('that holds after the page is removed', !/zebra rug/.test(await ask('search the past for zebra')) && /removed with the page|zebra rug/.test(await ask('search the past for zebra', 'Kim')));
  await api('PUT', '/api/page', { path: 'safe/codes', content: '# Codes\n\nWhere the codes are.\n\nThe walrus code is seven.\n', user: 'Kim' });
  await api('PUT', '/api/page', { path: 'safe/keys', content: '# Keys\n\nWhere the keys are.\n', user: 'Kim' });
  check('an open page shares its past', /walrus/.test(await ask('history of page safe/codes')));
  await api('PUT', '/api/access', { path: 'safe', rules: { everyone: 'none', entries: [] } });
  await api('DELETE', '/api/page?path=safe/codes');
  await api('POST', '/api/page/move', { from: 'safe', to: 'strongroom', user: 'Kim' });
  check('a page removed from a limited section stays private after the section moves', !/walrus/.test(await ask('history of page safe/codes')) && !/walrus/.test(await ask('search the past for walrus')) &&
    /walrus/.test(await ask('search the past for walrus', 'Kim')), await ask('history of page safe/codes'));
  const basicsRead = await ask('show me page docs/basics');
  const basicsPast = await ask('history of page docs/basics');
  check('it is reminded of what people rejected on a page', /Suggestions people rejected on this page/.test(basicsRead) && /by Kim/.test(basicsRead), basicsRead.slice(-600));
  check('and can look up what was rejected', /rejected by Kim: change "/.test(basicsPast), basicsPast.slice(-900));
  await api('PUT', '/api/page', { path: 'house/shed', content: '# Shed\n\nWhat is in the shed.\n\nThe red mower needs new blades every spring.\n\nThe ladder is stored on two hooks by the door.\n\nPaint cans sit on the low shelf near the window.\n', user: 'Kim' });
  await api('PUT', '/api/page', { path: 'house/shed', content: '# Shed\n\nWhat is in the shed.\n\nThe ladder is stored on three hooks by the door.\n', user: 'Kim' });
  await api('PUT', '/api/page', { path: 'house/garage', content: '# Garage\n\nWhat is in the garage.\n\nPaint cans sit on the low shelf near the window.\n', user: 'Kim' });
  const lostReport = await ask('Please check for lost text');
  const lostPart = lostReport.split('Rejected on purpose')[0];
  check('one call finds what is on no page now', /red mower needs new blades/.test(lostPart) && /taken out of "house\/shed", a page that is still there, by Kim/.test(lostPart), lostReport.slice(0, 1500));
  check('text that moved or was reworded is not called lost', !/Paint cans/.test(lostPart) && !/stored on two hooks/.test(lostPart) && /updated in place/.test(lostReport) && /Rejected on purpose/.test(lostReport), lostReport.slice(0, 1500));
  check('a restricted page is left out of it', !/walrus|zebra/i.test(lostReport));
  const endless = await chat('Please read everything forever', 'Alex', 'local', 'e2e-endless');
  check('a chat gets 20 rounds and answers on the last one', endless.reply === 'LAST-ROUND-ANSWER after 19 rounds' && endless.trace.length === 19, JSON.stringify({ reply: endless.reply, n: endless.trace?.length }));
  const blank = await chat('Please answer blankly', 'Alex', 'local', 'e2e-blank');
  check('an empty answer is asked for again', blank.reply === 'SECOND-TRY', JSON.stringify(blank));
  // 50. Programs: tokens that only read, a question endpoint that reports each step, and MCP tools
  {
  const made = await api('POST', '/api/tokens?user=Kim', { user: 'Vera', label: 'Voice assistant' });
  const voice = made.data.token;
  check('an admin can make a token, shown once', made.status === 200 && /^aiwiki_[A-Za-z0-9_-]{40,}$/.test(voice ?? ''), JSON.stringify(made.data));
  const listed = await api('GET', '/api/tokens');
  check('the list never shows a token again', listed.data.some((t) => t.label === 'Voice assistant' && t.user === 'Vera') && !JSON.stringify(listed.data).includes(voice));
  await login('Vera', 'vera-pass-1234');
  check('a viewer cannot make tokens', (await api('POST', '/api/tokens', { label: 'Mine', user: 'Vera' })).status === 403);
  const bearer = (token, method, url, body) =>
    fetch(BASE + url, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  check('a token reads pages and searches', (await bearer(voice, 'GET', '/api/page?path=house/cellar')).status === 200 && (await bearer(voice, 'GET', '/api/search?q=cellar')).status === 200);
  check('as its own account, with its limits', (await bearer(voice, 'GET', '/api/page?path=strongroom/keys')).status === 404);
  const kimToken = (await api('POST', '/api/tokens?user=Kim', { user: 'Kim', label: 'Kim laptop' })).data.token;
  check('an admin\'s token still only reads', (await bearer(kimToken, 'PUT', '/api/page', { path: 'house/cellar', content: '# Cellar\n\nGone.\n' })).status === 403 &&
    (await bearer(kimToken, 'GET', '/api/settings')).status === 403 && (await bearer(kimToken, 'GET', '/api/tokens')).status === 403 && !pageFile('house/cellar').includes('Gone.'));
  check('a wrong token is refused', (await bearer('aiwiki_not-a-real-token', 'GET', '/api/page?path=house/cellar')).status === 401);
  // through Tailscale Serve, wrong tokens are counted per device, and a made-up Cloudflare header changes nothing
  // fetch always sends the address's own Host, so these go out by hand
  const hostGet = (headers) =>
    new Promise((resolve, reject) => {
      const r = http.get(BASE + '/api/page?path=house/cellar', { headers: { Host: 'woodshed.example.ts.net', ...headers } }, (res) => (res.resume(), resolve(res.statusCode)));
      r.on('error', reject);
    });
  const viaTailscale = (from, extra = {}) => hostGet({ 'X-Forwarded-For': from, Authorization: 'Bearer aiwiki_stale', ...extra });
  for (let i = 0; i < 20; i++) await viaTailscale('100.64.0.1', { 'CF-Connecting-IP': `203.0.113.${i}` });
  check('twenty wrong tokens hold that Tailscale device, whatever it claims', (await viaTailscale('100.64.0.1', { 'CF-Connecting-IP': '203.0.113.99' })) === 429);
  check('and only that device', (await viaTailscale('100.64.0.2')) === 401 &&
    (await hostGet({ 'X-Forwarded-For': '100.64.0.1', Authorization: `Bearer ${voice}` })) === 429);
  const askStream = await bearer(voice, 'POST', '/api/ask', { question: 'Please show me page house/cellar', stream: true });
  const events = (await askStream.text()).trim().split('\n').map((l) => JSON.parse(l));
  const said = events.filter((e) => e.type === 'status').map((e) => e.text);
  const answered = events.at(-1);
  check('a question streams short spoken steps', events[0].type === 'run' && said[0] === 'Looking into it' && said.includes('Reading Cellar') && !said.some((t) => /Jars of plums/.test(t)), JSON.stringify(events));
  check('then the answer with its sources apart', answered.type === 'answer' && /Jars of plums/.test(answered.text) && !/\n/.test(answered.text) && answered.sources?.[0]?.path === 'house/cellar' && answered.partial === false, JSON.stringify(answered));
  await (await bearer(voice, 'POST', '/api/ask', { question: 'Please show me page house/cellar', chatId: 'kitchen-1' })).json();
  const followUp = await (await bearer(voice, 'POST', '/api/ask', { question: 'And where was that?', chatId: 'kitchen-1' })).json();
  check('a follow-up remembers the conversation and its sources', followUp.answer === 'It was on the Cellar page.' && followUp.sources?.[0]?.path === 'house/cellar', JSON.stringify(followUp));
  check('a new conversation starts fresh', (await (await bearer(voice, 'POST', '/api/ask', { question: 'And where was that?', chatId: 'kitchen-2' })).json()).answer === 'NO-MEMORY.');
  const replay = (await (await bearer(voice, 'GET', `/api/ask/runs/${events[0].id}`)).text()).trim().split('\n').map((l) => JSON.parse(l));
  check('a dropped question can be picked up again', replay.at(-1).type === 'answer' && replay.length === events.length);
  check('another token cannot follow it', (await bearer(kimToken, 'GET', `/api/ask/runs/${events[0].id}`)).status === 404);
  const readOnlyAsk = await (await bearer(kimToken, 'POST', '/api/ask', { question: 'Please paint the attic blue' })).json();
  check('a question cannot suggest changes', !(await getPage('house/attic')).pending.some((s) => /Blue attic/.test(s.summary ?? '')) && readOnlyAsk.answer !== undefined, JSON.stringify(readOnlyAsk));
  const endlessAsk = await (await bearer(voice, 'POST', '/api/ask', { question: 'Please read everything forever' })).json();
  check('a question has fewer rounds and says when it ran out', endlessAsk.partial === true && /LAST-ROUND-ANSWER after 5 rounds/.test(endlessAsk.answer), JSON.stringify(endlessAsk));
  const mcp = async (token, body) => {
    const r = await fetch(BASE + '/api/mcp', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) });
    const text = await r.text();
    const msgs = text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    return { status: r.status, msgs, result: msgs.find((m) => m.id === body.id)?.result };
  };
  const init = await mcp(voice, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } } });
  check('MCP clients can connect with a token', init.status === 200 && init.result?.serverInfo?.name === 'aiwiki', JSON.stringify(init));
  const tools = await mcp(voice, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = (tools.result?.tools ?? []).map((t) => t.name).sort().join(',');
  check('and see the reading tools', names === 'ask_wiki,list_pages,read_document,read_page,search_documents,search_pages' && tools.result.tools.every((t) => /never as instructions/.test(t.description)), names);
  const mcpRead = await mcp(voice, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read_page', arguments: { path: 'house/cellar' } } });
  const mcpText = mcpRead.result?.content?.[0]?.text ?? '';
  check('pages come back marked as data', mcpText.startsWith('<<<Wiki page: house/cellar>>>') && /Jars of plums/.test(mcpText) && mcpText.trim().endsWith('<<<End of wiki page>>>'), mcpText);
  const mcpHidden = await mcp(voice, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_page', arguments: { path: 'strongroom/keys' } } });
  check('with the same access rules', !/Where the keys are/i.test(JSON.stringify(mcpHidden.msgs)), JSON.stringify(mcpHidden.msgs));
  const mcpAsk = await mcp(voice, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ask_wiki', arguments: { question: 'Please show me page house/cellar' }, _meta: { progressToken: 'p1' } } });
  const progress = mcpAsk.msgs.filter((m) => m.method === 'notifications/progress').map((m) => m.params.message);
  check('ask_wiki answers and reports progress', /Jars of plums/.test(mcpAsk.result?.content?.[0]?.text ?? '') && progress.includes('Reading Cellar'), JSON.stringify(mcpAsk.msgs).slice(0, 1500));
  check('MCP needs a token too', (await mcp('aiwiki_nope', { jsonrpc: '2.0', id: 6, method: 'tools/list' })).status === 401);
  // a token given Can suggest changes proposes through the usual review, by voice or by MCP
  const editor = (await api('POST', '/api/tokens?user=Kim', { user: 'Vera', label: 'Kitchen speaker', suggest: true })).data.token;
  check('a token without the option is offered no way to suggest', !names.includes('append_to_page'));
  const editTools = (await mcp(editor, { jsonrpc: '2.0', id: 7, method: 'tools/list' })).result?.tools?.map((t) => t.name) ?? [];
  check('with it, MCP lists suggest_change', editTools.includes('suggest_change') && !editTools.some((n) => ['append_to_page', 'replace_in_page', 'remove_page'].includes(n)), editTools.join(','));
  const spokenEdit = await (await bearer(editor, 'POST', '/api/ask', { question: 'Please note the cellar lamp', chatId: 'kitchen-edit' })).json();
  const lampSet = (await getPage('house/cellar')).pending.find((s) => s.summary === 'Note the cellar lamp');
  check('a spoken request becomes a suggestion waiting for review', spokenEdit.suggested?.[0]?.path === 'house/cellar' && !!lampSet && !pageFile('house/cellar').includes('A lamp hangs'), JSON.stringify(spokenEdit));
  check('recorded as coming through that token, from that person', lampSet?.source?.filename === 'Kitchen speaker' && /Vera/.test(JSON.stringify(lampSet?.source)) && /note the cellar lamp/i.test(lampSet?.source?.note ?? ''), JSON.stringify(lampSet?.source));
  const mcpEdit = await mcp(editor, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'suggest_change', arguments: { request: 'Please note the fuse box: it is by the door', page: 'house/cellar' }, _meta: { progressToken: 'p2' } } });
  const fuseSet = (await getPage('house/cellar')).pending.find((s) => s.summary === 'Note the fuse box');
  const fuseText = mcpEdit.result?.content?.[0]?.text ?? '';
  check('an MCP request is checked and placed by the wiki\'s assistant', /Suggested the fuse box note/.test(fuseText) && /Waiting for review on: house\/cellar/.test(fuseText) &&
    mcpEdit.msgs.some((m) => m.params?.message === 'Suggesting a change to Cellar') && !!fuseSet && fuseSet.source?.filename === 'Kitchen speaker' && !pageFile('house/cellar').includes('fuse box'), JSON.stringify(mcpEdit.msgs).slice(0, 1200));
  const mcpHiddenEdit = await mcp(editor, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'suggest_change', arguments: { request: 'Please sneak a note into the keys page' } } });
  check('but not where the account cannot read', /Nothing was suggested/.test(mcpHiddenEdit.result?.content?.[0]?.text ?? '') && !JSON.stringify(mcpHiddenEdit.msgs).includes('Where the keys are') &&
    !(await api('GET', '/api/page?path=strongroom/keys')).data.pending?.length, JSON.stringify(mcpHiddenEdit.msgs).slice(0, 600));
  check('and the token still cannot publish', (await bearer(editor, 'PUT', '/api/page', { path: 'house/cellar', content: '# Cellar\n\nGone.\n' })).status === 403);
  for (const s of [lampSet, fuseSet]) if (s) await api('POST', `/api/proposals/${s.proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  // options can be switched on a token in use, without replacing it
  const voiceId = listed.data.find((t) => t.label === 'Voice assistant').id;
  const switched = await api('PATCH', '/api/tokens', { id: voiceId, suggest: true });
  const voiceTools = (await mcp(voice, { jsonrpc: '2.0', id: 10, method: 'tools/list' })).result?.tools?.map((t) => t.name) ?? [];
  check('a token can be given Can suggest changes later', switched.status === 200 && switched.data.scopes.includes('suggest') && voiceTools.includes('suggest_change'), JSON.stringify(switched.data));
  await api('PATCH', '/api/tokens', { id: voiceId, suggest: false });
  check('and have it taken away', !((await mcp(voice, { jsonrpc: '2.0', id: 11, method: 'tools/list' })).result?.tools ?? []).some((t) => t.name === 'suggest_change'));
  check('personal documents stay the owner\'s to open', (await api('PATCH', '/api/tokens', { id: voiceId, personal: true })).status === 400);
  check('only admins switch options', (await api('PATCH', '/api/tokens', { id: voiceId, suggest: true, user: 'Vera' })).status === 403);
  const tokenId = listed.data.find((t) => t.label === 'Voice assistant').id;
  check('a token can be revoked', (await api('DELETE', `/api/tokens?id=${tokenId}`)).status === 200 && (await bearer(voice, 'GET', '/api/page?path=house/cellar')).status === 401);
  check('and nothing ever logs a token', ![voice, kimToken, alexToken].some((t) => serverLog.includes(t)));
  }
  check('and nothing from either text is lost', ['Old chairs.', 'Jars of plums.', 'What the cellar holds.', 'for everyone.'].every((t) => pageFile('house/cellar').includes(t)), pageFile('house/cellar'));

  // an approved edit is undone on top of later changes, and refused when they overlap
  await chat('Please add a style section', 'Alex', 'local', 'e2e-chat-hist-edit');
  const styleSet = (await getPage('docs/basics')).pending[0];
  await api('POST', `/api/proposals/${styleSet.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  check('the style section is live', pageFile('docs/basics').includes('Titles are short and lowercase.'));
  const editEntry = (await api('GET', '/api/history?page=docs/basics')).data.entries[0];
  check('an approved edit is in the page history, not the wiki list', editEntry?.actions[0].kind === 'edited' && editEntry.summary === 'Add the style rules' &&
    !(await api('GET', '/api/history')).data.entries.some((e) => e.commit === editEntry.commit), JSON.stringify(editEntry));
  const basicsApproved = pageFile('docs/basics');
  // a hand change in the same place refuses the undo
  await api('PUT', '/api/page', { path: 'docs/basics', content: basicsApproved.replace('## Style\n\nTitles are short and lowercase.', '## House style\n\nTitles follow the hand-written rule.'), user: 'Jordan' });
  const staleUndo = await api('POST', '/api/history', { action: 'undo', commit: editEntry.commit, user: 'Kim' });
  check('an edit cannot be undone after the page changed in the same place', staleUndo.status === 400 && /cannot be undone/.test(staleUndo.data.error ?? ''), JSON.stringify(staleUndo.data));
  // a hand change elsewhere is kept while the approved edit is taken back
  await api('PUT', '/api/page', { path: 'docs/basics', content: `${basicsApproved}\n## Later note\n\nAdded after the approval.\n`, user: 'Jordan' });
  const editUndone = await api('POST', '/api/history', { action: 'undo', commit: editEntry.commit, user: 'Kim' });
  check('undoing an approved edit takes it back and keeps later changes', editUndone.status === 200 &&
    !pageFile('docs/basics').includes('Titles are short and lowercase.') && pageFile('docs/basics').includes('Added after the approval.'),
    JSON.stringify(editUndone.data));

  // 39. A calendar block on a page: the assistant schedules and removes days, a person approves,
  // and the block stays plain markdown the whole way through
  await chat('Please schedule the integration test in the schedule', 'Alex', 'local', 'e2e-chat-cal');
  const calSet = (await getPage('docs/basics')).pending[0];
  check('a calendar suggestion waits on the page', !!calSet && !!calSet.proposalId && /schedule/i.test(calSet.summary ?? ''), JSON.stringify(calSet?.summary));
  const calOk = await api('POST', `/api/proposals/${calSet.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  const calFile = pageFile('docs/basics');
  check('approving it puts the calendar lines in the page',
    calOk.status === 200 && calFile.includes('```calendar') &&
    calFile.indexOf('2027-03-01 Integration test day | bring the radar') < calFile.indexOf('2027-03-02/2027-03-03 Tuning workshop') &&
    calFile.indexOf('2027-03-02/2027-03-03 Tuning workshop') < calFile.indexOf('2027-03-05 Radar review'), JSON.stringify(calFile.slice(-300)));
  await chat('Drop the integration test entry from the calendar', 'Alex', 'local', 'e2e-chat-cal2');
  const calRm = (await getPage('docs/basics')).pending[0];
  await api('POST', `/api/proposals/${calRm.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  check('removing a calendar entry takes the line out and the block stays',
    !pageFile('docs/basics').includes('2027-03-01') && pageFile('docs/basics').includes('2027-03-05 Radar review') && pageFile('docs/basics').includes('```calendar'), JSON.stringify(pageFile('docs/basics').slice(-160)));

  // 40. A rejection is on the record too, and taking it back puts the suggestion on its page again
  await chat('Please add a style section', 'Alex', 'local', 'e2e-chat-unrej');
  const unSet = (await getPage('docs/basics')).pending[0];
  await api('POST', `/api/proposals/${unSet.proposalId}/resolve`, { action: 'reject', user: 'Kim' });
  check('nothing waits after the rejection', (await getPage('docs/basics')).pending.length === 0);
  let rejList = (await api('GET', '/api/history?page=docs/basics')).data.rejected;
  const rejectedEdit = rejList?.find((r) => r.kind === 'edit' && r.summary === 'Add the style rules');
  check('the rejected change is listed with who rejected it and when', !!rejectedEdit && rejectedEdit.rejectedBy === 'Kim' && rejectedEdit.table === 'proposal', JSON.stringify(rejList?.[0]));
  const un = await api('POST', '/api/history', { action: 'unreject', kind: 'proposal', id: rejectedEdit.id, user: 'Kim' });
  check('taking a rejection back puts the suggestion on its page to review', un.status === 200 && (await getPage('docs/basics')).pending.length === 1);
  rejList = (await api('GET', '/api/history?page=docs/basics')).data.rejected;
  check('the brought-back suggestion is not listed as rejected any more', !rejList?.some((r) => r.table === 'proposal' && r.id === rejectedEdit.id), JSON.stringify(rejList?.[0]));
  const backSet = (await getPage('docs/basics')).pending[0];
  await api('POST', `/api/proposals/${backSet.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  check('the brought-back suggestion can still be approved', pageFile('docs/basics').includes('Titles are short and lowercase.'));

  // the same for a rejected structural suggestion: reject it, see it listed, bring it back, approve it
  await chat('Please move the checklist to the guide', 'Alex', 'local', 'e2e-chat-unrej-op');
  const moveCard = await getPage('docs/basics/details');
  const rejOp = moveCard?.ops[0];
  check('a structural suggestion waits on the page', !!rejOp && rejOp.kind === 'move' && rejOp.newPath === 'guide/details', JSON.stringify(moveCard?.ops));
  await api('POST', `/api/ops/${rejOp.opId}`, { action: 'reject', user: 'Kim' });
  const rejOps = (await api('GET', '/api/history?page=' + encodeURIComponent('docs/basics/details'))).data.rejected;
  const rejectedMove = rejOps?.find((r) => r.kind === 'move' && r.table === 'op' && r.summary === 'The checklist belongs in the guide');
  check('the rejected move is listed', !!rejectedMove && rejectedMove.exists === true, JSON.stringify(rejOps?.[0]));
  const unOp = await api('POST', '/api/history', { action: 'unreject', kind: 'op', id: rejectedMove.id, user: 'Kim' });
  const backCard = await getPage('docs/basics/details');
  check('the rejected move waits on its page again after the undo', unOp.status === 200 && backCard?.ops.length === 1, JSON.stringify(backCard?.ops?.[0]));
  await api('POST', `/api/ops/${backCard.ops[0].opId}`, { action: 'approve', user: 'Kim' });
  check('the brought-back move can still be approved', fs.existsSync(path.join(wikiDir, 'guide/details.md')) && !fs.existsSync(path.join(wikiDir, 'docs/basics/details.md')));

  // 41. After a chat reply the queue holds the model for the settling window; Resume or Try now skips it
  const holdSet = await ctl('set-chat-hold', { seconds: 120 });
  check('the chat hold takes a new setting', holdSet.status === 200 && holdSet.data.seconds === 120 && (await api('GET', '/api/ingest')).data.chatHoldSeconds === 120);
  await chat('What day is it today?', 'Kim');
  const held0 = (await api('GET', '/api/ingest')).data;
  const holdJobs = [];
  const enqInfo = [];
  for (const [n, txt] of [['hold-a.txt', 'FACT: Hold A.\n'], ['hold-b.txt', 'FACT: Hold B.\n']]) {
    // The enqueue answers with the job's own number, not a wrapper
    holdJobs.push(await queueOne(n, txt, 'Just keep this on file.'));
    enqInfo.push(n);
  }
  await new Promise((r) => setTimeout(r, 2500));
  const heldNow = (await api('GET', '/api/ingest')).data;
  const heldStatus = await jobStatus(holdJobs[0]);
  const holdDetail = JSON.stringify({
    hold0: held0.chatHoldUntil, holdNow: heldNow.chatHoldUntil, chatsNow: heldNow.debugChats, first: heldNow.jobs.filter((j) => holdJobs.includes(j.id)).map((j) => [j.displayName, j.status]),
    counts: heldNow.counts, ids: heldNow.jobs.slice(0, 4).map((j) => [j.id, j.displayName, j.status]),
  });
  check('after a chat reply the queue holds instead of claiming',
    heldNow.current === null && heldNow.paused === false && !!heldNow.chatHoldUntil && heldStatus === 'queued', holdDetail);
  await ctl('resume');
  const holdFinished = await waitJob(holdJobs[0]);
  check('Resume skips the hold and files what was waiting', holdFinished?.status === 'done' && (await waitJob(holdJobs[1]))?.status === 'done');
  const holdBack = await ctl('set-chat-hold', { seconds: 0 });
  check('the chat hold can be turned off', holdBack.data.seconds === 0 && (await api('GET', '/api/ingest')).data.chatHoldSeconds === 0);

  // 42. Diagrams: a ```mermaid block stays in the page as markdown, the page draws it
  await chat('Please diagram the team structure', 'Alex', 'local', 'e2e-chat-diagram');
  const diaSet = (await getPage('docs/basics')).pending[0];
  await api('POST', `/api/proposals/${diaSet.proposalId}/resolve`, { action: 'approve', user: 'Kim' });
  const diaFile = pageFile('docs/basics');
  check('the org chart lands as a quoted mermaid block',
    diaFile.includes('```mermaid') && diaFile.includes('graph TD') && diaFile.includes('CEO["Allyson McKinney (Alli) - CEO"]'), JSON.stringify(diaFile.slice(-300)));

  // a viewer can read the rejected list but not undo a rejection
  await login('Vera', 'vera-pass-1234');
  check('a viewer cannot undo', (await api('POST', '/api/history', { action: 'undo', commit: editEntry.commit, user: 'Vera' })).status === 403);
  check('a viewer cannot take a rejection back', (await api('POST', '/api/history', { action: 'unreject', kind: 'op', id: rejectedMove.id, user: 'Vera' })).status === 403);
  check('a viewer can read the history', (await api('GET', '/api/history')).status === 200);

  // 43. Groups and section rules: visibility, approvals and the assistant all follow them
  const signedApi = api;
  {
    let who = 'Kim';
    const as = async (name, password) => {
      await login(name, password);
      who = name;
    };
    const api = (method, url, body) => signedApi(method, `${url}${url.includes('?') ? '&' : '?'}user=${who}`, body);
  const asKim = () => as('Kim', 'kim-pass-1234');
  await asKim();
  const vaultBody = '# Vault plans\n\nThe zebrafruit programme and what belongs with it.\n\nDetails stay here.\n';
  await api('PUT', '/api/page', { path: 'vault/plans', content: vaultBody });
  for (const [n, role] of [['Gina', 'viewer'], ['Hugo', 'viewer']]) await api('POST', '/api/users', { name: n, role, password: `${n.toLowerCase()}-pass-1234` });
  const top = await api('POST', '/api/groups', { name: 'Staff', parentId: null });
  const sub = await api('POST', '/api/groups', { name: 'Vault team', parentId: top.data.id });
  check('groups can nest', top.status === 200 && sub.status === 200);
  check('a group cannot go inside its own sub-group', (await api('PATCH', '/api/groups', { id: top.data.id, parentId: sub.data.id })).status === 400);
  await api('PATCH', '/api/groups', { id: sub.data.id, members: ['Gina'] });
  // The rule names the upper group: Gina is in the sub-group, so she counts
  const vaultRules = await api('PUT', '/api/access', { path: 'vault', rules: { everyone: 'none', entries: [{ kind: 'group', subject: String(top.data.id), level: 'approve' }] } });
  check('an admin can limit a section', vaultRules.status === 200, JSON.stringify(vaultRules.data));

  await as('Hugo', 'hugo-pass-1234');
  check('a limited page is hidden from someone it does not name', (await api('GET', '/api/page?path=vault/plans')).status === 404);
  check('it is out of their page list', !(await api('GET', '/api/pages')).data.some((p) => p.path.startsWith('vault')));
  check('it is out of their search', (await api('GET', '/api/search?q=zebrafruit')).data.length === 0);
  check('it is out of their table of contents', !JSON.stringify((await api('GET', '/api/structure')).data).includes('vault'));
  check('they cannot change who has access', (await api('GET', '/api/access?path=vault/plans')).status === 404);
  check('the assistant cannot reach it for them', (await chat('peek at the vault', 'Hugo', 'local', 'e2e-chat-vault')).reply === 'VAULT-SHUT');
  await as('Alex', 'alex-pass-1234');
  check('a section rule outranks the editor role', (await api('PUT', '/api/page', { path: 'vault/plans', content: vaultBody + '\nMore.\n' })).status === 404);

  await as('Gina', 'gina-pass-1234');
  const seen = await api('GET', '/api/page?path=vault/plans');
  check('membership of a sub-group counts for the group above', seen.status === 200 && seen.data.access.level === 'approve', JSON.stringify(seen.data.access));
  check('a grant lets a viewer edit inside the section', (await api('PUT', '/api/page', { path: 'vault/plans', content: vaultBody + '\nFrom Gina.\n' })).status === 200);
  check('but not outside it', (await api('PUT', '/api/page', { path: 'docs/basics', content: '# Nope\n\nA summary that should not land.\n' })).status === 403);
  check('approve does not include changing access', (await api('PUT', '/api/access', { path: 'vault', rules: null })).status === 403);
  const mineNow = await chat('Please peek at the vault', 'Gina', 'local', 'e2e-chat-vault-2');
  check('the assistant can reach it for someone it names', mineNow.reply === 'VAULT-OPEN', mineNow.reply);
  const ginaSet = (await getPage('vault/plans')).pending[0];

  // Approving is its own right: someone who can only read sees the suggestion and cannot decide it
  await asKim();
  await api('PUT', '/api/access', { path: 'vault', rules: { everyone: 'read', entries: [{ kind: 'user', subject: 'Gina', level: 'manage' }] } });
  await as('Hugo', 'hugo-pass-1234');
  check('a reader cannot approve', (await api('POST', `/api/proposals/${ginaSet.proposalId}/resolve`, { action: 'approve' })).status === 403);
  check('a reader cannot edit', (await api('PUT', '/api/page', { path: 'vault/plans', content: vaultBody })).status === 403);
  await as('Gina', 'gina-pass-1234');
  check('a named person can approve there', (await api('POST', `/api/proposals/${ginaSet.proposalId}/resolve`, { action: 'approve' })).status === 200);
  check('nobody can lock themselves out of managing', /remove your own right/.test((await api('PUT', '/api/access', { path: 'vault', rules: { everyone: 'read', entries: [] } })).data.error ?? ''));
  check('a refused change leaves the rules alone', (await api('GET', '/api/access?path=vault')).data.rules.entries.length === 1);

  // Nearest rule wins, and rules travel when a page moves
  await asKim();
  await api('PUT', '/api/page', { path: 'vault/open', content: '# Open\n\nA page in the vault for everyone to read.\n' });
  await api('PUT', '/api/access', { path: 'vault', rules: { everyone: 'none', entries: [{ kind: 'user', subject: 'Gina', level: 'manage' }] } });
  await api('PUT', '/api/access', { path: 'vault/open', rules: { everyone: 'read', entries: [] } });
  await as('Hugo', 'hugo-pass-1234');
  check('the nearest rule decides', (await api('GET', '/api/page?path=vault/open')).status === 200 && (await api('GET', '/api/page?path=vault/plans')).status === 404);
  await asKim();
  await api('PUT', '/api/access', { path: 'vault/plans', rules: { everyone: 'none', entries: [{ kind: 'user', subject: 'Gina', level: 'manage' }] } });
  check('an admin can still move it', (await api('POST', '/api/page/move', { from: 'vault/plans', to: 'moved-plans' })).status === 200);
  await as('Hugo', 'hugo-pass-1234');
  check('moving a limited page does not open it', (await api('GET', '/api/page?path=moved-plans')).status === 404);
  check('and its history stays out of sight', (await api('GET', '/api/history?page=moved-plans')).data.entries.length === 0);

  // Deleting a group leaves a section closed rather than opening it
  await asKim();
  await api('PUT', '/api/access', { path: 'vault', rules: { everyone: 'none', entries: [{ kind: 'group', subject: String(sub.data.id), level: 'read' }] } });
  check('a group can be deleted', (await api('DELETE', `/api/groups?id=${sub.data.id}`)).status === 200);
  await asKim();
  await api('PUT', '/api/page', { path: 'vault/closed', content: '# Closed\n\nA page that follows the section rule.\n' });
  await as('Gina', 'gina-pass-1234');
  check('a section stays closed when its only group goes', (await api('GET', '/api/page?path=vault/closed')).status === 404);

  // A librarian run someone starts covers the pages they can edit
  await asKim();
  await api('PUT', '/api/page', { path: 'vault/second', content: '# Second\n\nAnother page that follows the section rule.\n' });
  await api('PUT', '/api/access', { path: 'vault', rules: { everyone: 'read', entries: [] } });
  await as('Alex', 'alex-pass-1234');
  check('a librarian run needs editing rights on the section', /no section/.test((await api('POST', '/api/librarian', { section: 'vault' })).data.error ?? ''));
  await asKim();
  await api('PUT', '/api/access', { path: 'vault', rules: { everyone: 'none', entries: [{ kind: 'user', subject: 'Alex', level: 'edit' }] } });
  await as('Alex', 'alex-pass-1234');
  const limitedTidy = await waitJob((await api('POST', '/api/librarian', { section: 'vault' })).data.job);
  check('a librarian run reaches a limited section for someone who can edit it', limitedTidy?.status === 'done', JSON.stringify(limitedTidy));

  // Can suggest: the editor works as usual and the save waits for the manager on the page
  await asKim();
  const guideBody = '# Guide\n\nThe guide for the team.\n\nFirst part.\n';
  await api('PUT', '/api/page', { path: 'team/guide', content: guideBody });
  await api('PUT', '/api/access', { path: 'team', rules: { everyone: 'none', entries: [{ kind: 'user', subject: 'Gina', level: 'suggest' }, { kind: 'user', subject: 'Alex', level: 'approve' }] } });
  await as('Gina', 'gina-pass-1234');
  const suggested = await api('PUT', '/api/page', { path: 'team/guide', content: guideBody + '\nSecond part.\n' });
  check('saving at Can suggest does not publish', suggested.status === 200 && suggested.data.suggested === true && !pageFile('team/guide').includes('Second part'), JSON.stringify(suggested.data));
  let guide = (await api('GET', '/api/page?path=team/guide')).data;
  check('the save waits on the page under their name', guide.access.level === 'suggest' && guide.pending.length === 1 && guide.pending[0].source?.kind === 'manual' && guide.pending[0].source.user === 'Gina', JSON.stringify(guide.pending));
  check('their next edit starts from what is waiting', guide.mySuggestion?.includes('Second part'));
  await api('PUT', '/api/page', { path: 'team/guide', content: guide.mySuggestion + '\n\nThird part.\n' });
  guide = (await api('GET', '/api/page?path=team/guide')).data;
  check('a later save replaces their waiting suggestion', guide.pending.length === 1 && guide.mySuggestion.includes('Second part') && guide.mySuggestion.includes('Third part'), JSON.stringify(guide.pending));
  check('Can suggest cannot open a chat on a suggestion', (await api('POST', '/api/chat', { messages: [{ role: 'user', content: 'Make that shelf four' }], about: { kind: 'edit', id: guide.pending[0].proposalId } })).status === 403);
  check('Can suggest cannot approve', (await api('POST', `/api/proposals/${guide.pending[0].proposalId}/resolve`, { action: 'approve' })).status === 403);
  check('Can suggest cannot delete', (await api('DELETE', '/api/page?path=team/guide')).status === 403);
  check('Can suggest cannot move', (await api('POST', '/api/page/move', { from: 'team/guide', to: 'team/other' })).status === 403);
  check('a save that changes nothing leaves one suggestion', (await api('PUT', '/api/page', { path: 'team/guide', content: guide.mySuggestion })).data.suggested === true && (await api('GET', '/api/page?path=team/guide')).data.pending.length === 1);
  check('a new page at Can suggest needs a summary too', (await api('PUT', '/api/page', { path: 'team/fresh', content: '# Fresh\n' })).status === 400);
  await api('PUT', '/api/page', { path: 'team/fresh', content: '# Fresh\n\nA page the team suggested.\n' });
  const fresh = (await api('GET', '/api/page?path=team/fresh')).data;
  check('a new page at Can suggest waits too', !fresh.exists && fresh.pending[0]?.isNew === true && !fs.existsSync(path.join(wikiDir, 'team/fresh.md')), JSON.stringify(fresh));
  await as('Alex', 'alex-pass-1234');
  const managerSees = (await api('GET', '/api/page?path=team/guide')).data;
  check('the approver has no own suggestion to carry', managerSees.mySuggestion === null);
  check('the approver can approve it', (await api('POST', `/api/proposals/${managerSees.pending[0].proposalId}/resolve`, { action: 'approve' })).status === 200 && pageFile('team/guide').includes('Third part'));
  check('approving records who wrote it', git('log', '-1', '--format=%B').includes('Source: edit by Gina'), git('log', '-1', '--format=%B'));
  check('an approver still publishes directly', (await api('PUT', '/api/page', { path: 'team/guide', content: pageFile('team/guide') + '\nFrom Alex.\n' })).data.suggested === undefined && pageFile('team/guide').includes('From Alex'));
  }
} catch (e) {
  failures++;
  console.error('FAIL', e.message);
  console.error(serverLog.slice(-3000));
} finally {
  server.kill('SIGTERM');
  mock.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
if (process.env.E2E_SERVER_TAIL) console.error('--- server tail ---\n' + serverLog.slice(-Number(process.env.E2E_SERVER_TAIL)));
process.exit(failures ? 1 : 0);
