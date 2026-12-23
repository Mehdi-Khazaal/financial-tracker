/**
 * What paying a purchase from a goal will do, worked out before it is done.
 * The server decides (`services/goal_spending.py`); this mirrors its defaults
 * so the sheet can show the result first.
 */

import type { GoalSource, SavingsGoal, Transaction } from '../../../types';
import { goalMoney, type GoalMoney } from '../../overview/calculations/goals';
import { dollars } from '../../analytics/format';

const cents = (value: unknown): number => Math.round((Number(value) || 0) * 100);

/** The part of a purchase no goal has paid yet. */
export function leftToPay(tx: Transaction): number {
  const paid = (tx.paid_from ?? []).reduce((sum, p) => sum + cents(p.amount), 0);
  return Math.max(0, Math.abs(cents(tx.amount)) - paid) / 100;
}

/**
 * The set-aside money used: the account that paid gives up its own first, then
 * the largest amounts. `only` takes it all from one account instead.
 */
export function sourcesFor(goal: SavingsGoal, amount: number, paidWith: number, only?: number | null): GoalSource[] {
  let left = cents(amount);
  const out: GoalSource[] = [];
  [...goal.allocations]
    .filter(a => only == null || a.account_id === only)
    .sort((a, b) => Number(b.account_id === paidWith) - Number(a.account_id === paidWith)
      || cents(b.amount) - cents(a.amount) || a.account_id - b.account_id)
    .forEach(a => {
      const part = Math.min(left, cents(a.amount));
      if (part <= 0) return;
      out.push({ account_id: a.account_id, amount: part / 100 });
      left -= part;
    });
  return out;
}

export interface PayPreview {
  sources: GoalSource[];
  covered: number;
  /** Paid for the goal, but not with money set aside for it. */
  uncovered: number;
  before: GoalMoney;
  after: GoalMoney;
}

export function previewPay(goal: SavingsGoal, amount: number, paidWith: number, only?: number | null): PayPreview {
  const before = goalMoney(goal);
  const sources = sourcesFor(goal, amount, paidWith, only);
  const covered = sources.reduce((sum, s) => sum + cents(s.amount), 0);
  const used = (cents(before.used) + cents(amount)) / 100;
  const setAside = (cents(before.setAside) - covered) / 100;
  const progress = goal.is_emergency_fund ? setAside : (cents(used) + cents(setAside)) / 100;
  return {
    sources,
    covered: covered / 100,
    uncovered: (cents(amount) - covered) / 100,
    before,
    after: { target: before.target, used, setAside, progress, remaining: Math.max(0, cents(before.target) - cents(progress)) / 100 },
  };
}

/** Goals this purchase could still be paid from: the one for its collection first. */
export function goalsFor(tx: Transaction, goals: SavingsGoal[]): SavingsGoal[] {
  const paying = new Set((tx.paid_from ?? []).map(p => p.goal_id));
  const order = (g: SavingsGoal) => g.priority ?? Number.MAX_SAFE_INTEGER;
  return goals
    .filter(g => !g.archived_at && !paying.has(g.id))
    .sort((a, b) => Number(isLinked(tx, b)) - Number(isLinked(tx, a)) || order(a) - order(b) || a.id - b.id);
}

/** Whether the purchase is in the collection (a trip) this goal is for. */
export const isLinked = (tx: Transaction, goal: SavingsGoal): boolean =>
  goal.collection_id != null && (tx.collection_ids ?? []).includes(goal.collection_id);

/** The goal to offer for a purchase without being asked: only its own collection's. */
export const suggestedGoal = (tx: Transaction, goals: SavingsGoal[]): SavingsGoal | null =>
  (leftToPay(tx) > 0 ? goalsFor(tx, goals).find(g => isLinked(tx, g)) ?? null : null);

/** "$500.00 is set aside again." and, plainly, what could not be. */
export function returnedText(result: { restored: number | string; not_restored: number | string }): string {
  const back = Number(result.restored) || 0;
  const lost = Number(result.not_restored) || 0;
  return [
    back > 0 ? `${dollars(back)} is set aside again.` : null,
    lost > 0 ? `${dollars(lost)} could not be set aside again, because the account no longer has it free.` : null,
  ].filter(Boolean).join(' ');
}
