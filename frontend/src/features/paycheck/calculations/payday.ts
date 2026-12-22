/**
 * When the payday card belongs on the Dashboard. Loaded with the Dashboard,
 * so it stays tiny; the card itself loads only when this says so.
 */
import type { PaycheckPlan } from '../../../types';
import { dateKey, daysBetween } from '../../analytics/period';

/** The day a paycheck lands and the four after it. */
export const PAYDAY_CARD_DAYS = 5;

/** `split`: the payday worked through the plan. `question`: only "is this a paycheck?". */
export type PaydayCardView = 'split' | 'question';

export function paydayCardView(plan: PaycheckPlan | null, today: Date): PaydayCardView | null {
  if (!plan?.configured) return null;
  const recent = (iso: string) => {
    const days = daysBetween(iso.slice(0, 10), dateKey(today));
    return days >= 0 && days < PAYDAY_CARD_DAYS;
  };
  const { latest } = plan;
  if (latest && recent(latest.date) && !((plan.dismissed_payday ?? '') >= latest.date)
    && (latest.lines.length === 0 || latest.lines.some(line => !line.done))) return 'split';
  return plan.new_payers?.some(p => p.last_on && recent(p.last_on)) ? 'question' : null;
}
