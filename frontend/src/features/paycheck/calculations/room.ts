/**
 * What a paycheck line may still put into a retirement account. The server
 * works out the room and the pace (`plan_targets` in
 * `backend/services/investment_accounts.py`); this only words it.
 *
 * From January 1 to April 15 two tax years are open. A deposit counts for one
 * of them, so the most a single line can use is the larger room.
 */
import type { PlanTargetYear } from '../../../types';
import { dayLabel, dollars, plural } from '../../analytics/format';

const num = (value: number | string | null | undefined): number => Number(value) || 0;

/** The line asks for more than any open year can take. */
export function roomWarning(years: PlanTargetYear[], amount: number): string | null {
  if (years.length === 0 || amount <= 0) return null;
  const best = years.reduce((a, b) => (num(b.remaining) > num(a.remaining) ? b : a));
  const room = num(best.remaining);
  if (amount <= room + 0.004) return null;
  if (num(best.over) > 0) return `You are already ${dollars(num(best.over))} over the ${best.year} limit.`;
  if (room <= 0) return `${best.year} is maxed out. More would go over the limit.`;
  return `Only ${dollars(room)} of room is left for ${best.year}. More would go over the limit.`;
}

/** The amount fits now but would run past the limit before its deadline. */
export function paceNote(years: PlanTargetYear[], amount: number): string | null {
  const newest = years[years.length - 1];
  if (!newest?.paydays_left || amount <= 0 || roomWarning(years, amount)) return null;
  const room = years.reduce((sum, y) => sum + num(y.remaining), 0);
  if (amount * newest.paydays_left <= room + 0.004) return null;
  return `At this amount you reach the ${newest.year} limit after ${plural(Math.floor(room / amount), 'payday')}.`;
}

/** Said while a deposit can count for either of two years. */
export function yearChoiceNote(years: PlanTargetYear[]): string | null {
  if (years.length < 2) return null;
  const [earlier, later] = years;
  return `Until ${dayLabel(earlier.deadline)} it can count for ${earlier.year} or ${later.year}. You choose when you add it.`;
}
