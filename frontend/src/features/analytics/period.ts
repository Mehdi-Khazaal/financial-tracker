/**
 * Period resolution — the single source of truth for "what range am I looking
 * at, and what do I compare it against".
 *
 * Every analytics component reads from one `ResolvedPeriod`, which is what
 * makes the date filter actually control the whole page. Dates are handled as
 * local `YYYY-MM-DD` strings throughout, matching how the API stores
 * `transaction_date`, so nothing ever shifts by a day across a timezone.
 */

import type { PeriodId, PeriodRange, ResolvedPeriod } from './types';
import { shortDay } from '../../utils/date';
import { monthLabel, shortMonthLabel } from './format';

const pad = (n: number) => String(n).padStart(2, '0');

export const PERIOD_OPTIONS: { id: PeriodId; label: string }[] = [
  { id: 'this-month', label: 'This month' },
  { id: 'last-3', label: 'Last 3 months' },
  { id: 'last-6', label: 'Last 6 months' },
  { id: 'this-year', label: 'This year' },
  { id: 'last-year', label: 'Last year' },
  { id: 'all-time', label: 'All time' },
  { id: 'custom', label: 'Custom' },
];

/** `Date` → `"YYYY-MM-DD"` in local time. */
export const dateKey = (d: Date): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** `Date` → `"YYYY-MM"` in local time. */
export const monthKeyOf = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;

/** `"YYYY-MM-DD"` or `"YYYY-MM..."` → `"YYYY-MM"`. */
export const monthOf = (iso: string): string => iso.slice(0, 7);

/** Parse `"YYYY-MM-DD"` as a local midnight `Date`. */
export const parseDate = (iso: string): Date => new Date(`${iso.slice(0, 10)}T00:00:00`);

/** First day of the month containing `ym` (`"YYYY-MM"`). */
export const startOfMonth = (ym: string): string => `${ym}-01`;

/** Last day of the month `ym`, as `"YYYY-MM-DD"`. */
export const endOfMonth = (ym: string): string => `${ym}-${pad(daysInMonth(ym))}`;

/** Days in the month `ym`. */
export const daysInMonth = (ym: string): number => {
  const [y, m] = ym.split('-').map(Number);
  return new Date(y, m, 0).getDate();
};

/**
 * The last day of the same stretch in another month: day 22 of December against
 * November 22. A shorter month is taken whole (January 30 against February 28).
 * Every part-month comparison, here and on the Overview, cuts off with this.
 */
export const sameStretchEnd = (ym: string, dayOfMonth: number): string =>
  `${ym}-${pad(Math.min(dayOfMonth, daysInMonth(ym)))}`;

/** Shift a month key by `delta` months. `addMonths('2026-01', -2)` → `'2025-11'`. */
export const addMonths = (ym: string, delta: number): string => {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return monthKeyOf(d);
};

/** Inclusive list of month keys from `from` to `to`, ascending. */
export const monthRange = (from: string, to: string): string[] => {
  const out: string[] = [];
  let cursor = from;
  // Guard against a malformed range producing an unbounded loop.
  for (let i = 0; i < 600 && cursor <= to; i += 1) {
    out.push(cursor);
    cursor = addMonths(cursor, 1);
  }
  return out;
};

/** Whole days from `a` to `b` (`b - a`), using local midnights. */
export const daysBetween = (a: string, b: string): number =>
  Math.round((parseDate(b).getTime() - parseDate(a).getTime()) / 86_400_000);

const rangeLabel = (months: string[]): string => {
  if (months.length === 0) return '—';
  if (months.length === 1) return monthLabel(months[0]);
  return `${shortMonthLabel(months[0])} – ${shortMonthLabel(months[months.length - 1])}`;
};

const buildRange = (months: string[]): PeriodRange => ({
  start: startOfMonth(months[0]),
  end: endOfMonth(months[months.length - 1]),
  months,
  label: rangeLabel(months),
});

