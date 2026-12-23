/**
 * Entries typed on this device that the server has not confirmed yet.
 *
 * Every new transaction goes through here. It is saved on the device first,
 * then sent, and leaves only when the server has it or the person throws it
 * away. What happens to a send that did not work:
 *
 * - No answer, 5xx, 408, 425, 429: the entry waits and is sent again, later
 *   each time. The free server answers like this while it wakes up.
 * - 401: it waits until the person has signed in again.
 * - Any other 4xx: the server refused it. It is kept as `failed`, with the
 *   reason, so the person can correct it or discard it. Never dropped quietly.
 *
 * The Idempotency-Key is made once per entry and sent every time, so the
 * server posts it once however often it is sent. It remembers a key for 24
 * hours; an entry that was tried and is still here after `KEY_LIFE_MS` is
 * therefore not sent again by itself, because it could post twice.
 *
 * Entries belong to the user who typed them, and are only shown to and sent as
 * that user (`setQueueUser`).
 */

import api from './api';
import { OWNER_KEY } from './deviceCopy';
import { deviceStore } from './deviceStore';

export type MutationKind =
  | 'transaction.create'
  | 'transaction.update'
  | 'transaction.delete';

export interface QueuedMutation<TPayload = any, TSnapshot = any> {
  /** Client-generated UUID; used as Idempotency-Key and as temp row id. */
  id: string;
  kind: MutationKind;
  method: 'POST' | 'PUT' | 'DELETE';
  path: string;
  payload: TPayload;
  /** What the entry looks like while the server has not confirmed it. */
  snapshot: TSnapshot;
  createdAt: number;
  attempts: number;
  /** Absent on entries saved by an older version. */
  userId?: number;
  /** When it was first sent. The server may have it from then on. */
  firstSentAt?: number;
  /** Refused, and why. Not sent again until the person acts. */
  failed?: boolean;
  lastError?: string;
  /** A legacy entry existed before ownership was stored and must stay hidden. */
  ownerUnknown?: boolean;
}

const store = deviceStore<QueuedMutation>('ftrack-mutations', 'queue');

const RETRY_MS = [3_000, 8_000, 20_000, 45_000, 90_000, 180_000, 300_000];
const KEY_LIFE_MS = 23 * 60 * 60 * 1000;
const LEGACY_REVIEW = 'This saved entry needs your review. Edit it to send it, or discard it.';

// Capture this before authentication can replace the device-copy owner. It is
// the only persisted evidence of who created entries from pre-owner releases.
const legacyOwnerAtLoad = (() => {
  try {
    const value = Number(localStorage.getItem(OWNER_KEY));
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  } catch { return null; }
})();

const listeners = new Set<() => void>();
const callbacks = new Map<string, Pick<EnqueueOptions<any, any, any>, 'onSuccess' | 'onError'>>();
let all: QueuedMutation[] = [];
let visible: QueuedMutation[] = [];
let userId: number | null = null;
let maySend = false;
let failures = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let running: Promise<void> | null = null;
let again = false;
let ready: Promise<void> | null = null;

function publish() {
  visible = userId === null ? [] : all.filter(m => m.userId === userId);
  listeners.forEach(fn => {
    try { fn(); } catch { /* listener errors must not break the queue */ }
  });
}

function ensureReady(): Promise<void> {
  ready ??= store.all().then(
    async saved => {
      const migrated = saved.map(mutation => {
        if (mutation.userId !== undefined || mutation.ownerUnknown) return mutation;
        if (legacyOwnerAtLoad === null) {
          return { ...mutation, failed: true, lastError: LEGACY_REVIEW, ownerUnknown: true };
        }
        return { ...mutation, userId: legacyOwnerAtLoad, failed: true, lastError: LEGACY_REVIEW };
      });
      await Promise.all(migrated.filter((m, i) => m !== saved[i]).map(m => store.put(m).catch(() => {})));
      all = [...migrated, ...all].sort((a, b) => a.createdAt - b.createdAt);
    },
    () => { /* nothing saved that can be read */ },
  ).then(() => {
    window.addEventListener('online', () => { void flush(); });
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void flush(); });
    publish();
  });
  return ready;
}

/** Whose entries to show, and whether the server has confirmed it is really them. */
export function setQueueUser(id: number | null, confirmed = false): void {
  if (id === null) { clearTimeout(timer); callbacks.clear(); }
  userId = id;
  maySend = id !== null && confirmed;
  failures = 0;
  publish();
  if (id !== null) void flush();
}

/** This user's entries, oldest first: waiting and refused. */
export function getPending(): QueuedMutation[] {
  return visible;
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  void ensureReady();
  return () => { listeners.delete(fn); };
}

