import { comparisonLabel, isEarly, periodUnit, resolvePeriod, sameStretchEnd, typicalSpan } from './period';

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

describe('this year and last year', () => {
  const year = (today: Date, earliestMonth: string | null, id: 'this-year' | 'last-year' = 'this-year') =>
    resolvePeriod(id, { today, customMonth: '2026-12', earliestMonth });

  it('starts a partial first year where the records start, and says so', () => {
    const p = year(new Date(2026, 11, 22), '2026-03');
    expect(p).toMatchObject({ start: '2026-03-01', end: '2026-12-31', label: 'Since March 2026', isIncomplete: true, previous: null });
    expect(p.months).toHaveLength(10);
    // A year later the same months are a finished year.
    expect(year(new Date(2027, 0, 2), '2026-03', 'last-year')).toMatchObject({
      start: '2026-03-01', end: '2026-12-31', label: '2026, since March', isIncomplete: false, previous: null,
    });
  });

  it('compares with the same stretch of the year before only when all of it was recorded', () => {
    const today = new Date(2027, 5, 22);
    // Records from March 2026 cover four of the six months: no comparison.
    expect(year(today, '2026-03').previous).toBeNull();
    const p = year(today, '2026-01');
    expect(p).toMatchObject({ start: '2027-01-01', end: '2027-06-30', label: '2027' });
    expect(p.previous).toMatchObject({ start: '2026-01-01', end: '2026-06-22', partial: true });
    expect(comparisonLabel(p)).toBe(p.previous!.label);
  });

  it('is still running on the last day of a month, and over on December 31', () => {
    const june = year(new Date(2027, 5, 30), '2025-01');
    expect(june.isIncomplete).toBe(true);
    expect(june.previous).toMatchObject({ end: '2026-06-30', label: 'Jan 2026 – Jun 2026' });
    const done = year(new Date(2027, 11, 31), '2025-01');
    expect(done.isIncomplete).toBe(false);
    expect(done.previous).toMatchObject({ start: '2026-01-01', end: '2026-12-31', label: '2026' });
    expect(comparisonLabel(done)).toBe('2026');
  });

  it('turns over on January 1, and January is a year, not a month', () => {
    const p = year(new Date(2027, 0, 1), '2025-01');
    expect(p).toMatchObject({ start: '2027-01-01', label: '2027', isSingleMonth: false });
    expect(p.previous).toMatchObject({ start: '2026-01-01', end: '2026-01-01' });
    expect(isEarly(p)).toBe(true);
    expect(periodUnit(p)).toBe('year');
    expect(typicalSpan(p)).toBe('1 full month');
  });

  it('compares a finished year with a whole one, or with nothing', () => {
    const today = new Date(2027, 5, 22);
    expect(year(today, '2025-01', 'last-year').previous).toMatchObject({ start: '2025-01-01', end: '2025-12-31', label: '2025' });
    expect(year(today, '2025-02', 'last-year').previous).toBeNull();
  });

  it('covers an empty year whole, and one with no records at all', () => {
    expect(year(new Date(2026, 11, 22), '2026-03', 'last-year')).toMatchObject({ start: '2025-01-01', end: '2025-12-31', label: '2025', previous: null });
    expect(year(new Date(2026, 11, 22), null)).toMatchObject({ start: '2026-01-01', label: '2026', previous: null });
  });
});
