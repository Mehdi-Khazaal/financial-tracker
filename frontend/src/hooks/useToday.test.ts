import { vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { localDateStr } from '../utils/date';
import { useDateField, useToday } from './useToday';

const show = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
};

describe('useToday', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('turns over at local midnight on New Year, and holds still within a day', () => {
    vi.setSystemTime(new Date(2026, 11, 31, 22, 0));
    const { result } = renderHook(() => useToday());
    const first = result.current;
    act(() => { vi.advanceTimersByTime(60 * 60 * 1000); });
    expect(result.current).toBe(first);
    act(() => { vi.advanceTimersByTime(61 * 60 * 1000); });
    expect(localDateStr(result.current)).toBe('2027-01-01');
    act(() => { vi.advanceTimersByTime(24 * 60 * 60 * 1000); });
    expect(localDateStr(result.current)).toBe('2027-01-02');
  });

  // 23 and 25 hours long in New York, 24 elsewhere: the next day either way.
  it.each([[2027, 2, 14, '2027-03-15'], [2027, 10, 7, '2027-11-08']])('moves on after a clock change (%i-%i-%i)', (y, m, d, next) => {
    vi.setSystemTime(new Date(y, m, d, 0, 0, 5));
    const { result } = renderHook(() => useToday());
    act(() => { vi.advanceTimersByTime(new Date(y, m, d + 1).getTime() - Date.now() - 1000); });
    expect(localDateStr(result.current)).not.toBe(next);
    act(() => { vi.advanceTimersByTime(3000); });
    expect(localDateStr(result.current)).toBe(next);
  });

  it('catches up when the app is brought back after its timers were paused', () => {
    vi.setSystemTime(new Date(2026, 11, 30, 21, 0));
    const { result } = renderHook(() => useToday());
    vi.setSystemTime(new Date(2027, 0, 1, 8, 0));
    act(() => show('hidden'));
    expect(localDateStr(result.current)).toBe('2026-12-30');
    act(() => show('visible'));
    expect(localDateStr(result.current)).toBe('2027-01-01');
  });
});

describe('useDateField', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 31, 23, 0)); });
  afterEach(() => { vi.useRealTimers(); });

  it('follows the day while untouched, and keeps a chosen date', () => {
    const untouched = renderHook(() => useDateField());
    const chosen = renderHook(() => useDateField());
    act(() => chosen.result.current[1]('2026-12-24'));
    act(() => { vi.advanceTimersByTime(2 * 60 * 60 * 1000); });
    expect(untouched.result.current[0]).toBe('2027-01-01');
    expect(chosen.result.current[0]).toBe('2026-12-24');
  });
});
