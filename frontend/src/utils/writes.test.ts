import api, {
  addToCollection, clearReadCache, createBudget, deleteTransaction, fetchAllTransactions, getAccounts, getBudgetProgress,
  getCategories, getLoans, getRefunds, getSavingsGoals, setTransactionTags, stopExpectingRefund, updateTransaction, SESSION_ENDED_EVENT,
} from './api';
import { peekRead } from './readCache';

/**
 * What each write makes untrustworthy.
 *
 * A stale number is worse than a refetch, so the first half pins what must be
 * fetched again; the second pins what must not be, because downloading years
 * of history after filing one coffee is what this replaced.
 */

const row = (id: number, over: object = {}) => ({
  id, user_id: 1, account_id: 1, category_id: null, amount: '-5.00', description: `Row ${id}`,
  transaction_date: '2026-08-10', created_at: `2026-08-10T00:00:0${id}`, ...over,
});

let calls: string[] = [];
let respond: (method: string, url: string, body: any, headers: any) => { status?: number; data?: unknown; headers?: object };
const originalAdapter = api.defaults.adapter;

beforeEach(() => {
  clearReadCache();
  calls = [];
  api.defaults.adapter = async config => {
    const method = String(config.method);
    calls.push(`${method} ${config.url}`);
    const { status = 200, data = [], headers = {} } = respond(method, config.url || '', config.data && JSON.parse(config.data), config.headers);
    const response = { data, status, statusText: '', headers: headers as any, config, request: {} };
    if (status === 0) throw Object.assign(new Error('Network Error'), { config, isAxiosError: true });
    if (!(config.validateStatus ?? ((s: number) => s >= 200 && s < 300))(status)) {
      throw Object.assign(new Error(`HTTP ${status}`), { config, response, isAxiosError: true });
    }
    return response;
  };
});
afterAll(() => { api.defaults.adapter = originalAdapter; });

const server = (put?: object) => {
  respond = (method, url) => {
    if (method === 'get' && url === '/transactions') return { data: [row(3), row(2), row(1)], headers: { etag: 'W/"a"' } };
    if (method === 'put') return { data: put };
    if (method === 'delete') return { status: 204, data: '' };
    return { data: method === 'get' ? [] : {} };
  };
};
const loadAll = () => Promise.all([fetchAllTransactions(), getAccounts(), getCategories(), getSavingsGoals(), getBudgetProgress(), getLoans()]);
const held = (key: string) => peekRead(key) !== null;
const ledger = () => (peekRead<any>('transactions:all')!.value.transactions as any[]);

it('files a row in place and keeps the balances, but not the budgets or goals', async () => {
  server(row(2, { category_id: 9 }));
  await loadAll();
  await updateTransaction(2, { category_id: 9 });

  expect(ledger().map(t => t.category_id)).toEqual([null, 9, null]);
  expect(held('accounts')).toBe(true);
  expect(held('budget-progress')).toBe(false);
  expect(held('savings-goals')).toBe(false);
});

it('a tag stays in place; a refund being waited for touches only its own list', async () => {
  server(row(2, { tags: ['trip'] }));
  await loadAll();
  await getRefunds();
  await setTransactionTags(2, ['trip']);
  expect(ledger()[1].tags).toEqual(['trip']);
  expect(held('accounts')).toBe(true);

  await getRefunds();
  await stopExpectingRefund(4);
  expect(held('refunds')).toBe(false);
  expect(held('transactions:all')).toBe(true);
});

it('an amount changes the balances too, and a new date moves the row to its place', async () => {
  server(row(1, { amount: '-50.00', transaction_date: '2026-08-11' }));
  await loadAll();
  await updateTransaction(1, { amount: -50, transaction_date: '2026-08-11' });

  expect(ledger().map(t => t.id)).toEqual([1, 3, 2]);
  expect(held('accounts')).toBe(false);
  expect(held('categories')).toBe(true);
});

it('takes a deleted row out without downloading the history again', async () => {
  server();
  await loadAll();
  await deleteTransaction(2);
  calls = [];
  expect((await fetchAllTransactions()).transactions.map((t: any) => t.id)).toEqual([3, 1]);
  expect(calls).toEqual([]);
  expect(held('accounts')).toBe(false);
});

it('trusts nothing after a write it does not know, or one that failed', async () => {
  server();
  await loadAll();
  await addToCollection(1, [2]);
  expect(held('transactions:all')).toBe(false);

  await loadAll();
  respond = () => ({ status: 500, data: {} });
  await expect(updateTransaction(2, { category_id: 9 })).rejects.toThrow();
  expect(held('transactions:all')).toBe(false);
  expect(held('categories')).toBe(false);
});

it('a budget touches the budgets alone', async () => {
  server();
  await loadAll();
  await createBudget({ category_id: 1, amount: 5 } as any);
  expect(held('budget-progress')).toBe(false);
  expect(held('transactions:all')).toBe(true);
});

it('drops a read that was on its way while something was written', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  server();
  const answering = api.defaults.adapter as (config: any) => Promise<any>;
  api.defaults.adapter = async config => {
    const answer = await answering(config);
    if (config.url === '/accounts') await gate;
    return answer;
  };
  const reading = getAccounts();
  await deleteTransaction(2);
  release();
  await reading;
  expect(held('accounts')).toBe(false);
});

it('asks whether the ledger changed, and keeps its rows when it did not', async () => {
  let sent: unknown;
  respond = (_method, _url, _body, headers) => {
    sent = headers['If-None-Match'];
    return sent === 'W/"a"' ? { status: 304, data: '' } : { data: [row(1)], headers: { etag: 'W/"a"' } };
  };
  await fetchAllTransactions();
  respond = (_m, _u, _b, headers) => { sent = headers['If-None-Match']; return { status: 304, data: '' }; };
  await api.post('/transfers', {}).catch(() => {}); // makes everything dirty
  const again = await fetchAllTransactions();
  expect(sent).toBe('W/"a"');
  expect(again.transactions.map((t: any) => t.id)).toEqual([1]);
});

describe('an expired session', () => {
  const ended = () => {
    const seen = vi.fn();
    window.addEventListener(SESSION_ENDED_EVENT, seen, { once: true });
    return seen;
  };

  it('is not over because the refresh got no answer', async () => {
    const seen = ended();
    respond = (_m, url) => ({ status: url === '/auth/refresh' ? 503 : 401, data: {} });
    // The caller sees the server's trouble, not a 401 that reads as signed out.
    await expect(getAccounts()).rejects.toMatchObject({ response: { status: 503 } });
    expect(seen).not.toHaveBeenCalled();
  });

  it('is over when the refresh is rejected', async () => {
    const seen = ended();
    respond = () => ({ status: 401, data: {} });
    await expect(getAccounts()).rejects.toMatchObject({ response: { status: 401 } });
    expect(seen).toHaveBeenCalledTimes(1);
  });
});
