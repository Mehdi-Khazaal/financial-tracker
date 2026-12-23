import { renderHook } from '@testing-library/react';
import type { Account, Category, Transaction } from '../../types';
import { useAnalyticsModel } from '../analytics/useAnalyticsModel';
import { useOverviewModel } from './useOverviewModel';

/**
 * Like for like with a usual month. A usual month leaves out big one-offs and
 * what goals paid for, so this month's side must as well: a $1,060 trip paid
 * from its goal once read as "spending is 325% above usual".
 */

const accounts: Account[] = [
  { id: 1, user_id: 1, name: 'Checking', type: 'checking', balance: 4000, credit_limit: null, currency: 'USD', created_at: '', updated_at: '' },
];
const category = (id: number, name: string, type: 'expense' | 'income' = 'expense'): Category =>
  ({ id, user_id: 1, name, type, color: '#000', is_system: false, created_at: '' });
const categories = [category(1, 'Groceries'), category(2, 'Travel'), category(3, 'Salary', 'income')];

let id = 0;
const tx = (amount: number, date: string, category_id: number, over: Partial<Transaction> = {}): Transaction => ({
  id: ++id, user_id: 1, account_id: 1, category_id, amount, description: category_id === 1 ? 'Market' : `Row ${id}`, transaction_date: date, created_at: '', ...over,
});
/** $100 of food every ten days and $50 of travel, for five months. */
const everydayMonths = ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11'].flatMap(m => [
  tx(-100, `${m}-02`, 1), tx(-100, `${m}-12`, 1), tx(-100, `${m}-22`, 1), tx(-50, `${m}-15`, 2),
]);
const december = [tx(-100, '2026-12-02', 1), tx(-100, '2026-12-12', 1), tx(-100, '2026-12-22', 1)];
const paidBy = (amount: number) => ({ paid_from: [{ spend_id: 1, goal_id: 1, goal_name: 'Trip', amount: String(amount), refunded: '0.00', needs_review: false }] });
const trip = () => tx(-1060, '2026-12-10', 2, { description: 'Hotel', ...paidBy(1060) });

const overview = (transactions: Transaction[], today = new Date(2026, 11, 22)) => renderHook(() => useOverviewModel({
  accounts, transactions, categories, goals: [], recurring: [], snapshots: [], assets: [], failedSources: [],
}, today)).result.current;
const analytics = (transactions: Transaction[], today: Date, customMonth = '2026-12') => renderHook(() => useAnalyticsModel({
  accounts, transactions, categories, goals: [], recurring: [], snapshots: [], assets: [],
}, { periodId: 'custom', customMonth, netWorthWindow: 12 }, today)).result.current;

const usual = overview([...everydayMonths, ...december]);

describe('on the Dashboard', () => {
  it('a trip its goal paid for does not make the month run high', () => {
    const model = overview([...everydayMonths, ...december, trip()]);

    expect(model.pace!.delta).toBeCloseTo(usual.pace!.delta, 6);
    expect(Math.abs(model.pace!.delta)).toBeLessThan(0.25);
    expect(model.pace!.leftOut).toEqual({ total: 1060, goals: 1060 });
    expect(model.forecast.categoryRisks.map(c => c.name)).not.toContain('Travel');
    // Totals and the projection for the month stay complete.
    expect(model.metrics.expenses).toBe(1360);
    expect(model.forecast.expenses!.projected).toBeCloseTo(usual.forecast.expenses!.projected + 1060, 6);
  });

  it('counts the part a goal did not pay', () => {
    const half = tx(-800, '2026-12-10', 2, paidBy(300));
    const model = overview([...everydayMonths, ...december, half]);

    expect(model.pace!.leftOut).toEqual({ total: 300, goals: 300 });
    expect(model.pace!.projected).toBeGreaterThan(usual.pace!.projected + 499);
    expect(model.brief.find(b => b.id === 'spending-pace')!.detail).toContain('not counting $300 paid from goals');
    expect(model.forecast.categoryRisks[0]).toMatchObject({ name: 'Travel', outside: 300 });
  });

  it('treats a big one-off the same way', () => {
    const model = overview([...everydayMonths, ...december, tx(-3000, '2026-12-10', 2, { description: 'Transmission' })]);

    expect(model.pace!.delta).toBeCloseTo(usual.pace!.delta, 6);
    expect(model.pace!.leftOut).toEqual({ total: 3000, goals: 0 });
  });

  it('a past trip does not raise what is usual', () => {
    const past = ['2026-09', '2026-10', '2026-11'].map(m => tx(-600, `${m}-05`, 2, paidBy(600)));
    expect(overview([...everydayMonths, ...past, ...december]).pace!.typical).toBe(usual.pace!.typical);
  });

  it('compares with last month in full, and says when goals explain it', () => {
    const { comparison } = overview([...everydayMonths, ...december, trip()]);

    expect(comparison.value).toBe(1010);
    expect(comparison.note).toBe('$1,060 of December was paid from goals');
    expect(usual.comparison.note).toBeFalsy();
  });
});

describe('in Analytics', () => {
  const after = new Date(2027, 0, 10);
  const travel = (model: ReturnType<typeof analytics>) => model.categories.find(c => c.name === 'Travel')!;

  it('a finished month is judged on its everyday spending', () => {
    const model = analytics([...everydayMonths, ...december, trip()], after);

    expect(travel(model)).toMatchObject({ current: 1060, outside: 1060, fromGoals: 1060, average: 50, deltaVsAverage: -50, drivenByOneTransaction: false });
    expect(model.typical!.expenses).toBe(350);
    expect(model.metrics.expenses - model.leftOut.total).toBe(300);
    expect(model.insights.map(i => i.id)).not.toContain('savings-below');
    expect(model.insights.some(i => /above (average|your usual|your average)/.test(i.title))).toBe(false);
  });

  it('shares a split purchase between its categories', () => {
    const split = tx(-1000, '2026-12-10', 2, {
      ...paidBy(500), splits: [{ id: 1, category_id: 1, amount: '-400.00', note: null }, { id: 2, category_id: 2, amount: '-600.00', note: null }],
    });
    const model = analytics([...everydayMonths, ...december, split], after);
    // $1,000 at once is a one-off as a whole, half of it from the goal.
    expect(travel(model).outside).toBeCloseTo(600, 6);
    expect(travel(model).fromGoals).toBeCloseTo(300, 6);
    expect(model.leftOut).toEqual({ total: 1000, goals: 500 });
  });

  it('puts a refund of the trip outside too', () => {
    const back = tx(200, '2026-12-20', 2, { refund_of: [{ refund_id: 1, spend_id: 1, goal_id: 1, goal_name: 'Trip', amount: '200.00' }] });
    const model = analytics([...everydayMonths, ...december, trip(), back], after);

    expect(travel(model)).toMatchObject({ current: 860, outside: 860 });
    expect(model.leftOut).toEqual({ total: 860, goals: 860 });
  });
});
