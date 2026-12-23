import axios from 'axios';
import type {
  Collection, CollectionAddResult, CollectionDraft, CollectionSuggestion, HoldingsValuation, ImportRequest, MetalPrice, MetalHistoryPoint, RuleDraft, Transaction,
  TransferSuggestion, PaycheckPlan, PaycheckPlanInput, PaycheckSource, PayerAnswer, PayrollKind, MissingTransfers, InvestmentSummary, TagCount, ExpectedRefund,
} from '../types';
import { cachedRead, clearReadCache, invalidateReads, patchRead, peekRead } from './readCache';
import { eraseDeviceCopy } from './deviceCopy';

export { READ_CACHE_MS, clearReadCache } from './readCache';

const api = axios.create({
  // Keep browser authentication same-origin. Production API traffic is
  // forwarded by Vercel, while setupProxy handles the same path locally.
  baseURL: '/api',
  withCredentials: true,
});

// Remove bearer tokens left by pre-cookie releases. Authentication now stays
// in HttpOnly cookies so page scripts cannot read or exfiltrate the session.
localStorage.removeItem('access_token');

// ── Idempotency-Key on writes ────────────────────────────────────────────────
// The server caches every (user, key) → response for 24h. If the same POST /
// PUT / PATCH / DELETE is retried — network flake, offline queue drain, double
// tap on Save — the response is replayed instead of executing the write again.
// Callers can override by setting `Idempotency-Key` in the config, which is
// how the offline queue keeps the same key across retries.
const WRITE_METHODS = new Set(['post', 'put', 'patch', 'delete']);

