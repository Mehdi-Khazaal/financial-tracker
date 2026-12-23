import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import type { Account, PayerAnswer, PaycheckPlan, PaycheckSource, PaydayLine, SavingsGoal } from '../../../types';
import { answerPayer, dismissPayday, tickPaycheckLine, untickPaycheckLine } from '../../../utils/api';
import { linkToReview } from '../../../lib/deepLinks';
import { useToast } from '../../../context/ToastContext';
import { dayLabel, dollars } from '../../analytics/format';
import { roomWarning, yearChoiceNote } from '../calculations/room';
import type { PaydayCardView } from '../calculations/payday';
import PaycheckPlanSheet from './PaycheckPlanSheet';

/**
 * The latest payday, worked through the plan: bills due before the next one,
 * each goal's share, and what is free. Ticking a line says the money was
 * moved; by default it also sets the amount aside for the goal in the line's
 * account. When that account does not hold the money yet, the card says so
 * and offers to mark it done without setting anything aside.
 *
 * A line into a retirement account has no button: it is done when the deposit
 * is recorded, so it points to Review instead.
 *
 * On the Dashboard (`dashboard`) the same card shows for a few days after a
 * paycheck and can be put away. `question` shows only what is asked about a
 * payer, for a new job whose first paychecks are not in the plan yet.
 */

interface Props {
  plan: PaycheckPlan | null;
  goals: SavingsGoal[];
  accounts: Account[];
  today: Date;
  onPlanChange: (plan: PaycheckPlan) => void;
  /** Ticking can change a goal's set-aside money; the page reloads goals. */
  onGoalsChanged: () => void;
  dashboard?: PaydayCardView;
}

export function daysUntil(iso: string, today: Date): number {
  const target = new Date(`${iso.slice(0, 10)}T00:00:00`);
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  return Math.round((target.getTime() - start.getTime()) / 86_400_000);
}

const relative = (days: number) =>
  days === 0 ? 'today' : days === 1 ? 'tomorrow' : days > 1 ? `in ${days} days` : `${-days} days ago`;

const errorMessage = (error: unknown): string | null => {
  const detail = (error as { response?: { status?: number; data?: { detail?: unknown } } })?.response;
  if (detail?.status !== 409) return null;
  const body = detail.data?.detail as { message?: string } | undefined;
  return body?.message ?? 'That account does not hold the money yet.';
};

