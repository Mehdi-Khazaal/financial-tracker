/**
 * Big one-off spending, left out of a usual month.
 *
 * The goal plan funds goals from what a month keeps. As a plain average that
 * figure absorbed every large purchase: on the live ledger a $7,000
 * motorcycle, a $3,050 car repair and $10,510 of tuition pulled "you keep"
 * down to $783 a month, against about $1,935 in a typical month, and counted
 * tuition twice (once as past spending, again as the Education goal saving
 * for the next semester).
 *
 * A one-off is an expense of at least `ONE_OFF_MIN` that is not routine:
 * routine means the same merchant charged a similar amount (within
 * `SIMILAR_SHARE`) in at least `ROUTINE_OTHER_MONTHS` other months, like rent.
 * The user's own mark (`Transaction.one_off`) overrides the rule either way.
 *
 * What a goal was for is left out too (`outsideUsualMonth`): money saved for a
 * trip and spent on the trip says nothing about an ordinary month.
 *
 * Mirrors `services/one_offs.py`; the two must agree.
 */

import type { Transaction } from '../../../types';
import type { ClassificationContext, TrendMonth } from '../types';
import { classifyTransaction, merchantKeyOf } from './transactions';
import { monthlyMetrics } from './metrics';

export const ONE_OFF_MIN = 1000;
const SIMILAR_SHARE = 0.25;
const ROUTINE_OTHER_MONTHS = 2;

export interface OneOff {
  transaction: Transaction;
  month: string;
  /** Amount spent, positive. */
  amount: number;
  /** True when the rule decided; false when the user marked it. */
  automatic: boolean;
}

/** What the rule alone says, ignoring the user's mark. */
function ruleSaysOneOff(
  tx: Transaction,
  amount: number,
  byMerchant: Map<string, { month: string; amount: number }[]>,
): boolean {
  if (amount < ONE_OFF_MIN) return false;
  const month = tx.transaction_date.slice(0, 7);
  const similarMonths = new Set(
    (byMerchant.get(merchantKeyOf(tx)) ?? [])
      .filter(o => o.month !== month && Math.abs(o.amount - amount) <= amount * SIMILAR_SHARE)
      .map(o => o.month),
  );
  return similarMonths.size < ROUTINE_OTHER_MONTHS;
}

function spendingByMerchant(transactions: Transaction[], ctx: ClassificationContext) {
  const spending = transactions
    .filter(tx => classifyTransaction(tx, ctx) === 'expense')
    .map(tx => ({ tx, amount: Math.abs(Number(tx.amount)) }));
  const byMerchant = new Map<string, { month: string; amount: number }[]>();
  spending.forEach(({ tx, amount }) => {
    const key = merchantKeyOf(tx);
    byMerchant.set(key, [...(byMerchant.get(key) ?? []), { month: tx.transaction_date.slice(0, 7), amount }]);
  });
  return { spending, byMerchant };
}

/**
 * Every one-off among `transactions`, keyed by transaction id. Routine is
 * judged against the same list, so pass enough history for a monthly charge
 * to show up in other months.
 */
export function findOneOffs(transactions: Transaction[], ctx: ClassificationContext): Map<number, OneOff> {
  const { spending, byMerchant } = spendingByMerchant(transactions, ctx);
  const found = new Map<number, OneOff>();
  spending.forEach(({ tx, amount }) => {
    const marked = tx.one_off;
    const isOneOff = marked == null ? ruleSaysOneOff(tx, amount, byMerchant) : marked;
    if (isOneOff) found.set(tx.id, { transaction: tx, month: tx.transaction_date.slice(0, 7), amount, automatic: marked == null });
  });
  return found;
}

/**
 * Whether the rule, with no mark from the user, would call `tx` a one-off;
 * null when it is not spending at all. The edit form uses it to show the
 * current answer and to hand a transaction back to the rule.
 */
export function automaticOneOff(
  tx: Transaction,
  transactions: Transaction[],
  ctx: ClassificationContext,
): boolean | null {
  if (classifyTransaction(tx, ctx) !== 'expense') return null;
  const { byMerchant } = spendingByMerchant(transactions, ctx);
  return ruleSaysOneOff(tx, Math.abs(Number(tx.amount)), byMerchant);
}

