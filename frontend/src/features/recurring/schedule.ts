/**
 * Recurring dates: the frontend mirror of `services/recurring_schedule.py`.
 *
 * Both step the same way and both test the same dates. `Date.setMonth(+1)`
 * overflows (January 31 became March 3) and stepping from a clamped date
 * drifts (January 31, February 28, March 28), so every step clamps from the
 * bill's anchor day: the day of the month it is meant to fall on.
 *
 * Dates are `YYYY-MM-DD` strings worked out in UTC, so neither a timezone nor
 * a clock change can move one.
 */

import type { RecurringPeriod } from '../../types';

/** How late pay may land, around a weekend or a holiday, and still be expected. */
export const PAY_GRACE_DAYS = 3;

const DAY_MS = 86_400_000;
const pad = (n: number) => String(n).padStart(2, '0');
const toMs = (iso: string): number => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);

export const addDays = (iso: string, days: number): string =>
  new Date(toMs(iso) + days * DAY_MS).toISOString().slice(0, 10);

/** Whole days from `a` to `b`. */
export const daysApart = (a: string, b: string): number => Math.round((toMs(b) - toMs(a)) / DAY_MS);

const monthLength = (year: number, month: number): number => new Date(Date.UTC(year, month, 0)).getUTCDate();

const MONTHS_PER_PERIOD: Partial<Record<RecurringPeriod, number>> = { monthly: 1, quarterly: 3, yearly: 12 };

const partsOf = (iso: string): [number, number, number] => {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return [y, m, d];
};

/** Would a bill anchored on `anchorDay` fall on `iso` in that month? */
const fits = (anchorDay: number, iso: string): boolean => {
  const [y, m, d] = partsOf(iso);
  return Math.min(anchorDay, monthLength(y, m)) === d;
};

/** One cycle on. Without an anchor day, the date's own day is used. */
export function stepDate(iso: string, period: RecurringPeriod, anchorDay?: number | null): string {
  if (period === 'weekly') return addDays(iso, 7);
  if (period === 'biweekly') return addDays(iso, 14);
  const [y, m, d] = partsOf(iso);
  const index = m - 1 + (MONTHS_PER_PERIOD[period] ?? 1);
  const year = y + Math.floor(index / 12);
  const month = (index % 12) + 1;
  return `${year}-${pad(month)}-${pad(Math.min(anchorDay || d, monthLength(year, month)))}`;
}

/** Every due date from `nextDate` through `until`. */
export function dueDates(
  nextDate: string, period: RecurringPeriod, anchorDay: number | null | undefined, until: string, limit = 120,
): string[] {
  const anchor = anchorDay || partsOf(nextDate)[2];
  const out: string[] = [];
  for (let on = nextDate.slice(0, 10); on <= until && out.length < limit; on = stepDate(on, period, anchor)) out.push(on);
  return out;
}

/** The day a run of dates repeats on, when every one of them agrees; else null. */
export function inferAnchor(dates: string[]): number | null {
  const latest = Math.max(0, ...dates.map(d => partsOf(d)[2]));
  return latest > 0 && dates.every(d => fits(latest, d)) ? latest : null;
}

/** A date that could be a later day clamped to a short month: Feb 28, or April 30. */
export const isShortMonthEnd = (iso: string): boolean => {
  const [y, m, d] = partsOf(iso);
  if (!y || !m || !d) return false;
  return d === monthLength(y, m) && d < 31;
};

export const isMonthBased = (period: RecurringPeriod): boolean => period in MONTHS_PER_PERIOD;
