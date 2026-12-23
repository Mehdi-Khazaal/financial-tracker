import React, { useState } from 'react';
import type { Account, GoalSpendResult, SavingsGoal, Transaction } from '../../../types';
import { cleanDescription } from '../../../utils/api';
import { useToast } from '../../../context/ToastContext';
import { dollars } from '../../analytics/format';
import { errorText } from '../../collections/errors';
import { payFromGoal } from '../api';
import { goalsFor, isLinked, leftToPay, previewPay } from '../calculations/pay';

/**
 * Pay for a purchase from a goal: what happens is shown first, then one tap.
 *
 * The whole purchase is paid unless a smaller amount is typed, and the money
 * comes from what the goal has set aside. The purchase itself does not change:
 * it still counts in the month and in its budget.
 */

interface Props {
  transaction: Transaction;
  goals: SavingsGoal[];
  accounts: Account[];
  /** The goal already chosen, when opened from one. */
  goalId?: number | null;
  onPaid: (result: GoalSpendResult) => void;
  onCancel: () => void;
}

const Change: React.FC<{ label: string; before: number; after: number }> = ({ label, before, after }) => (
  <div className="detail-row">
    <dt className="text-sm" style={{ color: 'var(--muted)' }}>{label}</dt>
    <dd className="text-sm font-medium tabular-nums text-right" style={{ color: 'var(--fg)' }}>
      <span style={{ color: 'var(--muted)', fontWeight: 400 }}>{dollars(before)}</span>
      <span aria-hidden="true"> → </span><span className="sr-only"> becomes </span>
      {dollars(after)}
    </dd>
  </div>
);

