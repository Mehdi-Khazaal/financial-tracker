/**
 * How many transactions still need a category.
 *
 * `unfiled` is the headline: the Review tab opens on every unfiled transaction
 * whatever its month, so the count here and the queue there are the same rows.
 * The split by month only explains the number.
 */

import type { Transaction } from '../../../types';

export interface ImportReview {
  /** Every transaction without a category: the Review queue's length. */
  unfiled: number;
  /** Transactions dated in the current month. */
  total: number;
  /** Of those, how many do not. */
  unreviewed: number;
  /** Uncategorized transactions dated before the current month. */
  olderUnreviewed: number;
}

export function buildImportReview(
  transactions: Transaction[],
  month: string,
): ImportReview {
  let total = 0;
  let unfiled = 0;
  let unreviewed = 0;
  let olderUnreviewed = 0;

  transactions.forEach(t => {
    const isCurrentMonth = t.transaction_date.slice(0, 7) === month;
    const filed = t.category_id != null;
    if (!filed) unfiled += 1;
    if (isCurrentMonth) {
      total += 1;
      if (!filed) unreviewed += 1;
    } else if (!filed && t.transaction_date.slice(0, 7) < month) {
      olderUnreviewed += 1;
    }
  });

  return { unfiled, total, unreviewed, olderUnreviewed };
}