function newIdempotencyKey(): string {
  const g: Crypto | undefined = (typeof crypto !== 'undefined' ? crypto : undefined);
  if (g && typeof g.randomUUID === 'function') return g.randomUUID();
  // RFC 4122 v4 fallback for environments without crypto.randomUUID.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

api.interceptors.request.use(config => {
  const method = String(config.method || 'get').toLowerCase();
  if (WRITE_METHODS.has(method)) {
    config.headers = config.headers || {};
    if (!config.headers['Idempotency-Key']) {
      config.headers['Idempotency-Key'] = newIdempotencyKey();
    }
  }
  return config;
});

/** Dispatched on `window` once the server has rejected the session for good. */
export const SESSION_ENDED_EVENT = 'fintrack:session-ended';

/** Dispatched on `window` when a request is refused because the email is unverified. */
export const VERIFICATION_REQUIRED_EVENT = 'fintrack:verification-required';

// ── 401 → try refresh → retry once ───────────────────────────────────────────
let _refreshing: Promise<unknown> | null = null;

api.interceptors.response.use(
  res => {
    const contentType = String(res.headers?.['content-type'] || '').toLowerCase();
    if (contentType.includes('text/html')) {
      throw new Error(`API route returned HTML instead of data: ${res.config.url || 'unknown route'}`);
    }
    return res;
  },
  async err => {
    const original = err.config;
    // The server refuses data routes for an unverified address when enforcement
    // is on. Tell the app once so it can show the "check your inbox" gate.
    if (err.response?.status === 403 && err.response?.data?.detail?.code === 'email_unverified') {
      window.dispatchEvent(new CustomEvent(VERIFICATION_REQUIRED_EVENT));
    }
    // A 401 from a sign-in attempt means the password or code was wrong, not
    // that a session expired — refreshing and retrying would only count a
    // second failed guess against the lockout.
    const isSignIn = typeof original?.url === 'string' && original.url.startsWith('/auth/login');
    if (err.response?.status === 401 && original && !original._retried && original.url !== '/auth/refresh' && !isSignIn) {
      original._retried = true;
      if (!_refreshing) {
        _refreshing = api.post('/auth/refresh').finally(() => { _refreshing = null; });
      }
      const PUBLIC = ['/login', '/signup', '/forgot-password', '/reset-password', '/verify-email', '/privacy', '/terms'];
      try {
        await _refreshing;
      } catch (refreshError: any) {
        // Only a 401 says the session is over. A waking server or a dropped
        // connection says nothing about it, so pass that on as what it is.
        if (refreshError?.response?.status !== 401) return Promise.reject(refreshError);
        clearReadCache();
        await eraseDeviceCopy();
        window.dispatchEvent(new CustomEvent(SESSION_ENDED_EVENT));
        const path = window.location.pathname;
        // `/` is the public landing page for a signed-out visitor; leave them on it.
        if (path !== '/' && !PUBLIC.some(p => path.startsWith(p))) window.location.href = '/login';
        return Promise.reject(err);
      }
      return api(original);
    }
    return Promise.reject(err);
  }
);

// ── What a write changes ──────────────────────────────────────────────────────
// Every write used to throw the whole read cache away, so filing one import
// downloaded the full history again. Now the row the server returns replaces
// the one held, and only reads that could depend on it are fetched again.
// The rule for `KEEP` lists: name a read only when the write cannot reach it.
// Anything not described here makes every read dirty.

/** Never touched by a transaction. */
const KEEP_ALWAYS = ['categories', 'assets', 'assets:investment', 'assets:physical', 'valuations', 'metal-prices', 'loans'];
/** Also untouched when only the filing changed: no amount, account or date moved. */
const KEEP_WHEN_FILING = [...KEEP_ALWAYS, 'accounts', 'account-histories', 'net-worth:24'];
const FILING_FIELDS = new Set(['category_id', 'description', 'one_off', 'note']);
/** Writes that change no list a page holds. */
const TOUCHES_NOTHING = /^\/(auth\/|push\/|assistant\/(chat|conversations|memories)|rules\/preview|transactions\/import\/preview)/;

const LEDGER = 'transactions:all';

/** Newest first, then most recently added: the order the server sends. */
const comesBefore = (a: Transaction, b: Transaction) =>
  a.transaction_date !== b.transaction_date ? a.transaction_date > b.transaction_date : a.created_at > b.created_at;

function replaceRow(id: number, row: Transaction | null): void {
  patchRead<TransactionPage>(LEDGER, page => {
    // Past the page cap, which rows are held depends on the ones before them.
    if (page.truncated) return null;
    const rows: Transaction[] = page.transactions;
    const index = rows.findIndex(t => t.id === id);
    const old = rows[index];
    let next: Transaction[];
    if (row && old && old.transaction_date === row.transaction_date) {
      next = rows.map(t => (t.id === id ? row : t));
    } else {
      next = rows.filter(t => t.id !== id);
      if (row) {
        const at = next.findIndex(t => comesBefore(row, t));
        next.splice(at === -1 ? next.length : at, 0, row);
      }
    }
    return { transactions: next, truncated: false, loaded: next.length };
  });
}

function afterWrite(config: any, data?: any): void {
  const url = String(config?.url || '').replace(/\/$/, '');
  const method = String(config?.method || '').toLowerCase();
  const ok = data !== undefined;
  if (TOUCHES_NOTHING.test(url)) return;
  if (/^\/loans(\/|$)/.test(url)) { invalidateReads(key => key === 'loans'); return; }
  // Waiting for a refund changes no transaction and no total.
  if (/^\/refunds(\/|$)/.test(url)) { invalidateReads(key => key === 'refunds'); return; }
  if (/^\/budgets(\/|$)/.test(url)) { invalidateReads(key => key === 'budget-progress'); return; }

  const match = /^\/transactions(?:\/(\d+)(\/splits|\/collections|\/tags)?)?$/.exec(url);
  // A replayed create answers with the row as it was the first time, and a
  // failed write may still have happened: ask the server in both cases.
  if (!match || !ok || config._replay) { invalidateReads(); return; }
  const id = match[1] ? Number(match[1]) : data?.id;
  const removed = method === 'delete' && !match[2];
  if (!id || (!removed && data?.id !== id)) { invalidateReads(); return; }

  let sent: Record<string, unknown> = {};
  try { sent = typeof config.data === 'string' ? JSON.parse(config.data) : config.data ?? {}; } catch { /* treat as unknown */ }
  const filing = Boolean(match[2]) || (method === 'put' && Object.keys(sent).every(field => FILING_FIELDS.has(field)));
  const keep = filing ? KEEP_WHEN_FILING : KEEP_ALWAYS;
  // A refund and its purchase name each other, so changing one changes both.
  const held = peekRead<TransactionPage>(LEDGER)?.value.transactions.find(t => t.id === id);
  if ([held, data].some(row => row?.refund_of?.length) || (held?.paid_from?.length && (removed || !filing))) { invalidateReads(); return; }
  invalidateReads(key => key !== LEDGER && !keep.includes(key));
  replaceRow(id, removed ? null : data);
}

/** A write without a good answer may still have happened, with two exceptions. */
function afterFailedWrite(err: any): void {
  // Turned away before anything ran; it is sent again after a refresh.
  if (err.response?.status === 401) return;
  // Still in the queue and sent again until it is settled. Throwing the reads
  // away each time would leave a phone with no connection nothing to show.
  if (err.config?._queued) return;
  afterWrite(err.config);
}

api.interceptors.response.use(
  res => {
    if (WRITE_METHODS.has(String(res.config?.method || '').toLowerCase())) afterWrite(res.config, res.data ?? null);
    return res;
  },
  err => {
    if (WRITE_METHODS.has(String(err?.config?.method || '').toLowerCase())) afterFailedWrite(err);
    return Promise.reject(err);
  },
);

/** A shared GET. Only the body is kept: it is also saved on the device. */
const sharedGet = <T = any>(key: string, url: string, config?: object): Promise<{ data: T }> =>
  cachedRead(key, () => api.get<T>(url, config).then(res => ({ data: res.data })));

// ── Auth ──────────────────────────────────────────────────────────────────────
export const login = (identifier: string, password: string) =>
  api.post('/auth/login', { identifier, password });
/** Second step of a sign-in on an account with two-factor authentication. */
export const loginTwoFactor = (challenge: string, code: string) =>
  api.post('/auth/login/2fa', { challenge, code });
export const getTwoFactorStatus = () => api.get('/auth/2fa');
export const startTwoFactorSetup = (password: string) => api.post('/auth/2fa/setup', { password });
export const enableTwoFactor = (code: string) => api.post('/auth/2fa/enable', { code });
export const disableTwoFactor = (password: string, code: string) => api.post('/auth/2fa/disable', { password, code });
export const regenerateRecoveryCodes = (password: string) => api.post('/auth/2fa/recovery-codes', { password });
export const signup = (email: string, username: string, password: string, inviteCode?: string) =>
  api.post('/auth/signup', { email, username, password, invite_code: inviteCode || undefined });
/** Whether new accounts are being accepted, and whether an invite code is needed. */
export const getSignupPolicy = () => api.get<{ open: boolean; invite_required: boolean }>('/auth/signup-policy');
export const resendVerification = () => api.post<{ message: string }>('/auth/resend-verification');
/** Gives up after a minute, so a request the phone lost does not wait forever. */
export const getMe    = () => api.get('/auth/me', { timeout: 60_000 });
/** Signs out this device only. */
export const logout   = () => api.post('/auth/logout');
export const logoutEverywhere = () => api.post('/auth/logout-everywhere');
export interface SignedInDevice { id: number; device: string; created_at: string; last_seen_at: string; current: boolean; }
export const getDevices = () => api.get<SignedInDevice[]>('/auth/sessions');
export const signOutDevice = (id: number) => api.delete(`/auth/sessions/${id}`);
/** Sends a link to the new address; the email changes when it is confirmed there. */
export const changeEmail = (new_email: string, password: string) => api.post('/auth/change-email', { new_email, password });
export const changeUsername = (username: string) => api.patch('/auth/username', { username });
export const changePassword = (current_password: string, new_password: string) =>
  api.post('/auth/change-password', { current_password, new_password });

// ── Admin ─────────────────────────────────────────────────────────────────────
export const adminGetUsers = () => api.get('/admin/users');
export const adminResetPassword = (userId: number) => api.post(`/admin/users/${userId}/reset-password`);
export const adminDisableTwoFactor = (userId: number) => api.post(`/admin/users/${userId}/disable-2fa`);
export interface AdminUsageRow { user_id: number; username: string; email: string; turns: number; cost_usd: string; last_active: string | null; }
export interface AdminUsageSummary { days: number; turn_cap: number; cost_cap_usd: string; users: AdminUsageRow[]; }
export interface CronJobStatus {
  job: string;
  label: string;
  schedule: string;
  status: 'ok' | 'failed' | 'overdue' | 'waiting';
  last_started_at: string | null;
  last_ok_at: string | null;
  last_error_at: string | null;
  last_error: string | null;
}
export const adminGetCron = () => api.get<{ jobs: CronJobStatus[] }>('/admin/cron');
export const adminGetUsage = (days = 30) => api.get<AdminUsageSummary>('/admin/usage', { params: { days } });

// ── Account lifecycle ─────────────────────────────────────────────────────────
// Downloads come back as blobs so the browser saves a file rather than
// rendering JSON; the server sets the filename via Content-Disposition.
export const exportAccountJson = () => api.get<Blob>('/account/export', { responseType: 'blob' });
export const exportTransactionsCsv = () => api.get<Blob>('/account/export/transactions.csv', { responseType: 'blob' });
// Named to keep clear of `deleteAccount(id)` below, which removes one ledger account.
export const deleteMyAccount = (password: string, confirmation: string) =>
  api.post<{ deleted: boolean; bank_connections_removed: number; bank_connections_unremoved: number }>('/account/delete', { password, confirmation });

export const forgotPassword = (email: string) =>
  api.post('/auth/forgot-password', { email });
export const resetPassword = (token: string, new_password: string) =>
  api.post('/auth/reset-password', { token, new_password });
/** The button behind the link sent to a new address. */
export const confirmEmailChange = (token: string) => api.post<{ message: string }>('/auth/confirm-email', { token });
export const verifyEmail = (token: string) =>
  api.get('/auth/verify-email', { params: { token } });

// ── Accounts ──────────────────────────────────────────────────────────────────
export const getAccounts    = () => sharedGet('accounts', '/accounts');
export const createAccount  = (data: any) => api.post('/accounts', data);
export const updateAccount  = (id: number, data: any) => api.put(`/accounts/${id}`, data);
export const deleteAccount  = (id: number) => api.delete(`/accounts/${id}`);

// ── Categories ────────────────────────────────────────────────────────────────
export const getCategories   = () => sharedGet('categories', '/categories');
export const createCategory  = (data: any) => api.post('/categories', data);
export const updateCategory  = (id: number, data: any) => api.put(`/categories/${id}`, data);
export const deleteCategory  = (id: number) => api.delete(`/categories/${id}`);

// ── Transactions ──────────────────────────────────────────────────────────────
export const getTransactions   = (params?: Record<string, any>) =>
  api.get('/transactions', { params });

/**
 * Every transaction, not just the first page.
 *
 * `GET /transactions` defaults to 500 rows and caps at 1000, so any caller
 * that needs complete history — analytics totals, monthly averages, recurring
 * detection — has to page through. Without this, a user past 500 transactions
 * silently gets truncated arithmetic rather than an error.
 *
 * Pages are fetched sequentially and stop as soon as a short page comes back.
 * `maxPages` bounds the worst case at 20,000 rows.
 */
export const PAGE_SIZE = 1000;
/**
 * A safety rail, not a budget. 50 pages is 50,000 transactions — decades of
 * ordinary use — so hitting it means something is wrong rather than that
 * someone is unusually busy, and the caller says so instead of trimming.
 */
export const MAX_TRANSACTION_PAGES = 50;
/**
 * Every transaction the page is allowed to hold, and an honest note when that
 * was not every transaction.
 *
 * The page cap exists so a runaway loop cannot hammer the API. What it must
 * not do is decide silently: the previous version stopped at the cap and
 * returned a plain array, so a large enough history simply lost its oldest
 * entries with nothing to distinguish that from having reached the end. Every
 * total on the page would then be quietly wrong, which is the same class of
 * failure as `getTransactions()` truncating at 500 — the bug this function was
 * written to fix.
 *
 * `truncated` is what the caller shows the user. It is set only when the last
 * page came back full, meaning the server had more to give.
 */
export interface TransactionPage {
  transactions: any[];
  /** True when the cap stopped the fetch before the server ran out of rows. */
  truncated: boolean;
  /** How many were actually loaded, for wording like "the most recent N". */
  loaded: number;
  /**
   * One ETag per page of `PAGE_SIZE`, while the rows are exactly what the
   * server sent. Gone as soon as a row is changed in place.
   */
  etags?: string[];
}

export const fetchAllTransactions = (
  params: Record<string, any> = {},
  maxPages = MAX_TRANSACTION_PAGES,
): Promise<TransactionPage> => {
  // The whole ledger is shared between pages; a filtered fetch is not.
  if (Object.keys(params).length === 0 && maxPages === MAX_TRANSACTION_PAGES) {
    return cachedRead<TransactionPage>(LEDGER, previous => fetchTransactionPages(params, maxPages, previous));
  }
  return fetchTransactionPages(params, maxPages);
};

const fetchTransactionPages = async (
  params: Record<string, any>,
  maxPages: number,
  previous?: TransactionPage,
): Promise<TransactionPage> => {
  const all: any[] = [];
  const etags: string[] = [];
  let truncated = false;

  for (let page = 0; page < maxPages; page += 1) {
    const held = previous?.etags?.[page];
    const res = await api.get('/transactions', {
      params: { ...params, limit: PAGE_SIZE, skip: page * PAGE_SIZE },
      // 304: this page is still exactly what is held, so nothing is sent.
      ...(held ? { headers: { 'If-None-Match': held }, validateStatus: (s: number) => (s >= 200 && s < 300) || s === 304 } : {}),
    });
    const batch = res.status === 304 && held
      ? previous!.transactions.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
      : Array.isArray(res.data) ? res.data : [];
    all.push(...batch);
    etags.push(String(res.status === 304 ? held : res.headers?.etag ?? ''));

    if (batch.length < PAGE_SIZE) {
      // Short page: the server has no more rows. This is the only way to
      // finish knowing the set is complete.
      return { transactions: all, truncated: false, loaded: all.length, etags };
    }
    // A full last page means there is more behind it.
    truncated = page === maxPages - 1;
  }

  return { transactions: all, truncated, loaded: all.length, etags };
};
export const createTransaction = (data: any) => api.post('/transactions', data);
/** Uncategorized rows that look like moves between the user's own accounts. */
export const getTransferSuggestions = () => api.get<TransferSuggestion[]>('/transactions/transfer-suggestions');
/** Asks every connected bank for its full history; slow, so only on request. */
export const getMissingTransfers = () => api.get<MissingTransfers>('/plaid/missing-transfers', { timeout: 120_000 });
export const restoreMissingTransfers = (ids: string[]) =>
  api.post<{ restored: number }>('/plaid/missing-transfers/restore', { ids }, { timeout: 120_000 });
/** File these rows under the user's Transfer category. All or nothing. */
export const markTransfers = (transactionIds: number[]) =>
  api.post<{ updated: number; category_id: number }>('/transactions/mark-transfer', { transaction_ids: transactionIds });
export const getTransaction = (id: number) => api.get<Transaction>(`/transactions/${id}`);
export const updateTransaction = (id: number, data: any) => api.put(`/transactions/${id}`, data);
export const deleteTransaction = (id: number) => api.delete(`/transactions/${id}`);

// ── Transfers ─────────────────────────────────────────────────────────────────
export const getTransfers   = () => api.get('/transfers');
export const createTransfer = (data: any) => api.post('/transfers', data);
export const deleteTransfer = (id: number) => api.delete(`/transfers/${id}`);

// ── Assets ────────────────────────────────────────────────────────────────────
export const getAssets   = (params?: { asset_class?: 'investment' | 'physical' }) =>
  sharedGet(params?.asset_class ? `assets:${params.asset_class}` : 'assets', '/assets', { params });
/**
 * Every holding valued with the server's stored market prices — the one
 * valuation every screen uses. `refresh` fetches every price before
 * answering (Portfolio's Refresh button) and replaces the cached read.
 */
export const getHoldingValuations = (refresh = false) => {
  if (refresh) invalidateReads(key => key === 'valuations');
  return sharedGet<HoldingsValuation>('valuations', '/assets/valuations', refresh ? { params: { refresh: true } } : undefined);
};

// ── Investment accounts (Roth IRA, 401(k)) ──────────────────────────────────
// Tracked by what was put in; see `backend/services/investment_accounts.py`.
// Every write answers with the account's fresh summary.
export const getInvestmentAccounts = () => sharedGet<InvestmentSummary[]>('investments', '/investments/accounts');
export const getInvestmentAccount = (id: number) => api.get<InvestmentSummary>(`/investments/accounts/${id}`);
export const addInvestmentTrade = (
  id: number, trade: { symbol: string; amount: number; traded_on: string; side: 'buy' | 'sell' },
) => api.post<InvestmentSummary>(`/investments/accounts/${id}/trades`, trade);
export const deleteInvestmentTrade = (id: number, tradeId: number) =>
  api.delete<InvestmentSummary>(`/investments/accounts/${id}/trades/${tradeId}`);
/** Add a bank withdrawal as a deposit; `year` is the tax year it counts for. */
export const addInvestmentDeposit = (id: number, transactionId: number, year?: number) =>
  api.post<InvestmentSummary>(`/investments/accounts/${id}/deposits`, { transaction_id: transactionId, year });
export const setContributionYear = (id: number, transferId: number, year: number) =>
  api.patch<InvestmentSummary>(`/investments/accounts/${id}/deposits/${transferId}`, { year });
/** Undo a deposit or withdrawal. A bank row it came from stays filed as it was. */
export const removeInvestmentMovement = (id: number, transferId: number) =>
  api.delete<InvestmentSummary>(`/investments/accounts/${id}/movements/${transferId}`);

export const addPayrollContribution = (id: number, contribution: { amount: number; date: string; kind: PayrollKind }) =>
  api.post<InvestmentSummary>(`/investments/accounts/${id}/payroll`, contribution);
export const removePayrollContribution = (id: number, contributionId: number) =>
  api.delete<InvestmentSummary>(`/investments/accounts/${id}/payroll/${contributionId}`);

// ── Tax folder ───────────────────────────────────────────────────────────────
export const getTaxFolder = (year: number) => api.get<{ year: number; choices: Record<string, boolean> }>(`/tax-folder/${year}`);
/** Only the choices named change; null forgets one. */
export const saveTaxFolder = (year: number, choices: Record<string, boolean | null>) =>
  api.patch<{ year: number; choices: Record<string, boolean> }>(`/tax-folder/${year}`, { choices });

// ── Paycheck plan ────────────────────────────────────────────────────────────
export const getPaycheckPlan = () => sharedGet<PaycheckPlan>('paycheck-plan', '/paycheck-plan');
export const savePaycheckPlan = (plan: PaycheckPlanInput) => api.put<PaycheckPlan>('/paycheck-plan', plan);
/** Mark a line done for a payday; with `setAside`, also set its money aside for the goal. */
export const tickPaycheckLine = (payday: string, lineId: number, setAside: boolean) =>
  api.post<PaycheckPlan>('/paycheck-plan/ticks', { payday, line_id: lineId, set_aside: setAside });
export const untickPaycheckLine = (payday: string, lineId: number) =>
  api.delete<PaycheckPlan>(`/paycheck-plan/lines/${lineId}/ticks/${payday}`);
/** "Is this a paycheck?" for a new payer; keep or retire a quiet one. */
export const answerPayer = ({ merchant_key, name }: PaycheckSource, answer: PayerAnswer) =>
  api.post<PaycheckPlan>('/paycheck-plan/payers', { merchant_key, name, answer });
export const dismissPayday = (payday: string) => api.post<PaycheckPlan>('/paycheck-plan/dismiss', { payday });

/** Gold and silver per troy ounce, for previewing a piece's value. */
export const getMetalPrices = () => sharedGet<MetalPrice[]>('metal-prices', '/assets/metal-prices');
export const getMetalHistory = (metal: 'gold' | 'silver', months = 12) =>
  api.get<MetalHistoryPoint[]>(`/assets/metal-history?metal=${metal}&months=${months}`);

/** Drop the cached valuation so the next read asks the server again. */
export const forgetHoldingValuations = () => invalidateReads(key => key === 'valuations');
export const createAsset = (data: any) => api.post('/assets', data);
export const updateAsset = (id: number, data: any) => api.put(`/assets/${id}`, data);
export const deleteAsset = (id: number) => api.delete(`/assets/${id}`);

// ── Savings Goals ─────────────────────────────────────────────────────────────
export const getSavingsGoals      = () => sharedGet('savings-goals', '/savings-goals');
export const createSavingsGoal    = (data: any) => api.post('/savings-goals', data);
export const updateSavingsGoal    = (id: number, data: any) => api.put(`/savings-goals/${id}`, data);
export const deleteSavingsGoal    = (id: number) => api.delete(`/savings-goals/${id}`);
/** The order goals are funded in: every goal id, first funded first. */
export const setGoalOrder = (goalIds: number[]) => api.put('/savings-goals/order', { goal_ids: goalIds });
export const setGoalAllocations   = (goalId: number, allocations: { account_id: number; amount: number }[]) =>
  api.put(`/savings-goals/${goalId}/allocations`, { allocations });
// ── Recurring Transactions ────────────────────────────────────────────────────
export const getRecurring     = () => sharedGet('recurring', '/recurring');
export const createRecurring  = (data: any) => api.post('/recurring', data);
export const updateRecurring  = (id: number, data: any) => api.patch(`/recurring/${id}`, data);
export const deleteRecurring  = (id: number) => api.delete(`/recurring/${id}`);
export const processDueRecurring = () => api.post('/recurring/process-due');
export const getRecurringOverview = () => sharedGet('recurring-overview', '/recurring/overview');
export const confirmRecurringSuggestion = (identity: string, overrides: { group_key?: string; name?: string } = {}) =>
  api.post('/recurring/suggestions/confirm', { identity, ...overrides });
export const dismissRecurringSuggestion = (identity: string) =>
  api.post('/recurring/suggestions/dismiss', { identity });
export const logVariableRecurring = (id: number, amount: number, transaction_date?: string) =>
  api.post(`/recurring/${id}/log`, { amount, transaction_date });

// ── Loans ─────────────────────────────────────────────────────────────────────
export const getLoans    = () => sharedGet('loans', '/loans');
export const createLoan  = (data: any) => api.post('/loans', data);
export const updateLoan  = (id: number, data: any) => api.patch(`/loans/${id}`, data);
export const deleteLoan  = (id: number) => api.delete(`/loans/${id}`);

// ── History ───────────────────────────────────────────────────────────────────
export const getNetWorthHistory = (months = 12) => sharedGet(`net-worth:${months}`, `/history/net-worth?months=${months}`);
export const getAccountHistory  = (id: number, months = 6) => api.get(`/history/account/${id}?months=${months}`);
export const getAccountHistories = (months = 6) => sharedGet(months === 6 ? 'account-histories' : `account-histories:${months}`, `/history/accounts?months=${months}`);

// ── AI Assistant ──────────────────────────────────────────────────────────────
export type AssistantRole = 'user' | 'assistant';
export interface AssistantMessage { role: AssistantRole; content: string; created_at?: string; }
export interface AssistantConversation { id: number; title: string; updated_at: string; }
export interface AssistantPendingAction {
  tool: string;
  input: Record<string, unknown>;
  summary: string;
  /** The preview: which rows, and from what to what. */
  details?: string[];
  warning?: string | null;
  action_token: string;
}
export interface AssistantMetric { label: string; value: number; format: 'currency' | 'number'; }
export interface AssistantVisualRow {
  id?: number;
  label: string;
  detail?: string;
  date?: string | null;
  value: number;
  share?: number;
  target?: number;
  currency?: string;
  income?: number;
  spending?: number;
}
export interface AssistantVisualBlock {
  type: 'metric_grid' | 'category_breakdown' | 'transaction_list' | 'progress_list' | 'account_list' | 'cashflow_trend';
  title: string;
  scope: string;
  source: string;
  total?: number;
  metrics?: AssistantMetric[];
  rows?: AssistantVisualRow[];
}
export interface AssistantSource { url: string; title: string; page_age?: string | null; }
/** Reasoning depth chosen for a turn: quick (Haiku), standard, or deep. */
export type AssistantTier = 'quick' | 'standard' | 'deep';
export interface AssistantUsage {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  web_searches: number;
  /** Share of input served from cache. If this collapses, the prefix is being invalidated. */
  cache_hit_rate_pct: number;
  estimated_cost_usd: number;
}
export interface AssistantChatResponse {
  conversation_id: number;
  title: string;
  reply: string;
  pending_actions: AssistantPendingAction[];
  visual_blocks: AssistantVisualBlock[];
  /** Web pages the assistant consulted for live data (prices, rates, news). */
  sources?: AssistantSource[];
  tier?: AssistantTier;
  usage?: AssistantUsage;
}

/** The server runs in UTC, so it needs the browser's zone to date things correctly. */
const browserTimezone = (): string | undefined => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
};

