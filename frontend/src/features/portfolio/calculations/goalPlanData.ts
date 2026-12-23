/**
 * The goal plan from the user's own data: the one place that decides what it
 * is funded with. The Savings page and the Dashboard both build it here, so a
 * goal never has two finish dates.
 */

import type { Account, Category, PaycheckPlan, SavingsGoal, Transaction } from '../../../types';
import type { SavingsMetrics } from '../../analytics/types';
import { buildClassificationContext } from '../../analytics/calculations/transactions';
import { monthlyMetrics } from '../../analytics/calculations/metrics';
import { calculateSavingsMetrics } from '../../analytics/calculations/savings';
import { usualMonth, type UsualMonth } from '../../analytics/calculations/usualMonth';
import { monthKeyOf, resolvePeriod } from '../../analytics/period';
import { MIN_PROJECTION_MONTHS } from './goals';
import { byPriority, planGoals, type GoalPlan } from './goalPlan';

export interface GoalPlanSources {
  goals: SavingsGoal[];
  accounts: Account[];
  categories: Category[];
  transactions: Transaction[];
  today: Date;
}

export interface GoalPlanData {
  plan: GoalPlan;
  savings: SavingsMetrics;
  /** A usual month: big one-offs and what goals paid for are left out. */
  usual: UsualMonth;
  /** What a usual month keeps, or null with too little history to say. */
  monthlySaving: number | null;
  /** Average monthly income over the same months. */
  monthlyIncome: number | null;
  /** Monthly amount per goal from the paycheck plan. */
  fromPaychecks: Map<number, number>;
  /** Monthly amount the paycheck plan sends to retirement accounts. */
  toRetirement: number;
  /** 0 without a paycheck plan. */
  paydaysPerMonth: number;
}

export function buildGoalPlan(sources: GoalPlanSources & { paycheckPlan: PaycheckPlan | null }): GoalPlanData {
  const { goals, accounts, categories, transactions, paycheckPlan, today } = sources;
  const ctx = buildClassificationContext(accounts, categories);
  const thisMonth = monthKeyOf(today);
  const months = Array.from(new Set(transactions.map(t => t.transaction_date.slice(0, 7)))).sort();
  const completed = months.filter(m => m < thisMonth);
  const savings = calculateSavingsMetrics({
    transactions,
    goals,
    period: resolvePeriod('this-month', { today, customMonth: thisMonth, earliestMonth: months[0] ?? null }),
    baseline: completed,
    ctx,
    today,
  });
  const usual = usualMonth(transactions, ctx, completed, savings.averageMonthlySaved);
  const enough = savings.averageMonths >= MIN_PROJECTION_MONTHS;
  const monthlySaving = enough ? usual.usualMonthlySaved : null;
  const paydaysPerMonth = paycheckPlan?.configured ? Number(paycheckPlan.paydays_per_month) || 0 : 0;
  const fromPaychecks = new Map<number, number>();
  let toRetirement = 0;
  (paycheckPlan?.configured ? paycheckPlan.lines : []).forEach(line => {
    const monthly = (Number(line.amount) || 0) * paydaysPerMonth;
    if (line.goal_id != null) fromPaychecks.set(line.goal_id, monthly);
    else toRetirement += monthly;
  });
  return {
    plan: planGoals({ goals: byPriority(goals), monthlySaving, fromPaychecks, toRetirement, today }),
    savings,
    usual,
    monthlySaving,
    monthlyIncome: enough
      ? monthlyMetrics(transactions, completed, ctx).reduce((s, m) => s + m.metrics.income, 0) / completed.length
      : null,
    fromPaychecks,
    toRetirement,
    paydaysPerMonth,
  };
}
