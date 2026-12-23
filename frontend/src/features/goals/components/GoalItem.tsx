import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import type { GoalRefundOption, Transaction } from '../../../types';
import { cleanDescription } from '../../../utils/api';
import { useToast } from '../../../context/ToastContext';
import { linkToAccountTransactions, linkToCollection } from '../../../lib/deepLinks';
import { dayLabel, dollars, plural } from '../../analytics/format';
import { errorText } from '../../collections/errors';
import { goalMoney } from '../../overview/calculations/goals';
import type { GoalPace, GoalProgress } from '../../portfolio/calculations/goals';
import { matchGoalRefund, setGoalCardPaid } from '../api';
import { leftToPay, returnedText } from '../calculations/pay';
import GoalBar from './GoalBar';
import GoalHistory from './GoalHistory';

/**
 * One goal in the list: its place in the plan, when it is reached and where its
 * money stands. Opened, it shows the rest: the schedule, where the money sits,
 * what it paid for, and what can be done with it.
 *
 * It refuses two things: a date the history cannot support, and alarm. "Behind
 * schedule" is a fact with an obvious remedy, not a failure.
 */

const PACE_COLORS: Record<GoalPace, string> = {
  complete: 'var(--pos)',
  overfunded: 'var(--pos)',
  'no-deadline': 'var(--muted)',
  emergency: 'var(--muted)',
  'date-passed': 'var(--warn)',
  ahead: 'var(--pos)',
  'on-track': 'var(--pos)',
  behind: 'var(--warn)',
  unknown: 'var(--muted)',
};

/** Refund offers put away on this device. They change nothing, so nothing is kept on the server. */
const DISMISSED_KEY = 'fintrack:goal-refunds-dismissed';
const dismissed = (): number[] => {
  try { const v = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
};

interface Props {
  progress: GoalProgress;
  /** Where it lands in the goal plan, in words; null when the plan is not known. */
  planLine?: string | null;
  /** Its place in the list, from 1. */
  position: number;
  count: number;
  isFocused?: boolean;
  isOpen: boolean;
  onToggle: () => void;
  /** Purchases in its collection that no goal has paid in full. */
  collectionPurchases?: Transaction[];
  moving?: boolean;
  onMove: (delta: -1 | 1) => void;
  onSetAside: () => void;
  onEdit: () => void;
  onSpend: () => void;
  onPay: (transaction: Transaction) => void;
  onWhatIf?: () => void;
  /** Delete, or archive once it has paid for something. */
  onRemove: () => void;
  onChanged: () => void;
}

const Fact: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div className="min-w-0">
    <dt className="text-xs mb-0.5" style={{ color: 'var(--muted)' }}>{label}</dt>
    <dd className="tabular-nums text-sm font-medium truncate" style={{ color: 'var(--fg)' }}>{value}</dd>
  </div>
);

const SHOWN_PURCHASES = 3;

