/**
 * One calendar year, added up with the definitions the rest of the app uses.
 *
 * Nothing here defines money again: the dates come from `resolveYear`, the
 * totals from `calculatePeriodMetrics`, the categories from the Analytics
 * comparison (split lines and refunds included), so this page and Analytics
 * cannot show two different years. A refund counts in the year it arrives.
 */

import type { Account, Asset, Category, Collection, InvestmentKind, InvestmentMovement, InvestmentSummary, MonthSnapshot, Transaction } from '../../../types';
import type { CategoryComparison, ClassificationContext, PeriodMetrics, ResolvedPeriod, TrendMonth } from '../../analytics/types';
import { dayLabel, dollars, monthLabel, plural } from '../../analytics/format';
import { monthKeyOf, resolveYear } from '../../analytics/period';
import { calculateCategoryComparisons, spendingBreakdown, topMerchants } from '../../analytics/calculations/categories';
import { calculatePeriodMetrics, transactionsInRange } from '../../analytics/calculations/metrics';
import { findOneOffs, type OneOff } from '../../analytics/calculations/oneOffs';
import { monthTrend } from '../../analytics/calculations/usualMonth';
import { buildClassificationContext, merchantDisplayName } from '../../analytics/calculations/transactions';
import { periodCollectionSpending, type CollectionPeriodSpend } from '../../collections/calculations/periods';
import type { Valuations } from '../../portfolio/calculations/investments';
import { calculateNetWorth, withCurrentNetWorth } from '../../portfolio/calculations/wealth';

export const IRA_KINDS: InvestmentKind[] = ['roth_ira', 'traditional_ira'];
const RETIREMENT_KINDS: InvestmentKind[] = [...IRA_KINDS, '401k'];

/** Money in and out of accounts of these kinds. A move between two of them is neither. */
export function movementsOf(
  investments: InvestmentSummary[], kinds: InvestmentKind[],
): { account: InvestmentSummary; movement: InvestmentMovement }[] {
  const accounts = investments.filter(a => a.kind != null && kinds.includes(a.kind));
  const own = new Set(accounts.map(a => a.account_id));
  return accounts.flatMap(account => account.movements
    .filter(m => !own.has(m.other_account_id))
    .map(movement => ({ account, movement })));
}

export interface YearRetirement {
  /** Deposits made during the year. */
  added: number;
  /** The part of `added` supplied by an employer rather than the user. */
  employerMatch: number;
  takenOut: number;
  /** The part of `added` counted toward the tax year before. */
  forYearBefore: number;
}

export function retirementInYear(investments: InvestmentSummary[], year: number): YearRetirement {
  const total: YearRetirement = { added: 0, employerMatch: 0, takenOut: 0, forYearBefore: 0 };
  movementsOf(investments, RETIREMENT_KINDS).forEach(({ movement }) => {
    if (Number(movement.date.slice(0, 4)) !== year) return;
    const amount = Number(movement.amount);
    if (amount < 0) { total.takenOut -= amount; return; }
    total.added += amount;
    if (movement.year != null && movement.year < year) total.forYearBefore += amount;
  });
  investments.filter(account => account.kind === '401k').forEach(account => {
    (account.payroll ?? []).forEach(contribution => {
      if (Number(contribution.date.slice(0, 4)) !== year) return;
      const amount = Number(contribution.amount);
      total.added += amount;
      if (contribution.kind === 'employer') total.employerMatch += amount;
    });
  });
  return total;
}

export interface YearNetWorth { from: number; fromMonth: string; to: number; toMonth: string; change: number }

/**
 * Net worth from the end of the year before to the year's last recorded month.
 * In a first year there is no December before it, so it runs from the end of
 * the first recorded month. Null when there are not two points to compare.
 */
export function netWorthInYear(snapshots: MonthSnapshot[], year: number): YearNetWorth | null {
  const points = snapshots
    .filter(s => s.net_worth != null && s.month >= `${year - 1}-12` && s.month <= `${year}-12`)
    .sort((a, b) => a.month.localeCompare(b.month));
  if (points.length < 2) return null;
  const [first, last] = [points[0], points[points.length - 1]];
  const [from, to] = [Number(first.net_worth), Number(last.net_worth)];
  return { from, fromMonth: first.month, to, toMonth: last.month, change: to - from };
}

