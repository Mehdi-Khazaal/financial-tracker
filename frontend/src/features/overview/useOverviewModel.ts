/**
 * Assembles the Overview view model in one memoised pass.
 *
 * The same shape as `useAnalyticsModel`, and for the same reason: when a page
 * recomputes totals inline in JSX, two sections eventually disagree. Every
 * number Overview prints comes from here, and every money figure here comes
 * from the shared analytics classifier — Overview never defines income,
 * expenses, refunds or card payments for itself.
 */

import { useMemo } from 'react';
import type {
  Account,
  Asset,
  Category,
  Collection,
  MonthSnapshot,
  PaycheckPlan,
  RecurringOverview,
  RecurringTransaction,
  SavingsGoal,
  Transaction,
} from '../../types';
import type { Forecast, PeriodMetrics, RecurringMonth, UpcomingBill } from '../analytics/types';
import {
  buildClassificationContext,
  normalizeMerchantName,
} from '../analytics/calculations/transactions';
import { calculatePeriodMetrics, monthlyMetrics } from '../analytics/calculations/metrics';
import { upcomingBills } from '../analytics/calculations/recurring';
import { monthFromOverview } from '../recurring/calculations';
import { calculateCategoryComparisons } from '../analytics/calculations/categories';
import { everydaySpending } from '../analytics/calculations/oneOffs';
import { calculateForecast } from '../analytics/calculations/forecast';
import { calculateSavingsMetrics } from '../analytics/calculations/savings';
import { addMonths, baselineMonths, dateKey, monthKeyOf, resolvePeriod } from '../analytics/period';
import { compactMonthLabel } from '../analytics/format';
import type { MonthActivity, SpendingComparison } from './types';
import { buildMonthActivity } from './calculations/activity';
import { buildSpendingComparison } from './calculations/comparison';
import { buildImportReview, type ImportReview } from './calculations/review';
import {
  RECENT_WINDOW_DAYS, buildMorningBrief, calculateSpendingPace,
  type BriefItem, type SpendingPace,
} from './calculations/brief';
import { calculateAccountTotals, sumByTypes } from '../accounts/calculations/totals';
import { dashboardCollections, type DashboardCollection } from '../collections/calculations/periods';
import { NO_VALUATIONS, valuePortfolio, type Valuations } from '../portfolio/calculations/investments';
import type { GoalPlan } from '../portfolio/calculations/goalPlan';
import { calculateNetWorth, withCurrentNetWorth } from '../portfolio/calculations/wealth';

export interface OverviewSources {
  accounts: Account[];
  transactions: Transaction[];
  categories: Category[];
  goals: SavingsGoal[];
  recurring: RecurringTransaction[];
  /** Server-built recurring figures and suggestions; null when unavailable. */
  recurringOverview?: RecurringOverview | null;
  snapshots: MonthSnapshot[];
  assets: Asset[];
  /** The server's valuation of each holding; empty until it loads. */
  valuations?: Valuations;
  /** Names of sources that failed to load, from the Dashboard loader. */
  failedSources: string[];
  /** The goal plan, once it has loaded behind the page. */
  goalPlan?: GoalPlan | null;
  /** Trips, holidays, moves; empty when there are none or they failed to load. */
  collections?: Collection[];
  /** Null until it loads. */
  paycheckPlan?: PaycheckPlan | null;
  /** The payday card is on screen, so the brief leaves that money out. */
  paydayShown?: boolean;
}

export interface NetWorthTrend {
  /** Oldest → newest, one entry per snapshot month. */
  points: { month: string; label: string; value: number }[];
  current: number;
  start: number;
  change: number;
  /** Fractional change, or null when the starting value was zero. */
  pctChange: number | null;
  /** How many months the trend covers. */
  months: number;
  /** Two points is the minimum for a trend to mean anything. */
  hasTrend: boolean;
  /** `Last 12 months`, or `Since March 2026` when history is short. */
  timeframeLabel: string;
}

/**
 * What net worth is made of, as printed under the hero number. Retirement
 * accounts (a Roth IRA, a 401(k)) are named on their own because their money
 * counts toward net worth but is not money to spend.
 */
export interface NetWorthParts {
  /** Ordinary accounts: checking, savings, cash, less card debt. */
  accounts: number;
  holdings: number;
  /** What was put into `capital` accounts, at cost. */
  retirement: number;
  /** "in retirement accounts", or "invested" when a brokerage is among them. */
  retirementLabel: string;
}

const RETIREMENT_KINDS = new Set(['roth_ira', 'traditional_ira', '401k']);

export function netWorthParts(
  accounts: Account[],
  accountPart: number,
  holdings: number,
  hasHoldings: boolean,
): NetWorthParts | null {
  const capital = accounts.filter(a => a.type === 'capital');
  const retirement = sumByTypes(capital, ['capital']);
  if (!hasHoldings && capital.length === 0) return null;
  return {
    accounts: accountPart - retirement,
    holdings,
    retirement,
    retirementLabel: capital.every(a => RETIREMENT_KINDS.has(a.investment_kind ?? ''))
      ? 'in retirement accounts'
      : 'invested',
  };
}

