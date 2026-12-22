/**
 * The last Overview, kept on this device so the app opens on real numbers
 * while the server wakes up.
 *
 * Rules, because this is someone's money:
 * - It belongs to one user id. Every row in it must carry that id, or it is
 *   neither saved nor shown.
 * - It is shown before the server confirms the session, so it is dropped when
 *   the session cannot still be alive (`MAX_AGE_MS`, the refresh cookie's
 *   life), and erased on sign-out, on a rejected session, on account deletion
 *   and when someone else signs in.
 * - `OWNER_KEY` is removed synchronously before the erase, and nothing is read
 *   without it, so a failed or slow erase still never shows anything.
 * - It holds the Overview's own reads and nothing else: no tokens (those live
 *   in HttpOnly cookies the page cannot read) and no assistant chats.
 */
import type { User } from '../types';
import { peekRead, seedRead, subscribeReads } from './readCache';
import { deviceStore } from './deviceStore';

const VERSION = 1;
/** Who is signed in on this device. Other tabs watch it (`storage` event). */
export const OWNER_KEY = 'ft_device_user';
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SAVE_DELAY_MS = 1500;

/** What the Overview reads. Without the first two there is nothing to show. */
const REQUIRED = ['accounts', 'transactions:all'];
const KEYS = [
  ...REQUIRED, 'categories', 'savings-goals', 'assets', 'valuations', 'net-worth:24', 'recurring',
  'recurring-overview', 'budget-progress', 'collections', 'investments', 'paycheck-plan',
];
/** Figures for "this month": wrong once the month has changed. */
const MONTHLY = ['budget-progress', 'recurring-overview'];

interface DeviceCopy {
  id: 'overview';
  version: number;
  user: User;
  /** When the server last confirmed this session. */
  confirmedAt: number;
  reads: Record<string, { value: unknown; at: number }>;
}

const store = deviceStore<DeviceCopy>('ftrack-copy', 'copy');

/** Rows of someone else's: a read that carries another user's id. */
function foreign(value: unknown, userId: number): boolean {
  const held = value as { data?: unknown; transactions?: unknown } | null;
  const rows = held?.transactions ?? held?.data;
  return Array.isArray(rows) && rows.some(row => row?.user_id != null && row.user_id !== userId);
}

const monthOf = (at: number) => { const d = new Date(at); return d.getFullYear() * 12 + d.getMonth(); };

/** Put the saved Overview into the read cache and return whose it is. */
export async function openDeviceCopy(): Promise<User | null> {
  const owner = localStorage.getItem(OWNER_KEY);
  if (!owner) return null;
  const copy = await store.get('overview').catch(() => undefined);
  if (
    !copy || copy.version !== VERSION || String(copy.user.id) !== owner
    || localStorage.getItem(OWNER_KEY) !== owner
    || Date.now() - copy.confirmedAt > MAX_AGE_MS
    || Object.values(copy.reads).some(read => foreign(read.value, copy.user.id))
  ) return null;
  Object.entries(copy.reads).forEach(([key, read]) => {
    if (MONTHLY.includes(key) && monthOf(read.at) !== monthOf(Date.now())) return;
    seedRead(key, read.value, read.at);
  });
  return copy.user;
}

async function save(user: User, confirmedAt: number): Promise<void> {
  if (localStorage.getItem(OWNER_KEY) !== String(user.id)) return;
  const reads: DeviceCopy['reads'] = {};
  KEYS.forEach(key => {
    const held = peekRead(key);
    if (held) reads[key] = held;
  });
  if (REQUIRED.some(key => !reads[key]) || Object.values(reads).some(read => foreign(read.value, user.id))) return;
  await store.put({ id: 'overview', version: VERSION, user, confirmedAt, reads });
  // Signed out while this was being written.
  if (localStorage.getItem(OWNER_KEY) !== String(user.id)) await store.remove('overview');
}

/** Keep the copy up to date for a user the server has confirmed. Returns a stop function. */
export function keepDeviceCopy(user: User): () => void {
  localStorage.setItem(OWNER_KEY, String(user.id));
  const confirmedAt = Date.now();
  let timer: number | undefined;
  const schedule = () => {
    window.clearTimeout(timer);
    // A full or blocked store costs the head start, nothing else.
    timer = window.setTimeout(() => { void save(user, confirmedAt).catch(() => {}); }, SAVE_DELAY_MS);
  };
  schedule();
  const stop = subscribeReads(event => { if (event.type === 'stored' && KEYS.includes(event.key)) schedule(); });
  return () => { stop(); window.clearTimeout(timer); };
}

export async function eraseDeviceCopy(): Promise<void> {
  localStorage.removeItem(OWNER_KEY);
  await store.remove('overview').catch(() => {});
}
