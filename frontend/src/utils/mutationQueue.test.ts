import type { Mock } from 'vitest';

const { saved, request } = vi.hoisted(() => ({ saved: new Map<string, any>(), request: vi.fn() }));
vi.mock('./deviceStore', () => ({
  deviceStore: () => ({
    all: async () => Array.from(saved.values()),
    get: async (id: string) => saved.get(id),
    put: async (value: any) => { saved.set(value.id, value); },
    remove: async (id: string) => { saved.delete(id); },
  }),
}));
vi.mock('./api', () => ({ __esModule: true, default: { request } }));

/** A fresh copy of the module, as after closing and reopening the app. */
const reopen = async () => { vi.resetModules(); return import('./mutationQueue'); };
const answer = (status?: number, detail?: unknown, headers = {}) =>
  Object.assign(new Error('x'), status ? { response: { status, data: { detail }, headers } } : {});
const settle = () => vi.advanceTimersByTimeAsync(1);
const entry = (over: object = {}) => ({
  kind: 'transaction.create' as const, method: 'POST' as const, path: '/transactions',
  payload: { amount: -5 }, snapshot: { id: -1 }, ...over,
});

beforeEach(() => { saved.clear(); localStorage.clear(); vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it.each([[undefined], [502], [503], [408], [429], [425]])('keeps an entry after %s and sends it again with the same key', async status => {
  const queue = await reopen();
  queue.setQueueUser(1, true);
  (request as Mock).mockRejectedValueOnce(answer(status)).mockResolvedValue({ data: { id: 9 } });
  const onSuccess = vi.fn();
  const onError = vi.fn();
  await queue.enqueue(entry({ onSuccess, onError }));
  await settle();
  expect(saved.size).toBe(1);
  expect(queue.getPending()[0].failed).toBeUndefined();
  expect(onSuccess).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(3_000);
  expect(onSuccess).toHaveBeenCalledTimes(1);
  expect(onError).not.toHaveBeenCalled();
  expect(saved.size).toBe(0);
  const keys = (request as Mock).mock.calls.map(([c]) => c.headers['Idempotency-Key']);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe(keys[1]);
});

it('waits as long as the server asks', async () => {
  const queue = await reopen();
  queue.setQueueUser(1, true);
  (request as Mock).mockRejectedValueOnce(answer(429, 'slow down', { 'retry-after': '60' })).mockResolvedValue({ data: {} });
  await queue.enqueue(entry());
  await vi.advanceTimersByTimeAsync(59_000);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(request).toHaveBeenCalledTimes(2);
});

it('keeps a refused entry with its reason, also after a reload, and lets the next one through', async () => {
  let queue = await reopen();
  queue.setQueueUser(1, true);
  (request as Mock).mockRejectedValueOnce(answer(422, [{ msg: 'Amount is too large' }])).mockResolvedValue({ data: {} });
  await queue.enqueue(entry({ payload: { amount: -1e12 } }));
  await queue.enqueue(entry());
  await settle();
  expect(request).toHaveBeenCalledTimes(2);

  queue = await reopen();
  queue.setQueueUser(1, true);
  await settle();
  expect(queue.getPending()).toMatchObject([{ failed: true, lastError: 'Amount is too large', payload: { amount: -1e12 } }]);
  expect(request).toHaveBeenCalledTimes(2); // not sent again by itself
  await queue.discard(queue.getPending()[0].id);
  expect(saved.size).toBe(0);
});

it('sends only as the user who typed it, and only once the session is confirmed', async () => {
  const queue = await reopen();
  queue.setQueueUser(1, false);
  await queue.enqueue(entry());
  await settle();
  expect(request).not.toHaveBeenCalled();

  queue.setQueueUser(2, true);
  await settle();
  expect(request).not.toHaveBeenCalled();
  expect(queue.getPending()).toEqual([]);

  (request as Mock).mockResolvedValue({ data: {} });
  queue.setQueueUser(1, true);
  await settle();
  expect(request).toHaveBeenCalledTimes(1);
});

it('quarantines a legacy ownerless entry for the last known user instead of sending it', async () => {
  localStorage.setItem('ft_device_user', '1');
  saved.set('legacy', { ...entry(), id: 'legacy', createdAt: Date.now(), attempts: 0 });
  const queue = await reopen();
  queue.setQueueUser(1, true);
  await settle();

  expect(request).not.toHaveBeenCalled();
  expect(queue.getPending()).toMatchObject([{
    id: 'legacy', userId: 1, failed: true,
    lastError: 'This saved entry needs your review. Edit it to send it, or discard it.',
  }]);

  queue.setQueueUser(2, true);
  await settle();
  expect(queue.getPending()).toEqual([]);
  expect(request).not.toHaveBeenCalled();
});

it('keeps a legacy ownerless entry hidden forever when no previous owner is known', async () => {
  saved.set('legacy', { ...entry(), id: 'legacy', createdAt: Date.now(), attempts: 0 });
  let queue = await reopen();
  queue.setQueueUser(1, true);
  await settle();
  expect(queue.getPending()).toEqual([]);
  expect(request).not.toHaveBeenCalled();

  localStorage.setItem('ft_device_user', '2');
  queue = await reopen();
  queue.setQueueUser(2, true);
  await settle();
  expect(queue.getPending()).toEqual([]);
  expect(request).not.toHaveBeenCalled();
});

it('holds an entry through a sign-out instead of failing it', async () => {
  const queue = await reopen();
  queue.setQueueUser(1, true);
  (request as Mock).mockRejectedValueOnce(answer(401, 'Not authenticated'));
  await queue.enqueue(entry());
  await vi.advanceTimersByTimeAsync(600_000);
  expect(request).toHaveBeenCalledTimes(1);
  expect(queue.getPending()[0].failed).toBeUndefined();
});

it('does not repeat an old attempt by itself, because the server has forgotten its key', async () => {
  const day = 24 * 60 * 60 * 1000;
  saved.set('old', { ...entry(), id: 'old', userId: 1, createdAt: Date.now() - 2 * day, firstSentAt: Date.now() - day, attempts: 1 });
  const queue = await reopen();
  queue.setQueueUser(1, true);
  await settle();
  expect(request).not.toHaveBeenCalled();
  expect(queue.getPending()[0]).toMatchObject({ failed: true, lastError: expect.stringMatching(/may already have been saved/) });
});
