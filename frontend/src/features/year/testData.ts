/** Fixtures shared by the year and tax folder tests. */
import type { Account, Category, InvestmentKind, InvestmentMovement, InvestmentSummary, Transaction } from '../../types';
import type { YearSources } from './calculations/yearReport';

export const account = (id: number, name: string, type: Account['type'] = 'checking', balance = 0): Account =>
  ({ id, user_id: 1, name, type, balance, credit_limit: null, currency: 'USD', created_at: '', updated_at: '' });

export const category = (id: number, name: string, type: Category['type']): Category =>
  ({ id, user_id: 1, name, type, color: '#123', is_system: false, created_at: '' });

let nextId = 1;
export const tx = (date: string, amount: number, category_id: number | null, description: string, over: Partial<Transaction> = {}): Transaction =>
  ({ id: nextId++, user_id: 1, account_id: 1, category_id, amount, description, transaction_date: date, created_at: '', ...over });

export const move = (transfer_id: number, date: string, amount: number, year: number | null, other_account_id = 1): InvestmentMovement =>
  ({ transfer_id, date, amount, year, other_account_id, other_account_name: 'Everyday', years: [], from_bank_row: false, note: null });

export const investment = (account_id: number, kind: InvestmentKind, movements: InvestmentMovement[], over: Partial<InvestmentSummary> = {}): InvestmentSummary =>
  ({
    account_id, name: kind === 'roth_ira' ? 'Roth IRA' : `Account ${account_id}`, kind, kind_label: '', put_in: 0, before_tracking: 0,
    positions: [], invested: 0, cash: 0, idle_cash_since: null, limit_years: [], movements, trades: [], deposits_to_add: [], ...over,
  });

export const sources = (over: Partial<YearSources> = {}): YearSources => ({
  transactions: [], accounts: [account(1, 'Everyday')], collections: [], investments: [], snapshots: [], assets: [], valuations: {},
  categories: [
    category(10, 'Groceries', 'expense'), category(11, 'Salary', 'income'), category(12, 'Education', 'expense'),
    category(13, 'Interest', 'income'), category(14, 'Investments', 'investment'), category(15, 'Household', 'expense'),
    category(16, 'Other income', 'income'), category(17, 'Transfer', 'transfer'),
  ],
  ...over,
});
