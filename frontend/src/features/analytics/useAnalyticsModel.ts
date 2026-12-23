/**
 * Assembles the whole analytics view model in one memoised pass.
 *
 * Everything on the page reads from the object this returns, which is what
 * keeps the period filter honest: there is exactly one `ResolvedPeriod` and
 * every number is derived from it. The old page recomputed a dozen totals on
 * every render and let two sections quietly ignore the filter entirely.
 */

import { useMemo } from 'react';
import type {
  Account,
  Asset,
  Category,
  Collection,
  MonthSnapshot,
  RecurringOverview,
  RecurringTransaction,
  SavingsGoal,
  Transaction,
} from '../../types';
import type {
  CategoryComparison,
  ClassificationContext,
  FinancialHealth,
  Forecast,
  Insight,
  NetWorthAnalysis,
  PeriodId,
  PeriodMetrics,
  PeriodSummaryData,
  RecurringOutlook,
  ResolvedPeriod,
  SavingsMetrics,
  TrendMonth,
  TypicalPeriod,
} from './types';
import type { CashFlowData } from './types';
import { addMonths, baselineDescription, baselineMonths, dateKey, monthKeyOf, monthRange, resolvePeriod } from './period';
import { buildClassificationContext } from './calculations/transactions';
import {
  calculatePeriodMetrics, investedInYear, monthlyMetrics, transactionsInRange,
} from './calculations/metrics';
import { calculateCategoryComparisons, spendingBreakdown } from './calculations/categories';
import { calculateSavingsMetrics } from './calculations/savings';
import { everydaySpending, type LeftOut } from './calculations/oneOffs';
import { monthTrend } from './calculations/usualMonth';
import { calculateNetWorthChange } from './calculations/netWorth';
import { buildCashFlow } from './calculations/cashflow';
import { buildRecurringOutlook } from './calculations/recurring';
import { generateDeterministicInsights } from './calculations/insights';
import { periodCollectionSpending } from '../collections/calculations/periods';
import { buildPeriodSummary } from './calculations/summary';
import { calculateFinancialHealth } from './calculations/health';
import { calculateForecast } from './calculations/forecast';
import { monthlyRecurringExpense } from './calculations/recurring';
import { calculateAccountTotals } from '../accounts/calculations/totals';
import { NO_VALUATIONS, type Valuations } from '../portfolio/calculations/investments';
import { calculateNetWorth, withCurrentNetWorth } from '../portfolio/calculations/wealth';

export interface AnalyticsSources {
  transactions: Transaction[];
  /** Trips, holidays, moves: only used to explain the period, never to change it. */
  collections?: Collection[];
  categories: Category[];
  accounts: Account[];
  goals: SavingsGoal[];
  recurring: RecurringTransaction[];
  /** Server-built recurring overview: suggestions and this month's figures. */
  recurringOverview?: RecurringOverview | null;
  snapshots: MonthSnapshot[];
  assets: Asset[];
  /** The server's valuation of each holding; empty until it loads. */
  valuations?: Valuations;
}

export interface AnalyticsModel {
  period: ResolvedPeriod;
  /** Built once here; components reuse it rather than rebuilding their own. */
  ctx: ClassificationContext;
  availableMonths: string[];
  metrics: PeriodMetrics;
  previousMetrics: PeriodMetrics | null;
  categories: CategoryComparison[];
  spending: CategoryComparison[];
  savings: SavingsMetrics;
  netWorth: NetWorthAnalysis;
  cashFlow: CashFlowData;
  recurring: RecurringOutlook;
  insights: Insight[];
  summary: PeriodSummaryData;
  health: FinancialHealth;
  forecast: Forecast;
  /** Up to the last 12 calendar months with activity (or all of last year), oldest first. */
  trend: TrendMonth[];
  /** A typical period of the same length, or null without three completed months. */
  typical: TypicalPeriod | null;
  /** What a typical period does not have: this one's big one-offs and what goals paid for. */
  leftOut: LeftOut;
  baseline: string[];
  baselineLabel: string;
  /** Net worth as of now — sum of non-investment account balances. */
  currentNetWorth: number;
  periodTransactions: Transaction[];
  /** Net money into assets across the whole calendar year. */
  investedThisYear: number;
  /** The calendar year `investedThisYear` covers. */
  year: number;
}

export interface AnalyticsSelection {
  periodId: PeriodId;
  customMonth: string;
  /** Trailing months to chart for net worth. */
  netWorthWindow: number;
}

const NO_COLLECTIONS: Collection[] = [];

