import React, { useEffect, useState } from 'react';
import type { GoalSpendResult, SavingsGoal, Transaction } from '../../../types';
import { getSavingsGoals } from '../../../utils/api';
import { useToast } from '../../../context/ToastContext';
import { dollars } from '../../analytics/format';
import { errorText } from '../../collections/errors';
import { payFromGoal } from '../api';
import { leftToPay, previewPay, suggestedGoal } from '../calculations/pay';
import { useUndoSpend } from '../useUndoSpend';

/**
 * In Review, a quiet offer to pay a purchase from the goal its own collection
 * belongs to. Any other purchase gets no offer here; it can still be paid from
 * a goal on its details.
 */

interface Props {
  transaction: Transaction;
  onChanged: () => void;
}

const GoalSuggestion: React.FC<Props> = ({ transaction, onChanged }) => {
  const toast = useToast();
  const [goals, setGoals] = useState<SavingsGoal[]>([]);
  const [result, setResult] = useState<GoalSpendResult | null>(null);
  const [saving, setSaving] = useState(false);
  const { undo, busy } = useUndoSpend(() => { setResult(null); onChanged(); });
  const inCollection = Number(transaction.amount) < 0 && (transaction.collection_ids ?? []).length > 0;

  useEffect(() => {
    setResult(null);
    if (!inCollection) return undefined;
    let left = false;
    getSavingsGoals()
      .then(res => { if (!left) setGoals(Array.isArray(res.data) ? res.data : []); })
      .catch(() => { /* only an offer */ });
    return () => { left = true; };
  }, [transaction.id, inCollection]);

  const paid = result?.transaction?.paid_from?.find(p => p.goal_id === result.goal.id);
  if (result && paid) {
    return (
      <div className="px-5 py-2 flex items-center justify-between gap-3" style={{ borderBottom: '1px solid var(--line)' }} role="status">
        <p className="text-sm" style={{ color: 'var(--fg)' }}>Paid from {paid.goal_name}</p>
        <button type="button" className="text-sm font-medium pressable" style={{ color: 'var(--accent)', minHeight: 44, minWidth: 44 }} disabled={busy != null}
          aria-label={`Undo paying from ${paid.goal_name}`}
          onClick={() => { void undo({ goalId: paid.goal_id, goalName: paid.goal_name, spendId: paid.spend_id, amount: paid.amount }); }}>
          Undo
        </button>
      </div>
    );
  }

  const goal = inCollection ? suggestedGoal(transaction, goals) : null;
  if (!goal) return null;
  const amount = leftToPay(transaction);
  const { before, after } = previewPay(goal, amount, transaction.account_id);

  const pay = async () => {
    setSaving(true);
    try {
      const { data } = await payFromGoal(goal.id, { transaction_id: transaction.id });
      setResult(data);
      onChanged();
    } catch (error) {
      toast.error(errorText(error, 'Could not pay this from the goal. Nothing changed.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="px-5 py-2 flex items-center justify-between gap-3" style={{ borderBottom: '1px solid var(--line)' }}>
      <p className="text-sm min-w-0" style={{ color: 'var(--fg)' }}>
        It is in {goal.collection_name ?? 'a collection'}. Pay it from {goal.name}?
        <span className="block text-xs tabular-nums" style={{ color: 'var(--muted)' }}>Set aside {dollars(before.setAside)} → {dollars(after.setAside)}</span>
      </p>
      <button type="button" className="btn-ghost pressable shrink-0" style={{ minHeight: 44 }} disabled={saving} onClick={() => { void pay(); }}
        aria-label={`Pay ${dollars(amount)} from ${goal.name}`}>
        {saving ? 'Paying…' : 'Pay'}
      </button>
    </div>
  );
};

export default GoalSuggestion;
