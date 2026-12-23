/**
 * The plain-English period review.
 *
 * Templated, not generated. Every clause is attached to a number computed
 * elsewhere on the page, which means the summary can never drift from the
 * charts underneath it — and it costs nothing to produce. The project already
 * has an AI assistant on its own route for open-ended questions; a summary
 * that must agree with a table is a job for arithmetic.
 *
 * Clauses are only emitted when they clear a materiality threshold, so a quiet
 * month produces two short sentences instead of five hedged ones.
 */

import type {
  CategoryComparison,
  NetWorthAnalysis,
  PeriodMetrics,
  PeriodSummaryData,
  RecurringOutlook,
  ResolvedPeriod,
  SavingsMetrics,
} from '../types';
import {
  dollars, monthLabel, percent, rateTransition, signedPercent,
} from '../format';
import { isEarly, periodName, periodUnit } from '../period';
import { pctChange } from './transactions';

const MATERIAL_DOLLARS = 25;
const MATERIAL_PCT = 0.05;

export interface SummaryContext {
  period: ResolvedPeriod;
  metrics: PeriodMetrics;
  previousMetrics: PeriodMetrics | null;
  categories: CategoryComparison[];
  savings: SavingsMetrics;
  netWorth: NetWorthAnalysis;
  recurring: RecurringOutlook;
  /** What goals paid for in the period. */
  fromGoals?: number;
  /**
   * Money that is free today: available to spend (goal money left out) less
   * the bills still due this month. Null when it cannot be worked out. A
   * suggestion to move money toward a goal is sized by this, never by what a
   * period "kept", which may long since have been spent or invested.
   */
  spareCash?: number | null;
}

/** Whether goal money explains at least half of a rise. */
const mostlyGoals = (fromGoals: number | undefined, rise: number): boolean =>
  rise > 0 && (fromGoals ?? 0) >= rise / 2;

const comparisonName = (period: ResolvedPeriod): string | null => {
  if (!period.previous) return null;
  if (period.previous.partial) return period.previous.label;
  return period.previous.months.length === 1
    ? monthLabel(period.previous.months[0])
    : period.previous.label;
};

