import { vi, type Mock } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import type { Account, Category, SavingsGoal, Transaction } from '../../../types';
import { deleteSavingsGoal, getSavingsGoals, setGoalOrder } from '../../../utils/api';
import { archiveGoal, getRefundOptions, matchGoalRefund, payFromGoal, spendFromGoal, undoGoalSpend } from '../api';
import SavingsTab from '../SavingsTab';
import GoalSuggestion from './GoalSuggestion';
import PayFromGoalForm from './PayFromGoalForm';
import SpendFromGoalSheet from './SpendFromGoalSheet';
import TransactionGoals from './TransactionGoals';

vi.mock('../api', () => ({
  payFromGoal: vi.fn(), undoGoalSpend: vi.fn(), spendFromGoal: vi.fn(), getRefundOptions: vi.fn(), matchGoalRefund: vi.fn(),
  unmatchGoalRefund: vi.fn(), markGoalSpendReviewed: vi.fn(), archiveGoal: vi.fn(), restoreGoal: vi.fn(), setGoalCardPaid: vi.fn(),
  getArchivedGoals: vi.fn(() => Promise.resolve({ data: [] })), getGoalSpends: vi.fn(() => Promise.resolve({ data: [] })),
}));
vi.mock('../../../utils/api', () => ({
  getSavingsGoals: vi.fn(), setGoalOrder: vi.fn(), deleteSavingsGoal: vi.fn(), getCollections: vi.fn(() => Promise.resolve({ data: [] })),
  createSavingsGoal: vi.fn(), updateSavingsGoal: vi.fn(), setGoalAllocations: vi.fn(),
  cleanDescription: (d: string | null | undefined) => d ?? 'No description',
}));
vi.mock('../../paycheck/components/PaycheckPlanCard', () => ({ default: () => null }));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), confirm: vi.fn() }));
vi.mock('../../../context/ToastContext', () => ({ useToast: () => toast }));

const account = (id: number, name: string, type: Account['type'], bank_linked: boolean): Account => ({
  id, user_id: 1, name, type, balance: 2000, credit_limit: null, currency: 'USD', created_at: '', updated_at: '', bank_linked,
});
const accounts = [account(1, 'Checking', 'checking', true), account(2, 'Wallet', 'cash', false), account(3, 'Visa', 'credit_card', true)];
const categories: Category[] = [{ id: 5, user_id: 1, name: 'Travel', type: 'expense', color: '#000', is_system: false, created_at: '' }];
const goal = (over: Partial<SavingsGoal> = {}): SavingsGoal => ({
  id: 1, user_id: 1, name: 'Trip', target_amount: 5000, current_amount: 2000, deadline: null, created_at: '', priority: 1, spend_count: 0,
  allocations: [{ id: 1, account_id: 1, account_name: 'Checking', amount: 2000 }], ...over,
});
const today = new Date();
const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
const tx = (over: Partial<Transaction> = {}): Transaction => ({
  id: 9, user_id: 1, account_id: 1, category_id: 5, amount: -500, description: 'Delta', transaction_date: iso, created_at: '', collection_ids: [], ...over,
});
const paid = { spend_id: 4, goal_id: 1, goal_name: 'Trip', amount: '500.00', refunded: '0.00', needs_review: false };
const result = (over = {}) => ({ data: { goal: goal(), transaction: tx({ paid_from: [paid] }), restored: '0.00', not_restored: '0.00', returns: [], ...over } });

beforeEach(() => { vi.clearAllMocks(); toast.confirm.mockResolvedValue(true); (getRefundOptions as Mock).mockResolvedValue({ data: [] }); });

