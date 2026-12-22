import type { Category, Transaction } from '../../../types';
import { categorySuggester } from './suggest';

const category = (id: number, name: string, type: Category['type']): Category => ({ id, user_id: 1, name, type, color: '#111', is_system: false, created_at: '' });
const categories = [category(1, 'Groceries', 'expense'), category(2, 'Household', 'expense'), category(3, 'Salary', 'income'), category(4, 'Transfer', 'transfer')];
let id = 0;
const tx = (description: string, amount: number, category_id: number | null): Transaction => ({
  id: ++id, user_id: 1, account_id: 1, category_id, amount, description, transaction_date: '2026-08-01', created_at: '',
});
const history = [
  ...Array.from({ length: 5 }, () => tx('Corner Shop', -5, 1)),
  tx('Costco', -80, 2), tx('Costco', -60, 2), tx('Costco', -20, 1),
  tx('Costco', 900, 3),
];
const names = (t: Transaction) => categorySuggester(history, categories)(t).map(c => c.name);

it('offers what this merchant was filed under before, most used first', () => {
  const picks = categorySuggester(history, categories)(tx('COSTCO', -33, null));
  expect(picks[0]).toMatchObject({ name: 'Household', fromMerchant: true, count: 2 });
  expect(picks[1]).toMatchObject({ name: 'Groceries', fromMerchant: true, count: 1 });
});

it('falls back to the most used categories for a new merchant', () => {
  expect(names(tx('New Place', -5, null))).toEqual(['Groceries', 'Household']);
});

it('never offers an income category for spending, or the reverse', () => {
  expect(names(tx('Costco', -33, null))).not.toContain('Salary');
  expect(names(tx('Costco', 50, null))).toEqual(['Salary']);
});
