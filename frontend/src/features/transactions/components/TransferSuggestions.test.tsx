import { vi, type Mock } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import TransferSuggestions, { describeMove } from './TransferSuggestions';
import { addInvestmentDeposit, getTransferSuggestions, markTransfers } from '../../../utils/api';
import type { Account, TransferSuggestion } from '../../../types';

vi.mock('../../../utils/api', () => ({
  __esModule: true,
  getTransferSuggestions: vi.fn(),
  markTransfers: vi.fn(),
  addInvestmentDeposit: vi.fn(),
  cleanDescription: (s: string) => s,
}));

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), confirm: vi.fn() }));
vi.mock('../../../context/ToastContext', () => ({ useToast: () => toast }));

const accounts = [
  { id: 47, user_id: 1, name: 'Spend', type: 'checking', balance: 693.28, credit_limit: null, currency: 'USD', created_at: '', updated_at: '' },
  { id: 49, user_id: 1, name: 'VentureOne', type: 'credit_card', balance: -384.92, credit_limit: 2750, currency: 'USD', created_at: '', updated_at: '' },
] as Account[];

const pair: TransferSuggestion = {
  transaction_ids: [1, 2], reason: 'pair', amount: '384.92', date: '2026-11-03',
  detail: 'The same amount left Spend and arrived in VentureOne 1 day later.',
  from_account_id: 47, to_account_id: 49, descriptions: ['CAPITAL ONE ONLINE PMT', 'PAYMENT THANK YOU'],
};
const single: TransferSuggestion = {
  transaction_ids: [3], reason: 'card-payment', amount: '120.00', date: '2026-10-28',
  detail: 'A payment into VentureOne.', from_account_id: null, to_account_id: 49, descriptions: ['AUTOPAY'],
};

beforeEach(() => {
  (getTransferSuggestions as Mock).mockResolvedValue({ data: [pair, single] });
  (markTransfers as Mock).mockResolvedValue({ data: { updated: 2, category_id: 9 } });
});

describe('TransferSuggestions', () => {
  it('lists each suggested move with where the money went', async () => {
    render(<TransferSuggestions accounts={accounts} onChanged={vi.fn()} />);

    expect(await screen.findByText('Spend → VentureOne')).toBeInTheDocument();
    expect(screen.getByText('Into VentureOne')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /moves between your accounts/i })).toBeInTheDocument();
  });

  it('files one suggestion — both rows of a pair — and reloads the page', async () => {
    const onChanged = vi.fn();
    render(<TransferSuggestions accounts={accounts} onChanged={onChanged} />);

    fireEvent.click(await screen.findByRole('button', { name: /mark spend → ventureone \$384\.92 as a transfer/i }));

    await waitFor(() => expect(markTransfers).toHaveBeenCalledWith([1, 2]));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(toast.success).toHaveBeenCalledWith('Marked as a transfer');
  });

  it('files every suggestion at once', async () => {
    render(<TransferSuggestions accounts={accounts} onChanged={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Mark all 2 as transfers' }));

    await waitFor(() => expect(markTransfers).toHaveBeenCalledWith([1, 2, 3]));
  });

  it('says so when filing fails, and leaves the list in place', async () => {
    (markTransfers as Mock).mockRejectedValue(new Error('500'));
    render(<TransferSuggestions accounts={accounts} onChanged={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Mark all 2 as transfers' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(screen.getByText('Spend → VentureOne')).toBeInTheDocument();
  });

  it('renders nothing when there is nothing to suggest, or the request fails', async () => {
    (getTransferSuggestions as Mock).mockResolvedValue({ data: [] });
    const { container, unmount } = render(<TransferSuggestions accounts={accounts} onChanged={vi.fn()} />);
    await waitFor(() => expect(getTransferSuggestions).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    unmount();

    (getTransferSuggestions as Mock).mockRejectedValue(new Error('offline'));
    const second = render(<TransferSuggestions accounts={accounts} onChanged={vi.fn()} />);
    await waitFor(() => expect(getTransferSuggestions).toHaveBeenCalledTimes(2));
    expect(second.container).toBeEmptyDOMElement();
  });

  it('shows three at first and the rest on request', async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ ...single, transaction_ids: [10 + i] }));
    (getTransferSuggestions as Mock).mockResolvedValue({ data: many });
    render(<TransferSuggestions accounts={accounts} onChanged={vi.fn()} />);

    expect(await screen.findAllByRole('button', { name: /^mark into ventureone/i })).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 5' }));
    expect(screen.getAllByRole('button', { name: /^mark into ventureone/i })).toHaveLength(5);
  });
});

