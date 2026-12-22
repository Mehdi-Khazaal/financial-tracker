import { compactMonthLabel, dayLabel } from '../features/analytics/format';
import { shortDate } from '../features/recurring/calculations';
import { shortDay } from './date';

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