const PaycheckPlanCard: React.FC<Props> = ({ plan, goals, accounts, today, onPlanChange, onGoalsChanged, dashboard }) => {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<number | null>(null);
  const [blocked, setBlocked] = useState<Record<number, string>>({});
  const [showBills, setShowBills] = useState(false);
  const [answering, setAnswering] = useState(false);

  if (!plan) return null;

  const latest = plan.latest;

  const tick = async (line: PaydayLine, setAside: boolean) => {
    if (!latest) return;
    setBusy(line.id);
    try {
      const res = await tickPaycheckLine(latest.date, line.id, setAside);
      setBlocked(prev => { const next = { ...prev }; delete next[line.id]; return next; });
      onPlanChange(res.data);
      if (setAside) onGoalsChanged();
    } catch (error) {
      const message = errorMessage(error);
      if (message) setBlocked(prev => ({ ...prev, [line.id]: message }));
      else toast.error('Could not mark that done');
    } finally {
      setBusy(null);
    }
  };

  const untick = async (line: PaydayLine) => {
    if (!latest) return;
    setBusy(line.id);
    try {
      const res = await untickPaycheckLine(line.ticked_on ?? latest.date, line.id);
      onPlanChange(res.data);
      if (line.set_aside) onGoalsChanged();
    } catch {
      toast.error('Could not undo that');
    } finally {
      setBusy(null);
    }
  };

  /** A write that answers with the plan and touches no money. */
  const send = async (request: () => Promise<{ data: PaycheckPlan }>, failure: string) => {
    setAnswering(true);
    try {
      onPlanChange((await request()).data);
    } catch {
      toast.error(failure);
    } finally {
      setAnswering(false);
    }
  };
  const answer = (payer: PaycheckSource, value: PayerAnswer) => send(() => answerPayer(payer, value), 'Could not save that');

  const ask = (payer: PaycheckSource, text: string, yes: [string, PayerAnswer], no: [string, PayerAnswer]) => (
    <li key={`${yes[1]}-${payer.merchant_key}`} className="py-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <p className="text-sm min-w-0" style={{ color: 'var(--fg)' }}>{text}</p>
      <div className="flex gap-2 shrink-0">
        {[yes, no].map(([label, value], index) => (
          <button key={value} type="button" disabled={answering} aria-label={`${label}: ${payer.name}`}
            className={`btn-ghost px-3 text-xs min-h-[44px] md:min-h-[34px]${index === 0 ? ' font-semibold' : ''}`}
            onClick={() => void answer(payer, value)}>
            {label}
          </button>
        ))}
      </div>
    </li>
  );
  const questions = [
    ...(plan.new_payers ?? []).map(p =>
      ask(p, `New regular deposit from ${p.name}. Is this a paycheck?`, ['Yes, add it', 'paycheck'], ['Not a paycheck', 'not_paycheck'])),
    ...(plan.quiet_payers ?? []).map(p =>
      ask(p, `${p.name} has not paid ${p.last_on ? `since ${dayLabel(p.last_on)}` : 'in the last six months'}. Take it out of the plan?`,
        ['Take it out', 'retire'], ['Keep it', 'keep'])),
  ];

  const sheet = (
    <PaycheckPlanSheet
      isOpen={editing}
      onClose={() => setEditing(false)}
      plan={plan}
      goals={goals}
      accounts={accounts}
      onSaved={onPlanChange}
    />
  );

  if (!plan.configured) {
    const names = plan.suggested_sources.map(s => s.name);
    return (
      <section className="pb-6" style={{ borderBottom: '1px solid var(--line)' }} aria-labelledby="paycheck-heading">
        <h2 className="section-title" id="paycheck-heading">Paycheck plan</h2>
        <p className="text-sm mt-1 max-w-xl" style={{ color: 'var(--muted)' }}>
          Split each paycheck before it gets spent: the bills due before the next payday, an amount for each goal, and what is left to spend.
          {names.length > 0 && ` ${names.join(' and ')} ${names.length === 1 ? 'looks' : 'look'} like ${names.length === 1 ? 'a paycheck' : 'paychecks'}.`}
        </p>
        <button type="button" className="btn-ghost px-4 mt-3 text-sm font-semibold min-h-[44px]" onClick={() => setEditing(true)}>
          Set up the plan
        </button>
        {sheet}
      </section>
    );
  }

  if (dashboard === 'question') {
    return (
      <section style={{ borderBottom: '1px solid var(--line)' }} aria-labelledby="paycheck-heading">
        <h2 className="section-title mb-1" id="paycheck-heading">Paycheck plan</h2>
        <ul className="row-list">{questions}</ul>
      </section>
    );
  }

  const free = Number(latest?.free ?? 0);
  const yearsOf = (line: PaydayLine) =>
    plan.investment_targets?.find(t => t.account_id === line.investment_account_id)?.years ?? [];

  const investmentNotes = (line: PaydayLine) => {
    const years = yearsOf(line);
    const warning = roomWarning(years, Number(line.amount) - Number(line.deposited ?? 0));
    const choice = warning ? null : yearChoiceNote(years);
    if (line.done || (!warning && !choice)) return null;
    return <p className="mt-1 text-xs" style={{ color: warning ? 'var(--warn)' : 'var(--muted)' }}>{warning ?? choice}</p>;
  };

  const status = (line: PaydayLine) => {
    if (line.investment_account_id != null) {
      const deposited = Number(line.deposited ?? 0);
      if (deposited <= 0) return 'Done when its deposit is added';
      return line.done
        ? <><span className="tabular-nums">{dollars(deposited)}</span> put in</>
        : <><span className="tabular-nums">{dollars(deposited)}</span> of <span className="tabular-nums">{dollars(Number(line.amount))}</span> put in</>;
    }
    if (line.done) return line.set_aside ? `Set aside in ${line.account_name}` : 'Done';
    return line.account_name ? `Into ${line.account_name}` : 'No account chosen';
  };

  return (
    // On the Dashboard the space between sections already ends the card.
    <section className={dashboard ? undefined : 'pb-6'} style={dashboard ? undefined : { borderBottom: '1px solid var(--line)' }} aria-labelledby="paycheck-heading">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1 mb-3">
        <div>
          <h2 className="section-title" id="paycheck-heading">
            {latest ? `Payday ${dayLabel(latest.date)}` : 'Paycheck plan'}
            {latest && <>{' '}<span className="font-mono tabular-nums ml-1">{dollars(Number(latest.amount))}</span></>}
          </h2>
          <p className="text-xs mt-0.5" style={{ color: 'var(--muted)' }}>
            {latest
              ? `Next payday ${dayLabel(latest.next_payday)}, ${relative(daysUntil(latest.next_payday, today))}`
              : `No paycheck from ${plan.sources.map(s => s.name).join(' or ')} in the last six months.`}
          </p>
        </div>
        <div className="flex items-center gap-4">
          <button type="button" className="section-link min-h-[44px] md:min-h-0" onClick={() => setEditing(true)}>Edit plan</button>
          {dashboard && latest && (
            <button type="button" className="section-link min-h-[44px] md:min-h-0" style={{ color: 'var(--muted)' }} disabled={answering}
              aria-label="Hide this payday" onClick={() => void send(() => dismissPayday(latest.date), 'Could not hide this')}>
              Hide
            </button>
          )}
        </div>
      </div>
      {questions.length > 0 && <ul className="row-list mb-3">{questions}</ul>}

      {latest && (
        <ul className="row-list">
          <li className="py-2.5">
            <button
              type="button"
              className="w-full flex items-center justify-between gap-3 text-left min-h-[36px]"
              onClick={() => setShowBills(v => !v)}
              aria-expanded={showBills}
              disabled={latest.bills.length === 0}
            >
              <span className="text-sm" style={{ color: 'var(--fg)' }}>
                Bills before {dayLabel(latest.next_payday)}
                {latest.bills.length > 0 && <span className="text-xs ml-2" style={{ color: 'var(--muted)' }}>{latest.bills.length} {showBills ? '▴' : '▾'}</span>}
              </span>
              <span className="font-mono tabular-nums text-sm" style={{ color: 'var(--fg)' }}>{dollars(Number(latest.bills_total))}</span>
            </button>
            {showBills && (
              <ul className="mt-2 space-y-1">
                {latest.bills.map((b, i) => (
                  <li key={`${b.name}-${b.date}-${i}`} className="flex justify-between text-xs" style={{ color: 'var(--muted)' }}>
                    <span>{b.name} · {b.paid ? `paid ${dayLabel(b.date)}` : b.overdue ? `overdue, was due ${dayLabel(b.date)}` : `due ${dayLabel(b.date)}`}</span>
                    <span className="font-mono tabular-nums">{dollars(Number(b.amount))}</span>
                  </li>
                ))}
              </ul>
            )}
          </li>

          {latest.lines.map(line => (
            <li key={line.id} className="py-2.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm truncate" style={{ color: 'var(--fg)', textDecoration: line.done ? 'line-through' : undefined }}>
                    {line.goal_name}
                  </p>
                  <p className="text-xs truncate" style={{ color: 'var(--muted)' }}>
                    {status(line)}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="font-mono tabular-nums text-sm" style={{ color: 'var(--fg)' }}>{dollars(Number(line.amount))}</span>
                  {line.investment_account_id != null ? (!line.done && (
                    <Link to={linkToReview()} className="btn-ghost px-3 text-xs font-semibold inline-flex items-center min-h-[44px] md:min-h-[34px]"
                      aria-label={`Review the deposit into ${line.goal_name}`}>
                      Review
                    </Link>
                  )) : line.done ? (
                    <button type="button" className="btn-ghost px-3 text-xs min-h-[44px] md:min-h-[34px]" disabled={busy === line.id}
                      onClick={() => void untick(line)} aria-label={`Undo ${line.goal_name}`}>
                      Undo
                    </button>
                  ) : (
                    <button type="button" className="btn-ghost px-3 text-xs font-semibold min-h-[44px] md:min-h-[34px]" disabled={busy === line.id}
                      onClick={() => void tick(line, line.account_id != null)} aria-label={`Mark ${line.goal_name} done`}>
                      {busy === line.id ? '…' : 'Mark done'}
                    </button>
                  )}
                </div>
              </div>
              {line.investment_account_id != null && investmentNotes(line)}
              {blocked[line.id] && !line.done && (
                <div className="mt-2 text-xs" role="status" style={{ color: 'var(--muted)' }}>
                  <p>{blocked[line.id]}</p>
                  <button type="button" className="section-link mt-1 min-h-[44px] md:min-h-0" onClick={() => void tick(line, false)}>
                    Mark done without setting aside
                  </button>
                </div>
              )}
            </li>
          ))}

          <li className="py-2.5 flex items-center justify-between gap-3">
            <span className="text-sm font-semibold" style={{ color: 'var(--fg)' }}>Left from this paycheck</span>
            <span className="font-mono tabular-nums text-sm font-semibold" style={{ color: free < 0 ? 'var(--neg)' : 'var(--fg)' }}>
              {free < 0 ? '−' : ''}{dollars(Math.abs(free))}
            </span>
          </li>
        </ul>
      )}
      {latest && free < 0 && (
        <p className="text-xs mt-2" style={{ color: 'var(--neg)' }}>
          The plan asks for more than this paycheck. Lower a share or move a bill.
        </p>
      )}
      {sheet}
    </section>
  );
};

export default PaycheckPlanCard;
