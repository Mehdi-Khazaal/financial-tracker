import React, { useCallback, useEffect, useState } from 'react';
import type { SavingsGoal } from '../../../types';
import BottomSheet from '../../../components/BottomSheet';
import { useToast } from '../../../context/ToastContext';
import { goalMoney } from '../../overview/calculations/goals';
import { dollars } from '../../analytics/format';
import { errorText } from '../../collections/errors';
import { getArchivedGoals, restoreGoal } from '../api';
import GoalHistory from './GoalHistory';

/** Goals put away after they paid for something: what they paid for, and the way back. */

interface Props { isOpen: boolean; onClose: () => void; onChanged: () => void; }

const ArchivedGoals: React.FC<Props> = ({ isOpen, onClose, onChanged }) => {
  const toast = useToast();
  const [goals, setGoals] = useState<SavingsGoal[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await getArchivedGoals();
      setGoals(Array.isArray(res.data) ? res.data : []);
      setFailed(false);
    } catch { setFailed(true); }
  }, []);
  useEffect(() => { if (isOpen) void load(); }, [isOpen, load]);

  const restore = async (goal: SavingsGoal) => {
    setBusy(true);
    try {
      await restoreGoal(goal.id);
      toast.success(`${goal.name} is back, with nothing set aside yet`);
      onChanged();
      await load();
    } catch (error) {
      toast.error(errorText(error, 'Could not bring the goal back'));
    } finally { setBusy(false); }
  };

  return (
    <BottomSheet isOpen={isOpen} onClose={onClose} title="Archived goals" placement="side">
      <div className="px-5 pb-6">
        {failed && <p className="text-sm py-4" style={{ color: 'var(--muted)' }}>Your archived goals could not be loaded.</p>}
        {!failed && !goals && <p className="text-sm py-4" role="status" style={{ color: 'var(--muted)' }}>Loading…</p>}
        {goals?.length === 0 && <p className="text-sm py-4" style={{ color: 'var(--muted)' }}>No archived goals. A goal that paid for something is archived rather than deleted, so its purchases keep their label.</p>}
        <ul className="row-list">
          {(goals ?? []).map(goal => (
            <li key={goal.id} className="py-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-base font-medium truncate" style={{ color: 'var(--fg)' }}>{goal.name}</p>
                  <p className="text-sm tabular-nums" style={{ color: 'var(--muted)' }}>{dollars(goalMoney(goal).used)} used of {dollars(goalMoney(goal).target)}</p>
                </div>
                <button type="button" className="btn-ghost pressable shrink-0" style={{ minHeight: 44 }} disabled={busy}
                  aria-label={`Restore ${goal.name}`} onClick={() => { void restore(goal); }}>Restore</button>
              </div>
              <GoalHistory goal={goal} onChanged={() => { onChanged(); void load(); }} />
            </li>
          ))}
        </ul>
      </div>
    </BottomSheet>
  );
};

export default ArchivedGoals;
