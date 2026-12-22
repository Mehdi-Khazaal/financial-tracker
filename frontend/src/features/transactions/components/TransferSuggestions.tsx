import React, { useCallback, useEffect, useState } from 'react';
import type { Account, TransferSuggestion } from '../../../types';
import { addInvestmentDeposit, getTransferSuggestions, markTransfers, cleanDescription } from '../../../utils/api';
import { shortDay } from '../../../utils/date';
import { yearsForDeposit } from '../../investments/calculations';
import { useToast } from '../../../context/ToastContext';
import { dollars } from '../../analytics/format';
import BottomSheet from '../../../components/BottomSheet';

/**
 * "Moves between your accounts" — the top of the Review tab.
 *
 * Card payments and moves to savings used to be deleted after import, because
 * filed as anything else they counted as spending. Deleting them broke every
 * account's history. The server finds rows that look like these moves
 * (`services/transfer_suggestions.py`); this lists them, and filing one under
 * Transfer keeps it in the ledger while leaving it out of every total.
 *
 * On a phone this is one row that opens a sheet: the list used to take the
 * screen and leave the queue below it 28px high.
 *
 * Nothing changes until the user taps. A row the user files under anything
 * else simply stops being suggested.
 *
 * Money sent to a Roth IRA or other investment account is offered as "Add to
 * <account>": that files the bank row as a transfer *and* counts it as a
 * deposit there. Between January 1 and April 15 a deposit may count for the
 * year before, so the button splits into one per year.
 */

const PREVIEW = 3;

interface Props {
  accounts: Account[];
  /** Called after rows were filed, so the page reloads its transactions. */
  onChanged: () => void;
}

const accountName = (accounts: Account[], id: number | null | undefined) =>
  accounts.find(a => a.id === id)?.name ?? null;


export function describeMove(s: TransferSuggestion, accounts: Account[]): string {
  const from = accountName(accounts, s.from_account_id);
  const to = accountName(accounts, s.to_account_id);
  if (from && to) return `${from} → ${to}`;
  if (to) return `Into ${to}`;
  if (from) return `Out of ${from}`;
  return cleanDescription(s.descriptions[0] ?? '') || 'Transfer';
}

