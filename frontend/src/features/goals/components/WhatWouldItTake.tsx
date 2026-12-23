import React, { useEffect, useMemo, useState } from 'react';
import type { SavingsGoal } from '../../../types';
import { shortDay } from '../../../utils/date';
import BottomSheet from '../../../components/BottomSheet';
import { goalDeadline } from '../../overview/calculations/goals';
import { dollars } from '../../analytics/format';
import { describePlannedGoal } from '../../portfolio/calculations/goalPlan';
import type { GoalPlanData } from '../../portfolio/calculations/goalPlanData';
import { extraToMakeIt, finishDate, planWhatIf, type WhatIf } from '../calculations/planner';

/**
 * Try numbers on the goal plan and watch every finish date move. Nothing is
 * saved: "Use this" opens the usual goal form with the numbers filled in.
 */

export interface GoalDraft { goal: SavingsGoal; target: number; deadline: string | null; }

interface Props {
  isOpen: boolean;
  onClose: () => void;
  data: GoalPlanData;
  goals: SavingsGoal[];
  goalId: number | null;
  today: Date;
  onUse: (draft: GoalDraft) => void;
}

const nextMonth = (today: Date) => {
  const d = new Date(Date.UTC(today.getFullYear(), today.getMonth() + 1, 1));
  return d.toISOString().slice(0, 7);
};