export interface YearSources {
  transactions: Transaction[];
  accounts: Account[];
  categories: Category[];
  collections: Collection[];
  /** Null when they could not be loaded: the figure is then unknown, not zero. */
  investments: InvestmentSummary[] | null;
  snapshots: MonthSnapshot[];
  /** Null when they could not be loaded. */
  assets: Asset[] | null;
  valuations: Valuations;
}

export interface YearReport {
  year: number;
  period: ResolvedPeriod;
  metrics: PeriodMetrics;
  categories: CategoryComparison[];
  oneOffs: OneOff[];
  /** A transaction can be in several, so these are never added together. */
  collections: CollectionPeriodSpend[];
  trend: TrendMonth[];
  retirement: YearRetirement | null;
  netWorth: YearNetWorth | null;
  highlights: string[];
}

export const earliestMonthOf = (transactions: Transaction[]): string | null =>
  transactions.reduce<string | null>((min, t) => {
    const month = t.transaction_date.slice(0, 7);
    return min == null || month < min ? month : min;
  }, null);

export function buildYearReport(year: number, sources: YearSources, today: Date): YearReport {
  const { transactions, accounts, categories, assets } = sources;
  const ctx = buildClassificationContext(accounts, categories);
  const period = resolveYear(year, { today, earliestMonth: earliestMonthOf(transactions) });
  const inYear = transactionsInRange(transactions, period);
  const currentMonth = monthKeyOf(today);

  const snapshots = assets
    ? withCurrentNetWorth(sources.snapshots, calculateNetWorth(accounts, assets, sources.valuations), currentMonth)
    : sources.snapshots;
  const trend = monthTrend(transactions, ctx, period.months, currentMonth, period.months);

  return {
    year,
    period,
    metrics: calculatePeriodMetrics(inYear, ctx),
    categories: spendingBreakdown(calculateCategoryComparisons({ transactions, categories, period, baseline: [], ctx })),
    oneOffs: [...findOneOffs(transactions, ctx).values()]
      .filter(o => o.transaction.transaction_date >= period.start && o.transaction.transaction_date <= period.end)
      .sort((a, b) => b.amount - a.amount),
    collections: periodCollectionSpending(inYear, sources.collections, ctx),
    trend,
    retirement: sources.investments && retirementInYear(sources.investments, year),
    netWorth: netWorthInYear(snapshots, year),
    highlights: buildHighlights(inYear, trend, ctx),
  };
}

/** Fewer visits than this to one place is not worth a line. */
const MIN_VISITS = 5;

/** A few facts, each one a figure that can be found in the ledger. No praise. */
function buildHighlights(transactions: Transaction[], trend: TrendMonth[], ctx: ClassificationContext): string[] {
  const out: string[] = [];
  const whole = trend.filter(m => !m.partial && (m.income > 0 || m.expenses > 0));
  if (whole.length >= 2) {
    const best = whole.reduce((a, b) => (b.net > a.net ? b : a));
    const most = whole.reduce((a, b) => (b.expenses > a.expenses ? b : a));
    if (best.net > 0) out.push(`Most left after spending was in ${monthLabel(best.month)}: ${dollars(best.net)}.`);
    out.push(`You spent the most in ${monthLabel(most.month)}: ${dollars(most.expenses)}.`);
  }
  const { largestExpense: biggest } = calculatePeriodMetrics(transactions, ctx);
  if (biggest) {
    out.push(`Largest purchase: ${merchantDisplayName(biggest.description)}, ${dollars(Number(biggest.amount))} on ${dayLabel(biggest.transaction_date, biggest.transaction_date)}.`);
  }
  const visited = topMerchants(transactions, ctx, Infinity).sort((a, b) => b.count - a.count)[0];
  if (visited && visited.count >= MIN_VISITS) {
    out.push(`Where you paid most often: ${visited.name}, ${plural(visited.count, 'time')}, ${dollars(visited.total)} in all.`);
  }
  return out;
}
