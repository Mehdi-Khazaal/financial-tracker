import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import AccountsSummary from './AccountsSummary';

/** With $2,000 in checking and $1,500 of it set aside, a page that could not load the goals said $2,000. */

const totals = { availableToSpend: 2000, setAside: 0, liquid: 2000, investmentAccounts: 0, cardDebt: 0, utilization: null } as any;
const netWorth = { total: 2000, accounts: 2000, holdings: 0, holdingCount: 0 } as any;

it('shows a dash for what depends on goals that did not load', () => {
  render(<AccountsSummary totals={totals} netWorth={netWorth} goals="missing" />);
  expect(screen.getByText('—')).toBeInTheDocument();
  expect(screen.getByText('Your goals could not be loaded')).toBeInTheDocument();
});

it('shows a dash for net worth when holdings did not load', () => {
  render(<AccountsSummary totals={totals} netWorth={netWorth} holdings="missing" />);
  expect(screen.getByText('—')).toHaveClass('value-display');
  expect(screen.getByText('Your holdings could not be loaded.')).toBeInTheDocument();
});
