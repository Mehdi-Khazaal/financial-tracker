import { act, renderHook, waitFor } from '@testing-library/react';
import { cachedRead, clearReadCache, invalidateReads } from '../utils/readCache';
import type { Source } from '../utils/sources';
import { useSources } from './useSources';

let serve: Record<string, () => Promise<unknown>>;
const source = (key: string): Source<number> => ({
  label: key, key, read: () => cachedRead(key, () => serve[key]()), pick: v => v as number,
});
const PAGE = { a: source('a'), b: source('b') };

beforeEach(() => { clearReadCache(); serve = { a: async () => 1, b: async () => 2 }; });

it('shows one source without waiting for the other', async () => {
  serve.b = () => new Promise(() => {});
  const { result } = renderHook(() => useSources(PAGE));
  await waitFor(() => expect(result.current.data.a).toBe(1));
  expect(result.current.pending).toEqual(['b']);
});

it('starts from the last answer when the page is opened again', async () => {
  const first = renderHook(() => useSources(PAGE));
  await waitFor(() => expect(first.result.current.pending).toEqual([]));
  first.unmount();
  const second = renderHook(() => useSources(PAGE));
  expect(second.result.current.data).toEqual({ a: 1, b: 2 });
});

it('fetches again by itself after a write, and keeps the page up meanwhile', async () => {
  const { result } = renderHook(() => useSources(PAGE));
  await waitFor(() => expect(result.current.pending).toEqual([]));
  serve.a = async () => 10;
  act(() => invalidateReads(key => key === 'a'));
  expect(result.current.data.a).toBe(1);
  await waitFor(() => expect(result.current.data.a).toBe(10));
});

it('tells "never loaded" from "could not refresh"', async () => {
  serve.b = async () => { throw new Error('down'); };
  const { result } = renderHook(() => useSources(PAGE));
  await waitFor(() => expect(result.current.missing).toEqual(['b']));
  serve.a = async () => { throw new Error('down'); };
  act(() => invalidateReads(key => key === 'a'));
  await waitFor(() => expect(result.current.stale).toEqual(['a']));
  expect(result.current.data.a).toBe(1);
});

it('refreshes on return only when the figures are more than five minutes old', async () => {
  const now = vi.spyOn(Date, 'now');
  const start = 1_800_000_000_000;
  now.mockReturnValue(start);
  const fetchA = vi.fn(async () => 1);
  serve.a = fetchA;
  const { result } = renderHook(() => useSources(PAGE));
  await waitFor(() => expect(result.current.refreshing).toBe(false));

  now.mockReturnValue(start + 4 * 60_000);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(fetchA).toHaveBeenCalledTimes(1);

  now.mockReturnValue(start + 6 * 60_000);
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  await waitFor(() => expect(fetchA).toHaveBeenCalledTimes(2));
  now.mockRestore();
});
