/**
 * The last answer to each shared read, kept in memory.
 *
 * Dashboard, Transactions, Accounts, Portfolio and Recurring need the same few
 * lists. A read younger than `READ_CACHE_MS` is handed to whichever page asks.
 * An older one can still be *shown* (`peekRead`) while a new one is fetched.
 *
 * A write makes the reads it could have changed dirty: they are neither handed
 * out nor shown again until the server has answered. A read that was already
 * on its way when the write finished is dropped for the same reason: nobody
 * can say whether it saw the change.
 */

export const READ_CACHE_MS = 2 * 60 * 1000;

interface Entry {
  value?: unknown;
  /** When the request that brought `value` was sent. 0 when there is none. */
  at: number;
  dirty: boolean;
  /** Came from this device, so it may be older than the last write: shown, never handed out as current. */
  seeded?: boolean;
  pending?: Promise<unknown>;
}

/**
 * `stored`: a new value arrived. `dirty`: a value can no longer be trusted.
 * `retry`: the server is reachable again, so try what failed.
 */
export type ReadEvent = { type: 'stored' | 'dirty'; key: string } | { type: 'retry' };

const entries = new Map<string, Entry>();
const listeners = new Set<(event: ReadEvent) => void>();

const emit = (event: ReadEvent) => listeners.forEach(fn => fn(event));

export function subscribeReads(fn: (event: ReadEvent) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export const retryFailedReads = () => emit({ type: 'retry' });

/**
 * The value for `key`, from memory when it is recent. `load` gets whatever was
 * held before, trusted or not, so it can ask the server "is this still right?".
 */
export function cachedRead<T>(key: string, load: (previous?: T) => Promise<T>): Promise<T> {
  const entry = entries.get(key);
  if (entry?.pending) return entry.pending as Promise<T>;
  if (entry && !entry.dirty && !entry.seeded && Date.now() - entry.at < READ_CACHE_MS) return Promise.resolve(entry.value as T);

  const at = Date.now();
  const next: Entry = entry ?? { at: 0, dirty: true };
  entries.set(key, next);
  const pending: Promise<T> = load(next.value as T | undefined).then(
    value => {
      if (entries.get(key)?.pending === pending) {
        entries.set(key, { value, at, dirty: false });
        emit({ type: 'stored', key });
      }
      return value;
    },
    error => {
      // Not kept, so "Try again" really tries again.
      if (next.pending === pending) next.pending = undefined;
      throw error;
    },
  );
  next.pending = pending;
  return pending;
}

/** The last trusted value, whatever its age, or null. */
export function peekRead<T>(key: string): { value: T; at: number } | null {
  const entry = entries.get(key);
  return entry && !entry.dirty ? { value: entry.value as T, at: entry.at } : null;
}

/** Start from a value saved earlier. Never replaces something newer. */
export function seedRead(key: string, value: unknown, at: number): void {
  if (!entries.has(key)) entries.set(key, { value, at, dirty: false, seeded: true });
}

/** Mark every read `matches` accepts as no longer trusted. */
export function invalidateReads(matches: (key: string) => boolean = () => true): void {
  const keys = Array.from(entries.keys()).filter(matches);
  keys.forEach(key => {
    const entry = entries.get(key)!;
    entry.dirty = true;
    entry.pending = undefined;
  });
  keys.forEach(key => emit({ type: 'dirty', key }));
}

/**
 * Change a trusted value in place with what the server just returned. Falls
 * back to a refetch when there is nothing trusted to change, or when a read is
 * on its way and may or may not include the change.
 */
export function patchRead<T>(key: string, change: (value: T) => T | null): void {
  const entry = entries.get(key);
  if (!entry) return;
  const value = entry.pending || entry.dirty ? null : change(entry.value as T);
  if (value === null) { invalidateReads(k => k === key); return; }
  entries.set(key, { ...entry, value });
  emit({ type: 'stored', key });
}

/** Forget everything: on sign-in, sign-out and account deletion. */
export function clearReadCache(): void {
  entries.clear();
}
