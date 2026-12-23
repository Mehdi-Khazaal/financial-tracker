import React, { useEffect, useId, useState } from 'react';
import type { TagCount } from '../../../types';
import { getTags } from '../../../utils/api';

/**
 * The tags on one transaction: a tap takes one off, "+ Tag" adds one. Tags in
 * use elsewhere are offered as you type, so the same word is not spelled twice.
 * Each change is saved at once; it moves no money.
 */
interface Props {
  tags: string[];
  /** Resolves false when it was not saved. */
  onSave: (tags: string[]) => Promise<boolean>;
}

const OFFERED = 6;
const has = (tags: string[], name: string) => tags.some(tag => tag.toLowerCase() === name.toLowerCase());

const TagEditor: React.FC<Props> = ({ tags, onSave }) => {
  const inputId = useId();
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState('');
  const [known, setKnown] = useState<TagCount[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!adding) return undefined;
    let left = false;
    getTags()
      .then(res => { if (!left) setKnown(Array.isArray(res.data) ? res.data : []); })
      .catch(() => { /* only suggestions */ });
    return () => { left = true; };
  }, [adding]);

  const save = async (next: string[]) => {
    setBusy(true);
    const ok = await onSave(next);
    setBusy(false);
    return ok;
  };

  const add = async (raw: string) => {
    const name = raw.trim().replace(/^#/, '').trim();
    if (!name || has(tags, name)) { setText(''); return; }
    if (await save([...tags, name])) setText('');
  };

  const typed = text.trim().replace(/^#/, '').toLowerCase();
  const offered = known.filter(t => !has(tags, t.name) && t.name.toLowerCase().includes(typed)).slice(0, OFFERED);
  const chip = 'pill inline-flex items-center gap-1.5 min-h-[36px] disabled:opacity-50';

  return (
    <div role="group" aria-label="Tags">
      <p className="label mb-2">Tags</p>
      <div className="flex flex-wrap gap-2">
        {tags.map(tag => (
          <button key={tag} type="button" className={chip} disabled={busy} aria-label={`Remove tag ${tag}`}
            style={{ backgroundColor: 'var(--elev-sub)', color: 'var(--fg)' }}
            onClick={() => { void save(tags.filter(t => t !== tag)); }}>
            #{tag}<span aria-hidden="true" style={{ color: 'var(--muted)' }}>×</span>
          </button>
        ))}
        {!adding && (
          <button type="button" className={chip} onClick={() => setAdding(true)}
            style={{ color: 'var(--accent)', border: '1px dashed var(--line-strong)' }}>
            + Tag
          </button>
        )}
      </div>
      {adding && (
        <div className="mt-2">
          <div className="flex gap-2">
            <label className="sr-only" htmlFor={inputId}>New tag</label>
            <input id={inputId} type="text" className="input-dark flex-1 min-w-0" value={text} maxLength={40} autoFocus autoComplete="off" autoCapitalize="none"
              placeholder="e.g. work, gift" onChange={e => setText(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void add(text); } }} />
            <button type="button" className="btn-gradient px-4 min-h-[44px]" disabled={busy || !text.trim()} onClick={() => { void add(text); }}>Add</button>
            <button type="button" className="btn-ghost px-3 min-h-[44px]" onClick={() => { setAdding(false); setText(''); }}>Done</button>
          </div>
          {offered.length > 0 && (
            <div className="flex flex-wrap gap-2 mt-2" role="group" aria-label="Tags you use">
              {offered.map(t => (
                <button key={t.name} type="button" className={chip} disabled={busy} aria-label={`Add tag ${t.name}`}
                  style={{ color: 'var(--muted)', border: '1px solid var(--line-strong)' }} onClick={() => { void add(t.name); }}>
                  #{t.name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default TagEditor;
