import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ExpectedRefund, Transaction } from '../../types';

const api = vi.hoisted(() => ({ expectRefund: vi.fn(), refundReceived: vi.fn(), stopExpectingRefund: vi.fn(), cleanDescription: (d: string) => d }));
const sources = vi.hoisted(() => ({ refunds: [] as unknown[] | undefined }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), confirm: vi.fn() }));
vi.mock('../../utils/api', () => api);
vi.mock('../../utils/sources', () => ({ SOURCES: { refunds: {} } }));
vi.mock('../../hooks/useSources', () => ({ useSources: () => ({ data: { refunds: sources.refunds } }) }));
vi.mock('../../context/ToastContext', () => ({ useToast: () => toast }));

import ExpectRefund from './components/ExpectRefund';
import ExpectedRefunds from './components/ExpectedRefunds';

const purchase = { id: 9, amount: '-80.00', transaction_date: '2026-12-01', description: 'Shoes', account_id: 1 } as unknown as Transaction;
const refund = (over: Partial<ExpectedRefund> = {}): ExpectedRefund => ({
  id: 4, amount: '80.00', expected_by: '2026-12-15', late: false, arrived: null,
  purchase: { id: 9, description: 'Shoes', amount: '-80.00', transaction_date: '2026-12-01', account_id: 1 }, ...over,
});
const arrived = { id: 22, description: 'SHOES REFUND', amount: '80.00', transaction_date: '2026-12-12', account_id: 1 };

beforeEach(() => {
  sources.refunds = [];
  api.expectRefund.mockResolvedValue({ data: {} });
  api.refundReceived.mockResolvedValue({});
  api.stopExpectingRefund.mockResolvedValue({});
});

it('starts with everything that was paid, and refuses more', async () => {
  render(<ExpectRefund transaction={purchase} />);
  fireEvent.click(screen.getByRole('button', { name: /Expecting a refund/ }));
  const amount = screen.getByLabelText('Amount');
  expect(amount).toHaveValue(80);
  fireEvent.change(amount, { target: { value: '90' } });
  expect(screen.getByRole('alert')).toHaveTextContent('You paid $80.00.');
  expect(screen.getByRole('button', { name: 'Watch for it' })).toBeDisabled();
  fireEvent.change(amount, { target: { value: '30.5' } });
  fireEvent.click(screen.getByRole('button', { name: 'Watch for it' }));
  await waitFor(() => expect(api.expectRefund).toHaveBeenCalledWith(9, { amount: '30.50', expected_by: null }));
});

it('says a purchase is being waited for, and stops on request', async () => {
  sources.refunds = [refund({ late: true })];
  render(<ExpectRefund transaction={purchase} />);
  expect(screen.getByText('Waiting for $80.00 back')).toBeInTheDocument();
  expect(screen.getByText(/^Late, expected by/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' }));
  await waitFor(() => expect(api.stopExpectingRefund).toHaveBeenCalledWith(4));
});

it('confirms the deposit that looks like the refund', async () => {
  sources.refunds = [refund({ arrived })];
  render(<ExpectedRefunds />);
  expect(screen.getByText('A refund may have arrived')).toBeInTheDocument();
  const list = screen.getByRole('region', { name: /Refunds you are waiting for/ });
  expect(within(list).getByText(/SHOES REFUND .* looks like it/)).toBeInTheDocument();
  fireEvent.click(within(list).getByRole('button', { name: 'Yes, that is the refund for Shoes' }));
  await waitFor(() => expect(api.refundReceived).toHaveBeenCalledWith(4, 22));
});

it('marks one received without a deposit, and is absent when nothing is expected', async () => {
  sources.refunds = [refund()];
  const { unmount } = render(<ExpectedRefunds />);
  fireEvent.click(within(screen.getByRole('region', { name: /Refunds/ })).getByRole('button', { name: 'The refund for Shoes came' }));
  await waitFor(() => expect(api.refundReceived).toHaveBeenCalledWith(4, null));
  unmount();
  sources.refunds = [];
  const { container } = render(<ExpectedRefunds />);
  expect(container).toBeEmptyDOMElement();
});