const WhatWouldItTake: React.FC<Props> = ({ isOpen, onClose, data, goals, goalId, today, onUse }) => {
  const perPaycheck = data.paydaysPerMonth > 0;
  const [chosen, setChosen] = useState<number | null>(goalId);
  const [extra, setExtra] = useState(0);
  const [per, setPer] = useState<WhatIf['per']>(perPaycheck ? 'paycheck' : 'month');
  const [target, setTarget] = useState('');
  const [deadline, setDeadline] = useState('');
  const [newPay, setNewPay] = useState(false);
  const [payFrom, setPayFrom] = useState(nextMonth(today));
  const [pay, setPay] = useState('');

  const goal = goals.find(g => g.id === chosen) ?? null;

  const start = (g: SavingsGoal | null) => {
    setChosen(g?.id ?? null);
    setExtra(0);
    setTarget(g ? String(Number(g.target_amount)) : '');
    setDeadline(g ? goalDeadline(g) ?? '' : '');
  };

  useEffect(() => {
    if (!isOpen) return;
    start(goals.find(g => g.id === goalId) ?? goals[0] ?? null);
    setPer(perPaycheck ? 'paycheck' : 'month');
    setNewPay(false);
    setPayFrom(nextMonth(today));
    setPay('');
    // Only on opening: a reload behind the sheet must not wipe what was typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, goalId]);

  const canChangePay = data.monthlySaving != null && data.monthlyIncome != null;
  const payAmount = parseFloat(pay);
  const input: WhatIf | null = useMemo(() => (goal ? {
    goalId: goal.id,
    extra,
    per,
    target: parseFloat(target) > 0 ? parseFloat(target) : null,
    deadline: deadline || null,
    takeHome: newPay && canChangePay && payAmount >= 0 && /^\d{4}-\d{2}$/.test(payFrom) ? { from: payFrom, amount: payAmount } : null,
  } : null), [goal, extra, per, target, deadline, newPay, canChangePay, payAmount, payFrom]);

  const plan = useMemo(() => (input ? planWhatIf(data, goals, input, today) : null), [data, goals, input, today]);
  const needed = useMemo(() => (input ? extraToMakeIt(data, goals, input, today) : null), [data, goals, input, today]);

  if (!goal || !plan || !input) return null;

  const now = new Map(data.plan.goals.map(p => [p.goal.id, p]));
  const planned = plan.goals.find(p => p.goal.id === goal.id);
  const each = per === 'paycheck' ? 'paycheck' : 'month';
  const missesDate = planned?.status === 'late' || planned?.status === 'date-passed';
  const reachable = missesDate ? finishDate(planned, today) : null;

  const use = () => onUse({ goal, target: input.target ?? Number(goal.target_amount), deadline: input.deadline });

  return (
    <BottomSheet isOpen={isOpen} onClose={onClose} title="What would it take?" placement="side"
      footer={(
        <>
          <button type="button" onClick={onClose} className="btn-ghost pressable flex-1">Close</button>
          <button type="button" onClick={use} className="btn-gradient pressable flex-1">Use this</button>
        </>
      )}>
      <div className="px-5 pb-6 space-y-6">
        <p className="text-sm" style={{ color: 'var(--muted)' }}>Try some numbers. Nothing is saved until you use them.</p>

        {goals.length > 1 && (
          <div>
            <label className="form-label" htmlFor="take-goal">Goal</label>
            <select id="take-goal" className="input-dark" value={goal.id} onChange={e => start(goals.find(g => g.id === Number(e.target.value)) ?? null)}>
              {data.plan.goals.map(p => <option key={p.goal.id} value={p.goal.id}>{p.goal.name}</option>)}
            </select>
          </div>
        )}

        <div>
          <div className="flex items-end justify-between gap-3">
            <label className="form-label" htmlFor="take-extra">Extra each {each}</label>
            {perPaycheck && (
              <div className="segmented w-48 mb-1.5" role="group" aria-label="Extra each">
                {(['paycheck', 'month'] as const).map(value => (
                  <button key={value} type="button" aria-pressed={per === value} onClick={() => setPer(value)}>{value === 'paycheck' ? 'Paycheck' : 'Month'}</button>
                ))}
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className="btn-ghost w-11 h-11 shrink-0" onClick={() => setExtra(v => Math.max(0, v - 25))} disabled={extra <= 0} aria-label="$25 less">−</button>
            <input id="take-extra" className="input-dark tabular-nums" type="number" inputMode="decimal" min="0" step="5"
              value={extra || ''} placeholder="0" onChange={e => setExtra(Math.max(0, parseFloat(e.target.value) || 0))} />
            <button type="button" className="btn-ghost w-11 h-11 shrink-0" onClick={() => setExtra(v => v + 25)} aria-label="$25 more">+</button>
          </div>
          {needed != null && (
            <p className="text-sm mt-2" style={{ color: 'var(--fg)' }} role="status">
              {needed === 0
                ? 'It makes its date without any extra.'
                : <>It takes about <span className="font-semibold tabular-nums">{dollars(needed, 0)}</span> more each {each} to make its date.</>}
              {needed > 0 && needed !== extra && (
                <button type="button" className="ml-2 font-medium" style={{ color: 'var(--accent)', minHeight: 44 }} onClick={() => setExtra(needed)}>Try it</button>
              )}
            </p>
          )}
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="form-label" htmlFor="take-target">Target</label>
            <input id="take-target" className="input-dark" type="number" inputMode="decimal" min="1" step="0.01" value={target} onChange={e => setTarget(e.target.value)} />
          </div>
          {!goal.is_emergency_fund && (
            <div>
              <label className="form-label" htmlFor="take-date">Date</label>
              <input id="take-date" className="input-dark" type="date" value={deadline} onChange={e => setDeadline(e.target.value)} />
              {reachable && (
                <button type="button" className="text-sm font-medium text-left" style={{ color: 'var(--accent)', minHeight: 44 }} onClick={() => setDeadline(reachable)}>
                  Move it to {shortDay(reachable)}
                </button>
              )}
            </div>
          )}
        </div>

        {canChangePay && (
          <div>
            <label className="flex items-center gap-3 text-sm cursor-pointer" style={{ color: 'var(--fg)', minHeight: 44 }}>
              <input type="checkbox" checked={newPay} onChange={e => setNewPay(e.target.checked)} className="w-4 h-4 accent-[var(--accent)]" />
              My pay will change
            </label>
            {newPay && (
              <>
                <div className="grid grid-cols-2 gap-3 mt-1">
                  <div>
                    <label className="form-label" htmlFor="take-from">From</label>
                    <input id="take-from" className="input-dark" type="month" min={nextMonth(today)} value={payFrom} onChange={e => setPayFrom(e.target.value)} />
                  </div>
                  <div>
                    <label className="form-label" htmlFor="take-pay">I take home, a month</label>
                    <input id="take-pay" className="input-dark" type="number" inputMode="decimal" min="0" step="1" value={pay} onChange={e => setPay(e.target.value)} />
                  </div>
                </div>
                <p className="text-xs mt-2" style={{ color: 'var(--muted)' }}>
                  What reaches your account, after tax. You take home about {dollars(data.monthlyIncome ?? 0, 0)} a month now. Your usual spending is kept the same.
                </p>
              </>
            )}
          </div>
        )}

        <section aria-label="Finish dates" aria-live="polite">
          <p className="form-label">When each goal is reached</p>
          <ul className="row-list">
            {plan.goals.map(p => {
              const before = now.get(p.goal.id);
              const was = before ? describePlannedGoal(before) : '';
              const is = describePlannedGoal(p);
              return (
                <li key={p.goal.id} className="py-2.5">
                  <p className="text-sm font-medium" style={{ color: 'var(--fg)' }}>{p.goal.name}</p>
                  <p className="text-sm" style={{ color: is === was ? 'var(--muted)' : 'var(--fg)' }}>{is}</p>
                  {is !== was && <p className="text-xs" style={{ color: 'var(--muted)' }}>Now: {was}</p>}
                </li>
              );
            })}
          </ul>
        </section>

        {extra > 0 && (
          <p className="text-xs" style={{ color: 'var(--muted)' }}>
            “Use this” fills in the goal’s target and date. To save the extra, {perPaycheck ? 'raise this goal’s line in your paycheck plan' : 'set it aside yourself each month, or start a paycheck plan'}.
          </p>
        )}
      </div>
    </BottomSheet>
  );
};

export default WhatWouldItTake;
