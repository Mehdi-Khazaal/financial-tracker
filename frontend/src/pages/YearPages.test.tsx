import { vi, type Mock } from 'vitest';
import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import * as api from '../utils/api';
import { downloadCSV, printPDF } from '../utils/export';
import { account, investment, move, sources, tx } from '../features/year/testData';
import YearPage from './YearPage';
import TaxFolderPage from './TaxFolderPage';

vi.mock('../utils/api', () => ({
  fetchAllTransactions: vi.fn(), getAccounts: vi.fn(), getCategories: vi.fn(), getAssets: vi.fn(), getHoldingValuations: vi.fn(),
  getNetWorthHistory: vi.fn(), getCollections: vi.fn(), getInvestmentAccounts: vi.fn(), getTaxFolder: vi.fn(), saveTaxFolder: vi.fn(),
}));
vi.mock('../utils/export', () => ({ printPDF: vi.fn(), downloadCSV: vi.fn() }));
vi.mock('../components/layout/AppShell', () => ({
  AppShell: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PageLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../components/modals/EditTransactionModal', () => ({
  default: ({ transaction }: { transaction: { description: string } }) => <div role="dialog">{transaction.description}</div>,
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), confirm: vi.fn() }));
vi.mock('../context/ToastContext', () => ({ useToast: () => toast }));

const mocked = (name: keyof typeof api) => api[name] as unknown as Mock;

const transactions = [
  tx('2026-03-02', 2000, 11, 'ACME WORKS', { id: 801 }), tx('2026-04-02', 2000, 11, 'ACME WORKS', { id: 802 }),
  tx('2026-04-05', -300, 10, 'GROCER', { id: 803 }), tx('2026-08-20', -900, 12, 'STATE UNIVERSITY', { id: 804 }),
];

const show = (path: string) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/year/:year" element={<YearPage />} />
      <Route path="/year/:year/taxes" element={<TaxFolderPage />} />
    </Routes>
  </MemoryRouter>,
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 22, 12) });
  mocked('fetchAllTransactions').mockResolvedValue({ transactions, truncated: false });
  mocked('getAccounts').mockResolvedValue({ data: [account(1, 'Everyday', 'checking', 2800), account(5, 'Roth IRA', 'capital', 500)] });
  mocked('getCategories').mockResolvedValue({ data: sources().categories });
  mocked('getAssets').mockResolvedValue({ data: [] });
  mocked('getHoldingValuations').mockRejectedValue(new Error('down'));
  mocked('getNetWorthHistory').mockResolvedValue({ data: [{ month: '2026-03', net_worth: 1000 }] });
  mocked('getCollections').mockResolvedValue({ data: [] });
  mocked('getInvestmentAccounts').mockResolvedValue({ data: [
    investment(5, 'roth_ira', [move(1, '2026-06-01', 500, 2026)]),
    investment(6, '401k', [], { payroll: [
      { id: 1, date: '2026-06-15', amount: 300, kind: 'own' },
      { id: 2, date: '2026-06-15', amount: 150, kind: 'employer' },
    ] }),
  ] });
  mocked('getTaxFolder').mockResolvedValue({ data: { year: 2026, choices: {} } });
  mocked('saveTaxFolder').mockResolvedValue({ data: {} });
});
afterEach(() => { vi.useRealTimers(); });

const figure = (label: string) => screen.getByText(label, { selector: 'dt' }).closest('.metric-tile')!;

describe('the year page', () => {
  it('adds up the year so far, and says where it starts', async () => {
    show('/year/2026');
    expect(await screen.findByRole('heading', { level: 1, name: 'Your 2026' })).toBeInTheDocument();
    await screen.findByText(/Since March 2026, so far\. 4 transactions\./);
    expect(figure('Came in')).toHaveTextContent('$4,000.00');
    expect(figure('Came in')).toHaveTextContent('take-home pay and other money received');
    expect(figure('Spent')).toHaveTextContent('$1,200.00');
    expect(figure('Kept')).toHaveTextContent('$2,800.00');
    expect(figure('Savings rate')).toHaveTextContent('70');
    expect(figure('Into retirement')).toHaveTextContent('$950.00');
    expect(figure('Into retirement')).toHaveTextContent('$150 employer match');
    expect(screen.getByText(/Take-home pay and other money received, alongside spending each month/)).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Came in' })).toBeInTheDocument();
    expect(screen.getByText(/Net worth went from .* at the end of March 2026 to .* now\./)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Tax folder for 2026 →' })).toHaveAttribute('href', '/year/2026/taxes');
    fireEvent.click(screen.getByRole('button', { name: 'Print' }));
    const [title, , rows] = (printPDF as Mock).mock.calls[0];
    expect(rows).toContainEqual(['Came in', '$4,000.00 (take-home pay and other money received)']);
    expect(rows).toContainEqual(['Month', 'Came in / spent / kept']);
    expect(title).toBe('Your 2026 — Since March 2026, so far');
    expect(rows).toContainEqual(['Education', '$900.00']);
    expect(screen.queryByText(/earned/i)).not.toBeInTheDocument();
  });

  it('has something honest to say for a year with nothing in it, a year to come and a typo', async () => {
    const { unmount } = show('/year/2025');
    expect(await screen.findByText('No activity recorded in 2025.')).toBeInTheDocument();
    unmount();
    const future = show('/year/2027');
    expect(screen.getByText(/2027 hasn't started yet/)).toBeInTheDocument();
    await waitFor(() => expect(mocked('getInvestmentAccounts')).toHaveBeenCalledTimes(2));
    future.unmount();
    show('/year/soon');
    expect(screen.getByText(/That isn't a year/)).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Open 2026' })).toHaveAttribute('href', '/year/2026');
  });

  it('shows no total when categories failed, and a dash when only retirement did', async () => {
    mocked('getCategories').mockRejectedValueOnce(new Error('down'));
    mocked('getInvestmentAccounts').mockRejectedValue(new Error('down'));
    show('/year/2026');
    expect(await screen.findByText(/could not be loaded, so the year cannot be added up/)).toBeInTheDocument();
    expect(screen.queryByText('Came in')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /retry|try again/i }));
    await screen.findByText('Came in', { selector: 'dt' });
    expect(figure('Into retirement')).toHaveTextContent('—');
  });
});

