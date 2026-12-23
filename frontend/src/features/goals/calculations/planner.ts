/**
 * "What would it take?": the goal plan with a few numbers changed, to look at.
 * Nothing here is saved. Every goal is planned again, because money sent to one
 * goal, or a new income, moves the others too.
 */

import type { SavingsGoal } from '../../../types';
import { byPriority, planGoals, type GoalPlan, type PlannedGoal } from '../../portfolio/calculations/goalPlan';
import type { GoalPlanData } from '../../portfolio/calculations/goalPlanData';

export interface WhatIf {
  goalId: number;
  /** Extra put toward the goal, on top of what is saved now. */
  extra: number;
  per: 'paycheck' | 'month';
  target: number | null;
  deadline: string | null;
  /** New take-home pay a month, from a month (`2027-06`) on. */
  takeHome: { from: string; amount: number } | null;
}

/** Whole months from this one to `month`, at least 1: a change cannot start in the past. */
export function monthsAhead(month: string, today: Date): number {
  const [y, m] = month.split('-').map(Number);
  return Math.max(1, (y - today.getFullYear()) * 12 + (m - 1 - today.getMonth()));
}

export function planWhatIf(data: GoalPlanData, goals: SavingsGoal[], input: WhatIf, today: Date): GoalPlan {
  const extra = Math.max(0, input.extra) * (input.per === 'paycheck' ? data.paydaysPerMonth : 1);
  const lines = new Map(data.fromPaychecks);
  lines.set(input.goalId, (lines.get(input.goalId) ?? 0) + extra);
  const saving = data.monthlySaving == null ? null : data.monthlySaving + extra;
  return planGoals({
    goals: byPriority(goals).map(goal => (goal.id === input.goalId
      // What is left follows from the new target, not from what the server worked out for the old one.
      ? { ...goal, target_amount: input.target ?? goal.target_amount, deadline: input.deadline, remaining_amount: undefined }
      : goal)),
    monthlySaving: saving,
    fromPaychecks: lines,
    toRetirement: data.toRetirement,
    today,
    // Spending stays as it is, so all of a rise or a cut in pay is kept or missed.
    change: input.takeHome && saving != null && data.monthlyIncome != null
      ? { fromMonth: monthsAhead(input.takeHome.from, today), monthlySaving: saving + input.takeHome.amount - data.monthlyIncome }
      : null,
  });
}

const inTime = (planned: PlannedGoal | undefined) => planned?.status === 'on-time' || planned?.status === 'complete';

/**
 * The smallest extra, in steps of $5, that finishes the goal by its date with
 * everything else as given. 0 when it already does, null without a date to meet.
 */
export function extraToMakeIt(data: GoalPlanData, goals: SavingsGoal[], input: WhatIf, today: Date): number | null {
  const at = (extra: number) => planWhatIf(data, goals, { ...input, extra }, today).goals.find(p => p.goal.id === input.goalId);
  const now = at(0);
  if (!now || now.monthsToDeadline == null || (input.per === 'paycheck' && data.paydaysPerMonth <= 0)) return null;
  if (inTime(now)) return 0;
  let low = 0;
  let high = Math.ceil(now.remaining / 5) + 1;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (inTime(at(middle * 5))) high = middle; else low = middle;
  }
  return high * 5;
}

/** The last day of the month a goal is reached, to use as its date. */
export function finishDate(planned: PlannedGoal | undefined, today: Date): string | null {
  if (!planned?.monthsToFinish) return null;
  const end = new Date(Date.UTC(today.getFullYear(), today.getMonth() + planned.monthsToFinish + 1, 0));
  return end.toISOString().slice(0, 10);
}
