import type { RecurringPeriod } from '../../types';
import { dueDates, inferAnchor, isShortMonthEnd, stepDate } from './schedule';

const walk = (start: string, period: RecurringPeriod, anchor: number | null, steps: number): string[] => {
  const out = [start];
  for (let i = 0; i < steps; i += 1) out.push(stepDate(out[out.length - 1], period, anchor));
  return out;
};

/** The same dates as `backend/tests/test_recurring_anchor_day.py`. */
describe('stepDate', () => {
  it.each<[string, RecurringPeriod, number, string[]]>([
    ['2026-12-31', 'monthly', 31, ['2026-12-31', '2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31']],
    ['2026-12-30', 'monthly', 30, ['2026-12-30', '2027-01-30', '2027-02-28', '2027-03-30']],
    ['2026-12-29', 'monthly', 29, ['2026-12-29', '2027-01-29', '2027-02-28', '2027-03-29']],
    ['2028-01-31', 'monthly', 31, ['2028-01-31', '2028-02-29', '2028-03-31']],
    ['2027-02-28', 'monthly', 31, ['2027-02-28', '2027-03-31']],
    ['2027-02-28', 'monthly', 28, ['2027-02-28', '2027-03-28']],
    ['2026-11-30', 'quarterly', 30, ['2026-11-30', '2027-02-28', '2027-05-30']],
    ['2028-02-29', 'yearly', 29, ['2028-02-29', '2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']],
    ['2026-12-29', 'weekly', 29, ['2026-12-29', '2027-01-05']],
  ])('from %s, %s on day %i', (start, period, anchor, expected) => {
    expect(walk(start, period, anchor, expected.length - 1)).toEqual(expected);
  });

  it('is not moved by a clock change', () => {
    expect(stepDate('2027-03-08', 'weekly')).toBe('2027-03-15');
    expect(stepDate('2027-10-31', 'biweekly')).toBe('2027-11-14');
  });
});

it('does not drift without a stored day', () => {
  expect(dueDates('2027-01-31', 'monthly', null, '2027-04-01')).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
});

it('infers a day only when every date agrees', () => {
  expect(inferAnchor(['2026-12-31', '2027-01-31', '2027-02-28'])).toBe(31);
  expect(inferAnchor(['2027-01-29', '2027-02-28', '2027-03-31'])).toBeNull();
  expect(inferAnchor([])).toBeNull();
});

it('knows which dates could be a later day cut short', () => {
  expect(isShortMonthEnd('2027-02-28')).toBe(true);
  expect(isShortMonthEnd('2028-02-28')).toBe(false);
  expect(isShortMonthEnd('2027-04-30')).toBe(true);
  expect(isShortMonthEnd('2027-01-31')).toBe(false);
  expect(isShortMonthEnd('')).toBe(false);
});
