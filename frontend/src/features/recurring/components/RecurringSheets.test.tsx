import { vi } from 'vitest';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { RecurringBill } from '../../../types';
import { EditBillSheet } from './RecurringSheets';

const bill = (over: Partial<RecurringBill>): RecurringBill => ({
  id: 1, user_id: 1, account_id: 1, category_id: null, amount: '-1850.00', description: 'Landlord',
  period: 'monthly', next_date: '2027-02-28', anchor_day: 28, is_active: true, is_variable: false, created_at: '', ...over,
} as unknown as RecurringBill);

const open = (over: Partial<RecurringBill> = {}) => {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(<EditBillSheet bill={bill(over)} onSave={onSave} onClose={() => {}} />);
  return onSave;
};
const saved = async (onSave: ReturnType<typeof open>) => {
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(onSave).toHaveBeenCalled());
  return onSave.mock.calls[0][1];
};

describe('EditBillSheet, a bill due on the last day of a short month', () => {
  it('can say the bill falls on the last day of every month', async () => {
    const onSave = open();
    const box = screen.getByRole('checkbox', { name: /Always the last day of the month/ });
    expect(screen.getByText(/Next after this: Mar 28/)).toBeInTheDocument();
    fireEvent.click(box);
    expect(screen.getByText(/Next after this: Mar 31/)).toBeInTheDocument();
    expect(await saved(onSave)).toMatchObject({ next_date: '2027-02-28', anchor_day: 31 });
  });

  it('leaves the day alone when the box is not touched', async () => {
    const onSave = open({ anchor_day: 30 });
    expect(screen.getByText(/Next after this: Mar 30/)).toBeInTheDocument();
    expect(await saved(onSave)).not.toHaveProperty('anchor_day');
  });

  it('does not ask for any other date, or for a weekly bill', () => {
    const { unmount } = render(<EditBillSheet bill={bill({ next_date: '2027-02-15' })} onSave={vi.fn()} onClose={() => {}} />);
    expect(screen.queryByRole('checkbox', { name: /last day/ })).not.toBeInTheDocument();
    unmount();
    open({ period: 'weekly' });
    expect(screen.queryByRole('checkbox', { name: /last day/ })).not.toBeInTheDocument();
  });
});
