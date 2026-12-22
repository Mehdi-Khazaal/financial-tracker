import React, { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type { Account, InvestmentDepositCandidate, InvestmentMovement, InvestmentSummary } from '../types';
import {
  addInvestmentDeposit, addInvestmentTrade, addPayrollContribution, deleteAccount, deleteInvestmentTrade, getInvestmentAccount,
  removeInvestmentMovement, removePayrollContribution, setContributionYear, cleanDescription,
} from '../utils/api';
import { AppShell, PageLayout } from '../components/layout/AppShell';
import LoadErrorBanner from '../components/LoadErrorBanner';
import ProgressBar from '../components/ProgressBar';
import { useToast } from '../context/ToastContext';
import { linkToInvestmentsTab } from '../lib/deepLinks';
import { MINUS, dayLabel, dollars, percent } from '../features/analytics/format';
import {
  ESTIMATE_NOTE, PAYROLL_LABELS, PUT_IN_NOTE, idleCashLabel, meterAmounts, meterClosed, meterDetail, meterPercent, negativeCashNote, num,
  yearChoiceLabel,
} from '../features/investments/calculations';
import TradeSheet from '../features/investments/components/TradeSheet';

// Opened by a tap, so it loads on first open.
const EditAccountModal = React.lazy(() => import('../components/modals/EditAccountModal'));
const PayrollSheet = React.lazy(() => import('../features/investments/components/PayrollSheet'));

/**
 * One investment account (a Roth IRA, a 401(k)): what was put in, how it is
 * split across funds, deposits still waiting to be added, the yearly limit
 * and the history of deposits and trades.
 *
 * Market value never appears. The owner tracks what they put in, because that
 * is the money they could take back out; Fidelity shows the growth.
 */

const errorText = (err: unknown, fallback: string): string => {
  const detail = (err as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail;
  return typeof detail === 'string' ? detail : fallback;
};

/** A destructive control that asks for a second tap instead of a browser dialog. */
const ConfirmButton: React.FC<{ label: string; confirmLabel: string; onConfirm: () => void; ariaLabel: string; disabled?: boolean }> = ({
  label, confirmLabel, onConfirm, ariaLabel, disabled,
}) => {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), 4000);
    return () => window.clearTimeout(timer);
  }, [armed]);
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => (armed ? onConfirm() : setArmed(true))}
      aria-label={armed ? `${confirmLabel}: ${ariaLabel}` : ariaLabel}
      className="text-xs font-medium px-2.5 rounded-lg shrink-0 min-h-[36px]"
      style={armed
        ? { color: 'var(--neg)', border: '1px solid var(--neg)' }
        : { color: 'var(--muted)', border: '1px solid var(--line)' }}
    >
      {armed ? confirmLabel : label}
    </button>
  );
};

/** What the Edit sheet needs, from the summary: the balance is what was put in. */
const asAccount = (summary: InvestmentSummary): Account => ({
  id: summary.account_id,
  user_id: 0,
  name: summary.name,
  type: 'capital',
  balance: num(summary.put_in),
  credit_limit: null,
  currency: 'USD',
  investment_kind: summary.kind,
  created_at: '',
  updated_at: '',
});