export interface OverviewModel {
  monthKey: string;
  metrics: PeriodMetrics;
  activity: MonthActivity;
  comparison: SpendingComparison;
  review: ImportReview;
  /** The Morning Brief — today-anchored, capped, possibly empty. */
  brief: BriefItem[];
  /** Metrics over the trailing week, for "what happened recently". */
  recentMetrics: PeriodMetrics;
  /** Month spend against a typical month, null without enough history. */
  pace: SpendingPace | null;
  forecast: Forecast;
  netWorth: NetWorthTrend;
  /** Checking + cash. Money that can be spent without moving anything first. */
  availableToSpend: number;
  physicalAssets: number;
  /** The parts of net worth, or null when it is all ordinary accounts. */
  netWorthParts: NetWorthParts | null;
  investments: number;
  cardDebt: number;
  creditLimit: number;
  cardUtilization: number | null;
  /** Whether any credit card account exists; without one there is no card figure to show. */
  hasCards: boolean;
  /** The next declared recurring charge due, or null. */
  nextCharge: UpcomingBill | null;
  /** Undeclared recurring charges the server found in history. */
  undeclaredRecurringCount: number;
  /** This month's recurring bills: paid plus still due. Null when unavailable. */
  recurringMonth: RecurringMonth | null;
  /** Active tracked bills, for the tile's caption. */
  recurringCount: number;
  /** Collections running now or with spending this month; usually empty. */
  collections: DashboardCollection[];
}

const EMPTY_COLLECTIONS: Collection[] = [];

// The Dashboard page imports it from here.
export { useToday } from '../../hooks/useToday';

const monthLabelOf = (month: string): string => {
  const [y, m] = month.split('-').map(Number);
  if (!y || !m) return month;
  return new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
};

