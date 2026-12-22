import { vi, type Mock } from 'vitest';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { RecurringBill, RecurringOverview } from '../../../types';
import BillsCalendar from './BillsCalendar';

vi.mock('../../../utils/api', () => ({
  getAccounts: vi.fn(),
  getCategories: vi.fn(),
  fetchAllTransactions: vi.fn(),
  getPreferences: vi.fn(),
  getSavingsGoals: vi.fn(),
  getTransfers: vi.fn(),
}));

import {
  fetchAllTransactions, getAccounts, getCategories, getPreferences, getSavingsGoals, getTransfers,
} from '../../../utils/api';

const bill = (over: Partial<RecurringBill>): RecurringBill => ({
  id: 1, user_id: 1, account_id: 1, category_id: null, amount: '-1850.00', description: 'Landlord',
  period: 'monthly', next_date: '2026-12-01', is_active: true, is_variable: false, created_at: '',
  account_name: 'Everyday', category_name: 'Rent', ...over,
} as unknown as RecurringBill);

const overview = {
  today: '2026-11-05',
  groups: [{ key: 'housing', label: 'Housing', monthly_total: '1850', paid_this_month: '0', remaining_this_month: '1850', bills: [bill({})] }],
  income: [bill({ id: 2, amount: '5200.00', description: 'Payroll', next_date: '2026-12-02' })],
} as unknown as RecurringOverview;

const groceries = (date: string) => ({
  id: Math.random(), user_id: 1, account_id: 1, category_id: 10, amount: -304.4, description: 'Market', transaction_date: date, created_at: '',
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 5, 12) });
  (getSavingsGoals as Mock).mockResolvedValue({ data: [] });
  (getTransfers as Mock).mockResolvedValue({ data: [] });
  (getAccounts as Mock).mockResolvedValue({ data: [
    { id: 1, user_id: 1, name: 'Everyday', type: 'checking', balance: 2000, credit_limit: null, currency: 'USD', created_at: '', updated_at: '' },
    { id: 2, user_id: 1, name: 'Card', type: 'credit_card', balance: -400, credit_limit: 3000, currency: 'USD', created_at: '', updated_at: '' },
  ] });
  (getCategories as Mock).mockResolvedValue({ data: [{ id: 10, user_id: 1, name: 'Groceries', type: 'expense', color: '#e11', is_system: false, created_at: '' }] });
  (fetchAllTransactions as Mock).mockResolvedValue({ transactions: [], truncated: false, loaded: 0 });
  (getPreferences as Mock).mockResolvedValue({ data: { low_balance_threshold: '500.00' } });
});

afterEach(() => { vi.useRealTimers(); });

describe('BillsCalendar', () => {
  it('walks checking and cash through each bill and payday', async () => {
    render(<BillsCalendar overview={overview} />);
    await screen.findByRole('heading', { name: 'Cash calendar' });

    // Only checking counts as spendable; the card balance is not cash.
    expect(screen.getByText('Available to spend').nextSibling).toHaveTextContent('$2,000');
    expect(screen.getByText('Lowest point').nextSibling).toHaveTextContent('$150');
    expect(screen.getByText(/Expected to dip below your \$500 line on Tuesday, December 1, to \$150\./)).toBeInTheDocument();
    expect(screen.getByText('Next pay').nextSibling).toHaveTextContent('+$5,200');
  });

  it('can count typical day-to-day spending, and leave it out', async () => {
    (fetchAllTransactions as Mock).mockResolvedValue({
      transactions: [groceries('2026-08-10'), groceries('2026-09-10'), groceries('2026-10-10')],
      truncated: false,
      loaded: 3,
    });
    render(<BillsCalendar overview={overview} />);
    const toggle = await screen.findByRole('checkbox', { name: /about \$10 a day/ });

    // 26 days at $10 before rent on Dec 1.
    expect(screen.getByText('Lowest point').nextSibling).toHaveTextContent('−$110');
    fireEvent.click(toggle);
    expect(screen.getByText('Lowest point').nextSibling).toHaveTextContent('$150');
  });

  it('keeps goal money apart, and says so', async () => {
    (getSavingsGoals as Mock).mockResolvedValue({ data: [
      { id: 1, user_id: 1, name: 'Trip', target_amount: 3000, current_amount: 600, deadline: null, allocations: [{ account_id: 1, amount: 600 }], created_at: '' },
    ] });
    render(<BillsCalendar overview={overview} />);
    expect(await screen.findByText(/The \$600 set aside for goals in checking and cash is kept apart\./)).toBeInTheDocument();
    expect(screen.getByText('Available to spend').nextSibling).toHaveTextContent('$1,400');
  });

  it('does not claim goal money is out when goals could not be loaded', async () => {
    (getSavingsGoals as Mock).mockRejectedValue(new Error('offline'));
    render(<BillsCalendar overview={overview} />);
    expect(await screen.findByText(/goals could not be loaded/)).toBeInTheDocument();
    expect(screen.getByText('In checking and cash')).toBeInTheDocument();
  });

  it('estimates pay and card payments that are not set up, and marks them', async () => {
    let id = 100;
    const row = (account_id: number, date: string, amount: number, description: string, category_id: number | null) => ({
      id: id++, user_id: 1, account_id, category_id, amount, description, merchant_key: description.toLowerCase(), transaction_date: date, created_at: '',
    });
    (getCategories as Mock).mockResolvedValue({ data: [
      { id: 10, user_id: 1, name: 'Groceries', type: 'expense', color: '#e11', is_system: false, created_at: '' },
      { id: 11, user_id: 1, name: 'Salary', type: 'income', color: '#1e1', is_system: false, created_at: '' },
    ] });
    (fetchAllTransactions as Mock).mockResolvedValue({
      transactions: [
        ...['2026-09-11', '2026-09-25', '2026-10-09', '2026-10-23'].map((d, i) => row(1, d, 900 + i * 20, 'Acme', 11)),
        ...['2026-08-18', '2026-09-18', '2026-10-18'].flatMap(d => [
          row(1, d, -300, 'Card autopay', null), row(2, d, 300, 'Payment received', null), row(2, d, -304.4, 'Market', 10),
        ]),
      ],
      truncated: false,
      loaded: 13,
    });
    render(<BillsCalendar overview={{ ...overview, income: [] } as RecurringOverview} />);
    await screen.findByRole('heading', { name: 'Cash calendar' });

    expect(screen.getByText('Next pay').nextSibling).toHaveTextContent('≈+$930');
    expect(screen.getByText(/Nov 6 · Acme, estimated from past pay/)).toBeInTheDocument();
    expect(screen.getAllByText('Card payment').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/estimate, \$900 to \$960 lately/).length).toBeGreaterThan(0);
    // The groceries are on the card: its payment covers them.
    expect(screen.queryByRole('checkbox', { name: /a day/ })).not.toBeInTheDocument();
  });

  it('explains itself when balances could not be loaded', async () => {
    (getAccounts as Mock).mockRejectedValue(new Error('offline'));
    render(<BillsCalendar overview={overview} />);
    expect(await screen.findByText(/needs your account balances/)).toBeInTheDocument();
  });
});
