import type { ChatResponse } from '@/lib/types';

// What every chat in the browser needs to follow a request that runs on the server

// randomUUID needs https or localhost; getRandomValues also works over plain http on the network
export const randomHex = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

// Wait a while, then until the page is in view and online. Coming back to the page, or the
// connection returning, cuts the wait short; so does a stop.
export function whenBack(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('online', check);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const check = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) done();
    };
    const timer = setTimeout(check, ms);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('online', check);
    signal.addEventListener('abort', done);
  });
}

// Read the streamed reply: progress lines while the assistant works, then the result
// Null when the stream ended before the result: the connection dropped, not the run
export async function readReply(r: Response, signal: AbortSignal, onRun: (id: string) => void, onProgress: (text: string) => void): Promise<ChatResponse | null> {
  if (!r.body || !(r.headers.get('content-type') ?? '').includes('ndjson')) return r.json();
  const reader = r.body.getReader();
  signal.addEventListener('abort', () => void reader.cancel().catch(() => {}));
  const decoder = new TextDecoder();
  let buf = '';
  let result: ChatResponse | null = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const ev = JSON.parse(line);
      if (ev.type === 'run') onRun(ev.id);
      else if (ev.type === 'progress') onProgress(ev.text);
      else if (ev.type === 'done') result = ev;
      else if (ev.type === 'error') result = { reply: '', trace: [], proposed: [], error: ev.error };
    }
  }
  return result;
}