const InvestmentPage: React.FC = () => {
  const { id } = useParams();
  const accountId = Number(id);
  const toast = useToast();
  const navigate = useNavigate();
  const [summary, setSummary] = useState<InvestmentSummary | null>(null);
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [addingPayroll, setAddingPayroll] = useState(false);
  const [tradeSide, setTradeSide] = useState<'buy' | 'sell' | null>(null);

  const load = useCallback(async () => {
    if (!Number.isInteger(accountId) || accountId <= 0) {
      setNotFound(true);
      setLoading(false);
      return;
    }
    setFailed(false);
    try {
      const res = await getInvestmentAccount(accountId);
      setSummary(res.data);
      setNotFound(false);
    } catch (err: unknown) {
      if ((err as { response?: { status?: number } })?.response?.status === 404) setNotFound(true);
      else setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [accountId]);

  useEffect(() => { void load(); }, [load]);

  /** Run a write that answers with the fresh summary. */
  const write = async (key: string, run: () => Promise<{ data: InvestmentSummary }>, success: string, failure: string) => {
    setBusy(key);
    try {
      const res = await run();
      setSummary(res.data);
      toast.success(success);
    } catch (err) {
      toast.error(errorText(err, failure));
    } finally {
      setBusy(null);
    }
  };

  const removeAccount = async () => {
    if (!summary) return;
    const ok = await toast.confirm(
      `Delete ${summary.name}? Its buys and sales go with it. Your bank rows stay as they are.`,
      { title: 'Delete account', danger: true, confirmLabel: 'Delete' },
    );
    if (!ok) return;
    setBusy('delete');
    try {
      await deleteAccount(summary.account_id);
      toast.success(`Deleted ${summary.name}`);
      navigate(linkToInvestmentsTab());
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      toast.error(status === 409
        ? 'It still has deposits. Undo them under "Deposits and withdrawals" first.'
        : errorText(err, 'Could not delete this account'));
    } finally {
      setBusy(null);
    }
  };

  const addDeposit = (candidate: InvestmentDepositCandidate, year?: number) => write(
    `add-${candidate.transaction_id}`,
    () => addInvestmentDeposit(accountId, candidate.transaction_id, year),
    `Added ${dollars(num(candidate.amount))}${year ? ` for ${year}` : ''}`,
    'Could not add this deposit',
  );

  if (loading) {
    return (
      <AppShell>
        <PageLayout>
          <div className="max-w-4xl mx-auto px-4 md:px-8 pt-6 space-y-3" aria-busy="true" aria-label="Loading investment account">
            <div className="h-16 rounded-xl animate-pulse" style={{ backgroundColor: 'var(--elev-1)' }} />
            <div className="h-40 rounded-xl animate-pulse" style={{ backgroundColor: 'var(--elev-1)' }} />
          </div>
        </PageLayout>
      </AppShell>
    );
  }

  if (notFound || (!summary && !failed)) {
    return (
      <AppShell>
        <PageLayout>
          <div className="max-w-xl mx-auto px-4 pt-16 text-center">
            <p className="text-sm font-semibold" style={{ color: 'var(--fg)' }}>This investment account doesn't exist</p>
            <p className="text-xs mt-1.5" style={{ color: 'var(--muted)' }}>It may have been deleted, or it is another kind of account.</p>
            <Link to={linkToInvestmentsTab()} className="inline-block mt-4 text-sm font-semibold" style={{ color: 'var(--accent)' }}>
              ← Portfolio
            </Link>
          </div>
        </PageLayout>
      </AppShell>
    );
  }

  if (!summary) {
    return (
      <AppShell>
        <PageLayout>
          <div className="max-w-xl mx-auto px-4 pt-10">
            <LoadErrorBanner message="This investment account could not be loaded." onRetry={() => void load()} />
          </div>
        </PageLayout>
      </AppShell>
    );
  }

  const putIn = num(summary.put_in);
  const cash = num(summary.cash);
  const before = num(summary.before_tracking);
  const idle = idleCashLabel(summary);
  const negative = negativeCashNote(summary);
  const estimated = summary.limit_years.some(m => m.limit_estimated);
  const payroll = summary.payroll ?? [];
  const deposits = summary.movements.filter(m => num(m.amount) > 0);

  const movementLabel = (m: InvestmentMovement) => {
    const inbound = num(m.amount) > 0;
    const note = m.note ? cleanDescription(m.note) : '';
    return `${inbound ? 'From' : 'To'} ${m.other_account_name}${note && note !== m.other_account_name ? ` · ${note}` : ''}`;
  };

  return (
    <AppShell>
      <PageLayout>
        <div className="max-w-4xl mx-auto px-4 md:px-8 pt-5 md:pt-8 pb-10 space-y-8">
          {/* ── Header ── */}
          <div className="product-page-header topbar-safe flex-wrap gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <Link
                to={linkToInvestmentsTab()}
                className="w-10 h-10 rounded-full flex items-center justify-center shrink-0 pressable"
                style={{ backgroundColor: 'var(--elev-sub)', color: 'var(--muted)' }}
                aria-label="Back to Portfolio"
              >
                <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                  <path fillRule="evenodd" d="M12.707 5.293a1 1 0 010 1.414L9.414 10l3.293 3.293a1 1 0 01-1.414 1.414l-4-4a1 1 0 010-1.414l4-4a1 1 0 011.414 0z" clipRule="evenodd" />
                </svg>
              </Link>
              <div className="min-w-0">
                <h1 className="product-page-title truncate" title={summary.name}>{summary.name}</h1>
                <p className="text-xs mt-0.5" style={{ color: 'var(--muted)' }}>{summary.kind_label}</p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button type="button" onClick={() => setEditing(true)} className="header-action text-sm">Edit</button>
              {summary.positions.length > 0 && (
                <button type="button" onClick={() => setTradeSide('sell')} className="header-action text-sm">Record a sale</button>
              )}
              <button type="button" onClick={() => setTradeSide('buy')} className="header-action text-sm">Record a buy</button>
            </div>
          </div>

          {failed && <LoadErrorBanner message="This account could not be refreshed." onRetry={() => void load()} />}

          {/* ── What was put in, and where it is ── */}
          <section aria-labelledby="investment-put-in-heading" className="pb-7" style={{ borderBottom: '1px solid var(--line)' }}>
            <h2 className="text-[13px] font-medium mb-2" id="investment-put-in-heading" style={{ color: 'var(--muted)' }}>Put in</h2>
            <p className="value-display" style={{ fontSize: 'clamp(2.25rem, 5vw, 3rem)', letterSpacing: '-0.025em' }}>
              {dollars(putIn)}
            </p>
            <p className="text-xs mt-1.5" style={{ color: 'var(--dim)' }}>
              {PUT_IN_NOTE}. It counts in your net worth, never in available to spend or your emergency fund.
            </p>

            <div className="row-list mt-5">
              {summary.positions.map(p => (
                <div key={p.symbol} className="flex items-center justify-between gap-3 py-2.5">
                  <p className="font-mono text-sm font-semibold" style={{ color: 'var(--fg)' }}>{p.symbol}</p>
                  <p className="font-mono tabular-nums text-sm" style={{ color: 'var(--fg)' }}>
                    {dollars(num(p.amount))}
                    {putIn > 0 && (
                      <span className="ml-2 text-xs" style={{ color: 'var(--dim)' }}>{percent((num(p.amount) / putIn) * 100, 0, true)}</span>
                    )}
                  </p>
                </div>
              ))}
              <div className="flex items-center justify-between gap-3 py-2.5">
                <p className="text-sm" style={{ color: 'var(--muted)' }}>Cash, not invested yet</p>
                <p className="font-mono tabular-nums text-sm" style={{ color: cash < 0 ? 'var(--neg)' : 'var(--muted)' }}>
                  {cash < 0 ? MINUS : ''}{dollars(cash)}
                </p>
              </div>
            </div>
            {summary.positions.length === 0 && putIn > 0 && (
              <p className="text-xs mt-2" style={{ color: 'var(--dim)' }}>
                Bought a fund? Record the buy so Fintrack knows how your money is split.
              </p>
            )}
            {idle && <p className="text-xs mt-2 tabular-nums" style={{ color: 'var(--warn)' }}>{idle}. Record the buy once you invest it.</p>}
            {negative && <p className="text-xs mt-2" style={{ color: 'var(--muted)' }}>{negative}</p>}
          </section>

          {/* ── Bank withdrawals that look like deposits here ── */}
          {summary.deposits_to_add.length > 0 && (
            <section aria-labelledby="investment-to-add-heading">
              <h2 className="section-title" id="investment-to-add-heading">Deposits to add</h2>
              <p className="text-xs mt-0.5 mb-2" style={{ color: 'var(--muted)' }}>
                Your bank shows this money going out. Adding it counts it here, and it stays out of your spending.
              </p>
              <ul className="row-list">
                {summary.deposits_to_add.map(candidate => {
                  const key = `add-${candidate.transaction_id}`;
                  const years = [...candidate.years].sort((a, b) => b - a);
                  return (
                    <li key={candidate.transaction_id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium truncate" style={{ color: 'var(--fg)' }}>
                          From {candidate.account_name}
                          <span className="font-mono tabular-nums ml-2">{dollars(num(candidate.amount))}</span>
                        </p>
                        <p className="text-xs truncate" style={{ color: 'var(--dim)' }}>
                          {dayLabel(candidate.date)} · {cleanDescription(candidate.description) || 'Bank withdrawal'}
                        </p>
                      </div>
                      <div className="flex gap-2 shrink-0">
                        {years.length > 1 ? years.map(year => (
                          <button
                            key={year}
                            type="button"
                            className="btn-ghost px-3 text-xs font-semibold min-h-[44px] md:min-h-[34px]"
                            disabled={busy != null}
                            onClick={() => void addDeposit(candidate, year)}
                          >
                            {busy === key ? 'Adding…' : `Add for ${year}`}
                          </button>
                        )) : (
                          <button
                            type="button"
                            className="btn-ghost px-3 text-xs font-semibold min-h-[44px] md:min-h-[34px]"
                            disabled={busy != null}
                            aria-label={`Add ${dollars(num(candidate.amount))} from ${candidate.account_name} on ${dayLabel(candidate.date)}`}
                            onClick={() => void addDeposit(candidate)}
                          >
                            {busy === key ? 'Adding…' : 'Add'}
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {/* ── The yearly limit (IRAs) ── */}
          {summary.limit_years.length > 0 && (
            <section aria-labelledby="investment-limit-heading">
              <h2 className="section-title mb-3" id="investment-limit-heading">Yearly limit</h2>
              <div className="space-y-5">
                {summary.limit_years.map(meter => (
                  <div key={meter.year}>
                    <div className="flex items-baseline justify-between gap-2 mb-1.5 text-sm">
                      <span className="font-medium" style={{ color: 'var(--fg)' }}>{meter.year}</span>
                      <span className="font-mono tabular-nums text-xs" style={{ color: 'var(--muted)' }}>{meterAmounts(meter)}</span>
                    </div>
                    <ProgressBar
                      value={meterPercent(meter)}
                      semantics="progress"
                      colorAuto={num(meter.over) <= 0}
                      color={num(meter.over) > 0 ? 'var(--neg)' : undefined}
                      height={6}
                      label={`${meter.year} contributions: ${meterAmounts(meter)}`}
                    />
                    <p className="text-xs mt-1.5 tabular-nums" style={{ color: num(meter.over) > 0 ? 'var(--neg)' : 'var(--dim)' }}>
                      {meterDetail(meter)}
                      {num(meter.remaining) > 0 && !meterClosed(meter) && ` · ${dollars(num(meter.remaining))} of room left`}
                    </p>
                  </div>
                ))}
              </div>
              <p className="text-xs mt-3" style={{ color: 'var(--dim)' }}>
                The limit covers all of your IRAs together. A year stays open until the tax deadline, usually April 15, so deposits from January to mid-April can count for the year before. Taking money out does not give back room.
              </p>
              {estimated && <p className="text-xs mt-1" style={{ color: 'var(--dim)' }}>{ESTIMATE_NOTE}</p>}
            </section>
          )}

          {/* ── 401(k) money that never reaches the bank ── */}
          {(summary.kind === '401k' || payroll.length > 0) && (
            <section aria-labelledby="investment-payroll-heading">
              <div className="flex items-baseline justify-between gap-3 mb-1">
                <h2 className="section-title" id="investment-payroll-heading">From your paychecks</h2>
                {summary.kind === '401k' && (
                  <button type="button" className="section-link min-h-[44px]" onClick={() => setAddingPayroll(true)}>Add a contribution</button>
                )}
              </div>
              {payroll.length === 0 ? (
                <p className="text-sm py-3" style={{ color: 'var(--muted)' }}>
                  Money taken from your pay before it lands, and what your employer adds. Your bank never shows it, so add it here.
                </p>
              ) : (
                <ul className="row-list">
                  {payroll.map(c => (
                    <li key={c.id} className="flex items-center gap-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm" style={{ color: 'var(--fg)' }}>{PAYROLL_LABELS[c.kind]}</p>
                        <p className="text-xs" style={{ color: 'var(--dim)' }}>{dayLabel(c.date)}</p>
                      </div>
                      <p className="font-mono tabular-nums text-sm shrink-0" style={{ color: 'var(--fg)' }}>+{dollars(num(c.amount))}</p>
                      <ConfirmButton
                        label="Undo"
                        confirmLabel="Remove"
                        ariaLabel={`Undo ${PAYROLL_LABELS[c.kind].toLowerCase()} of ${dollars(num(c.amount))} on ${dayLabel(c.date)}`}
                        disabled={busy != null}
                        onConfirm={() => void write(
                          `payroll-${c.id}`,
                          () => removePayrollContribution(accountId, c.id),
                          'Removed',
                          'Could not remove this',
                        )}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {/* ── Deposits and withdrawals ── */}
          <section aria-labelledby="investment-movements-heading">
            <h2 className="section-title mb-2" id="investment-movements-heading">Deposits and withdrawals</h2>
            {summary.movements.length === 0 && before === 0 ? (
              <p className="text-sm py-3" style={{ color: 'var(--muted)' }}>
                No deposits yet. When your bank shows money going to this account, it appears above to add, or use Transfer on the Accounts page.
              </p>
            ) : (
              <ul className="row-list">
                {summary.movements.map(m => {
                  const amount = num(m.amount);
                  const inbound = amount > 0;
                  return (
                    <li key={m.transfer_id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm truncate" style={{ color: 'var(--fg)' }}>{movementLabel(m)}</p>
                        <p className="text-xs" style={{ color: 'var(--dim)' }}>
                          {dayLabel(m.date)}
                          {inbound && m.years.length <= 1 && m.year != null && ` · counts for ${m.year}`}
                        </p>
                      </div>
                      {inbound && m.years.length > 1 && (
                        <span className="text-xs flex items-center gap-1.5 shrink-0" style={{ color: 'var(--muted)' }}>
                          <select
                            className="input-dark py-1 text-xs w-auto"
                            value={m.year ?? m.years[0]}
                            disabled={busy != null}
                            aria-label={`${yearChoiceLabel(m.years)}: tax year for the deposit on ${dayLabel(m.date)}`}
                            onChange={event => void write(
                              `year-${m.transfer_id}`,
                              () => setContributionYear(accountId, m.transfer_id, Number(event.target.value)),
                              `Now counts for ${event.target.value}`,
                              'Could not change the year',
                            )}
                          >
                            {[...m.years].sort((a, b) => b - a).map(year => <option key={year} value={year}>For {year}</option>)}
                          </select>
                        </span>
                      )}
                      <p className="font-mono tabular-nums text-sm shrink-0" style={{ color: inbound ? 'var(--fg)' : 'var(--muted)' }}>
                        {inbound ? '+' : MINUS}{dollars(amount)}
                      </p>
                      <ConfirmButton
                        label="Undo"
                        confirmLabel="Remove"
                        ariaLabel={`Undo the ${inbound ? 'deposit' : 'withdrawal'} of ${dollars(amount)} on ${dayLabel(m.date)}`}
                        disabled={busy != null}
                        onConfirm={() => void write(
                          `remove-${m.transfer_id}`,
                          () => removeInvestmentMovement(accountId, m.transfer_id),
                          'Removed',
                          'Could not remove this',
                        )}
                      />
                    </li>
                  );
                })}
                {before !== 0 && (
                  <li className="flex items-center justify-between gap-3 py-2.5">
                    <p className="text-sm" style={{ color: 'var(--muted)' }}>Put in before Fintrack</p>
                    <p className="font-mono tabular-nums text-sm" style={{ color: 'var(--muted)' }}>{dollars(before)}</p>
                  </li>
                )}
              </ul>
            )}
            {deposits.some(m => m.from_bank_row) && (
              <p className="text-xs mt-2" style={{ color: 'var(--dim)' }}>
                Undoing a deposit added from your bank keeps the bank's row, still filed as a transfer.
              </p>
            )}
          </section>

          {/* ── Trades ── */}
          <section aria-labelledby="investment-trades-heading">
            <h2 className="section-title mb-2" id="investment-trades-heading">Buys and sales</h2>
            {summary.trades.length === 0 ? (
              <p className="text-sm py-3" style={{ color: 'var(--muted)' }}>
                None recorded. After you buy a fund, record the dollar amount here.
              </p>
            ) : (
              <ul className="row-list">
                {summary.trades.map(trade => {
                  const amount = num(trade.amount);
                  return (
                    <li key={trade.id} className="flex items-center gap-3 py-2.5">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm" style={{ color: 'var(--fg)' }}>
                          {amount > 0 ? 'Bought' : 'Sold'} <span className="font-mono font-semibold">{trade.symbol}</span>
                        </p>
                        <p className="text-xs" style={{ color: 'var(--dim)' }}>{dayLabel(trade.traded_on)}</p>
                      </div>
                      <p className="font-mono tabular-nums text-sm shrink-0" style={{ color: 'var(--fg)' }}>{dollars(amount)}</p>
                      <ConfirmButton
                        label="Delete"
                        confirmLabel="Delete"
                        ariaLabel={`Delete the ${amount > 0 ? 'buy' : 'sale'} of ${trade.symbol} for ${dollars(amount)} on ${dayLabel(trade.traded_on)}`}
                        disabled={busy != null}
                        onConfirm={() => void write(
                          `trade-${trade.id}`,
                          () => deleteInvestmentTrade(accountId, trade.id),
                          'Trade deleted',
                          'Could not delete this trade',
                        )}
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-4" style={{ borderTop: '1px solid var(--line)' }}>
            <p className="text-xs min-w-0 flex-1" style={{ color: 'var(--dim)' }}>
              Fintrack tracks what you put in. Your provider's balance also includes growth and dividends, so it will read higher over time.
            </p>
            <button
              type="button"
              onClick={() => void removeAccount()}
              disabled={busy != null}
              className="text-xs font-medium px-2.5 rounded-lg shrink-0 min-h-[36px]"
              style={{ color: 'var(--muted)', border: '1px solid var(--line)' }}
            >
              Delete account
            </button>
          </div>
        </div>
      </PageLayout>

      <React.Suspense fallback={null}>
        {editing && (
          <EditAccountModal
            isOpen={editing}
            onClose={() => setEditing(false)}
            onSuccess={() => { void load(); }}
            account={asAccount(summary)}
          />
        )}
        {addingPayroll && (
          <PayrollSheet
            isOpen
            onClose={() => setAddingPayroll(false)}
            onSave={async contribution => {
              const res = await addPayrollContribution(accountId, contribution);
              setSummary(res.data);
              toast.success(`Added ${dollars(contribution.amount)}`);
            }}
          />
        )}
      </React.Suspense>

      <TradeSheet
        isOpen={tradeSide != null}
        onClose={() => setTradeSide(null)}
        positions={summary.positions}
        cash={cash}
        initialSide={tradeSide ?? 'buy'}
        onSave={async trade => {
          const res = await addInvestmentTrade(accountId, trade);
          setSummary(res.data);
          toast.success(trade.side === 'buy' ? `Recorded ${trade.symbol} buy` : `Recorded ${trade.symbol} sale`);
        }}
      />
    </AppShell>
  );
};

export default InvestmentPage;