export const assistantListConversations = () => api.get<AssistantConversation[]>('/assistant/conversations');
export const assistantGetConversation   = (id: number) => api.get<{ id: number; title: string; messages: AssistantMessage[] }>(`/assistant/conversations/${id}`);
export const assistantDeleteConversation = (id: number) => api.delete(`/assistant/conversations/${id}`);
export interface AssistantSuggestion { label: string; prompt: string; }
export const assistantGetSuggestions = () => {
  const tz = browserTimezone();
  return api.get<{ as_of: string; suggestions: AssistantSuggestion[] }>(
    '/assistant/suggestions',
    { params: tz ? { tz } : undefined },
  );
};

/** One question as it was first sent. Sent again unchanged, the server answers it once. */
export interface AssistantQuestion {
  key: string;
  body: { message: string; conversation_id: number | null; timezone?: string };
}
export const newAssistantQuestion = (message: string, conversation_id: number | null): AssistantQuestion => ({
  key: newIdempotencyKey(),
  body: { message, conversation_id, timezone: browserTimezone() },
});
export const assistantChat = (question: AssistantQuestion, signal?: AbortSignal) =>
  api.post<AssistantChatResponse>('/assistant/chat', question.body, { signal, headers: { 'Idempotency-Key': question.key } });

/** The key of each card's confirmation, so a second tap repeats the first one's answer. */
const confirmationKeys = new WeakMap<AssistantPendingAction, string>();
export const assistantExecute = (action: AssistantPendingAction, conversation_id?: number | null) => {
  const key = confirmationKeys.get(action) ?? newIdempotencyKey();
  confirmationKeys.set(action, key);
  return api.post<{ success: boolean; message: string }>('/assistant/execute', {
    tool: action.tool,
    input: action.input,
    action_token: action.action_token,
    conversation_id: conversation_id ?? null,
  }, { headers: { 'Idempotency-Key': key } });
};
export interface AssistantMemory { id: number; content: string; created_at: string; }
export const assistantListMemories  = () => api.get<AssistantMemory[]>('/assistant/memories');
export const assistantDeleteMemory  = (id: number) => api.delete(`/assistant/memories/${id}`);