describe('the tax folder', () => {
  it('says what it is, opens a transaction, and keeps a choice', async () => {
    show('/year/2026/taxes');
    expect(await screen.findByText(/This is an organiser, not tax advice/)).toHaveTextContent('0 of 3 documents received.');
    const employers = screen.getByRole('heading', { name: 'Employers' }).closest('section')!;
    expect(employers).toHaveTextContent('not your W-2 wages');
    expect(employers).not.toHaveTextContent('$4,000');
    fireEvent.click(within(employers).getByRole('button', { name: /Acme Works.*2 take-home deposits/ }));
    fireEvent.click(within(employers).getByRole('button', { name: /Mar 2/ }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('ACME WORKS');

    fireEvent.click(screen.getByRole('checkbox', { name: 'W-2 received from Acme Works' }));
    expect(mocked('saveTaxFolder')).toHaveBeenCalledWith(2026, { 'd:w2:acme works': true });
    expect(screen.getByText(/1 of 3 documents received/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    expect(downloadCSV).toHaveBeenCalledWith('fintrack-tax-folder-2026.csv', expect.any(Array), expect.any(Array));
    expect((downloadCSV as Mock).mock.calls[0][2]).toHaveLength(4);
  });

  it('puts a choice back when it was not saved', async () => {
    mocked('saveTaxFolder').mockRejectedValue(new Error('down'));
    show('/year/2026/taxes');
    const box = await screen.findByRole('checkbox', { name: 'Include State University' });
    fireEvent.click(box);
    expect(box).not.toBeChecked();
    await waitFor(() => expect(box).toBeChecked());
    expect(toast.error).toHaveBeenCalled();
  });

  it('serialises each choice, sends only its latest queued value, and never rolls it back after an older failure', async () => {
    let rejectFirst!: (reason: Error) => void;
    let resolveSecond!: (value: { data: object }) => void;
    mocked('saveTaxFolder')
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveSecond = resolve; }));
    show('/year/2026/taxes');
    const box = await screen.findByRole('checkbox', { name: 'W-2 received from Acme Works' });

    fireEvent.click(box);
    await waitFor(() => expect(box).toBeChecked());
    fireEvent.click(box);
    expect(box).not.toBeChecked();
    expect(mocked('saveTaxFolder')).toHaveBeenCalledTimes(1);

    rejectFirst(new Error('first save failed'));
    await waitFor(() => expect(mocked('saveTaxFolder')).toHaveBeenCalledTimes(2));
    expect(mocked('saveTaxFolder')).toHaveBeenLastCalledWith(2026, { 'd:w2:acme works': null });
    expect(box).not.toBeChecked();
    resolveSecond({ data: {} });
  });

  it('adds a payee by name', async () => {
    show('/year/2026/taxes');
    const school = (await screen.findByRole('heading', { name: 'Tuition and school' })).closest('section')!;
    fireEvent.click(within(school).getByRole('button', { name: 'Add another' }));
    fireEvent.change(within(school).getByRole('searchbox'), { target: { value: 'groc' } });
    fireEvent.click(within(school).getByRole('button', { name: /Add Grocer/ }));
    expect(mocked('saveTaxFolder')).toHaveBeenCalledWith(2026, { 'g:tuition:grocer': true });
    expect(within(school).getByRole('checkbox', { name: 'Include Grocer' })).toBeChecked();
  });

  it('does not show suggestions as if they were your choices when those failed to load', async () => {
    mocked('getTaxFolder').mockRejectedValueOnce(new Error('down'));
    show('/year/2026/taxes');
    expect(await screen.findByText(/choices you saved for this folder could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });
});
