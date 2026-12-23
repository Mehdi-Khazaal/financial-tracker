import React, { useEffect, useState } from 'react';
import type { GoalRefundOption, GoalSpendResult, SavingsGoal, Transaction } from '../../../types';
import { useToast } from '../../../context/ToastContext';
import { dayLabel, dollars } from '../../analytics/format';
import { errorText } from '../../collections/errors';
import { getRefundOptions, markGoalSpendReviewed, matchGoalRefund, unmatchGoalRefund } from '../api';
import { goalsFor, leftToPay, returnedText, suggestedGoal } from '../calculations/pay';
import { useUndoSpend } from '../useUndoSpend';

/**
 * What goals have to do with one transaction, on its details: the goals that
 * paid for it, a way to pay it from one, and for money back, the goal-paid
 * purchase it could belong to. Nothing here happens without a tap.
 */

interface Props {
  transaction: Transaction;
  goals: SavingsGoal[];
  /** A purchase, as opposed to money in or a transfer. */
  isPurchase: boolean;
  onPay: (goalId: number | null) => void;
  /** Something changed; the transaction as it is now, when known. */
  onChanged: (transaction: Transaction | null) => void;
}

const LIKELY_SHOWN = 1;

const TransactionGoals: React.FC<Props> = ({ transaction: tx, goals, isPurchase, onPay, onChanged }) => {
  const toast = useToast();
  const { undo, busy } = useUndoSpend((result: GoalSpendResult) => onChanged(result.transaction));
  const [options, setOptions] = useState<GoalRefundOption[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [saving, setSaving] = useState(false);

  const paid = tx.paid_from ?? [];
  const refunds = tx.refund_of ?? [];
  // Asking the server is only worth it for money in, once a goal has paid for something.
  const mayBeRefund = Number(tx.amount) > 0 && goals.some(g => (g.spend_count ?? 0) > 0);

  useEffect(() => {
    setOptions([]);
    setShowAll(false);
    if (!mayBeRefund) return undefined;
    let left = false;
    getRefundOptions(tx.id)
      .then(res => { if (!left) setOptions(Array.isArray(res.data) ? res.data : []); })
      .catch(() => { /* only an offer; the transaction is complete without it */ });
    return () => { left = true; };
  }, [tx.id, mayBeRefund, refunds.length]);

  const act = async (work: () => Promise<Transaction | null>, failed: string) => {
    setSaving(true);
    try { onChanged(await work()); } catch (error) { toast.error(errorText(error, failed)); } finally { setSaving(false); }
  };

  const match = (o: GoalRefundOption) => act(async () => {
    const { data } = await matchGoalRefund(o.goal_id, o.spend_id, tx.id);
    toast.success(`Refund matched. ${returnedText(data)}`.trim());
    return data.transaction;
  }, 'Could not match the refund. Nothing changed.');

  const canPay = isPurchase && Number(tx.amount) < 0 && leftToPay(tx) > 0 && goalsFor(tx, goals).length > 0;
  const suggested = canPay ? suggestedGoal(tx, goals) : null;
  const likely = options.filter(o => o.likely);
  const shown = showAll ? options : likely.slice(0, LIKELY_SHOWN);
  if (paid.length === 0 && refunds.length === 0 && !canPay && options.length === 0) return null;

  const link = 'text-sm font-medium pressable shrink-0';

  return (
    <section className="mt-6" aria-label="Goals">
      {paid.map(p => {
        const refunded = Number(p.refunded) || 0;
        return (
          <div key={p.spend_id} className="detail-row">
            <span className="min-w-0">
              <span className="block text-sm font-medium" style={{ color: 'var(--fg)' }}>Paid from {p.goal_name}</span>
              <span className="block text-xs tabular-nums" style={{ color: 'var(--muted)' }}>
                {dollars(Number(p.amount))}{refunded > 0 ? `, ${dollars(refunded)} refunded` : ''}
              </span>
              {p.needs_review && (
                <span className="block text-xs mt-1" style={{ color: 'var(--fg)' }}>
                  This purchase changed after the goal paid for it. Check that the amount is right.{' '}
                  <button type="button" className="font-medium underline" style={{ color: 'var(--accent)', minHeight: 24 }} disabled={saving}
                    onClick={() => { void act(async () => (await markGoalSpendReviewed(p.goal_id, p.spend_id)).data.transaction, 'Could not save that'); }}>
                    It is right
                  </button>
                </span>
              )}
            </span>
            <button type="button" className={link} style={{ color: 'var(--accent)', minHeight: 44, minWidth: 44 }} disabled={busy != null}
              aria-label={`Undo paying from ${p.goal_name}`}
              onClick={() => { void undo({ goalId: p.goal_id, goalName: p.goal_name, spendId: p.spend_id, amount: Number(p.amount) - refunded }); }}>
              {busy === p.spend_id ? 'Undoing…' : 'Undo'}
            </button>
          </div>
        );
      })}

      {canPay && (
        <button type="button" className="detail-row" onClick={() => onPay(suggested?.id ?? null)}>
          <span className="min-w-0">
            <span className="block text-sm font-medium" style={{ color: 'var(--accent)' }}>
              {suggested ? `Pay from ${suggested.name}` : paid.length > 0 ? 'Pay the rest from a goal' : 'Pay from a goal'}
            </span>
            {suggested && <span className="block text-xs" style={{ color: 'var(--muted)' }}>It is in {suggested.collection_name ?? 'its collection'}</span>}
          </span>
          <span aria-hidden="true" style={{ color: 'var(--accent)' }}>→</span>
        </button>
      )}

      {refunds.map(r => (
        <div key={r.refund_id} className="detail-row">
          <span className="min-w-0">
            <span className="block text-sm font-medium" style={{ color: 'var(--fg)' }}>Refund for {r.goal_name}</span>
            <span className="block text-xs tabular-nums" style={{ color: 'var(--muted)' }}>{dollars(Number(r.amount))} no longer counts as used</span>
          </span>
          <button type="button" className={link} style={{ color: 'var(--accent)', minHeight: 44, minWidth: 44 }} disabled={saving}
            aria-label={`Undo the refund for ${r.goal_name}`}
            onClick={() => { void act(async () => { await unmatchGoalRefund(r.goal_id, r.spend_id, r.refund_id); toast.success('Refund taken off'); return { ...tx, refund_of: refunds.filter(x => x.refund_id !== r.refund_id) }; }, 'Could not undo that. Nothing changed.'); }}>
            Undo
          </button>
        </div>
      ))}

      {shown.map(o => (
        <div key={o.spend_id} className="detail-row">
          <span className="min-w-0">
            <span className="block text-sm" style={{ color: 'var(--fg)' }}>
              Is this a refund for {o.purchase_description}?
            </span>
            <span className="block text-xs tabular-nums" style={{ color: 'var(--muted)' }}>
              {o.goal_name} paid for it on {dayLabel(o.purchase_date)}. {dollars(Number(o.amount))} would go back.
            </span>
          </span>
          <button type="button" className={link} style={{ color: 'var(--accent)', minHeight: 44, minWidth: 44 }} disabled={saving}
            aria-label={`Yes, a refund for ${o.purchase_description}`} onClick={() => { void match(o); }}>
            Yes
          </button>
        </div>
      ))}
      {!showAll && options.length > shown.length && refunds.length === 0 && (
        <button type="button" className="detail-row text-sm font-medium" style={{ color: 'var(--accent)' }} onClick={() => setShowAll(true)}>
          {shown.length > 0 ? 'A refund for something else' : 'This is a refund for something a goal paid'}
          <span aria-hidden="true">→</span>
        </button>
      )}
    </section>
  );
};

export default TransactionGoals;