// ── Plaid helpers ─────────────────────────────────────────────────────────────
export const cleanDescription = (desc: string | null | undefined): string => {
  if (!desc) return 'No description';
  return desc.replace(/^\[plaid:[^\]]+\]\s*/, '');
};

// ── Preferences ───────────────────────────────────────────────────────────────
// Per-user settings for behaviour the user may change. `*_effective` in the
// response is read-only: it folds in the deployment-level kill-switch, so the
// UI can explain a switch that is on but currently doing nothing.
export const getPreferences    = () => api.get('/preferences');
export const updatePreferences = (changes: Record<string, boolean | string | number>) =>
  api.patch('/preferences', changes);

// ── Plaid ─────────────────────────────────────────────────────────────────────
export const plaidCreateLinkToken  = () => api.post('/plaid/link-token');
// Link token in *update mode*, repairing the Item Fintrack already holds.
// `itemId` is Fintrack's own PlaidItem.id. Completing this flow reuses the
// existing Item and access token, so it must NOT be followed by an exchange —
// see `usePlaidConnections.onRepaired`.
export const plaidCreateUpdateLinkToken = (itemId: number) =>
  api.post(`/plaid/link-token/update/${itemId}`);
export const plaidExchangeToken    = (public_token: string, institution_name?: string) =>
  api.post('/plaid/exchange-token', { public_token, institution_name });