const TransferSuggestions: React.FC<Props> = ({ accounts, onChanged }) => {
  const toast = useToast();
  const [items, setItems] = useState<TransferSuggestion[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await getTransferSuggestions();
      setItems(Array.isArray(res.data) ? res.data : []);
    } catch {
      // Suggestions are a convenience on top of Review; without them the
      // page still works, so a failure stays quiet.
      setItems([]);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const addToAccount = async (s: TransferSuggestion, key: string, year?: number) => {
    if (s.to_account_id == null) return;
    setBusy(key);
    try {
      await addInvestmentDeposit(s.to_account_id, s.transaction_ids[0], year);
      const name = accountName(accounts, s.to_account_id) ?? 'the account';
      toast.success(`Added to ${name}${year ? ` for ${year}` : ''}`);
      await load();
      onChanged();
    } catch (err: unknown) {
      const detail = (err as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail;
      toast.error(typeof detail === 'string' ? detail : 'Could not add this deposit');
    } finally {
      setBusy(null);
    }
  };

  const mark = async (ids: number[], key: string, count: number) => {
    setBusy(key);
    try {
      await markTransfers(ids);
      toast.success(count === 1 ? 'Marked as a transfer' : `Marked ${count} as transfers`);
      await load();
      onChanged();
    } catch {
      toast.error('Could not mark these as transfers');
    } finally {
      setBusy(null);
    }
  };

  if (items.length === 0) return null;

  // Deposits into an investment account are left out of "Mark all": filed as
  // a plain transfer they would not be counted in the account.
  const markable = items.filter(s => s.reason !== 'investment-deposit');
  const allIds = markable.flatMap(s => s.transaction_ids);

  const explanation = 'These look like money moving between your own accounts. As transfers they stay in your history but never count as spending or income.';
  const markAll = markable.length > 1 && (
    <button
      type="button"
      className="btn-ghost px-3 text-xs font-semibold min-h-[44px] md:min-h-[34px]"
      disabled={busy != null}
      onClick={() => void mark(allIds, 'all', markable.length)}
    >
      {busy === 'all' ? 'Marking…' : `Mark all ${markable.length} as transfers`}
    </button>
  );
  const list = (shown: TransferSuggestion[]) => (
      <ul className="row-list">
        {shown.map(s => {
          const key = s.transaction_ids.join('-');
          return (
            <li key={key} className="flex items-center gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium truncate" style={{ color: 'var(--fg)' }}>
                  {describeMove(s, accounts)}
                  <span className="font-mono tabular-nums ml-2" style={{ color: 'var(--fg)' }}>{dollars(Number(s.amount))}</span>
                </p>
                <p className="text-xs truncate" style={{ color: 'var(--dim)' }}>
                  {shortDay(s.date)} · {s.detail}
                </p>
              </div>
              {s.reason === 'investment-deposit' && s.to_account_id != null ? (
                <div className="flex gap-2 shrink-0">
                  {(() => {
                    const years = s.years?.length ? s.years : yearsForDeposit(s.date, { fromBank: true });
                    const target = accountName(accounts, s.to_account_id) ?? 'account';
                    if (years.length === 1) {
                      return (
                        <button
                          type="button"
                          className="btn-ghost px-3 text-xs font-semibold min-h-[44px] md:min-h-[34px]"
                          disabled={busy != null}
                          aria-label={`Add ${dollars(Number(s.amount))} to ${target}`}
                          onClick={() => void addToAccount(s, key)}
                        >
                          {busy === key ? 'Adding…' : `Add to ${target}`}
                        </button>
                      );
                    }
                    return years.map(year => (
                      <button
                        key={year}
                        type="button"
                        className="btn-ghost px-3 text-xs font-semibold min-h-[44px] md:min-h-[34px]"
                        disabled={busy != null}
                        aria-label={`Add ${dollars(Number(s.amount))} to ${target} for ${year}`}
                        onClick={() => void addToAccount(s, `${key}-${year}`, year)}
                      >
                        {busy === `${key}-${year}` ? 'Adding…' : `Add for ${year}`}
                      </button>
                    ));
                  })()}
                </div>
              ) : (
                <button
                  type="button"
                  className="btn-ghost px-3 text-xs font-semibold shrink-0 min-h-[44px] md:min-h-[34px]"
                  disabled={busy != null}
                  aria-label={`Mark ${describeMove(s, accounts)} ${dollars(Number(s.amount))} as a transfer`}
                  onClick={() => void mark(s.transaction_ids, key, 1)}
                >
                  {busy === key ? 'Marking…' : 'Mark as transfer'}
                </button>
              )}
            </li>
          );
        })}
      </ul>
  );

  return (
    <>
    <button
      type="button"
      className="md:hidden mx-3 mb-2 px-3 shrink-0 flex items-center justify-between gap-3 text-left"
      style={{ minHeight: 48, borderTop: '1px solid var(--line)', borderBottom: '1px solid var(--line)' }}
      onClick={() => setSheetOpen(true)}
      aria-haspopup="dialog"
    >
      <span className="text-sm" style={{ color: 'var(--fg)' }}>
        {items.length === 1 ? '1 move' : `${items.length} moves`} to check
      </span>
      <span className="section-link" aria-hidden="true">Review →</span>
    </button>
    <BottomSheet isOpen={sheetOpen} onClose={() => setSheetOpen(false)} title="Moves between your accounts">
      <div className="px-5 pb-6">
        <p className="text-sm mb-3" style={{ color: 'var(--muted)' }}>{explanation}</p>
        {markAll}
        {list(items)}
      </div>
    </BottomSheet>
    <section className="hidden md:block mx-4 mb-3 shrink-0" aria-labelledby="transfer-suggestions-heading">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 mb-2">
        <div className="min-w-0">
          <h2 className="section-title" id="transfer-suggestions-heading">
            Moves between your accounts
            <span className="font-mono tabular-nums ml-2 text-[13px]" style={{ color: 'var(--muted)' }}>{items.length}</span>
          </h2>
          <p className="text-xs mt-0.5" style={{ color: 'var(--muted)' }}>
            {explanation}
          </p>
        </div>
        {markAll}
      </div>

      {list(expanded ? items : items.slice(0, PREVIEW))}

      {items.length > PREVIEW && (
        <button
          type="button"
          className="section-link mt-2 min-h-[44px] md:min-h-0"
          onClick={() => setExpanded(v => !v)}
          aria-expanded={expanded}
        >
          {expanded ? 'Show fewer' : `Show all ${items.length}`}
        </button>
      )}
    </section>
    </>
  );
};

export default TransferSuggestions;
