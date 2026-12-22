import type { PaycheckPlan, PaydayLine } from '../../../types';
import { paydayCardView } from './payday';

const line = (done: boolean): PaydayLine => ({
  id: 1, goal_id: 2, goal_name: 'Trip', amount: '100', account_id: null, account_name: null, done, set_aside: false,
});
const plan = (date: string, lines: PaydayLine[] = [line(false)], over: Partial<PaycheckPlan> = {}): PaycheckPlan => ({
  configured: true, notify: true, sources: [], lines: [], suggested_sources: [], gap_days: 14, paydays_per_month: '2.17',
  latest: { date, amount: '1000', deposits: [], next_payday: '2027-01-14', bills: [], bills_total: '0', lines, planned_total: '100', free: '900' },
  ...over,
});

describe('paydayCardView', () => {
  it('shows a payday for five days, across New Year too', () => {
    expect(paydayCardView(plan('2026-12-31'), new Date(2026, 11, 31))).toBe('split');
    expect(paydayCardView(plan('2026-12-31'), new Date(2027, 0, 4))).toBe('split');
    expect(paydayCardView(plan('2026-12-31'), new Date(2027, 0, 5))).toBeNull();
  });

  it('ends once everything is ticked or the payday was dismissed', () => {
    const today = new Date(2026, 11, 31);
    expect(paydayCardView(plan('2026-12-31', [line(true), line(false)]), today)).toBe('split');
    expect(paydayCardView(plan('2026-12-31', [line(true)]), today)).toBeNull();
    expect(paydayCardView(plan('2026-12-31', undefined, { dismissed_payday: '2026-12-31' }), today)).toBeNull();
    expect(paydayCardView(plan('2026-12-31', undefined, { dismissed_payday: '2026-12-17' }), today)).toBe('split');
    // With no lines there is still a split of bills and free to read.
    expect(paydayCardView(plan('2026-12-31', []), today)).toBe('split');
  });

  it('shows nothing without a plan, and only the question when a new payer just paid', () => {
    const today = new Date(2026, 11, 31);
    expect(paydayCardView(null, today)).toBeNull();
    expect(paydayCardView(plan('2026-12-31', undefined, { configured: false }), today)).toBeNull();
    const payer = { merchant_key: 'clinic', name: 'Clinic', count: 2, typical_amount: '900', gap_days: 14, last_on: '2026-12-30' };
    expect(paydayCardView(plan('2026-11-01', undefined, { new_payers: [payer] }), today)).toBe('question');
    expect(paydayCardView(plan('2026-11-01', undefined, { new_payers: [{ ...payer, last_on: '2026-12-20' }] }), today)).toBeNull();
  });
});
