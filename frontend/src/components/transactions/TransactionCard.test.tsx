import { vi } from 'vitest';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import TransactionCard from './TransactionCard';
import type { Account, Transaction } from '../../types';

/**
 * Spending is never painted red (PRODUCT.md, design principle 4): money out
 * is the normal text colour, money in is green. The Timeline showed every
 * purchase in red until this was pinned.
 */

const accounts = [
  { id: 1, user_id: 1, name: 'Spend', type: 'checking', balance: 0, credit_limit: null, currency: 'USD', created_at: '', updated_at: '' },
] as Account[];

const tx = (amount: number): Transaction => ({
  id: amount > 0 ? 1 : 2, user_id: 1, account_id: 1, category_id: null, amount,
  description: amount > 0 ? 'PHILIPS' : 'Koi', transaction_date: '2026-11-10', created_at: '',
});

const renderCard = (amount: number, mobileCard = false) =>
  render(
    <TransactionCard tx={tx(amount)} accounts={accounts} isDragging={false} mobileCard={mobileCard}
      onDragStart={vi.fn()} onDragEnd={vi.fn()} onClick={vi.fn()} onDelete={vi.fn()} />,
  );

describe('TransactionCard amount colour', () => {
  it.each([false, true])('shows spending in the normal colour (mobile: %s)', mobileCard => {
    renderCard(-32.87, mobileCard);
    expect(screen.getByText(/32\.87/)).toHaveStyle({ color: 'var(--fg)' });
  });

  it('shows money in as green', () => {
    renderCard(1835.29);
    expect(screen.getByText(/1,835\.29/)).toHaveStyle({ color: 'var(--pos)' });
  });
});

describe('TransactionCard as a control', () => {
  it('opens from a real button, with Delete beside it and not inside', () => {
    const onClick = vi.fn();
    const onDelete = vi.fn();
    render(
      <TransactionCard tx={tx(-5)} accounts={accounts} isDragging={false}
        onDragStart={vi.fn()} onDragEnd={vi.fn()} onClick={onClick} onDelete={onDelete} />,
    );
    const row = screen.getByRole('button', { name: /Koi.*5\.00/ });
    const remove = screen.getByRole('button', { name: 'Delete Koi' });
    expect(row).not.toContainElement(remove);
    fireEvent.click(row);
    fireEvent.click(remove);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('is one checkbox in select mode, however it is tapped', () => {
    const onToggleSelect = vi.fn();
    render(
      <TransactionCard tx={tx(-5)} accounts={accounts} isDragging={false} noDrag selectable onToggleSelect={onToggleSelect}
        onDragStart={vi.fn()} onDragEnd={vi.fn()} onClick={vi.fn()} onDelete={vi.fn()} />,
    );
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Koi'));
    expect(onToggleSelect).toHaveBeenCalledTimes(1);
  });
});
