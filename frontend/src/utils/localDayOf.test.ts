import { localDayOf, utcTime } from './date';

const local = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

describe('localDayOf', () => {
  it('reads a time without a zone as UTC, then gives the day here', () => {
    for (const hour of ['01', '12', '23']) {
      const stamp = `2026-12-23T${hour}:30:00`;
      expect(localDayOf(stamp)).toBe(local(new Date(`${stamp}Z`)));
      expect(localDayOf(`${stamp}Z`)).toBe(localDayOf(stamp));
    }
    expect(localDayOf('2026-12-23T01:30:00+00:00')).toBe(localDayOf('2026-12-23T01:30:00'));
  });
});

it('reads a last-used time as UTC wherever the browser is', () => {
  expect(utcTime('2026-12-23T12:00:00')).toBe(Date.UTC(2026, 11, 23, 12));
  expect(utcTime('2026-12-23T12:00:00Z')).toBe(Date.UTC(2026, 11, 23, 12));
  expect(utcTime('2026-12-23T12:00:00-05:00')).toBe(Date.UTC(2026, 11, 23, 17));
});