export function useAnalyticsModel(
  sources: AnalyticsSources,
  selection: AnalyticsSelection,
  today: Date,
): AnalyticsModel {
  const { transactions, categories, accounts, goals, recurring, recurringOverview = null, snapshots, assets } = sources;
  const collections = sources.collections ?? NO_COLLECTIONS;
  const valuations = sources.valuations ?? NO_VALUATIONS;
  const { periodId, customMonth, netWorthWindow } = selection;

  const availableMonths = useMemo(() => {
    const seen = new Set<string>();
    transactions.forEach(t => seen.add(t.transaction_date.slice(0, 7)));
    return Array.from(seen).sort().reverse();
  }, [transactions]);

  const ctx = useMemo(
    () => buildClassificationContext(accounts, categories),
    [accounts, categories],
  );

  const period = useMemo(() => {
    const ascending = [...availableMonths].sort();
    return resolvePeriod(periodId, {
      today,
      customMonth,
      earliestMonth: ascending[0] ?? null,
    });
  }, [periodId, customMonth, availableMonths, today]);

  return useMemo<AnalyticsModel>(() => {
    const ascendingMonths = [...availableMonths].sort();
    const baseline = baselineMonths(period, ascendingMonths, today);

    const periodTransactions = transactionsInRange(transactions, period);
    const everyday = everydaySpending(transactions, ctx);
    const leftOut = everyday.leftOut(periodTransactions);
    const metrics = calculatePeriodMetrics(periodTransactions, ctx);
    const previousMetrics = period.previous
      ? calculatePeriodMetrics(transactionsInRange(transactions, period.previous), ctx)
      : null;

    const categoryRows = calculateCategoryComparisons({
      transactions,
      categories,
      period,
      baseline,
      ctx,
      everyday,
    });

    const savings = calculateSavingsMetrics({
      transactions,
      goals,
      period,
      baseline,
      ctx,
      today,
    });

    // The same net worth the Overview hero shows, and the chart's last point
    // set to it, so "now" is one number on both tabs.
    const worth = calculateNetWorth(accounts, assets, valuations);
    const netWorth = calculateNetWorthChange(withCurrentNetWorth(snapshots, worth, monthKeyOf(today)), {
      transactions,
      assets,
      ctx,
      months: netWorthWindow,
    });

    const cashFlow = buildCashFlow({ transactions, recurring, period, ctx });

    const recurringOutlook = buildRecurringOutlook({
      recurring,
      transactions,
      accounts,
      categories,
      ctx,
      today,
      suggestions: recurringOverview?.suggestions ?? [],
    });

    const baselineMetrics = baseline.length >= 3 ? monthlyMetrics(everyday.transactions, baseline, ctx) : [];
    const scale = Math.max(1, period.months.length);
    const typical: TypicalPeriod | null = baselineMetrics.length > 0
      ? (() => {
        const avg = (pick: (m: PeriodMetrics) => number) =>
          (baselineMetrics.reduce((s, b) => s + pick(b.metrics), 0) / baselineMetrics.length) * scale;
        return { income: avg(m => m.income), expenses: avg(m => m.expenses), net: avg(m => m.net), months: baselineMetrics.length };
      })()
      : null;

    const everydayByCollection = new Map(
      periodCollectionSpending(transactionsInRange(everyday.transactions, period), collections, ctx)
        .map(entry => [entry.collection.id, entry.spent]),
    );
    const insights = generateDeterministicInsights({
      period,
      metrics,
      previousMetrics,
      categories: categoryRows,
      savings,
      recurring: recurringOutlook,
      netWorth,
      collections: periodCollectionSpending(periodTransactions, collections, ctx)
        .map(entry => ({
          id: entry.collection.id, name: entry.collection.name, spent: entry.spent, everyday: everydayByCollection.get(entry.collection.id) ?? 0,
        })),
      typical,
      leftOut,
    });

    // Free today: spendable money not set aside for goals, less the bills
    // still due before the month ends, overdue ones included.
    const monthEnd = dateKey(new Date(today.getFullYear(), today.getMonth() + 1, 0));
    const billsStillDue = recurringOutlook.upcoming
      .filter(b => b.dueDate <= monthEnd)
      .reduce((s, b) => s + b.amount, 0);
    const spareCash = accounts.length > 0
      ? calculateAccountTotals(accounts, goals).availableToSpend - billsStillDue
      : null;

    const summary = buildPeriodSummary({
      period,
      metrics,
      previousMetrics,
      categories: categoryRows,
      savings,
      netWorth,
      recurring: recurringOutlook,
      spareCash,
      fromGoals: leftOut.goals,
    });

    // Completed months only — the month in progress would distort both the
    // health window and the forecast baseline.
    const currentMonth = monthKeyOf(today);
    const completedMonths = ascendingMonths.filter(m => m < currentMonth);
    const monthly = monthlyMetrics(transactions, completedMonths, ctx);

    // Canonical populations, shared with Accounts and Overview.
    const { emergencyCash } = calculateAccountTotals(accounts, goals);
    const cards = accounts.filter(a => a.type === 'credit_card');
    const creditCardDebt = cards.reduce((s, a) => s + Math.max(0, -Number(a.balance)), 0);
    const creditLimit = cards.reduce((s, a) => s + (Number(a.credit_limit) || 0), 0);

    const health = calculateFinancialHealth({
      monthly,
      emergencyCash,
      creditCardDebt,
      creditLimit,
      monthlyRecurringExpense: monthlyRecurringExpense(recurring),
      hasCreditCards: cards.length > 0,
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

    // The trend covers the last twelve months, whatever period is selected, so
    // the selected months can be read against what came before them. It starts
    // at the first month with any activity rather than padding with empties.
    // "Last year" is drawn as that year: most of it is already out of the window.
    const firstActive = ascendingMonths[0] ?? currentMonth;
    const trendMonths = period.id === 'last-year'
      ? period.months
      : monthRange(addMonths(currentMonth, -11), currentMonth);
    const trend = monthTrend(transactions, ctx, trendMonths.filter(m => m >= firstActive), currentMonth, period.months);

    return {
      period,
      ctx,
      availableMonths,
      metrics,
      previousMetrics,
      categories: categoryRows,
      spending: spendingBreakdown(categoryRows),
      savings,
      netWorth,
      cashFlow,
      recurring: recurringOutlook,
      insights,
      summary,
      health,
      forecast,
      trend,
      typical,
      leftOut,
      baseline,
      baselineLabel: baselineDescription(baseline.length),
      currentNetWorth: worth.total,
      periodTransactions,
      // A running total, so a month with no purchases still shows the year's
      // contributions rather than reading as though nothing was ever invested.
      investedThisYear: investedInYear(transactions, ctx, today),
      year: today.getFullYear(),
    };
  }, [
    availableMonths, period, today, transactions, categories, accounts, goals,
    recurring, recurringOverview, snapshots, assets, valuations, ctx, netWorthWindow, collections,
  ]);
}
