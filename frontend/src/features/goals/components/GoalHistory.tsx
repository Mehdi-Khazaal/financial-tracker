import React, { useEffect, useState } from 'react';
import type { GoalSpend, SavingsGoal } from '../../../types';
import { cleanDescription } from '../../../utils/api';
import { dayLabel, dollars } from '../../analytics/format';
import { getGoalSpends } from '../api';
import { useUndoSpend } from '../useUndoSpend';

/** What a goal paid for, newest first, each with its undo. */

interface Props {
  goal: SavingsGoal;
  onChanged: () => void;
}

const SHOWN = 5;

const GoalHistory: React.FC<Props> = ({ goal, onChanged }) => {
  const [spends, setSpends] = useState<GoalSpend[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [all, setAll] = useState(false);
  const { undo, busy } = useUndoSpend(onChanged);

  useEffect(() => {
    let left = false;
    getGoalSpends(goal.id)
      .then(res => { if (!left) { setSpends(Array.isArray(res.data) ? res.data : []); setFailed(false); } })
      .catch(() => { if (!left) setFailed(true); });
    return () => { left = true; };
  }, [goal]);

  if (failed) return <p className="text-sm" style={{ color: 'var(--muted)' }}>What it paid for could not be loaded.</p>;
  if (!spends) return <p className="text-sm" role="status" style={{ color: 'var(--muted)' }}>Loading what it paid for…</p>;
  if (spends.length === 0) return null;

  return (
    <section aria-label={`Paid from ${goal.name}`}>
      <p className="form-label">Paid from this goal</p>
      <ul className="row-list">
        {(all ? spends : spends.slice(0, SHOWN)).map(s => (
          <li key={s.spend_id} className="flex items-center justify-between gap-3 py-1.5">
            <div className="min-w-0">
              <p className="text-sm truncate" style={{ color: 'var(--fg)' }}>{cleanDescription(s.description)}</p>
              <p className="text-xs" style={{ color: 'var(--muted)' }}>
                {[
                  dayLabel(s.date), s.account_name,
                  Number(s.amount) < Number(s.purchase_amount) ? `part of ${dollars(Number(s.purchase_amount))}` : null,
                  Number(s.refunded) > 0 ? `${dollars(Number(s.refunded))} refunded` : null,
                ].filter(Boolean).join(' · ')}
              </p>
              {s.needs_review && <p className="text-xs" style={{ color: 'var(--fg)' }}>This purchase changed. Open it to check the amount.</p>}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <span className="text-sm font-medium tabular-nums" style={{ color: 'var(--fg)' }}>{dollars(Number(s.amount))}</span>
              <button type="button" className="text-sm font-medium pressable" style={{ color: 'var(--accent)', minHeight: 44, minWidth: 44 }}
                disabled={busy != null} aria-label={`Undo ${cleanDescription(s.description)}`}
                onClick={() => { void undo({ goalId: goal.id, goalName: goal.name, spendId: s.spend_id, amount: Number(s.amount) - Number(s.refunded) }); }}>
                Undo
              </button>
            </div>
          </li>
        ))}
      </ul>
      {!all && spends.length > SHOWN && (
        <button type="button" className="text-sm font-medium" style={{ color: 'var(--accent)', minHeight: 44 }} onClick={() => setAll(true)}>
          Show all {spends.length}
        </button>
      )}
    </section>
  );
};

export default GoalHistory;