const GoalItem: React.FC<Props> = ({
  progress, planLine = null, position, count, isFocused = false, isOpen, onToggle, collectionPurchases = [], moving = false,
  onMove, onSetAside, onEdit, onSpend, onPay, onWhatIf, onRemove, onChanged,
}) => {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [hidden, setHidden] = useState(dismissed);
  const [allPurchases, setAllPurchases] = useState(false);
  const { goal, presentation } = progress;
  const money = goalMoney(goal);
  const done = progress.pace === 'complete' || progress.pace === 'overfunded';
  const panelId = `goal-${goal.id}-details`;
  const holds = (goal.card_holds ?? []).filter(h => Number(h.amount) > 0);
  const refunds = (goal.refund_suggestions ?? []).filter(r => !hidden.includes(r.transaction_id));
  const reviews = goal.review_count ?? 0;

  const act = async (work: () => Promise<string>, failed: string) => {
    setBusy(true);
    try { toast.success(await work()); onChanged(); } catch (error) { toast.error(errorText(error, failed)); } finally { setBusy(false); }
  };
  const confirmRefund = (r: GoalRefundOption) => act(async () => {
    const { data } = await matchGoalRefund(goal.id, r.spend_id, r.transaction_id);
    return `Refund matched. ${returnedText(data)}`.trim();
  }, 'Could not match the refund. Nothing changed.');
  const notARefund = (id: number) => {
    const next = [...hidden, id].slice(-200);
    setHidden(next);
    try { localStorage.setItem(DISMISSED_KEY, JSON.stringify(next)); } catch { /* it is offered again next time */ }
  };

  const link = 'text-sm font-medium pressable shrink-0';
  const linkStyle = { color: 'var(--accent)', minHeight: 44, minWidth: 44 } as const;

  return (
    <li id={`goal-${goal.id}`} className="py-4" style={isFocused ? { boxShadow: 'inset 3px 0 0 var(--accent)', paddingLeft: 12 } : undefined}>
      <div className="flex items-start gap-3">
        <span className="tabular-nums text-sm w-5 shrink-0 text-right pt-0.5" style={{ color: 'var(--muted)' }}>{position}</span>
        <div className="min-w-0 flex-1">
          <button type="button" className="w-full text-left flex items-start justify-between gap-3" style={{ minHeight: 44 }}
            aria-expanded={isOpen} aria-controls={panelId} onClick={onToggle}>
            <span className="min-w-0">
              <span className="block text-base font-semibold break-words" style={{ color: 'var(--fg)' }}>
                {goal.name}
                {goal.is_emergency_fund && <span className="text-xs font-normal ml-2" style={{ color: 'var(--muted)' }}>emergency fund</span>}
              </span>
              <span className="block text-sm" style={{ color: planLine && !done ? 'var(--fg)' : PACE_COLORS[progress.pace] }}>
                {planLine && !done ? planLine : progress.paceLabel}
              </span>
            </span>
            <span className="shrink-0 flex items-center gap-2">
              <span className="tabular-nums text-sm font-semibold" style={{ color: 'var(--fg)' }}>
                {presentation.status === 'invalid' ? '—' : `${presentation.rawProgress.toFixed(0)}%`}
              </span>
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" className="w-4 h-4 transition-transform motion-reduce:transition-none"
                style={{ color: 'var(--muted)', transform: isOpen ? 'rotate(180deg)' : undefined }} aria-hidden="true">
                <path d="M5 8l5 5 5-5" />
              </svg>
            </span>
          </button>
        </div>
        {count > 1 && (
          <div className="flex gap-1 shrink-0">
            <button type="button" className="btn-ghost w-11 h-11 md:w-9 md:h-9 text-sm" disabled={moving || position === 1} onClick={() => onMove(-1)} aria-label={`Move ${goal.name} up`}>↑</button>
            <button type="button" className="btn-ghost w-11 h-11 md:w-9 md:h-9 text-sm" disabled={moving || position === count} onClick={() => onMove(1)} aria-label={`Move ${goal.name} down`}>↓</button>
          </div>
        )}
      </div>

      <div className="mt-2 pl-8">
        <GoalBar money={money} isEmergency={goal.is_emergency_fund}
          label={`${goal.name}: ${presentation.statusLabel}, ${presentation.rawProgress.toFixed(0)} percent of ${dollars(money.target)}. ${progress.paceLabel}.`} />

        {holds.map(h => (
          <div key={h.card_account_id} className="mt-2 flex items-center justify-between gap-3">
            <p className="text-sm" style={{ color: 'var(--fg)' }}>
              <span className="tabular-nums font-medium">{dollars(Number(h.amount))}</span> held for your card payment
              <span className="block text-xs" style={{ color: 'var(--muted)' }}>{h.card_name}. It frees up as you pay the card.</span>
            </p>
            <button type="button" className={link} style={linkStyle} disabled={busy} aria-label={`${h.card_name} is already paid`}
              onClick={() => { void act(async () => { await setGoalCardPaid(goal.id, h.card_account_id, true); return 'No longer held for the card'; }, 'Could not change that'); }}>
              Card already paid
            </button>
          </div>
        ))}

        {refunds.map(r => (
          <div key={r.transaction_id} className="mt-2 flex items-center justify-between gap-3">
            <p className="text-sm min-w-0" style={{ color: 'var(--fg)' }}>
              {dollars(Number(r.amount))} came back from {cleanDescription(r.description)} on {dayLabel(r.date)}. Is it a refund for this goal?
            </p>
            <span className="flex shrink-0">
              <button type="button" className={`${link} px-2`} style={linkStyle} disabled={busy} aria-label={`Yes, ${cleanDescription(r.description)} is a refund`} onClick={() => { void confirmRefund(r); }}>Yes</button>
              <button type="button" className={`${link} px-2`} style={{ ...linkStyle, color: 'var(--muted)' }} aria-label={`No, ${cleanDescription(r.description)} is not a refund`} onClick={() => notARefund(r.transaction_id)}>No</button>
            </span>
          </div>
        ))}

        {reviews > 0 && !isOpen && (
          <p className="text-sm mt-2" style={{ color: 'var(--fg)' }}>
            {plural(reviews, 'purchase')} changed after this goal paid for {reviews === 1 ? 'it' : 'them'}.
          </p>
        )}

        {isOpen && (
          <div id={panelId} className="mt-4 space-y-5">
            <p className="text-sm max-w-2xl" style={{ color: 'var(--muted)' }}>{progress.paceDetail}</p>

            <dl className="grid grid-cols-2 md:grid-cols-4 gap-x-4 gap-y-3">
              <Fact label="Target" value={dollars(progress.target)} />
              {progress.deadline && (
                <Fact label="Target date" value={new Date(`${progress.deadline}T00:00:00`).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })} />
              )}
              {!done && progress.requiredMonthly != null && <Fact label="Needed monthly" value={dollars(progress.requiredMonthly)} />}
              {!done && progress.projectedCompletion && progress.projectionAddsInformation && <Fact label="Reached in" value={progress.projectedCompletion} />}
            </dl>

            {goal.collection_id != null && (
              <section aria-label={`${goal.collection_name ?? 'Collection'} purchases`}>
                <p className="text-sm" style={{ color: 'var(--fg)' }}>
                  <Link to={linkToCollection(goal.collection_id)} className="font-medium" style={{ color: 'var(--accent)' }}>
                    {goal.collection_emoji ? <span aria-hidden="true">{goal.collection_emoji} </span> : null}{goal.collection_name ?? 'Its collection'}
                  </Link>
                  {' '}cost <span className="tabular-nums font-medium">{dollars(Number(goal.collection_total) || 0)}</span> in total,{' '}
                  <span className="tabular-nums font-medium">{dollars(money.used)}</span> paid from this goal,{' '}
                  <span className="tabular-nums font-medium">{dollars(money.setAside)}</span> still set aside.
                </p>
                {collectionPurchases.length > 0 && (
                  <>
                    <p className="form-label mt-3">Not paid from this goal yet</p>
                    <ul className="row-list">
                      {(allPurchases ? collectionPurchases : collectionPurchases.slice(0, SHOWN_PURCHASES)).map(t => (
                        <li key={t.id} className="flex items-center justify-between gap-3 py-1">
                          <p className="min-w-0 text-sm truncate" style={{ color: 'var(--fg)' }}>
                            {cleanDescription(t.description)}
                            <span className="block text-xs tabular-nums" style={{ color: 'var(--muted)' }}>{dayLabel(t.transaction_date)} · {dollars(leftToPay(t))}</span>
                          </p>
                          <button type="button" className={link} style={linkStyle} aria-label={`Pay ${cleanDescription(t.description)} from ${goal.name}`} onClick={() => onPay(t)}>Pay</button>
                        </li>
                      ))}
                    </ul>
                    {!allPurchases && collectionPurchases.length > SHOWN_PURCHASES && (
                      <button type="button" className={link} style={linkStyle} onClick={() => setAllPurchases(true)}>Show all {collectionPurchases.length}</button>
                    )}
                  </>
                )}
              </section>
            )}

            {(goal.spend_count ?? 0) > 0 && <GoalHistory goal={goal} onChanged={onChanged} />}

            {goal.allocations.length > 0 && (
              <section aria-label={`Where the money for ${goal.name} is`}>
                <p className="form-label">Set aside in</p>
                <ul className="row-list">
                  {goal.allocations.map(a => (
                    <li key={a.account_id}>
                      <Link to={linkToAccountTransactions(a.account_id)} className="row-link flex items-center justify-between gap-3 text-sm" style={{ minHeight: 44, color: 'var(--fg)' }}
                        aria-label={`${a.account_name}: ${dollars(Number(a.amount))} set aside. View transactions.`}>
                        <span className="truncate">{a.account_name}</span>
                        <span className="tabular-nums shrink-0">{dollars(Number(a.amount))}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <button type="button" onClick={onSpend} className="btn-gradient pressable" style={{ minHeight: 44 }}>Spend from goal</button>
              <button type="button" onClick={onSetAside} className="btn-ghost pressable" style={{ minHeight: 44 }}>Set money aside</button>
              {onWhatIf && !done && <button type="button" onClick={onWhatIf} className="btn-ghost pressable" style={{ minHeight: 44 }}>What would it take?</button>}
              <button type="button" onClick={onEdit} className="btn-ghost pressable" style={{ minHeight: 44 }} aria-label={`Edit goal ${goal.name}`}>Edit</button>
              <button type="button" onClick={onRemove} className="text-sm px-2" style={{ color: 'var(--muted)', minHeight: 44 }}
                aria-label={`${(goal.spend_count ?? 0) > 0 ? 'Archive' : 'Delete'} goal ${goal.name}`}>
                {(goal.spend_count ?? 0) > 0 ? 'Archive' : 'Delete'}
              </button>
            </div>
          </div>
        )}
      </div>
    </li>
  );
};

export default GoalItem;
