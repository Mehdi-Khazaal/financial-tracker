import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { peekRead, subscribeReads } from '../utils/readCache';
import type { Source } from '../utils/sources';

/** Coming back to the app after this long fetches again. */
export const RESUME_AFTER_MS = 5 * 60 * 1000;

interface Held { value?: unknown; at?: number; failed: boolean; loading: boolean; }
type Sources = Record<string, Source<any>>;
type Values<S extends Sources> = { [K in keyof S]?: S[K] extends Source<infer T> ? T : never };

export interface LiveSources<S extends Sources> {
  /** Undefined until a source has something to show. */
  data: Values<S>;
  /** Labels of sources that failed with nothing to show in their place. */
  missing: string[];
  /** Labels of sources that failed while an older answer is still shown. */
  stale: string[];
  /** Labels still on their way for the first time. */
  pending: string[];
  /** Something is being fetched right now. */
  refreshing: boolean;
  /** When the oldest thing on screen was fetched. */
  updatedAt: number | null;
  reload: () => Promise<void>;
  /** Change what this page shows ahead of the server (an optimistic edit). */
  update: <K extends keyof S>(name: K, change: (value: NonNullable<Values<S>[K]>) => NonNullable<Values<S>[K]>) => void;
}

/** What is already in memory, ready for the first paint. */
function held(source: Source<any>): Held {
  const seen = peekRead(source.key);
  if (seen) {
    try { return { value: source.pick(seen.value), at: seen.at, failed: false, loading: true }; } catch { /* fetch it */ }
  }
  return { failed: false, loading: true };
}

/** The same array until its contents change, so memos built on it hold. */
function useSteady(labels: string[]): string[] {
  const joined = labels.join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => labels, [joined]);
}

/**
 * A page's data: the last answers at once, new ones behind them.
 *
 * Each source settles on its own, so a slow card never holds back the figure
 * above it, and a failed refresh keeps what was on screen and says so. When a
 * write anywhere makes a read untrustworthy it is fetched again by itself.
 *
 * `sources` must keep its identity between renders (define it outside the
 * component). `enabled: false` asks for nothing.
 */
export function useSources<S extends Sources>(sources: S, enabled = true): LiveSources<S> {
  const [state, setState] = useState<Record<string, Held>>(() =>
    Object.fromEntries(Object.entries(sources).map(([name, source]) => [name, held(source)])));
  const stateRef = useRef(state);
  stateRef.current = state;
  // Only the newest request for a source may write its answer.
  const turn = useRef<Record<string, number>>({});
  const mounted = useRef(false);

  const load = useCallback(async (names: string[]) => {
    if (names.length === 0) return;
    setState(prev => ({ ...prev, ...Object.fromEntries(names.map(n => [n, { ...prev[n], loading: true }])) }));
    await Promise.all(names.map(async name => {
      const source = sources[name];
      const mine = turn.current[name] = (turn.current[name] ?? 0) + 1;
      let next: Partial<Held>;
      try {
        const value = source.pick(await source.read());
        next = { value, at: peekRead(source.key)?.at ?? Date.now(), failed: false };
      } catch {
        next = { failed: true };
      }
      if (!mounted.current || turn.current[name] !== mine) return;
      setState(prev => ({ ...prev, [name]: { ...prev[name], ...next, loading: false } }));
    }));
  }, [sources]);

  const reload = useCallback(() => load(Object.keys(sources)), [load, sources]);

  useEffect(() => {
    mounted.current = true;
    if (!enabled) return () => { mounted.current = false; };
    void reload();

    let timer: number | undefined;
    const waiting = new Set<string>();
    const soon = (names: string[]) => {
      names.forEach(name => {
        // Whatever is on its way was asked for before the change.
        turn.current[name] = (turn.current[name] ?? 0) + 1;
        waiting.add(name);
      });
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { const due = Array.from(waiting); waiting.clear(); void load(due); }, 0);
    };
    const failed = () => Object.keys(sources).filter(name => stateRef.current[name].failed);

    const stop = subscribeReads(event => {
      if (event.type === 'retry') { const names = failed(); if (names.length > 0) soon(names); return; }
      const names = Object.keys(sources).filter(name => sources[name].key === event.key);
      if (names.length === 0) return;
      if (event.type === 'dirty') { soon(names); return; }
      const seen = peekRead(event.key);
      if (!seen) return;
      setState(prev => {
        const next = { ...prev };
        names.forEach(name => {
          try { next[name] = { ...prev[name], value: sources[name].pick(seen.value), at: seen.at, failed: false }; } catch { /* keep */ }
        });
        return next;
      });
    });

    const onResume = () => {
      if (document.visibilityState !== 'visible') return;
      const old = Object.keys(sources).filter(name => {
        const { at, loading } = stateRef.current[name];
        return !loading && (at === undefined || Date.now() - at > RESUME_AFTER_MS);
      });
      void load(Array.from(new Set([...old, ...failed()])));
    };
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('pageshow', onResume);
    return () => {
      mounted.current = false;
      window.clearTimeout(timer);
      stop();
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('pageshow', onResume);
    };
  }, [enabled, load, reload, sources]);

  const update = useCallback<LiveSources<S>['update']>((name, change) => {
    setState(prev => {
      const entry = prev[name as string];
      return entry.value === undefined ? prev : { ...prev, [name]: { ...entry, value: change(entry.value as any) } };
    });
  }, []);

  const names = Object.keys(sources);
  const labels = (test: (h: Held) => boolean) => names.filter(n => test(state[n])).map(n => sources[n].label);
  const missing = useSteady(labels(h => h.failed && h.value === undefined));
  const stale = useSteady(labels(h => h.failed && h.value !== undefined));
  const pending = useSteady(enabled ? labels(h => h.value === undefined && !h.failed) : []);
  const times = names.map(n => state[n].at).filter((at): at is number => at !== undefined);
  return {
    data: Object.fromEntries(names.map(n => [n, state[n].value])) as Values<S>,
    missing,
    stale,
    pending,
    refreshing: enabled && names.some(n => state[n].loading),
    updatedAt: times.length > 0 ? Math.min(...times) : null,
    reload,
    update,
  };
}
