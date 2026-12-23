import { useState } from 'react';
import type { GoalSpendResult } from '../../types';
import { useToast } from '../../context/ToastContext';
import { dollars } from '../analytics/format';
import { errorText } from '../collections/errors';
import { undoGoalSpend } from './api';
import { returnedText } from './calculations/pay';

interface Paid { goalId: number; goalName: string; spendId: number; amount: number | string }

/** Take a purchase off its goal, after asking, and say what went back. */
export function useUndoSpend(onDone: (result: GoalSpendResult) => void) {
  const toast = useToast();
  const [busy, setBusy] = useState<number | null>(null);

  const undo = async ({ goalId, goalName, spendId, amount }: Paid) => {
    const ok = await toast.confirm(
      `${dollars(Number(amount))} stops counting as used, and goes back to being set aside as far as your accounts still have it free. The purchase itself stays.`,
      { title: `Take this off ${goalName}?`, danger: false, confirmLabel: 'Take it off' },
    );
    if (!ok) return;
    setBusy(spendId);
    try {
      const { data } = await undoGoalSpend(goalId, spendId);
      const message = `No longer paid from ${goalName}. ${returnedText(data)}`.trim();
      if (Number(data.not_restored) > 0) toast.info(message); else toast.success(message);
      onDone(data);
    } catch (error) {
      toast.error(errorText(error, 'Could not undo that. Nothing changed.'));
    } finally {
      setBusy(null);
    }
  };
  return { undo, busy };
}