export const plaidGetItems         = () => api.get('/plaid/items');
export const plaidDeleteItem       = (id: number) => api.delete(`/plaid/items/${id}`);
// Last-resort escape hatch: forget the connection locally **without** asking
// Plaid to remove it, for an Item whose remote removal cannot be made to
// succeed. It makes no Plaid call, so it cannot and does not confirm the Item
// was removed there — the response says so and the UI must repeat it. Never
// use this as a fallback for an ordinary failed disconnect without asking.
export const plaidRemoveItemLocally = (id: number) =>
  api.post(`/plaid/items/${id}/remove-local`);
// Link's update mode finished for this bank. The caller then runs a sync.
export const plaidItemReconnected  = (id: number) => api.post(`/plaid/items/${id}/reconnected`);
export const plaidSyncAll          = () => api.post('/plaid/sync');
export const plaidReset            = () => api.post('/plaid/reset');
// "Rebuild bank history". Clears every cursor so the next sync re-reads all
// available history; existing rows are matched on `plaid_tx_id` and skipped
// rather than duplicated or overwritten, so filings survive. Non-destructive
// but slow — it returns before the work runs, so completion is established by
// polling `/plaid/sync-status`, exactly as a manual sync is.
export const plaidRebuildHistory   = () => api.post('/plaid/replay');
// Read-only diagnostics. Makes one live Plaid `/item/get` per connected Item,
// serially, so it is fetched only when the Connections section is opened.
export const plaidSyncHealth       = () => api.get('/plaid/sync-health');
// Local columns only — no Plaid call — so it is safe to poll briefly while a
// manual sync runs. `plaidSyncHealth` is not, and must never be used for that.
export const plaidSyncStatus       = () => api.get('/plaid/sync-status');

