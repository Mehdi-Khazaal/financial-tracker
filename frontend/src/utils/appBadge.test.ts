import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keepAppBadge, setAppBadge } from './appBadge';
import { cachedRead, clearReadCache, patchRead } from './readCache';

const set = vi.fn().mockResolvedValue(undefined);
const clear = vi.fn().mockResolvedValue(undefined);
beforeEach(() => { set.mockClear().mockResolvedValue(undefined); clear.mockClear().mockResolvedValue(undefined); Object.assign(navigator, { setAppBadge: set, clearAppBadge: clear }); });
afterEach(() => { clearReadCache(); delete (navigator as any).setAppBadge; delete (navigator as any).clearAppBadge; });

const page = (categories: (number | null)[], truncated = false) => ({ transactions: categories.map((category_id, id) => ({ id, category_id })), truncated });
const load = (value: unknown) => cachedRead('transactions:all', () => Promise.resolve(value));

it('counts what has no category and follows the ledger', async () => {
  const stop = keepAppBadge();
  await load(page([null, 1, null]));
  expect(set).toHaveBeenLastCalledWith(2);
  patchRead('transactions:all', () => page([1, 1, 1]) as any);
  expect(clear).toHaveBeenCalledTimes(1);
  stop();
  patchRead('transactions:all', () => page([null]) as any);
  expect(set).toHaveBeenCalledTimes(1);
});

it('leaves the number alone when only part of the ledger is loaded', async () => {
  const stop = keepAppBadge();
  await load(page([null], true));
  expect(set).not.toHaveBeenCalled();
  stop();
});

it('does nothing where badges do not exist, or are refused', async () => {
  set.mockRejectedValue(new Error('no permission'));
  expect(() => setAppBadge(1)).not.toThrow();
  delete (navigator as any).setAppBadge;
  expect(() => setAppBadge(1)).not.toThrow();
});
