import { compactMonthLabel, dayLabel } from '../features/analytics/format';
import { shortDate } from '../features/recurring/calculations';
import { defaultTaxYear, shortDay } from './date';

describe('dates name their year when it is not this one', () => {
  it('in a short day', () => {
    expect(shortDay('2026-12-29', '2026-12-22')).toBe('Dec 29');
    expect(shortDay('2027-01-02', '2026-12-22')).toBe('Jan 2, 2027');
    expect(shortDay('2026-12-29', '2027-01-02')).toBe('Dec 29, 2026');
  });

  it('on the Recurring page and in Analytics', () => {
    expect(shortDate('2027-01-02', '2026-12-22')).toBe('Jan 2, 2027');
    expect(shortDate('2026-12-29', '2026-12-22')).toBe('Dec 29');
    expect(compactMonthLabel('2027-01')).toBe("Jan '27");
    expect(dayLabel('2027-01-02')).toContain('Jan');
  });
});

describe('the tax year people are filing for', () => {
  it('is last year until the April deadline has passed', () => {
    expect(defaultTaxYear(new Date(2026, 11, 31))).toBe(2026);
    expect(defaultTaxYear(new Date(2027, 0, 1))).toBe(2026);
    expect(defaultTaxYear(new Date(2027, 3, 15))).toBe(2026);
    expect(defaultTaxYear(new Date(2027, 3, 16))).toBe(2027);
  });
});
