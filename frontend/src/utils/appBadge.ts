import type { Transaction } from '../types';
import { peekRead, subscribeReads } from './readCache';

/**
 * The number on the app's icon: transactions without a category, the same ones
 * Review lists. The service worker sets it when a push arrives with the app
 * closed; this keeps it right while the app is open.
 *
 * Browsers without badges, and a phone that has not allowed notifications,
 * simply show none.
 */
const LEDGER = 'transactions:all';

export function setAppBadge(count: number): void {
  const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  try {
    void (count > 0 ? nav.setAppBadge?.(count) : nav.clearAppBadge?.())?.catch(() => {});
  } catch { /* A badge is optional. */ }
}

/** Follow the ledger until the returned function is called. */
export function keepAppBadge(): () => void {
  const show = () => {
    const page = peekRead<{ transactions: Transaction[]; truncated: boolean }>(LEDGER)?.value;
    // A cut-off ledger would count too few; the server's own number stands.
    if (page && !page.truncated) setAppBadge(page.transactions.filter(t => t.category_id == null).length);
  };
  show();
  return subscribeReads(event => { if (event.type === 'stored' && event.key === LEDGER) show(); });
}