export default api;

// ── Budgets ───────────────────────────────────────────────────────────────────
export const getBudgets = () => api.get('/budgets');
export const createBudget = (data: { category_id: number; amount: number | string; rollover?: boolean; starts_month?: string }) =>
  api.post('/budgets', data);
export const updateBudget = (id: number, data: { amount?: number | string; rollover?: boolean; is_active?: boolean }) =>
  api.put(`/budgets/${id}`, data);
export const deleteBudget = (id: number) => api.delete(`/budgets/${id}`);
/** Spent / available per budget for one month (`YYYY-MM`), default the current one. */
export const getBudgetProgress = (month?: string) =>
  (month ? api.get('/budgets/progress', { params: { month } }) : sharedGet('budget-progress', '/budgets/progress'));

// ── Tags and refunds ──────────────────────────────────────────────────────────
export const getTags = () => api.get<TagCount[]>('/transactions/tags');
/** Give the transaction exactly these tags; answers with the transaction. */
export const setTransactionTags = (id: number, tags: string[]) => api.put<Transaction>(`/transactions/${id}/tags`, { tags });
export const getRefunds = () => sharedGet<ExpectedRefund[]>('refunds', '/refunds');
export const expectRefund = (transactionId: number, data: { amount: string; expected_by: string | null }) =>
  api.put<ExpectedRefund>(`/refunds/for/${transactionId}`, data);