export function useOverviewModel(sources: OverviewSources, today: Date): OverviewModel {
  const { accounts, transactions, categories, goals, recurring, recurringOverview = null, snapshots, assets, failedSources, paycheckPlan, paydayShown } = sources;
  const goalPlan = sources.goalPlan ?? null;
  const valuations = sources.valuations ?? NO_VALUATIONS;
  const collections = sources.collections ?? EMPTY_COLLECTIONS;

  const ctx = useMemo(
    () => buildClassificationContext(accounts, categories),
    [accounts, categories],
  );

  return useMemo<OverviewModel>(() => {
    const monthKey = monthKeyOf(today);
    const dataIncomplete = failedSources.length > 0;

    const monthTx = transactions.filter(t => t.transaction_date.slice(0, 7) === monthKey);
    const metrics = calculatePeriodMetrics(monthTx, ctx);

    const activity = buildMonthActivity({
      transactions,
      month: monthKey,
      today,
      income: metrics.income,
      expenses: metrics.expenses,
      dataIncomplete: failedSources.includes('transactions'),
    });

    const everyday = everydaySpending(transactions, ctx);
    const leftOut = everyday.leftOut(monthTx);

    const comparison = buildSpendingComparison({
      transactions,
      month: monthKey,
      today,
      ctx,
      currentExpenses: metrics.expenses,
      fromGoals: leftOut.goals,
    });

    const review = buildImportReview(transactions, monthKey);

    // Every account figure below comes from the canonical definitions in
    // `features/accounts/calculations/totals`. These used to be inline reduces
    // that happened to agree; a shared call cannot drift.
    // Goals matter here: money set aside for one is not available to spend.
    const accountTotals = calculateAccountTotals(accounts, goals);
    const worth = calculateNetWorth(accounts, assets, valuations);
    const currentNetWorth = worth.total;

    const points = withCurrentNetWorth(snapshots, worth, monthKey)
      .slice(-12)
      .map(snap => ({
        month: snap.month,
        label: compactMonthLabel(snap.month),
        value: Number(snap.net_worth ?? snap.accounts ?? snap.balance ?? 0),
      }));

    const start = points.length > 0 ? points[0].value : currentNetWorth;
    const change = currentNetWorth - start;
    const netWorth: NetWorthTrend = {
      points,
      current: currentNetWorth,
      start,
      change,
      pctChange: start === 0 ? null : change / Math.abs(start),
      months: points.length,
      hasTrend: points.length >= 2,
      timeframeLabel: points.length >= 12
        ? 'Last 12 months'
        : points.length >= 2
          ? `Since ${monthLabelOf(points[0].month)}`
          : 'Not enough history yet',
    };

    const bills = failedSources.includes('recurring')
      ? []
      : upcomingBills(recurring, { accounts, categories, today, horizonDays: 45 });
    const nextCharge = bills.find(b => b.daysUntil >= 0) ?? null;

    const declaredKeys = new Set<string>();
    recurring.forEach(r => {
      if (!r.is_active) return;
      const key = normalizeMerchantName(r.description);
      if (key) declaredKeys.add(key);
    });
    const undeclaredRecurringCount = recurringOverview
      ? recurringOverview.suggestions.filter(s => !s.is_income).length
      : 0;

    // The most recent month that has actually finished, for the all-clear line.
    const previousMonth = addMonths(monthKey, -1);
    const previousTx = transactions.filter(t => t.transaction_date.slice(0, 7) === previousMonth);
    const lastCompleted = previousTx.length > 0
      ? { month: previousMonth, net: calculatePeriodMetrics(previousTx, ctx).net }
      : null;

    // ── Morning Brief inputs ────────────────────────────────────────────────
    // Everything below reuses the analytics calculations rather than growing a
    // second set. The cost is one extra pass over the same arrays, inside the
    // memo that already runs once per data change.

    const todayKey = dateKey(today);
    const windowStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (RECENT_WINDOW_DAYS - 1));
    const windowStartKey = dateKey(windowStart);
    const recentTransactions = transactions.filter(t => {
      const day = t.transaction_date.slice(0, 10);
      return day >= windowStartKey && day <= todayKey;
    });
    const recentMetrics = calculatePeriodMetrics(recentTransactions, ctx);

    const availableMonths = Array.from(
      new Set(transactions.map(t => t.transaction_date.slice(0, 7))),
    ).sort();

    const period = resolvePeriod('this-month', {
      today,
      customMonth: monthKey,
      earliestMonth: availableMonths[0] ?? null,
    });

    const completedMonths = availableMonths.filter(m => m < monthKey);
    const monthly = monthlyMetrics(transactions, completedMonths, ctx);

    const categoryRows = calculateCategoryComparisons({
      transactions,
      categories,
      period,
      baseline: baselineMonths(period, availableMonths, today),
      ctx,
      everyday,
    });

    // The same savings figures Analytics quotes, and the same featured goal,
    // rather than a second average computed for the brief alone.
    const savings = calculateSavingsMetrics({
      transactions,
      goals: failedSources.includes('savings goals') ? [] : goals,
      period,
      baseline: completedMonths,
      ctx,
      today,
    });

    const forecast = calculateForecast({
      period,
      transactions,
      recurring,
      categories: categoryRows,
      monthly,
      ctx,
      today,
      everyday,
    });

    // The pace quotes the forecast's end-of-month figure, so rent paid on the
    // 1st is counted once rather than multiplied by the days left.
    const pace = calculateSpendingPace({
      monthExpenses: metrics.expenses - leftOut.total,
      elapsedFraction: period.elapsed,
      completedMonthExpenses: monthlyMetrics(everyday.transactions, completedMonths, ctx).map(m => m.metrics.expenses),
      projected: forecast.available && forecast.expenses ? forecast.expenses.projected - leftOut.total : null,
      leftOut,
    });

    const brief = buildMorningBrief({
      today,
      activity,
      dataIncomplete,
      unreviewedCount: review.unfiled,
      accounts,
      primaryGoal: savings.primaryGoal,
      primaryGoalFinish: goalPlan?.goals.find(p => p.goal.id === savings.primaryGoal?.id)?.finishLabel ?? null,
      recentMetrics,
      recentTransactions,
      declaredRecurringKeys: declaredKeys,
      pace,
      forecast,
      upcoming: bills,
      lastCompleted,
      undeclaredRecurringCount,
      heroShowsActivityContext: activity.headline != null,
      collections,
      offerPaycheckPlan: paycheckPlan?.configured === false,
      paydayDeposits: paydayShown ? paycheckPlan?.latest?.deposits.map(d => Number(d.amount)) : undefined,
    });

    return {
      monthKey,
      metrics,
      activity,
      comparison,
      review,
      brief,
      recentMetrics,
      pace,
      forecast,
      netWorth,
      availableToSpend: accountTotals.availableToSpend,
      // The same server valuation Portfolio and Fin use, so a holding has one
      // value wherever it appears.
      physicalAssets: valuePortfolio(
        assets.filter(a => a.asset_class === 'physical'), valuations,
      ).total,
      investments: valuePortfolio(
        assets.filter(a => a.asset_class === 'investment'), valuations,
      ).total,
      netWorthParts: netWorthParts(accounts, worth.accounts, worth.holdings, assets.length > 0),
      cardDebt: accountTotals.cardDebt,
      creditLimit: accountTotals.creditLimit,
      cardUtilization: accountTotals.utilization,
      hasCards: accounts.some(a => a.type === 'credit_card'),
      nextCharge,
      undeclaredRecurringCount,
      recurringMonth: monthFromOverview(recurringOverview),
      recurringCount: recurringOverview?.bill_count ?? 0,
      collections: dashboardCollections(collections, transactions, ctx, monthKey),
    };
  }, [accounts, transactions, categories, goals, recurring, recurringOverview, snapshots, assets, valuations, failedSources, collections, goalPlan, paycheckPlan, paydayShown, ctx, today]);
}