/** The part of `range` that matches the days of a period in progress. */
const sameStretch = (range: PeriodRange, todayKey: string): PeriodRange => {
  const end = sameStretchEnd(range.months[range.months.length - 1], Number(todayKey.slice(8, 10)));
  const from = shortDay(range.start, todayKey);
  const to = shortDay(end, todayKey);
  const label = range.start === end
    ? from
    : range.months.length === 1
      ? `${shortDay(range.start, range.start)}–${to.replace(/^\w+ /, '')}`
      : `${from} – ${to}`;
  return { ...range, end, label, partial: true };
};

/** A calendar year, chosen as "This year" or "Last year" or on its own page. */
const isYear = (id: PeriodId): boolean => id === 'this-year' || id === 'last-year';

/**
 * One calendar year: up to this month while it runs, whole once it is over.
 *
 * It starts where the records start, and says so ("Since March 2026"): months
 * nobody recorded are not months with nothing in them. It is compared with the
 * year before only when the records cover all of that stretch, because nine
 * recorded months against four is not a comparison.
 */
export function resolveYear(
  year: number,
  { today, earliestMonth }: { today: Date; earliestMonth?: string | null },
): ResolvedPeriod {
  const running = year >= today.getFullYear();
  const january = `${year}-01`;
  const last = running ? (monthKeyOf(today) > january ? monthKeyOf(today) : january) : `${year}-12`;
  const partial = !!earliestMonth && earliestMonth > january && earliestMonth <= last;
  const months = monthRange(partial ? earliestMonth : january, last);
  const base = buildRange(months);
  const label = !partial ? String(year)
    : running ? `Since ${monthLabel(earliestMonth)}`
      : `${year}, since ${monthLabel(earliestMonth).split(' ')[0]}`;

  const todayKey = dateKey(today);
  const before = earliestMonth && earliestMonth <= `${year - 1}-01`
    ? buildRange(monthRange(`${year - 1}-01`, addMonths(last, -12)))
    : null;
  const daysTotal = daysBetween(base.start, base.end) + 1;
  const daysElapsed = todayKey < base.start ? 0 : Math.min(daysBetween(base.start, todayKey) + 1, daysTotal);

  return {
    ...base,
    label,
    shortLabel: label,
    id: running ? 'this-year' : 'last-year',
    isSingleMonth: false,
    // On June 30 the months so far are whole, but the year is not over.
    isIncomplete: running && todayKey < `${year}-12-31`,
    elapsed: daysElapsed / daysTotal,
    daysElapsed,
    daysTotal,
    previous: before && (running && todayKey < base.end
      ? sameStretch(before, todayKey)
      : { ...before, label: running && last !== `${year}-12` ? before.label : String(year - 1) }),
  };
}

/**
 * Resolve a period selection into concrete dates plus its comparison range.
 *
 * `earliestMonth` is only consulted for `all-time` and the years; pass the earliest month
 * that has transactions so the range doesn't stretch over empty history.
 */
