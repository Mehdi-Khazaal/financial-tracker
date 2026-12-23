/**
 * What a usual month keeps, and the month-by-month trend beside it. Apart from
 * `oneOffs.ts` so the Dashboard, which needs only those rules, does not load it.
 */

import type { Transaction } from '../../../types';
import type { ClassificationContext, TrendMonth } from '../types';
import { monthlyMetrics } from './metrics';
import { findOneOffs, outsideUsualMonth, type OneOff } from './oneOffs';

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
  outsideUsualMonth(transactions, ctx).forEach(o => oneOffs.set(o.month, (oneOffs.get(o.month) ?? 0) + o.amount));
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
 * and goal-paid spending in those months added back. Kept apart from `calculateSavingsMetrics`,
 * which gives the plain figure.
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