function newId(): string {
  const g: Crypto | undefined = typeof crypto !== 'undefined' ? crypto : undefined;
  if (g && typeof g.randomUUID === 'function') return g.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export interface EnqueueOptions<TPayload, TSnapshot, TResult> {
  kind: MutationKind;
  method: 'POST' | 'PUT' | 'DELETE';
  path: string;
  payload: TPayload;
  snapshot: TSnapshot;
  /** Called once the server has it, unless the app was reloaded in between. */
  onSuccess?: (result: TResult, snapshot: TSnapshot) => void;
  /** Called if the server refuses it. The entry stays in the list as `failed`. */
  onError?: (message: string, snapshot: TSnapshot) => void;
}

/**
 * Save an entry on this device and send it. Resolves once it is safe on the
 * device, before the server has answered.
 */
export async function enqueue<TPayload, TSnapshot, TResult = any>(
  opts: EnqueueOptions<TPayload, TSnapshot, TResult>,
): Promise<QueuedMutation<TPayload, TSnapshot>> {
  await ensureReady();
  const mutation: QueuedMutation<TPayload, TSnapshot> = {
    id: newId(),
    kind: opts.kind,
    method: opts.method,
    path: opts.path,
    payload: opts.payload,
    snapshot: opts.snapshot,
    createdAt: Date.now(),
    attempts: 0,
    userId: userId ?? undefined,
  };
  await store.put(mutation);
  callbacks.set(mutation.id, opts);
  all = [...all, mutation];
  publish();
  void flush();
  return mutation;
}

async function drop(id: string): Promise<void> {
  all = all.filter(m => m.id !== id);
  callbacks.delete(id);
  publish();
  await store.remove(id);
}

/** Throw an entry away because the person asked to. */
export const discard = (id: string): Promise<void> => drop(id);

/** Throw away everything this user typed: their account is being deleted. */
export async function discardAll(): Promise<boolean> {
  const done = await Promise.all(visible.map(m => drop(m.id).then(() => true, () => false)));
  return done.every(Boolean);
}

async function change(id: string, values: Partial<QueuedMutation>): Promise<void> {
  const current = all.find(m => m.id === id);
  if (!current) return;
  const next = { ...current, ...values };
  all = all.map(m => (m.id === id ? next : m));
  publish();
  // Losing this write costs a counter, not the entry.
  await store.put(next).catch(() => {});
}

/** The server's reason, as text. FastAPI sends a string or a list of problems. */
function reason(err: any): string {
  const detail = err?.response?.data?.detail;
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail) && typeof detail[0]?.msg === 'string') return detail[0].msg;
  return 'The server did not accept this entry.';
}

/** Send one entry. Returns how long to wait before trying the queue again, or null to go on. */
async function send(mutation: QueuedMutation): Promise<number | null> {
  const now = Date.now();
  const firstSentAt = mutation.firstSentAt ?? (mutation.attempts > 0 ? mutation.createdAt : now);
  if (now - firstSentAt > KEY_LIFE_MS) {
    await change(mutation.id, { failed: true, lastError: 'This may already have been saved. Check your transactions before sending it again.' });
    return null;
  }
  await change(mutation.id, { attempts: mutation.attempts + 1, firstSentAt });
  try {
    const response = await api.request({
      url: mutation.path,
      method: mutation.method,
      data: mutation.method === 'DELETE' ? undefined : mutation.payload,
      headers: { 'Idempotency-Key': mutation.id },
      // For `afterWrite` in utils/api.ts: the queue settles this one itself, and
      // a repeat may be answered with an old copy of the row.
      ...{ _queued: true, _replay: mutation.attempts > 0 },
    });
    const done = callbacks.get(mutation.id);
    failures = 0;
    await drop(mutation.id).catch(() => { /* sent; the server ignores a repeat */ });
    done?.onSuccess?.(response.data, mutation.snapshot);
    return null;
  } catch (err: any) {
    const status: number | undefined = err?.response?.status;
    if (status === 401) { maySend = false; return null; }
    if (status === undefined || status >= 500 || status === 408 || status === 425 || status === 429) {
      const asked = Number(err?.response?.headers?.['retry-after']) * 1000;
      const wait = RETRY_MS[Math.min(failures, RETRY_MS.length - 1)];
      failures += 1;
      return Math.min(Math.max(wait, asked || 0), RETRY_MS[RETRY_MS.length - 1]);
    }
    const message = reason(err);
    const waiting = callbacks.get(mutation.id);
    callbacks.delete(mutation.id);
    await change(mutation.id, { failed: true, lastError: message });
    waiting?.onError?.(message, mutation.snapshot);
    return null;
  }
}

/** Send everything that is waiting, in the order it was typed. */
export async function flush(): Promise<void> {
  await ensureReady();
  if (running) { again = true; return running; }
  running = (async () => {
    clearTimeout(timer);
    do {
      again = false;
      const tried = new Set<string>();
      for (;;) {
        // `online` brings it back; sending now would only mark it as tried.
        if (!maySend || navigator.onLine === false) return;
        const next = visible.find(m => !m.failed && !tried.has(m.id));
        if (!next) break;
        tried.add(next.id);
        const wait = await send(next);
        if (wait !== null) {
          timer = setTimeout(() => { void flush(); }, wait);
          return;
        }
      }
    } while (again);
  })().finally(() => { running = null; again = false; });
  return running;
}