/**
 * Money in, money out and what was kept for each of `months`, the figures the
 * month-by-month chart draws. `inPeriod` marks the months the page is about.
 */
export function monthTrend(
  transactions: Transaction[],
  ctx: ClassificationContext,
  months: string[],
  currentMonth: string,
  inPeriod: string[],
): TrendMonth[] {
  const oneOffs = new Map<string, number>();
  findOneOffs(transactions, ctx).forEach(o => oneOffs.set(o.month, (oneOffs.get(o.month) ?? 0) + o.amount));
  return monthlyMetrics(transactions, months, ctx).map(({ month, metrics: m }) => ({
    month,
    income: m.income,
    expenses: m.expenses,
    net: m.net,
    oneOffs: oneOffs.get(month) ?? 0,
    partial: month === currentMonth,
    inPeriod: inPeriod.includes(month),
  }));
}

/** What goals paid of a purchase, less what this row gave back to one. */
const goalPart = (tx: Transaction): number =>
  (tx.paid_from ?? []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
  - (tx.refund_of ?? []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

/**
 * What a usual month leaves out of spending, by transaction id. A one-off goes
 * whole, so the part a goal paid is never left out twice. A refund of a
 * goal-paid purchase is negative: it already lowers its month's spending.
 */
export function outsideUsualMonth(
  transactions: Transaction[],
  ctx: ClassificationContext,
): Map<number, { month: string; amount: number }> {
  const out = new Map<number, { month: string; amount: number }>();
  findOneOffs(transactions, ctx).forEach((o, id) => out.set(id, { month: o.month, amount: o.amount }));
  transactions.forEach(tx => {
    const part = goalPart(tx);
    if (Math.abs(part) < 0.005 || out.has(tx.id)) return;
    const kind = classifyTransaction(tx, ctx);
    const size = Math.abs(Number(tx.amount));
    const amount = part > 0 && kind === 'expense' ? Math.min(part, size)
      : part < 0 && kind === 'refund' ? Math.max(part, -size) : 0;
    if (amount !== 0) out.set(tx.id, { month: tx.transaction_date.slice(0, 7), amount });
  });
  return out;
}

export interface UsualMonth {
  /** Mean monthly kept over `months` with big one-offs added back. */
  usualMonthlySaved: number | null;
  /** One-offs in `months`, largest first. */
  oneOffs: OneOff[];
  /** Their total spread over `months`. */
  oneOffMonthly: number;
  /** Everyday-sized spending paid from goals, spread over `months`. */
  fromGoalsMonthly: number;
  /** Mean monthly spending over `months` without them: what a month costs to live. */
  usualMonthlySpending: number | null;
}

/**
 * What a usual month keeps: the plain average of `months` with the one-offs
 * and goal-paid spending in those months added back. Kept apart from `calculateSavingsMetrics` so
 * the Dashboard, which needs only the plain figure, does not load this.
 */
export function usualMonth(
  transactions: Transaction[],
  ctx: ClassificationContext,
  months: string[],
  averageMonthlySaved: number | null,
): UsualMonth {
  const inWindow = new Set(months);
  const oneOffs = Array.from(findOneOffs(transactions, ctx).values())
    .filter(o => inWindow.has(o.month))
    .sort((a, b) => b.amount - a.amount);
  const oneOffTotal = oneOffs.reduce((s, o) => s + o.amount, 0);
  const total = Array.from(outsideUsualMonth(transactions, ctx).values())
    .filter(o => inWindow.has(o.month))
    .reduce((s, o) => s + o.amount, 0);
  const count = months.length;
  const spending = monthlyMetrics(transactions, months, ctx).reduce((s, m) => s + m.metrics.expenses, 0);
  return {
    usualMonthlySaved: averageMonthlySaved != null && count > 0 ? averageMonthlySaved + total / count : null,
    oneOffs,
    oneOffMonthly: count > 0 ? oneOffTotal / count : 0,
    fromGoalsMonthly: count > 0 ? (total - oneOffTotal) / count : 0,
    usualMonthlySpending: count > 0 ? Math.max(0, (spending - total) / count) : null,
  };
}