export function buildPeriodSummary(ctx: SummaryContext): PeriodSummaryData {
  const { period, metrics, previousMetrics, categories, savings, netWorth } = ctx;
  const name = periodName(period);
  const versus = comparisonName(period);
  const sentences: string[] = [];

  // Nothing to describe.
  if (metrics.transactionCount === 0) {
    return {
      headline: `No activity recorded for ${name}`,
      sentences: ['Once transactions land in this period, a written review will appear here.'],
      verdict: null,
      suggestion: null,
      hasComparison: false,
    };
  }

  const running = period.isIncomplete;
  // One bill or one paycheck decides the first few days, so they are described
  // and not judged.
  const early = isEarly(period);
  const hasComparison = !!previousMetrics && (previousMetrics.income > 0 || previousMetrics.expenses > 0);
  const expenseChange = previousMetrics ? pctChange(metrics.expenses, previousMetrics.expenses) : null;
  const incomeChange = previousMetrics ? pctChange(metrics.income, previousMetrics.income) : null;

  // ── Verdict ─────────────────────────────────────────────────────────────────
  let verdict: PeriodSummaryData['verdict'] = null;
  if (hasComparison && previousMetrics && !early) {
    const netDelta = metrics.net - previousMetrics.net;
    const scale = Math.max(Math.abs(previousMetrics.net), metrics.income, MATERIAL_DOLLARS * 4);
    if (netDelta > scale * 0.1) verdict = 'stronger';
    else if (netDelta < -scale * 0.1) verdict = 'weaker';
    else verdict = 'steady';
  }

  // "May – Jul 2026 was a strong month" would be wrong, so the noun follows
  // the shape of the range.
  const unit = periodUnit(period);
  const finished = verdict === 'stronger'
    ? `${name} was a strong ${unit}.`
    : verdict === 'weaker'
      ? `${name} was a tighter ${unit} than ${versus}.`
      : verdict === 'steady'
        ? `${name} tracked close to ${versus}.`
        : `Here is how ${name} looked.`;
  const inProgress = verdict === 'stronger'
    ? `${name} is ahead of ${versus} so far.`
    : verdict === 'weaker'
      ? `${name} is tighter than ${versus} so far.`
      : verdict === 'steady'
        ? `${name} is close to ${versus} so far.`
        : `Here is how ${name} looks so far.`;
  const headline = running ? inProgress : finished;

  // ── Income and expense movement ─────────────────────────────────────────────
  if (hasComparison && previousMetrics && versus && !early) {
    const parts: string[] = [];
    if (expenseChange != null && Math.abs(expenseChange) >= MATERIAL_PCT
      && Math.abs(metrics.expenses - previousMetrics.expenses) >= MATERIAL_DOLLARS) {
      parts.push(
        `spending ${expenseChange < 0 ? 'fell' : 'rose'} ${percent(Math.abs(expenseChange), 1)} to ${dollars(metrics.expenses)}${mostlyGoals(ctx.fromGoals, metrics.expenses - previousMetrics.expenses) ? `, ${dollars(ctx.fromGoals ?? 0)} of it paid from goals,` : ''}`,
      );
    }
    if (incomeChange != null && Math.abs(incomeChange) >= MATERIAL_PCT
      && Math.abs(metrics.income - previousMetrics.income) >= MATERIAL_DOLLARS) {
      parts.push(
        `income ${incomeChange < 0 ? 'fell' : 'rose'} ${percent(Math.abs(incomeChange), 1)} to ${dollars(metrics.income)}`,
      );
    }
    if (parts.length > 0) {
      sentences.push(`Compared with ${versus}, ${parts.join(' and ').replace(/,$/, '')}.`);
    } else {
      sentences.push(`Income and spending both held close to ${versus}.`);
    }
  } else {
    sentences.push(
      `You brought in ${dollars(metrics.income)} and spent ${dollars(metrics.expenses)}${running ? ' so far' : ''}.`,
    );
  }

  // ── What moved the most, and why, when a single category explains it ────────
  const movers = (early || !hasComparison ? [] : [...categories])
    .filter(c => Math.abs(c.deltaVsPrevious) >= MATERIAL_DOLLARS)
    .sort((a, b) => Math.abs(b.deltaVsPrevious) - Math.abs(a.deltaVsPrevious));
  const topDrop = movers.filter(c => c.deltaVsPrevious < 0)[0];
  const topRise = movers.filter(c => c.deltaVsPrevious > 0)[0];

  if (topDrop && Math.abs(topDrop.deltaVsPrevious) >= Math.abs(topRise?.deltaVsPrevious ?? 0)) {
    const tail = topDrop.average > 0 && topDrop.current - topDrop.outside <= topDrop.average * 1.1
      ? ' — back around its usual level'
      : '';
    sentences.push(
      `The biggest single change was ${topDrop.name}, down ${dollars(Math.abs(topDrop.deltaVsPrevious))}${tail}.`,
    );
  } else if (topRise) {
    const oneOff = mostlyGoals(topRise.fromGoals, topRise.deltaVsPrevious) ? ', most of it paid from goals' : topRise.drivenByOneTransaction ? ', most of it a single purchase' : '';
    sentences.push(
      `The biggest single change was ${topRise.name}, up ${dollars(topRise.deltaVsPrevious)}${oneOff}.`,
    );
  }

  // ── Savings ─────────────────────────────────────────────────────────────────
  const tense = running ? 'is' : 'was';
  if (early) {
    // A rate three days in is one paycheck, or none.
  } else if (metrics.savingsRate != null) {
    const left = `leaving ${dollars(metrics.net)} after expenses`;
    // A rate change is reported in percentage points, never as a percentage of
    // itself — 27.2% to 79.1% is a 51.9-point rise, not a 191% one.
    if (savings.rateDelta != null && savings.previousRate != null && Math.abs(savings.rateDelta) >= 0.03) {
      sentences.push(
        // "up 15.0 pp", not "up +15.0 pp": the word carries the direction.
        `Your savings rate ${tense} ${percent(metrics.savingsRate)}, ${savings.rateDelta > 0 ? 'up' : 'down'} `
        + `${(Math.abs(savings.rateDelta) * 100).toFixed(1)} pp compared with ${versus} `
        + `(${rateTransition(savings.previousRate, metrics.savingsRate)}), ${left}.`,
      );
    } else {
      sentences.push(`Your savings rate ${tense} ${percent(metrics.savingsRate)}, ${left}.`);
    }
  } else if (metrics.expenses > 0) {
    sentences.push('No income was recorded in this period, so a savings rate cannot be calculated.');
  }

  // ── Net worth ───────────────────────────────────────────────────────────────
  if (netWorth.points.length >= 2 && Math.abs(netWorth.change) >= MATERIAL_DOLLARS) {
    sentences.push(
      `Net worth is ${netWorth.change >= 0 ? 'up' : 'down'} ${dollars(Math.abs(netWorth.change))} across the charted window${netWorth.pctChange != null ? ` (${signedPercent(netWorth.pctChange)})` : ''}.`,
    );
  }

  // ── One suggested action ────────────────────────────────────────────────────
  const suggestion = buildSuggestion(ctx, topRise);

  return {
    headline,
    sentences: sentences.slice(0, 4),
    verdict,
    suggestion,
    hasComparison,
  };
}

/** Below this, a nudge to move spare money is noise. */
const MIN_SPARE_TO_SUGGEST = 50;

function buildSuggestion(
  ctx: SummaryContext,
  topRise: CategoryComparison | undefined,
): string | null {
  const { metrics, savings, recurring } = ctx;

  if (metrics.uncategorizedCount >= 3) {
    return `Filing the ${metrics.uncategorizedCount} uncategorized transactions would sharpen every comparison on this page.`;
  }
  if (recurring.subscriptions.increased.length > 0) {
    const top = recurring.subscriptions.increased[0];
    return `Worth reviewing ${top.name} — its charge went up by ${dollars(top.delta)}.`;
  }
  if (topRise && !topRise.drivenByOneTransaction && topRise.outside < topRise.deltaVsPrevious / 2 && topRise.baselineMonths >= 3) {
    return `If you want one thing to watch next period, ${topRise.name} is the category that moved most.`;
  }
  // Sized by money that is free now. The live ledger "kept" $8,199 over nine
  // months and was told to move some of it to Trip; it had gone into $12,100
  // of gold, and only $693 was free, most of it needed for the month's bills.
  const spare = ctx.spareCash ?? 0;
  if (savings.primaryGoal && spare >= MIN_SPARE_TO_SUGGEST) {
    return `You have ${dollars(spare)} not set aside for a goal or needed for this month's bills. You could move some of it toward ${savings.primaryGoal.name}, which needs ${dollars(savings.primaryGoal.remaining)} more.`;
  }
  if (savings.goalCount === 0 && savings.saved > 0) {
    return `You saved ${dollars(savings.saved)} without a goal attached — setting one makes the progress visible.`;
  }
  return null;
}
