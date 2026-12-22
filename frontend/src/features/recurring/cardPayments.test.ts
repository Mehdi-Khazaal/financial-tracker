import type { Account, Category, Transaction, Transfer } from '../../types';
import { buildClassificationContext } from '../analytics/calculations/transactions';
import type { Schedule } from './calendar';
import { cardPaymentOutlook, usualPaymentDay } from './cardPayments';

const account = (id: number, type: string, name: string, balance: number): Account => ({
  id, user_id: 1, name, type, balance, credit_limit: null, currency: 'USD', created_at: '', updated_at: '',
} as Account);
const accounts = [account(1, 'checking', 'Everyday', 2000), account(2, 'credit_card', 'Sapphire', -900)];
const categories: Category[] = [
  { id: 5, user_id: 1, name: 'Transfer', type: 'transfer', color: '#999', is_system: true, created_at: '' },
];
const ctx = buildClassificationContext(accounts, categories);

let nextId = 1;
const tx = (account_id: number, transaction_date: string, amount: number, description: string, category_id: number | null = null): Transaction => ({
  id: nextId++, user_id: 1, account_id, category_id, amount, description, transaction_date, created_at: '',
  merchant_key: description.toLowerCase(),
} as Transaction);
const payment = (date: string, amount: number): Transaction[] => [
  tx(1, date, -amount, 'Chase autopay'), tx(2, date, amount, 'Payment thank you'),
];

const run = (over: Partial<Parameters<typeof cardPaymentOutlook>[0]> = {}) => cardPaymentOutlook({
  accounts, transactions: [], transfers: [], ctx, schedules: [], today: '2026-12-22', until: '2027-01-31', ...over,
});
const steady = [...payment('2026-10-04', 420), ...payment('2026-11-04', 500), ...payment('2026-12-04', 460)];

describe('cardPaymentOutlook', () => {
  it('expects the usual amount on the usual day', () => {
    const { flows, coveredCardIds, paymentRowIds, notEstimated } = run({ transactions: steady });
    expect(flows).toEqual([expect.objectContaining({
      name: 'Sapphire payment', amount: -460, date: '2027-01-04', kind: 'card-payment', accountName: 'Everyday', low: 420, high: 500,
    })]);
    expect([...coveredCardIds]).toEqual([2]);
    expect(paymentRowIds.size).toBe(3);
    expect(notEstimated).toEqual([]);
  });

  it('never pays more than is owed on the coming statement', () => {
    const light = [accounts[0], account(2, 'credit_card', 'Sapphire', -150)];
    expect(run({ transactions: steady, accounts: light }).flows[0]).toMatchObject({ amount: -150, high: 150 });
  });

  it('says nothing on thin, irregular or old evidence, and names the card', () => {
    const none = (transactions: Transaction[], today = '2026-12-22') => {
      const out = run({ transactions, today });
      expect(out.flows).toEqual([]);
      expect(out.coveredCardIds.size).toBe(0);
      expect(out.notEstimated).toEqual(['Sapphire']);
    };
    none(steady.slice(0, 4));
    none([...payment('2026-10-04', 420), ...payment('2026-10-25', 500), ...payment('2026-12-04', 460)]);
    none(steady, '2027-01-25');
  });

  it('ignores money on the card that did not come from checking', () => {
    const refunds = ['2026-10-04', '2026-11-04', '2026-12-04'].map(d => tx(2, d, 40, 'Store refund'));
    expect(run({ transactions: refunds }).flows).toEqual([]);
  });

  it('leaves a card to the bill already set up for it', () => {
    const bill: Schedule = {
      id: 9, name: 'Chase Autopay', amount: -450, nextDate: '2027-01-04', period: 'monthly', accountId: 1, accountName: 'Everyday', isVariable: true,
    };
    const out = run({ transactions: steady, schedules: [bill] });
    expect(out.flows).toEqual([]);
    expect([...out.coveredCardIds]).toEqual([2]);
  });

  it('counts a transfer recorded by hand, and only once when the bank has it too', () => {
    const transfers = ['2026-10-04', '2026-11-04', '2026-12-04'].map((d, i) => ({
      id: i, from_account_id: 1, to_account_id: 2, amount: 460, transfer_date: d,
    } as unknown as Transfer));
    expect(run({ transfers }).flows.map(f => f.amount)).toEqual([-460]);
    const imported = transfers.flatMap(t => payment(t.transfer_date, 460));
    expect(run({ transfers, transactions: imported }).flows.map(f => f.amount)).toEqual([-460]);
  });

  it('keeps a month-end payment day through February', () => {
    const monthEnd = [...payment('2026-10-31', 400), ...payment('2026-11-30', 400), ...payment('2026-12-31', 400)];
    expect(run({ transactions: monthEnd, today: '2027-01-05', until: '2027-04-01' }).flows.map(f => f.date))
      .toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
  });
});

it('finds the usual day only when payments keep to it', () => {
  expect(usualPaymentDay(['2026-10-31', '2026-12-01', '2026-12-31'])).toBe(31);
  expect(usualPaymentDay(['2026-10-04', '2026-11-04'])).toBeNull();
  expect(usualPaymentDay(['2026-10-01', '2026-11-12', '2026-12-04'])).toBeNull();
});
