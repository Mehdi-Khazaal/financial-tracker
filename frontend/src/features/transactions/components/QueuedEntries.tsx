import React, { Suspense, lazy, useState } from 'react';
import { useToast } from '../../../context/ToastContext';
import { useQueuedMutations } from '../../../hooks/useQueuedMutations';
import { discard, flush, type QueuedMutation } from '../../../utils/mutationQueue';
import { cleanDescription } from '../../../utils/api';
import { dollars } from '../../analytics/format';
import type { Transaction } from '../../../types';

const AddTransactionModal = lazy(() => import('../../../components/modals/AddTransactionModal'));

type Entry = QueuedMutation<any, Transaction>;

const status = (entry: Entry) => {
  if (entry.failed) return entry.lastError ?? 'The server did not accept this entry.';
  return entry.attempts > 1 || navigator.onLine === false ? 'Waiting to send' : 'Saving…';
};

/**
 * Entries typed here that the server does not have yet. Kept apart from the
 * ledger, and out of every total, until it does. One the server refused stays
 * with its reason until it is corrected or discarded.
 */
const QueuedEntries: React.FC<{ className?: string }> = ({ className = '' }) => {
  const toast = useToast();
  const entries = useQueuedMutations<Transaction>('transaction.create') as Entry[];
  const [editing, setEditing] = useState<Entry | null>(null);
  const refused = entries.filter(e => e.failed).length;

  const throwAway = async (entry: Entry) => {
    const ok = await toast.confirm(
      entry.firstSentAt && !entry.failed
        ? 'Discard this entry? It has been sent, so it may still show up in your transactions.'
        : 'Discard this entry?',
      { danger: true },
    );
    if (ok) await discard(entry.id);
  };

  return (
    <>
      {entries.length > 0 && (
        <section className={className} aria-labelledby="queued-entries-heading">
          <div className="flex items-center justify-between gap-3">
            <h2 className="section-title" id="queued-entries-heading">
              {refused === entries.length ? 'Not saved' : 'Waiting to send'}
            </h2>
            {entries.some(e => !e.failed && e.attempts > 1) && (
              <button type="button" className="section-link" style={{ minHeight: 44 }} onClick={() => { void flush(); }}>Send now</button>
            )}
          </div>
          <ul style={{ borderBottom: '1px solid var(--line)' }}>
            {entries.map(entry => (
              <li key={entry.id} className="py-3" style={{ borderTop: '1px solid var(--line)' }}>
                <div className="flex items-baseline justify-between gap-3">
                  <p className="text-sm font-medium truncate" style={{ color: 'var(--fg)' }}>
                    {cleanDescription(entry.snapshot.description) || 'No description'}
                  </p>
                  <p className="font-mono tabular-nums text-sm shrink-0" style={{ color: 'var(--fg)' }}>
                    {Number(entry.snapshot.amount) > 0 ? '+' : ''}{dollars(Math.abs(Number(entry.snapshot.amount)))}
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-x-3">
                  <p className="text-xs min-w-0 flex-1" style={{ color: entry.failed ? 'var(--neg)' : 'var(--muted)' }}>{status(entry)}</p>
                  <div className="flex shrink-0">
                    {entry.failed && (
                      <button type="button" className="px-3 text-sm font-semibold" style={{ color: 'var(--accent)', minHeight: 44 }} onClick={() => setEditing(entry)}>Edit</button>
                    )}
                    <button type="button" className="pl-3 text-sm" style={{ color: 'var(--muted)', minHeight: 44 }} onClick={() => { void throwAway(entry); }}>Discard</button>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {editing && (
        <Suspense fallback={null}>
          <AddTransactionModal isOpen entry={editing} onClose={() => setEditing(null)} onSuccess={() => {}} />
        </Suspense>
      )}
    </>
  );
};

export default QueuedEntries;
