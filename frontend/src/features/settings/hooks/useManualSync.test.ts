import { act, renderHook } from '@testing-library/react';
import type { Mock } from 'vitest';
import { plaidSyncAll, plaidSyncStatus } from '../../../utils/api';
import { invalidateReads } from '../../../utils/readCache';
import { POLL_INTERVAL_MS, useManualSync } from './useManualSync';

vi.mock('../../../utils/api', () => ({
  plaidRebuildHistory: vi.fn(), plaidSyncAll: vi.fn(), plaidSyncStatus: vi.fn(),
}));
vi.mock('../../../utils/readCache', () => ({ invalidateReads: vi.fn() }));

beforeEach(() => {
  vi.useFakeTimers();
  (plaidSyncAll as Mock).mockResolvedValue({ data: {} });
  (plaidSyncStatus as Mock)
    .mockResolvedValueOnce({ data: { items: [{ id: 1, last_sync_at: '2026-12-01', last_sync_ok: true }] } })
    .mockResolvedValueOnce({ data: { items: [{ id: 1, last_sync_at: '2026-12-02', last_sync_ok: true }] } });
});
afterEach(() => { vi.useRealTimers(); });

it('invalidates money reads when polling observes sync completion', async () => {
  const { result } = renderHook(() => useManualSync());
  await act(async () => { await result.current.start(); });
  expect(invalidateReads).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS); });
  expect(result.current.phase).toBe('completed');
  expect(invalidateReads).toHaveBeenCalledTimes(1);
});
