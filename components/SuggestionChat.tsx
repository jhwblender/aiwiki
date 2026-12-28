'use client';
import { useEffect, useRef, useState } from 'react';
import type { ChatMsg, ChatResponse } from '@/lib/types';
import Md from './Md';
import { randomHex, readReply, whenBack } from './chatRun';

type Msg = ChatMsg & { error?: boolean };
type Saved = { chatId: string; msgs: Msg[]; run?: string; at: number };

const PREFIX = 'wiki-suggestion-chat:';
const KEEP = 30;

function load(key: string): Saved {
  try {
    const s = JSON.parse(localStorage.getItem(PREFIX + key) || 'null');
    if (s?.chatId) return s;
  } catch {}
  return { chatId: randomHex(), msgs: [], at: Date.now() };
}

// Chats of suggestions decided long ago make room for new ones
function save(key: string, s: Saved) {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify({ ...s, msgs: s.msgs.slice(-40), at: Date.now() }));
    const all = Object.keys(localStorage).filter((k) => k.startsWith(PREFIX));
    if (all.length <= KEEP) return;
    const age = (k: string) => JSON.parse(localStorage.getItem(k) || '{}').at ?? 0;
    for (const k of all.sort((a, b) => age(a) - age(b)).slice(0, all.length - KEEP)) localStorage.removeItem(k);
  } catch {}
}

// A small chat about one suggestion. It is remembered under the suggestion's key, which stays the
// same when the assistant revises the suggestion, so the conversation carries on.
export default function SuggestionChat({
  chatKey,
  about,
  onChanged,
  onClose,
}: {
  chatKey: string;
  about: { kind: 'edit' | 'op'; id: number; hunk?: number };
  onChanged: () => void;
  onClose: () => void;
}) {
  const saved = useRef<Saved | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const reader = useRef<AbortController | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);

  const keep = (change: Partial<Saved>) => {
    saved.current = { ...saved.current!, ...change };
    save(chatKey, saved.current);
    setMsgs(saved.current.msgs);
  };

  useEffect(() => {
    saved.current = load(chatKey);
    setMsgs(saved.current.msgs);
    // An answer still on its way when this last closed
    const run = saved.current.run;
    if (run) void follow(run, () => reconnect(run));
    else areaRef.current?.focus({ preventScroll: true });
    // Closing only stops listening; the request carries on at the wiki
    return () => reader.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatKey]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [msgs, status]);

  const reconnect = (run: string) => fetch(`/api/chat/runs/${run}`, { cache: 'no-store', signal: reader.current?.signal });

  async function follow(run: string, open: () => Promise<Response>) {
    const controller = new AbortController();
    reader.current = controller;
    setStatus('Thinking');
    let wait = 1000;
    for (;;) {
      let d: ChatResponse | null = null;
      try {
        const r = await open();
        d =
          r.status === 404
            ? { reply: '', trace: [], proposed: [], error: 'Your message did not get an answer. Send it again.' }
            : await readReply(r, controller.signal, (id) => (run = id), (t) => setStatus(t));
      } catch {}
      if (controller.signal.aborted) return;
      if (d) {
        const answer: Msg = d.error ? { role: 'assistant', content: d.error === 'Stopped.' ? 'Stopped.' : d.error, error: true } : { role: 'assistant', content: d.reply };
        keep({ msgs: [...saved.current!.msgs, answer], run: undefined });
        setStatus(null);
        onChanged();
        return;
      }
      setStatus('Waiting for the connection');
      await whenBack(wait, controller.signal);
      if (controller.signal.aborted) return;
      wait = Math.min(wait * 2, 30000);
      open = () => reconnect(run);
    }
  }

  function send() {
    const text = input.trim();
    if (!text || status !== null) return;
    const run = randomHex();
    keep({ msgs: [...saved.current!.msgs, { role: 'user', content: text }], run });
    setInput('');
    let provider: string | undefined;
    try {
      provider = localStorage.getItem('wiki-provider') || undefined;
    } catch {}
    const body = JSON.stringify({
      stream: true,
      runId: run,
      messages: saved.current!.msgs.filter((m) => !m.error).map(({ role, content }) => ({ role, content })),
      provider,
      chatId: saved.current!.chatId,
      about,
    });
    void follow(run, () => fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: reader.current?.signal }));
  }

  function stop() {
    const run = saved.current?.run;
    if (run) void fetch(`/api/chat/runs/${run}/stop`, { method: 'POST' });
    setStatus('Stopping');
  }

  return (
    <section className="suggestion-chat" aria-label="Chat about this suggestion">
      {(msgs.length > 0 || status !== null) && (
        <div className="suggestion-chat-log" ref={logRef}>
          {msgs.map((m, i) => (
            <div key={i} className={`msg ${m.role}${m.error ? ' err' : ''}`}>
              {m.role === 'assistant' && !m.error ? <Md>{m.content}</Md> : <p className="plain-text">{m.content}</p>}
            </div>
          ))}
          {status !== null && (
            <div className="msg assistant live" aria-live="polite">
              <div className="live-head">
                <span className="live-dot" aria-hidden="true" />
                <span>{status}</span>
                <span className="spacer" />
                <button className="btn quiet small" onClick={stop}>
                  Stop
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      <div className="suggestion-chat-input">
        <textarea
          ref={areaRef}
          rows={2}
          value={input}
          aria-label="Message about this suggestion"
          placeholder="Ask about this suggestion, or say what to change"
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            // As in the assistant: Enter sends, except on touch screens
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !window.matchMedia('(pointer: coarse)').matches) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="actions">
          <button className="btn quiet small" onClick={onClose}>
            Close chat
          </button>
          <button className="btn primary small" disabled={status !== null || !input.trim()} onClick={send}>
            Send
          </button>
        </div>
      </div>
    </section>
  );
}