export function resolvePeriod(
  id: PeriodId,
  options: { today: Date; customMonth: string; earliestMonth?: string | null },
): ResolvedPeriod {
  const { today, customMonth } = options;
  const currentMonth = monthKeyOf(today);
  if (isYear(id)) return resolveYear(today.getFullYear() - (id === 'last-year' ? 1 : 0), options);

  let months: string[];
  if (id === 'this-month') {
    months = [currentMonth];
  } else if (id === 'last-3') {
    months = monthRange(addMonths(currentMonth, -2), currentMonth);
  } else if (id === 'last-6') {
    months = monthRange(addMonths(currentMonth, -5), currentMonth);
  } else if (id === 'custom') {
    months = [customMonth];
  } else {
    const from = options.earliestMonth && options.earliestMonth < currentMonth
      ? options.earliestMonth
      : currentMonth;
    months = monthRange(from, currentMonth);
  }

  const base = buildRange(months);
  const todayKey = dateKey(today);

  // All-time has no meaningful "same length, immediately before" comparison.
  // A period in progress is compared with the same stretch of the one before:
  // 22 days of December against 31 of November would read as an improvement
  // every single month.
  const running = todayKey >= base.start && todayKey < base.end;
  const before = id === 'all-time'
    ? null
    : buildRange(monthRange(
      addMonths(months[0], -months.length),
      addMonths(months[0], -1),
    ));
  const previous: PeriodRange | null = before && running ? sameStretch(before, todayKey) : before;

  const daysTotal = daysBetween(base.start, base.end) + 1;
  const isIncomplete = todayKey < base.end;
  const daysElapsed = todayKey < base.start
    ? 0
    : Math.min(daysBetween(base.start, todayKey) + 1, daysTotal);

  return {
    ...base,
    id,
    isSingleMonth: months.length === 1,
    isIncomplete,
    elapsed: daysTotal > 0 ? daysElapsed / daysTotal : 0,
    daysElapsed,
    daysTotal,
    shortLabel: months.length === 1 ? shortMonthLabel(months[0]) : base.label,
    previous,
  };
}

/** What a comparison is against, in the words used beside a figure. */
export const comparisonLabel = (period: ResolvedPeriod): string | null => {
  if (!period.previous) return null;
  if (period.previous.partial || isYear(period.id)) return period.previous.label;
  return period.previous.months.length === 1 ? 'previous month' : 'previous period';
};

/**
 * What a typical figure beside this period covers. A typical year to date is
 * that many average months, not a whole year.
 */
export const typicalSpan = (period: ResolvedPeriod): string =>
  isYear(period.id)
    ? `${period.months.length} full month${period.months.length === 1 ? '' : 's'}`
    : `full ${period.isSingleMonth ? 'month' : 'period'}`;

/** What to call the period itself: "the month before", "a whole year". */
export const periodUnit = (period: ResolvedPeriod): string =>
  isYear(period.id) ? 'year' : period.isSingleMonth ? 'month' : 'period';

/** The period inside a sentence: "2026", never "how Since March 2026 looks". */
export const periodName = (period: ResolvedPeriod): string =>
  isYear(period.id) ? period.start.slice(0, 4)
    : period.isSingleMonth ? monthLabel(period.months[0]) : period.label;

/** Days into a period before its comparisons say anything. */
const EARLY_DAYS = 5;

/** The first days of a period: one bill or one paycheck decides every figure. */
export const isEarly = (period: ResolvedPeriod): boolean =>
  period.isIncomplete && period.daysElapsed <= EARLY_DAYS;

/** True when `iso` (a `YYYY-MM-DD` date) falls inside the range, inclusive. */
export const inRange = (iso: string, range: PeriodRange): boolean => {
  const day = iso.slice(0, 10);
  return day >= range.start && day <= range.end;
};

/**
 * The completed months to average against, most recent last.
 *
 * "Completed" matters: including the month in progress would drag every
 * average down and make the current month look artificially expensive. The
 * current month is always excluded, and so is everything inside `period`.
 */
export function baselineMonths(
  period: ResolvedPeriod,
  availableMonths: string[],
  today: Date,
  limit = 12,
): string[] {
  const currentMonth = monthKeyOf(today);
  const firstMonth = period.months[0];
  const eligible = availableMonths
    .filter(m => m < firstMonth && m < currentMonth)
    .sort();
  return eligible.slice(Math.max(0, eligible.length - limit));
}

/** How much to trust an average built from `n` months. */
export function confidenceFor(n: number): 'none' | 'low' | 'medium' | 'high' {
  if (n <= 0) return 'none';
  if (n <= 2) return 'low';
  if (n <= 5) return 'medium';
  return 'high';
}

/** "Average of the previous 4 completed months" — spelled out, never implied. */
export function baselineDescription(n: number): string {
  if (n <= 0) return 'No completed months to average yet';
  if (n === 1) return 'Based on 1 earlier month — treat as a rough guide';
  return `Average of the previous ${n} completed months`;
}