describe('TransferSuggestions: money sent to a Roth IRA', () => {
  const withRoth = [
    ...accounts,
    { id: 48, user_id: 1, name: 'Reserve', type: 'savings', balance: 3000, credit_limit: null, currency: 'USD', created_at: '', updated_at: '' },
    { id: 60, user_id: 1, name: 'Fidelity Roth IRA', type: 'capital', investment_kind: 'roth_ira', balance: 0, credit_limit: null, currency: 'USD', created_at: '', updated_at: '' },
  ] as Account[];
  const deposit = (date: string): TransferSuggestion => ({
    transaction_ids: [4142], reason: 'investment-deposit', amount: '1000.00', date,
    detail: 'Looks like money sent to Fidelity Roth IRA.', from_account_id: 48, to_account_id: 60, descriptions: ['Fidelity'],
  });

  it('adds the withdrawal to the Roth instead of only filing it', async () => {
    (getTransferSuggestions as Mock).mockResolvedValue({ data: [deposit('2026-11-24'), single] });
    (addInvestmentDeposit as Mock).mockResolvedValue({ data: {} });
    const onChanged = vi.fn();
    render(<TransferSuggestions accounts={withRoth} onChanged={onChanged} />);

    expect(await screen.findByText('Reserve → Fidelity Roth IRA')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add $1,000.00 to Fidelity Roth IRA' }));

    await waitFor(() => expect(addInvestmentDeposit).toHaveBeenCalledWith(60, 4142, undefined));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(toast.success).toHaveBeenCalledWith('Added to Fidelity Roth IRA');
    expect(markTransfers).not.toHaveBeenCalled();
  });

  it('asks which tax year between January and April 15', async () => {
    (getTransferSuggestions as Mock).mockResolvedValue({ data: [deposit('2027-02-03')] });
    (addInvestmentDeposit as Mock).mockResolvedValue({ data: {} });
    render(<TransferSuggestions accounts={withRoth} onChanged={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Add $1,000.00 to Fidelity Roth IRA for 2026' }));
    await waitFor(() => expect(addInvestmentDeposit).toHaveBeenCalledWith(60, 4142, 2026));
    expect(screen.getByRole('button', { name: /for 2027$/ })).toBeInTheDocument();
  });

  it('leaves Roth deposits out of "Mark all"', async () => {
    const other = { ...single, transaction_ids: [5] };
    (getTransferSuggestions as Mock).mockResolvedValue({ data: [deposit('2026-11-24'), single, other] });
    render(<TransferSuggestions accounts={withRoth} onChanged={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Mark all 2 as transfers' }));
    await waitFor(() => expect(markTransfers).toHaveBeenCalledWith([3, 5]));
  });

  it('shows the server reason when adding fails', async () => {
    (getTransferSuggestions as Mock).mockResolvedValue({ data: [deposit('2026-11-24')] });
    (addInvestmentDeposit as Mock).mockRejectedValue({ response: { data: { detail: 'This withdrawal has already been added to an account.' } } });
    render(<TransferSuggestions accounts={withRoth} onChanged={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Add $1,000.00 to Fidelity Roth IRA' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This withdrawal has already been added to an account.'));
  });
});

describe('describeMove', () => {
  it('names the account the money left when only that side is known', () => {
    expect(describeMove({ ...single, from_account_id: 47, to_account_id: null }, accounts)).toBe('Out of Spend');
  });

  it('falls back to the bank description for accounts it does not know', () => {
    expect(describeMove({ ...single, from_account_id: null, to_account_id: null }, accounts)).toBe('AUTOPAY');
  });
});
