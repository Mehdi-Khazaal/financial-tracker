import { comparisonLabel, isEarly, resolvePeriod, sameStretchEnd } from './period';

const at = (today: Date, id: Parameters<typeof resolvePeriod>[0] = 'this-month', customMonth = '2026-12') =>
  resolvePeriod(id, { today, customMonth, earliestMonth: '2025-01' });

describe('what a period is compared with', () => {
  it('compares 22 days of December with 22 days of November', () => {
    const p = at(new Date(2026, 11, 22));
    expect(p.previous).toMatchObject({ start: '2026-11-01', end: '2026-11-22', label: 'Nov 1–22', partial: true });
    expect(comparisonLabel(p)).toBe('Nov 1–22');
  });

  it('crosses New Year, and names the year', () => {
    const p = at(new Date(2027, 0, 3), 'this-month', '2027-01');
    expect(p.previous).toMatchObject({ start: '2026-12-01', end: '2026-12-03' });
    expect(p.previous!.label).toMatch(/^Dec 1–3/);
    expect(isEarly(p)).toBe(true);
    expect(at(new Date(2027, 0, 1), 'this-month', '2027-01').previous).toMatchObject({ start: '2026-12-01', end: '2026-12-01' });
  });

  it('takes a shorter month whole', () => {
    expect(at(new Date(2027, 2, 30)).previous!.end).toBe('2027-02-28');
    expect(at(new Date(2028, 2, 30)).previous!.end).toBe('2028-02-29');
    expect(sameStretchEnd('2027-02', 31)).toBe('2027-02-28');
  });

  it('uses the whole previous month once the last day is reached, or for a past month', () => {
    const last = at(new Date(2026, 11, 31));
    expect(last.previous).toMatchObject({ end: '2026-11-30', label: 'November 2026' });
    expect(last.previous!.partial).toBeUndefined();
    const past = at(new Date(2026, 11, 22), 'custom', '2026-11');
    expect(past.previous).toMatchObject({ start: '2026-10-01', end: '2026-10-31' });
    expect(comparisonLabel(past)).toBe('previous month');
  });

  it('cuts a longer running period at the same place too', () => {
    const p = at(new Date(2026, 11, 22), 'last-3');
    expect(p.end).toBe('2026-12-31');
    expect(p.previous).toMatchObject({ start: '2026-07-01', end: '2026-09-22', partial: true });
  });
});