const PayFromGoalForm: React.FC<Props> = ({ transaction, goals, accounts, goalId = null, onPaid, onCancel }) => {
  const toast = useToast();
  const options = goalsFor(transaction, goals);
  const [chosen, setChosen] = useState<number | null>(goalId);
  const [choosing, setChoosing] = useState(false);
  const [partial, setPartial] = useState(false);
  const room = leftToPay(transaction);
  const [amount, setAmount] = useState(room.toFixed(2));
  const [from, setFrom] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const goal = options.find(g => g.id === chosen) ?? options[0] ?? null;
  const paidWith = accounts.find(a => a.id === transaction.account_id);

  if (!goal || room <= 0) {
    return (
      <div className="space-y-4">
        <p className="text-sm" style={{ color: 'var(--muted)' }}>
          {room <= 0 ? 'Goals have already paid for all of this purchase.' : 'There is no goal to pay this from. Add one on the Savings page first.'}
        </p>
        <button type="button" onClick={onCancel} className="btn-ghost pressable w-full" style={{ minHeight: 44 }}>Back</button>
      </div>
    );
  }

  const value = partial ? Math.round((parseFloat(amount) || 0) * 100) / 100 : room;
  const valid = value > 0 && value <= room;
  const preview = previewPay(goal, valid ? value : 0, transaction.account_id, from);
  const accountName = (id: number) => goal.allocations.find(a => a.account_id === id)?.account_name ?? 'an account';

  const pay = async () => {
    setSaving(true);
    setProblem(null);
    try {
      const res = await payFromGoal(goal.id, {
        transaction_id: transaction.id,
        ...(partial ? { amount: value } : {}),
        ...(from != null ? { sources: preview.sources } : {}),
      });
      toast.success(`Paid from ${goal.name}`);
      onPaid(res.data);
    } catch (error) {
      setProblem(errorText(error, 'Could not pay this from the goal. Nothing changed.'));
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      <div>
        <p className="text-base font-medium break-words" style={{ color: 'var(--fg)' }}>{cleanDescription(transaction.description)}</p>
        <p className="text-sm tabular-nums mt-0.5" style={{ color: 'var(--muted)' }}>
          {dollars(room)}{room < Math.abs(Number(transaction.amount)) ? ` left of ${dollars(Math.abs(Number(transaction.amount)))}` : ''}
          {paidWith ? ` · ${paidWith.name}` : ''}
        </p>
      </div>

      <div>
        <p className="form-label" id="pay-goal-label">Pay it from</p>
        {choosing ? (
          <div className="flex flex-wrap gap-2" role="group" aria-labelledby="pay-goal-label">
            {options.map(g => (
              <button key={g.id} type="button" className="choice-chip" aria-pressed={g.id === goal.id}
                onClick={() => { setChosen(g.id); setFrom(null); setChoosing(false); }}>
                {g.name}
              </button>
            ))}
          </div>
        ) : (
          <div className="flex items-center justify-between gap-3">
            <p className="text-lg font-semibold min-w-0 truncate" style={{ color: 'var(--fg)' }}>
              {goal.name}
              {isLinked(transaction, goal) && goal.collection_name && (
                <span className="block text-xs font-normal" style={{ color: 'var(--muted)' }}>This purchase is in {goal.collection_name}</span>
              )}
            </p>
            {options.length > 1 && (
              <button type="button" className="btn-ghost pressable shrink-0" style={{ minHeight: 44 }} onClick={() => setChoosing(true)}>Change</button>
            )}
          </div>
        )}
      </div>

      <dl aria-live="polite">
        <Change label="Set aside" before={preview.before.setAside} after={preview.after.setAside} />
        <Change label="Used" before={preview.before.used} after={preview.after.used} />
        <Change label="Still to save" before={preview.before.remaining} after={preview.after.remaining} />
      </dl>

      <div className="text-sm space-y-2" style={{ color: 'var(--muted)' }}>
        {preview.uncovered > 0 && valid && (
          <p>
            {preview.covered > 0
              ? `Only ${dollars(preview.covered)} is set aside, so the other ${dollars(preview.uncovered)} counts as used without coming out of it.`
              : `Nothing is set aside${from != null ? ' there' : ''} for this, so it only counts as used.`}
          </p>
        )}
        {paidWith?.type === 'credit_card' && preview.covered > 0 && (
          <p>You paid with {paidWith.name}, so {dollars(preview.covered)} is held for your card payment and is not free to spend.</p>
        )}
        <p>It still counts in this month’s spending, but not in what a usual month costs you.</p>
      </div>

      <div className="space-y-4">
        <label className="flex items-center gap-3 text-sm cursor-pointer" style={{ color: 'var(--fg)', minHeight: 44 }}>
          <input type="checkbox" checked={partial} onChange={e => setPartial(e.target.checked)} className="w-4 h-4 accent-[var(--accent)]" />
          Pay only part of it
        </label>
        {partial && (
          <div>
            <label className="form-label" htmlFor="pay-goal-amount">Amount from {goal.name}</label>
            <input id="pay-goal-amount" className="input-dark" type="number" inputMode="decimal" min="0.01" step="0.01" max={room}
              value={amount} onChange={e => setAmount(e.target.value)} aria-invalid={!valid} />
            {!valid && <p className="text-xs mt-1" style={{ color: 'var(--neg)' }}>Enter an amount up to {dollars(room)}.</p>}
          </div>
        )}
        {goal.allocations.length > 1 && (
          <div>
            <label className="form-label" htmlFor="pay-goal-source">Money set aside in</label>
            <select id="pay-goal-source" className="input-dark" value={from ?? ''} onChange={e => setFrom(e.target.value ? Number(e.target.value) : null)}>
              <option value="">
                {`Chosen for you: ${sourceNames(previewPay(goal, valid ? value : 0, transaction.account_id).sources.map(s => accountName(s.account_id)))}`}
              </option>
              {goal.allocations.map(a => (
                <option key={a.account_id} value={a.account_id}>{a.account_name} · {dollars(Number(a.amount))}</option>
              ))}
            </select>
          </div>
        )}
      </div>

      {problem && <p className="text-sm" role="alert" style={{ color: 'var(--neg)' }}>{problem}</p>}

      <div className="flex gap-2">
        <button type="button" onClick={onCancel} disabled={saving} className="btn-ghost pressable flex-1" style={{ minHeight: 44 }}>Cancel</button>
        <button type="button" onClick={() => { void pay(); }} disabled={saving || !valid} className="btn-gradient pressable flex-1" style={{ minHeight: 44 }}>
          {saving ? 'Paying…' : `Pay ${dollars(valid ? value : 0)} from ${goal.name}`}
        </button>
      </div>
    </div>
  );
};

const sourceNames = (names: string[]) => (names.length === 0 ? 'nothing set aside' : names.join(', '));

export default PayFromGoalForm;
