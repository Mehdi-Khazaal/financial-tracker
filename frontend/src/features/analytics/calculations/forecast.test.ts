import type { Account, Category, RecurringTransaction, Transaction } from '../../../types';
import { resolvePeriod } from '../period';
import { calculateForecast, openDueDates } from './forecast';
import { calculatePeriodMetrics } from './metrics';
import { payerRhythms, recurringPayerPairs } from './paychecks';
import { buildClassificationContext } from './transactions';

const accounts: Account[] = [
  { id: 1, user_id: 1, name: 'Spend', type: 'checking', balance: 700, credit_limit: null, currency: 'USD', created_at: '', updated_at: '' },
];
const categories: Category[] = [
  { id: 11, user_id: 1, name: 'Salary', type: 'income', color: '#1e1', is_system: false, created_at: '' },
  { id: 14, user_id: 1, name: 'Bills', type: 'expense', color: '#e11', is_system: false, created_at: '' },
];
const ctx = buildClassificationContext(accounts, categories);

let nextId = 1;
const tx = (transaction_date: string, amount: number, description: string): Transaction => ({
  id: nextId++, user_id: 1, account_id: 1, category_id: amount > 0 ? 11 : 14, amount, description, transaction_date,
  created_at: '', merchant_key: description.toLowerCase(),
});
const rec = (over: Partial<RecurringTransaction>): RecurringTransaction => ({
  id: 1, user_id: 1, account_id: 1, category_id: 14, amount: -100, description: 'Rent', period: 'monthly',
  next_date: '2026-12-28', is_active: true, is_variable: false, created_at: '', ...over,
});

const TODAY = '2026-12-10';
const END = '2026-12-31';

describe('openDueDates', () => {
  it('counts a weekly bill every time it falls due', () => {
    expect(openDueDates(rec({ period: 'weekly', next_date: '2026-12-11' }), [], TODAY, END)).toEqual(['2026-12-11', '2026-12-18', '2026-12-25']);
  });

  it('still owes an overdue bill that has not posted, and one due today', () => {
    expect(openDueDates(rec({ next_date: '2026-12-05' }), [], TODAY, END)).toEqual(['2026-12-05']);
    expect(openDueDates(rec({ next_date: TODAY }), [], TODAY, END)).toEqual([TODAY]);
    // Just before the month started, but not weeks before.
    expect(openDueDates(rec({ next_date: '2026-11-29' }), [], TODAY, END)).toEqual(['2026-11-29', '2026-12-29']);
    expect(openDueDates(rec({ next_date: '2026-11-20' }), [], TODAY, END)).toEqual(['2026-12-20']);
  });

  it('does not count a charge that already posted', () => {
    expect(openDueDates(rec({ next_date: '2026-12-05' }), [tx('2026-12-04', -100, 'Rent')], TODAY, END)).toEqual([]);
    // The payment that already moved the bill on is not taken for the next one.
    const paid = rec({ next_date: '2026-12-08', period: 'weekly', last_paid_date: '2026-12-05' });
    expect(openDueDates(paid, [tx('2026-12-05', -100, 'Rent')], TODAY, END)).toEqual(['2026-12-08', '2026-12-15', '2026-12-22', '2026-12-29']);
  });

  it('expects late pay for three days', () => {
    const pay = rec({ amount: 900, description: 'Payroll', next_date: '2026-12-07' });
    expect(openDueDates(pay, [], TODAY, END)).toEqual(['2026-12-07']);
    expect(openDueDates(pay, [], '2026-12-11', END)).toEqual([]);
  });

  it('uses the paycheck pairing when late pay lands under another name', () => {
    const pay = rec({ amount: 1000, description: 'My salary', period: 'biweekly', next_date: '2026-12-07' });
    const history = [
      tx('2026-10-26', 1000, 'ACME PAYROLL'), tx('2026-11-09', 1000, 'ACME PAYROLL'),
      tx('2026-11-23', 1000, 'ACME PAYROLL'), tx('2026-12-08', 1000, 'ACME PAYROLL'),
    ];
    const pairedPayer = recurringPayerPairs(payerRhythms(history, ctx, TODAY), [pay]).get(pay.id);
    expect(pairedPayer).toBe('acme payroll');
    // The late December 7 pay is satisfied; the next ordinary payday remains.
    expect(openDueDates(pay, history, TODAY, END, pairedPayer)).toEqual(['2026-12-21']);
  });
});

it('puts every occurrence into the month-end outlook', () => {
  const today = new Date(2026, 11, 10);
  const history = ['2026-09', '2026-10', '2026-11'].flatMap(m => [
    tx(`${m}-05`, 3000, 'Payroll'), tx(`${m}-07`, -500, 'Market'), tx(`${m}-20`, -500, 'Market'),
  ]);
  const transactions = [...history, tx('2026-12-04', 3000, 'Payroll'), tx('2026-12-06', -300, 'Market')];
  const run = (recurring: RecurringTransaction[]) => calculateForecast({
    period: resolvePeriod('this-month', { today, customMonth: '2026-12', earliestMonth: '2026-09' }),
    transactions,
    recurring,
    categories: [],
    monthly: ['2026-09', '2026-10', '2026-11'].map(month => ({
      month, metrics: calculatePeriodMetrics(transactions.filter(t => t.transaction_date.startsWith(month)), ctx),
    })),
    ctx,
    today,
  });
  const none = run([]).expenses!.projected;
  const weekly = run([rec({ amount: -40, description: 'Cleaner', period: 'weekly', next_date: '2026-12-11' })]).expenses!.projected;
  expect(weekly - none).toBeCloseTo(120, 2);
  const overdue = run([rec({ amount: -900, next_date: '2026-12-05' })]).expenses!.projected;
  expect(overdue - none).toBeCloseTo(900, 2);
});