/** The refund came: with the transaction that paid it, or null when none did. */
export const refundReceived = (id: number, transactionId: number | null) =>
  api.post(`/refunds/${id}/received`, { transaction_id: transactionId });
export const stopExpectingRefund = (id: number) => api.delete(`/refunds/${id}`);

// ── Categorization rules ──────────────────────────────────────────────────────
export const getRules = () => api.get('/rules');
export const createRule = (data: RuleDraft) => api.post('/rules', data);
export const updateRule = (id: number, data: Partial<RuleDraft>) => api.put(`/rules/${id}`, data);
export const deleteRule = (id: number) => api.delete(`/rules/${id}`);
/** What an unsaved rule would match today. Reads only. */
export const previewRule = (data: RuleDraft) => api.post('/rules/preview', data);
/** File past matches under the rule's category; never touches hand-set categories. */
export const applyRule = (id: number) => api.post(`/rules/${id}/apply`);

// ── CSV import ────────────────────────────────────────────────────────────────
export const previewImport = (data: ImportRequest) => api.post('/transactions/import/preview', data);
export const importTransactions = (data: ImportRequest) => api.post('/transactions/import', data);
export const undoImport = (batchId: string) => api.delete(`/transactions/import/${batchId}`);

// ── Collections ───────────────────────────────────────────────────────────────
export const getCollections = () => sharedGet<Collection[]>('collections', '/collections');
export const getCollection = (id: number) => api.get<Collection>(`/collections/${id}`);
export const createCollection = (data: CollectionDraft) => api.post<Collection>('/collections', data);
export const updateCollection = (id: number, data: Partial<CollectionDraft>) => api.put<Collection>(`/collections/${id}`, data);
export const deleteCollection = (id: number) => api.delete(`/collections/${id}`);
export const addToCollection = (id: number, transactionIds: number[]) =>
  api.post<CollectionAddResult>(`/collections/${id}/transactions`, { transaction_ids: transactionIds });