describe('PayFromGoalForm', () => {
  it('pays all of it with one tap and lets the server choose the money', async () => {
    (payFromGoal as Mock).mockResolvedValue(result());
    const onPaid = vi.fn();
    render(<PayFromGoalForm transaction={tx()} goals={[goal()]} accounts={accounts} onPaid={onPaid} onCancel={vi.fn()} />);

    expect(screen.getByText('Set aside').parentElement).toHaveTextContent('$2,000.00 → becomes $1,500.00');
    expect(screen.getByText('Still to save').parentElement).toHaveTextContent('$3,000.00 → becomes $3,000.00');
    fireEvent.click(screen.getByRole('button', { name: 'Pay $500.00 from Trip' }));
    await waitFor(() => expect(onPaid).toHaveBeenCalled());
    expect(payFromGoal).toHaveBeenCalledTimes(1);
    expect(payFromGoal).toHaveBeenCalledWith(1, { transaction_id: 9 });
  });

  it('refuses more than the purchase and says why', () => {
    render(<PayFromGoalForm transaction={tx()} goals={[goal()]} accounts={accounts} onPaid={vi.fn()} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Pay only part of it' }));
    fireEvent.change(screen.getByLabelText('Amount from Trip'), { target: { value: '500.01' } });

    expect(screen.getByText('Enter an amount up to $500.00.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Pay \$/ })).toBeDisabled();
  });

  it('says the money is held for the card, and shows the server’s reason when it fails', async () => {
    (payFromGoal as Mock).mockRejectedValue({ response: { data: { detail: 'Goals already paid for all of this purchase.' } } });
    render(<PayFromGoalForm transaction={tx({ account_id: 3 })} goals={[goal()]} accounts={accounts} onPaid={vi.fn()} onCancel={vi.fn()} />);

    expect(screen.getByText(/\$500\.00 is held for your card payment/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Pay $500.00 from Trip' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Goals already paid for all of this purchase.');
  });
});

describe('on a transaction', () => {
  const show = (transaction: Transaction, goals = [goal()], isPurchase = true) => {
    const onPay = vi.fn();
    const onChanged = vi.fn();
    render(<TransactionGoals transaction={transaction} goals={goals} isPurchase={isPurchase} onPay={onPay} onChanged={onChanged} />);
    return { onPay, onChanged };
  };

  it('names the goal that paid and undoes it, saying what could not go back', async () => {
    (undoGoalSpend as Mock).mockResolvedValue(result({ transaction: tx(), restored: '300.00', not_restored: '200.00' }));
    const { onChanged } = show(tx({ paid_from: [paid] }));

    expect(screen.getByText('Paid from Trip')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo paying from Trip' }));
    await waitFor(() => expect(undoGoalSpend).toHaveBeenCalledWith(1, 4));
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith(expect.stringContaining('$200.00 could not be set aside again')));
    expect(onChanged).toHaveBeenCalledWith(expect.objectContaining({ id: 9 }));
  });

  it('does not undo when the question is dismissed', async () => {
    toast.confirm.mockResolvedValue(false);
    show(tx({ paid_from: [paid] }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo paying from Trip' }));
    await waitFor(() => expect(toast.confirm).toHaveBeenCalled());
    expect(undoGoalSpend).not.toHaveBeenCalled();
  });

  it('offers a goal on a purchase only', () => {
    const { onPay } = show(tx());
    fireEvent.click(screen.getByRole('button', { name: /Pay from a goal/ }));
    expect(onPay).toHaveBeenCalledWith(null);
  });

  it('offers nothing on a transfer', () => {
    show(tx(), [goal()], false);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('asks before treating money in as a refund', async () => {
    (getRefundOptions as Mock).mockResolvedValue({ data: [{ goal_id: 1, goal_name: 'Trip', spend_id: 4, transaction_id: 20, amount: '100.00', date: iso, description: 'Delta refund', purchase_description: 'Delta', purchase_date: iso, likely: true }] });
    (matchGoalRefund as Mock).mockResolvedValue(result({ transaction: tx({ id: 20, amount: 100 }), restored: '100.00' }));
    show(tx({ id: 20, amount: 100 }), [goal({ spend_count: 1 })], false);

    expect(await screen.findByText('Is this a refund for Delta?')).toBeInTheDocument();
    expect(matchGoalRefund).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, a refund for Delta' }));
    await waitFor(() => expect(matchGoalRefund).toHaveBeenCalledWith(1, 4, 20));
  });
});

describe('in Review', () => {
  it('stays quiet unless the purchase is in the goal’s collection', async () => {
    (getSavingsGoals as Mock).mockResolvedValue({ data: [goal({ collection_id: 7, collection_name: 'Spain' })] });
    const { container } = render(<GoalSuggestion transaction={tx({ collection_ids: [8] })} onChanged={vi.fn()} />);
    await waitFor(() => expect(getSavingsGoals).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('pays with one tap and offers the undo', async () => {
    (getSavingsGoals as Mock).mockResolvedValue({ data: [goal({ collection_id: 7, collection_name: 'Spain' })] });
    (payFromGoal as Mock).mockResolvedValue(result());
    render(<GoalSuggestion transaction={tx({ collection_ids: [7] })} onChanged={vi.fn()} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Pay $500.00 from Trip' }));
    expect(await screen.findByText('Paid from Trip')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo paying from Trip' })).toBeInTheDocument();
  });
});

describe('spending from the goal', () => {
  it('starts from a real purchase, and types one in only for an account no bank feeds', async () => {
    (spendFromGoal as Mock).mockResolvedValue({ data: goal() });
    render(<SpendFromGoalSheet goal={goal()} goals={[goal()]} accounts={accounts} categories={categories}
      transactions={[tx(), tx({ id: 10, description: 'Paid already', paid_from: [paid] }), tx({ id: 11, amount: 40, description: 'Money in' })]} onClose={vi.fn()} onChanged={vi.fn()} />);

    expect(screen.getByRole('button', { name: /Delta/ })).toBeInTheDocument();
    expect(screen.queryByText('Paid already')).not.toBeInTheDocument();
    expect(screen.queryByText('Money in')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Type in a purchase on another account' }));
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['Wallet']);
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '30' } });
    fireEvent.submit(screen.getByLabelText('Amount').closest('form')!);
    await waitFor(() => expect(spendFromGoal).toHaveBeenCalledWith(1, expect.objectContaining({
      account_id: 2, amount: 30, sources: [{ account_id: 1, amount: 30 }],
    })));
  });
});

describe('the Savings tab', () => {
  const goals = [goal(), goal({ id: 2, name: 'Car', priority: 2, allocations: [], current_amount: 0, spend_count: 1 })];
  const show = (over: Partial<React.ComponentProps<typeof SavingsTab>> = {}) => {
    const props = {
      accounts, goals, transactions: [], categories, paycheckPlan: null, today, historyUnavailable: false, focusGoalId: null, onFocusShown: vi.fn(), adding: false,
      onAdd: vi.fn(), onAddClosed: vi.fn(), onGoals: vi.fn(), onPlanChange: vi.fn(), reload: vi.fn(), ...over,
    };
    render(<MemoryRouter><SavingsTab {...props} /></MemoryRouter>);
    return props;
  };

  it('lists each goal once, in order, with one line for the rest of the money', () => {
    show();
    expect(screen.getAllByRole('button', { name: /^Trip/ })).toHaveLength(1);
    // 2,000 in checking is all set aside; the wallet's 2,000 is free.
    expect(screen.getByRole('button', { name: /^Unallocated\s*\$2,000\.00$/ })).toBeInTheDocument();
    expect(screen.queryByText('Wallet')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Unallocated\s*\$2,000\.00$/ }));
    expect(screen.getByText('Wallet')).toBeInTheDocument();
  });

  it('saves a new order, and says so when it cannot', async () => {
    (setGoalOrder as Mock).mockResolvedValueOnce({ data: [goals[1], goals[0]] }).mockRejectedValueOnce(new Error('500'));
    const { onGoals } = show();
    expect(screen.getByRole('button', { name: 'Move Trip up' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Move Trip down' }));
    await waitFor(() => expect(setGoalOrder).toHaveBeenCalledWith([2, 1]));
    await waitFor(() => expect(onGoals).toHaveBeenCalledWith([goals[1], goals[0]]));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move Car up' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Move Car up' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not change the order'));
  });

  it('opens the goal a link points at, and archives one that has paid', async () => {
    (archiveGoal as Mock).mockResolvedValue({ data: goals[1] });
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    show({ focusGoalId: 2 });
    expect(scrolled).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByRole('button', { name: 'Archive goal Car' }));
    await waitFor(() => expect(archiveGoal).toHaveBeenCalledWith(2));
    expect(deleteSavingsGoal).not.toHaveBeenCalled();
  });

  it('says nothing about pace when the history did not load', () => {
    show({ historyUnavailable: true });
    expect(screen.queryByText('What would it take?')).not.toBeInTheDocument();
    expect(screen.queryByText(/saving history yet to plan/)).not.toBeInTheDocument();
  });

  it('plans without saving, and hands the numbers to the goal form', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'What would it take?' }));
    fireEvent.change(await screen.findByLabelText('Extra each month'), { target: { value: '500' } });
    // Once Trip is full its extra goes on to Car, so both get a date.
    expect(screen.getAllByText(/^Finishes /)).toHaveLength(2);
    fireEvent.change(screen.getByLabelText('Target'), { target: { value: '2500' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use this' }));
    expect(await screen.findByDisplayValue('2500')).toBeInTheDocument();
    expect(setGoalOrder).not.toHaveBeenCalled();
  });
});
