import { vi, type Mock } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import InvestmentPage from './InvestmentPage';
import {
  addInvestmentDeposit, addInvestmentTrade, addPayrollContribution, deleteAccount, deleteInvestmentTrade, getInvestmentAccount,
  removeInvestmentMovement, removePayrollContribution, setContributionYear,
} from '../utils/api';
import type { InvestmentSummary } from '../types';

vi.mock('../utils/api', () => ({
  __esModule: true,
  getInvestmentAccount: vi.fn(),
  addInvestmentDeposit: vi.fn(),
  addInvestmentTrade: vi.fn(),
  deleteInvestmentTrade: vi.fn(),
  removeInvestmentMovement: vi.fn(),
  setContributionYear: vi.fn(),
  addPayrollContribution: vi.fn(),
  removePayrollContribution: vi.fn(),
  deleteAccount: vi.fn(),
  cleanDescription: (s: string) => s,
}));

vi.mock('../components/layout/AppShell', () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PageLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), confirm: vi.fn() }));
vi.mock('../context/ToastContext', () => ({ useToast: () => toast }));

/** The owner's Roth the moment it is created: the $1,000 is still waiting in Reserve. */
const waiting: InvestmentSummary = {
  account_id: 60, name: 'Fidelity Roth IRA', kind: 'roth_ira', kind_label: 'Roth IRA',
  put_in: '0.00', before_tracking: '0.00', positions: [], invested: '0.00', cash: '0.00', idle_cash_since: null,
  limit_years: [{
    year: 2026, limit: '7500', limit_estimated: false, contributed: '0', remaining: '7500', over: '0',
    deadline: '2027-04-15', days_left: 136, pace: { per: 'month', amount: '1500.00', count: 5 },
  }],
  movements: [], trades: [],
  deposits_to_add: [{
    transaction_id: 4142, date: '2026-11-24', amount: '1000.00', account_id: 48, account_name: 'Reserve',
    description: 'Fidelity', years: [2026],
  }],
};

/** After adding it and recording the two SPY buys. */
const invested: InvestmentSummary = {
  ...waiting,
  put_in: '1000.00', positions: [{ symbol: 'SPY', amount: '999.60' }], invested: '999.60', cash: '0.40',
  limit_years: [{ ...waiting.limit_years[0], contributed: '1000.00', remaining: '6500.00' }],
  movements: [{
    transfer_id: 7, date: '2026-11-24', amount: '1000.00', other_account_id: 48, other_account_name: 'Reserve',
    year: 2026, years: [2026], from_bank_row: true, note: 'Fidelity',
  }],
  trades: [
    { id: 2, symbol: 'SPY', amount: '276.83', traded_on: '2026-11-23' },
    { id: 1, symbol: 'SPY', amount: '722.77', traded_on: '2026-11-23' },
  ],
  deposits_to_add: [],
};

const renderPage = (path = '/investments/60') => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/investments/:id" element={<InvestmentPage />} />
      <Route path="/portfolio" element={<p>Portfolio page</p>} />
    </Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  (getInvestmentAccount as Mock).mockResolvedValue({ data: waiting });
});

// Labels leave the year out only in the current one, so the clock is held still.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 10, 30, 12) }); });
afterEach(() => { vi.useRealTimers(); });

