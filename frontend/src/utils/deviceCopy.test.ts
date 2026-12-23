import type { User } from '../types';

const { saved } = vi.hoisted(() => ({ saved: new Map<string, any>() }));
vi.mock('./deviceStore', () => ({
  deviceStore: () => ({
    get: async (id: string) => saved.get(id),
    put: async (value: any) => { saved.set(value.id, value); },
    remove: async (id: string) => { saved.delete(id); },
  }),
}));

import { OWNER_KEY, eraseDeviceCopy, keepDeviceCopy, openDeviceCopy } from './deviceCopy';
import { cachedRead, clearReadCache, peekRead } from './readCache';

/** Figures are shown before the server confirms who this is, so these rules are the lock. */

const me = { id: 1, username: 'k', email: 'k@example.com', is_verified: true, is_admin: false, created_at: '' } as User;
const read = (key: string, rows: object[]) => cachedRead(key, async () => ({ data: rows }));
const ledger = (userId = 1) => cachedRead('transactions:all', async () => ({ transactions: [{ id: 5, user_id: userId }], truncated: false, loaded: 1 }));
let stop: () => void = () => {};

const save = async (rowsOf = 1) => {
  stop = keepDeviceCopy(me);
  await read('accounts', [{ id: 1, user_id: rowsOf, balance: '10.00' }]);
  await ledger(rowsOf);
  await vi.advanceTimersByTimeAsync(2_000);
};

beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-08-30T12:00:00') }); saved.clear(); localStorage.clear(); clearReadCache(); });
afterEach(() => { stop(); vi.useRealTimers(); });

it('gives the last figures back on the next open, with their time', async () => {
  await save();
  clearReadCache();
  expect(await openDeviceCopy()).toEqual(me);
  expect(peekRead<any>('accounts')).toMatchObject({ value: { data: [{ balance: '10.00' }] }, at: expect.any(Number) });
});

it('asks the server again however recent the copy is: a write may have come after it', async () => {
  await save();
  clearReadCache();
  await openDeviceCopy();
  expect((await read('accounts', [{ id: 1, user_id: 1, balance: '4.00' }]) as any).data[0].balance).toBe('4.00');
});

it('keeps nothing beyond what the Overview reads', async () => {
  await save();
  await read('metal-prices', [{ id: 1 }]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(Object.keys(saved.get('overview').reads).sort()).toEqual(['accounts', 'transactions:all']);
  expect(JSON.stringify(saved.get('overview'))).not.toMatch(/token|password/i);
});

it.each<[string, () => void | Promise<void>]>([
  ['after signing out', () => eraseDeviceCopy()],
  ['when the erase itself failed', () => { localStorage.removeItem(OWNER_KEY); }],
  ['when someone else signed in', () => { localStorage.setItem(OWNER_KEY, '2'); }],
  ['from another version of the app', () => { saved.get('overview').version = 0; }],
  ['once the session cannot be alive any more', () => { saved.get('overview').confirmedAt -= 31 * 24 * 3600 * 1000; }],
  ['when a row belongs to someone else', () => { saved.get('overview').reads.accounts.value.data[0].user_id = 2; }],
])('shows nothing %s', async (_name, spoil) => {
  await save();
  stop();
  await spoil();
  clearReadCache();
  expect(await openDeviceCopy()).toBeNull();
  expect(peekRead('accounts')).toBeNull();
});

it('never saves rows that are not this user’s', async () => {
  await save(2);
  expect(saved.size).toBe(0);
});

it('does not carry last month’s budgets into a new month', async () => {
  await read('budget-progress', []);
  await save();
  clearReadCache();
  vi.setSystemTime(new Date('2026-09-01T08:00:00'));
  await openDeviceCopy();
  expect(peekRead('accounts')).not.toBeNull();
  expect(peekRead('budget-progress')).toBeNull();
});
