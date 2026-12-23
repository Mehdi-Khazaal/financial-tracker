const pad = (n: number) => String(n).padStart(2, '0');

/** Returns today's date as YYYY-MM-DD in the user's LOCAL timezone. */
export const localDateStr = (d = new Date()): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * `2026-09-03` → `Sep 3`, or `Sep 3, 2026` when `today` is in another year, so
 * "Jan 3" in December is never read as the January just gone. Parsed by hand,
 * so no timezone can shift the day.
 */
export const shortDay = (iso: string, today = localDateStr()): string => {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  if (!y || !m || !d || m > 12) return iso;
  return `${MONTHS[m - 1]} ${d}${iso.slice(0, 4) === today.slice(0, 4) ? '' : `, ${y}`}`;
};

/** The year people are filing for: last year until the April deadline has passed. */
export const defaultTaxYear = (today: Date): number =>
  today.getFullYear() - (today.getMonth() < 3 || (today.getMonth() === 3 && today.getDate() <= 15) ? 1 : 0);

/** A server time in milliseconds. The API leaves the zone off; it is UTC. */
export const utcTime = (stamp: string): number =>
  new Date(/(Z|[+-]\d\d:?\d\d)$/.test(stamp) ? stamp : `${stamp}Z`).getTime();

/** The user's own calendar day of a server time. */
export const localDayOf = (stamp: string): string => localDateStr(new Date(utcTime(stamp)));