describe('InvestmentPage', () => {
  it('adds the waiting bank withdrawal as a deposit', async () => {
    (addInvestmentDeposit as Mock).mockResolvedValue({ data: { ...invested, positions: [], invested: '0', cash: '1000.00', trades: [] } });
    renderPage();

    expect(await screen.findByRole('heading', { name: 'Fidelity Roth IRA' })).toBeInTheDocument();
    expect(screen.getByText('Deposits to add')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add $1,000.00 from Reserve on Nov 24' }));

    await waitFor(() => expect(addInvestmentDeposit).toHaveBeenCalledWith(60, 4142, undefined));
    expect(toast.success).toHaveBeenCalledWith('Added $1,000.00');
    expect(await screen.findByText('$1,000.00 of $7,500')).toBeInTheDocument();
    expect(screen.queryByText('Deposits to add')).not.toBeInTheDocument();
  });

  it('shows what was put in, the split, the limit and the history', async () => {
    (getInvestmentAccount as Mock).mockResolvedValue({ data: invested });
    renderPage();

    const putIn = await screen.findByRole('region', { name: 'Put in' });
    expect(within(putIn).getByText('$1,000.00')).toBeInTheDocument();
    expect(within(putIn).getByText('SPY')).toBeInTheDocument();
    expect(within(putIn).getByText('$999.60')).toBeInTheDocument();
    expect(within(putIn).getByText('$0.40')).toBeInTheDocument();
    expect(screen.getByText(/136 days left · about \$1,500 a month to max it · \$6,500\.00 of room left/)).toBeInTheDocument();
    expect(screen.getByText('From Reserve · Fidelity')).toBeInTheDocument();
    expect(screen.getAllByText(/^Bought/)).toHaveLength(2);
  });

  it('records a buy in dollars', async () => {
    (getInvestmentAccount as Mock).mockResolvedValue({ data: { ...invested, positions: [], invested: '0', cash: '1000.00', trades: [] } });
    (addInvestmentTrade as Mock).mockResolvedValue({ data: invested });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Record a buy' }));
    fireEvent.change(screen.getByLabelText('Fund ticker'), { target: { value: 'spy' } });
    fireEvent.change(screen.getByLabelText('Amount spent'), { target: { value: '722.77' } });
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-11-23' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save buy' }));

    await waitFor(() => expect(addInvestmentTrade).toHaveBeenCalledWith(60, {
      symbol: 'SPY', amount: 722.77, traded_on: '2026-11-23', side: 'buy',
    }));
    expect(toast.success).toHaveBeenCalledWith('Recorded SPY buy');
  });

  it('will not save a sale larger than what was put into the fund', async () => {
    (getInvestmentAccount as Mock).mockResolvedValue({ data: invested });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Record a sale' }));
    expect(screen.getByLabelText('Fund ticker')).toHaveValue('SPY');
    fireEvent.change(screen.getByLabelText('How much of what you put in'), { target: { value: '1200' } });
    expect(screen.getByRole('button', { name: 'Save sale' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Sold all of it' }));
    expect(screen.getByLabelText('How much of what you put in')).toHaveValue('999.60');
    expect(screen.getByRole('button', { name: 'Save sale' })).toBeEnabled();
  });

  it('asks for a second tap before deleting a trade or undoing a deposit', async () => {
    (getInvestmentAccount as Mock).mockResolvedValue({ data: invested });
    (deleteInvestmentTrade as Mock).mockResolvedValue({ data: invested });
    (removeInvestmentMovement as Mock).mockResolvedValue({ data: waiting });
    renderPage();

    const trade = await screen.findByRole('button', { name: /^delete the buy of spy for \$722\.77/i });
    fireEvent.click(trade);
    expect(deleteInvestmentTrade).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /^delete: delete the buy of spy for \$722\.77/i }));
    await waitFor(() => expect(deleteInvestmentTrade).toHaveBeenCalledWith(60, 1));

    fireEvent.click(screen.getByRole('button', { name: /^undo the deposit of \$1,000\.00/i }));
    fireEvent.click(screen.getByRole('button', { name: /^remove: undo the deposit/i }));
    await waitFor(() => expect(removeInvestmentMovement).toHaveBeenCalledWith(60, 7));
  });

  it('lets an early-year deposit move between tax years', async () => {
    const early: InvestmentSummary = {
      ...invested,
      movements: [{ ...invested.movements[0], date: '2027-02-03', year: 2027, years: [2027, 2026] }],
    };
    (getInvestmentAccount as Mock).mockResolvedValue({ data: early });
    (setContributionYear as Mock).mockResolvedValue({ data: early });
    renderPage();

    const select = await screen.findByRole('combobox', { name: /tax year for the deposit/i });
    fireEvent.change(select, { target: { value: '2026' } });
    await waitFor(() => expect(setContributionYear).toHaveBeenCalledWith(60, 7, 2026));
  });

  it('lives under Portfolio: the back arrow goes to its Investments tab', async () => {
    renderPage();
    expect(await screen.findByRole('link', { name: 'Back to Portfolio' })).toHaveAttribute('href', '/portfolio?tab=investments');
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  it('deletes the account after confirming, then returns to Portfolio', async () => {
    toast.confirm.mockResolvedValue(true);
    (deleteAccount as Mock).mockResolvedValue({});
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete account' }));
    await waitFor(() => expect(deleteAccount).toHaveBeenCalledWith(60));
    expect(toast.confirm).toHaveBeenCalledWith(expect.stringMatching(/^Delete Fidelity Roth IRA?/), expect.objectContaining({ danger: true }));
    expect(await screen.findByText('Portfolio page')).toBeInTheDocument();
  });

  it('explains why an account with deposits cannot be deleted', async () => {
    toast.confirm.mockResolvedValue(true);
    (deleteAccount as Mock).mockRejectedValue({ response: { status: 409 } });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete account' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/still has deposits/)));
  });

  it('says so when the account does not exist', async () => {
    (getInvestmentAccount as Mock).mockRejectedValue({ response: { status: 404 } });
    renderPage();
    expect(await screen.findByText("This investment account doesn't exist")).toBeInTheDocument();
  });

  it('offers a retry when loading fails', async () => {
    (getInvestmentAccount as Mock).mockRejectedValue(new Error('offline'));
    renderPage();
    expect(await screen.findByText('This investment account could not be loaded.')).toBeInTheDocument();
  });
});

describe('401(k) contributions from pay', () => {
  const work: InvestmentSummary = { ...waiting, name: 'Work 401(k)', kind: '401k', kind_label: '401(k)', limit_years: [], deposits_to_add: [], payroll: [] };
  const added: InvestmentSummary = { ...work, put_in: '75.00', payroll: [{ id: 3, date: '2026-11-28', amount: '75.00', kind: 'employer' }] };

  it('records an employer match and undoes it', async () => {
    (getInvestmentAccount as Mock).mockResolvedValue({ data: work });
    (addPayrollContribution as Mock).mockResolvedValue({ data: added });
    (removePayrollContribution as Mock).mockResolvedValue({ data: work });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Add a contribution' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Employer match' }));
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '75' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save contribution' }));
    await waitFor(() => expect(addPayrollContribution).toHaveBeenCalledWith(60, { amount: 75, date: '2026-11-30', kind: 'employer' }));

    const undo = await screen.findByRole('button', { name: 'Undo employer match of $75.00 on Nov 28' });
    fireEvent.click(undo);
    fireEvent.click(undo);
    await waitFor(() => expect(removePayrollContribution).toHaveBeenCalledWith(60, 3));
  });

  it('is not offered on a Roth IRA', async () => {
    renderPage();
    await screen.findByRole('heading', { name: 'Fidelity Roth IRA' });
    expect(screen.queryByText('From your paychecks')).not.toBeInTheDocument();
  });
});
