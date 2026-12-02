'use client';
import { useEffect, useMemo, useRef, useState } from 'react';
import { titleOf } from './PlaceDialog';
import { usePages } from './WikiContext';

// Picking a page to link, instead of typing [[page/path]]. The link keeps working when the
// page moves, wherever it sits now. A web address can be linked from the same place.

// What people type as an address, made into one a browser opens: www.example.com gains https://
export function webAddress(typed: string): string | null {
  const t = typed.trim();
  if (!t || /\s/.test(t)) return null;
  if (/^(https?:\/\/|mailto:)/i.test(t)) return t;
  if (/^[^@/]+@[^@/]+\.[a-z]{2,}$/i.test(t)) return 'mailto:' + t;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/.*)?$/i.test(t)) return 'https://' + t;
  return null;
}

export default function LinkDialog({
  self,
  onCancel,
  onPick,
  onPickAddress,
}: {
  self?: string;
  onCancel: () => void;
  onPick: (path: string) => void;
  onPickAddress: (url: string) => void;
}) {
  const pages = usePages();
  const [filter, setFilter] = useState('');
  const [address, setAddress] = useState('');
  const [addressNote, setAddressNote] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  // Every page, in tree order like the place picker
  const items = useMemo(() => {
    const list = [...pages.values()].map((p) => ({ path: p.path, title: p.title, depth: p.path.split('/').length - 1 }));
    const key = (p: string) => p.split('/').map((_, i, a) => titleOf(pages, a.slice(0, i + 1).join('/')).toLowerCase()).join('\u0000');
    return list.sort((a, b) => key(a.path).localeCompare(key(b.path)));
  }, [pages]);

  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? items.filter((p) => p.title.toLowerCase().includes(needle) || p.path.toLowerCase().includes(needle))
    : items;

  function linkAddress() {
    const url = webAddress(address);
    if (url) onPickAddress(url);
    else setAddressNote('That does not look like a web address. Try one like https://example.com.');
  }

  return (
    <dialog ref={dialog} className="place-dialog" onClose={onCancel}>
      <form method="dialog" onSubmit={(e) => e.preventDefault()}>
        <h2>Add a link</h2>
        <p className="small-text muted">Select words in the page first and they become the link.</p>
        <div className="link-address">
          <input
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
              setAddressNote('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                linkAddress();
              }
            }}
            placeholder="Web address, like https://example.com"
            aria-label="Web address"
            inputMode="url"
          />
          <button type="button" className="btn small" onClick={linkAddress}>
            Link address
          </button>
        </div>
        {addressNote && <p className="small-text field-note">{addressNote}</p>}
        <h3 className="link-or">Or link a wiki page</h3>
        {items.length > 8 && (
          <input className="link-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Find a page" autoFocus aria-label="Find a page" />
        )}
        <ul className="place-list link-list" aria-label="Pages">
          {shown.length ? (
            shown.map((p) => (
              <li key={p.path} style={{ paddingLeft: filter ? 0 : p.depth * 16 }}>
                <button type="button" onClick={() => onPick(p.path)}>
                  {p.title}
                  {p.path === self && <span className="muted"> (this page)</span>}
                  {p.path !== p.title.toLowerCase() && p.path !== p.title && <span className="muted small-text"> — {p.path}</span>}
                </button>
              </li>
            ))
          ) : (
            <li className="muted pad">No page matches.</li>
          )}
        </ul>
        <div className="editor-bar">
          <button type="button" className="btn quiet" onClick={onCancel}>
            Cancel
          </button>
        </div>
        <p className="small-text muted">The link keeps working if the page moves.</p>
      </form>
    </dialog>
  );
}