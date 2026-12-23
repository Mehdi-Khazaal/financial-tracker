import type { Mock } from 'vitest';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import AddTransactionModal from './AddTransactionModal';
import { getAccounts, getCategories, getCollections } from '../../utils/api';
import { discard, enqueue } from '../../utils/mutationQueue';

const { toast } = vi.hoisted(() => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), confirm: vi.fn() } }));
vi.mock('../../context/ToastContext', () => ({ useToast: () => toast }));
vi.mock('../../utils/mutationQueue', () => ({ enqueue: vi.fn(), discard: vi.fn() }));
vi.mock('../../utils/api', () => ({ getAccounts: vi.fn(), getCategories: vi.fn(), getCollections: vi.fn(), createCategory: vi.fn() }));

const account = { id: 1, user_id: 1, name: 'Everyday', type: 'checking', balance: 5, credit_limit: null, currency: 'USD', created_at: '', updated_at: '' };
const open = (props: object = {}) => render(<AddTransactionModal isOpen onClose={vi.fn()} onSuccess={vi.fn()} {...props} />);

beforeEach(() => {
  (getAccounts as Mock).mockResolvedValue({ data: [account] });
  (getCategories as Mock).mockResolvedValue({ data: [] });
  (getCollections as Mock).mockResolvedValue({ data: [] });
  (enqueue as Mock).mockResolvedValue({});
  (discard as Mock).mockResolvedValue(undefined);
});

it('does not claim there are no accounts while it is still asking, or could not ask', async () => {
  (getAccounts as Mock).mockRejectedValueOnce(new Error('down'));
  open();
  expect(screen.getByText('Loading your accounts…')).toBeInTheDocument();
  expect(await screen.findByText('Your accounts could not be loaded')).toBeInTheDocument();
  expect(screen.queryByText(/Add an account first/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByLabelText('Account')).toHaveTextContent('Everyday');
});

it('says so when there really are none', async () => {
  (getAccounts as Mock).mockResolvedValue({ data: [] });
  open();
  expect(await screen.findByText(/Add an account first/)).toBeInTheDocument();
});

it('says "Saved" only once the server has it', async () => {
  open();
  await screen.findByLabelText('Account');
  fireEvent.change(document.getElementById('transaction-amount')!, { target: { value: '5' } });
  fireEvent.click(screen.getByRole('button', { name: /^Save expense/ }));
  await waitFor(() => expect(enqueue).toHaveBeenCalled());
  await act(async () => {});
  expect(toast.success).not.toHaveBeenCalled();
  act(() => { (enqueue as Mock).mock.calls[0][0].onSuccess({}); });
  expect(toast.success).toHaveBeenCalledWith('Saved');
});

it('gives a refused entry back to correct, and replaces it when it is sent again', async () => {
  const entry = {
    id: 'k1', failed: true, lastError: 'That date is not allowed.',
    payload: { account_id: 1, category_id: null, amount: -8, description: 'Bus', note: 'To the airport', transaction_date: '2026-08-01' },
  };
  open({ entry });
  expect(await screen.findByText('Not saved: That date is not allowed.')).toBeInTheDocument();
  expect(screen.getByLabelText('Description')).toHaveValue('Bus');
  expect(screen.getByLabelText('Date')).toHaveValue('2026-08-01');
  expect(screen.getByLabelText('Note (optional)')).toHaveValue('To the airport');
  fireEvent.click(screen.getByRole('button', { name: /^Send expense/ }));
  await waitFor(() => expect(discard).toHaveBeenCalledWith('k1'));
  expect((enqueue as Mock).mock.calls[0][0].payload).toMatchObject({ amount: -8, description: 'Bus', note: 'To the airport' });
});