export const removeFromCollection = (id: number, transactionIds: number[]) =>
  api.post<{ removed: number; collection: Collection }>(`/collections/${id}/transactions/remove`, { transaction_ids: transactionIds });
/** Transactions in the collection's dates that are not in it yet. `all` brings back dismissed ones too. */
export const getCollectionSuggestions = (id: number, all = false) =>
  api.get<CollectionSuggestion[]>(`/collections/${id}/suggestions`, { params: all ? { all: true } : undefined });
/** Add the picked suggestions; the rest count as seen. */
export const reviewCollectionSuggestions = (id: number, addIds: number[]) =>
  api.post<CollectionAddResult>(`/collections/${id}/suggestions/review`, { add_ids: addIds });
/** Put one transaction in exactly these collections. */
export const setTransactionCollections = (transactionId: number, collectionIds: number[]) =>
  api.put<Transaction>(`/transactions/${transactionId}/collections`, { collection_ids: collectionIds });
/** Every transaction in one collection (a collection is small, one page is plenty). */
export const getCollectionTransactions = (id: number) =>
  api.get<Transaction[]>('/transactions', { params: { collection_id: id, limit: 1000 } });

// ── Split transactions ────────────────────────────────────────────────────────
export const setTransactionSplits = (
  transactionId: number,
  splits: { category_id: number; amount: string; note?: string | null }[],
) => api.put(`/transactions/${transactionId}/splits`, { splits });
export const clearTransactionSplits = (transactionId: number) => api.delete(`/transactions/${transactionId}/splits`);
