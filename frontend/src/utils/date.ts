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
