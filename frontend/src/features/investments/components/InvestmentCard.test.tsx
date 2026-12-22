import { vi } from 'vitest';
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import InvestmentCard from './InvestmentCard';
import type { InvestmentSummary } from '../../../types';

const roth: InvestmentSummary = {
  account_id: 60, name: 'Fidelity Roth IRA', kind: 'roth_ira', kind_label: 'Roth IRA',
  put_in: '1000.00', before_tracking: '0.00',
  positions: [{ symbol: 'SPY', amount: '999.60' }], invested: '999.60', cash: '0.40', idle_cash_since: null,
  limit_years: [{
    year: 2026, limit: '7500', limit_estimated: false, contributed: '1000.00', remaining: '6500.00', over: '0',
    deadline: '2027-04-15', days_left: 136, pace: { per: 'month', amount: '1300.00', count: 5 },
  }],
  movements: [], trades: [], deposits_to_add: [],
};

const renderCard = (accounts: InvestmentSummary[]) =>
  render(<MemoryRouter><InvestmentCard accounts={accounts} /></MemoryRouter>);

// Labels leave the year out only in the current one, so the clock is held still.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 30, 12) }); });
afterEach(() => { vi.useRealTimers(); });

describe('InvestmentCard', () => {
  it('shows what was put in, the positions and the 2026 limit', () => {
    renderCard([roth]);

    expect(screen.getByRole('heading', { name: /fidelity roth ira/i })).toBeInTheDocument();
    expect(screen.getByText('$1,000.00')).toBeInTheDocument();
    expect(screen.getByText('What you put in, not market value')).toBeInTheDocument();
    expect(screen.getByText('SPY $999.60 · Cash $0.40')).toBeInTheDocument();
    expect(screen.getByText('2026 limit')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: /2026 contributions: \$1,000\.00 of \$7,500/ })).toBeInTheDocument();
    expect(screen.getByText('136 days left · about $1,300 a month to max it')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Fidelity Roth IRA' })).toHaveAttribute('href', '/investments/60');
  });

  it('points at deposits waiting to be added and cash sitting idle', () => {
    renderCard([{
      ...roth,
      cash: '500.00',
      idle_cash_since: '2026-11-24',
      deposits_to_add: [{ transaction_id: 1, date: '2026-11-28', amount: '500', account_id: 48, account_name: 'Reserve', description: 'Fidelity', years: [2026] }],
    }]);

    expect(screen.getByRole('link', { name: '1 deposit to add →' })).toHaveAttribute('href', '/investments/60');
    expect(screen.getByText('$500.00 not invested since Nov 24')).toBeInTheDocument();
  });

  it('heads the Portfolio band and says it is not in the portfolio value', () => {
    render(<MemoryRouter><InvestmentCard accounts={[roth]} layout="band" /></MemoryRouter>);

    expect(screen.getByRole('region', { name: 'Retirement' })).toBeInTheDocument();
    expect(screen.getByText(/not part of the portfolio value below/)).toBeInTheDocument();
    expect(screen.getByText('SPY $999.60 · Cash $0.40')).toBeInTheDocument();
  });

  it('calls the band "Investment accounts" once a brokerage is among them', () => {
    render(<MemoryRouter><InvestmentCard accounts={[roth, { ...roth, account_id: 61, kind: 'brokerage', kind_label: 'Brokerage', name: 'Fidelity Brokerage' }]} layout="band" /></MemoryRouter>);
    expect(screen.getByRole('region', { name: 'Investment accounts' })).toBeInTheDocument();
  });

  it('renders nothing without an investment account', () => {
    const { container } = renderCard([]);
    expect(container).toBeEmptyDOMElement();
  });
});
