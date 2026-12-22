import { vi } from 'vitest';
import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import type {
  Account, Asset, Category, MonthSnapshot, PaycheckPlan, RecurringTransaction, SavingsGoal, Transaction,
} from '../../types';
import { TabProvider } from '../../context/TabContext';
import OverviewTab from './OverviewTab';

// react-router-dom v7 exposes `react-router/dom` through package exports that
// CRA's Jest resolver cannot follow. Overview only needs `Link`, so the module
// is stubbed. The factory must not close over anything outside itself —
// `vi.mock` is hoisted above the imports.
vi.mock('react-router-dom', async () => {
  const react = await vi.importActual<typeof import('react')>('react');
  return {
    Link: ({ to, children, ...rest }: { to: string; children: import('react').ReactNode }) =>
      react.createElement('a', { href: to, ...rest }, children),
  };
});

/**
 * Mount tests for the Overview tab.
 *
 * The unit tests prove the wording; these prove the page puts it on screen in
 * the states that actually caused the complaints — the 2nd of a new month, a
 * card carrying a balance, and a finished goal.
 */

const accounts: Account[] = [
  { id: 1, user_id: 1, name: 'Everyday', type: 'checking', balance: 4200, credit_limit: null, currency: 'USD', created_at: '', updated_at: '' },
  { id: 2, user_id: 1, name: 'Rewards Card', type: 'credit_card', balance: -213.37, credit_limit: 1500, currency: 'USD', created_at: '', updated_at: '' },
];

const categories: Category[] = [
  { id: 10, user_id: 1, name: 'Groceries', type: 'expense', color: '#e11', is_system: false, created_at: '' },
  { id: 11, user_id: 1, name: 'Salary', type: 'income', color: '#1e1', is_system: false, created_at: '' },
];

let nextId = 1;
const tx = (date: string, amount: number, overrides: Partial<Transaction> = {}): Transaction => ({
  id: nextId++, user_id: 1, account_id: 1, category_id: 10, amount,
  description: 'Entry', transaction_date: date, created_at: '', ...overrides,
});

const TODAY = new Date(2026, 7, 2); // 2 August 2026

const snapshots: MonthSnapshot[] = [
  { month: '2026-06', net_worth: 3500 },
  { month: '2026-07', net_worth: 3900 },
];

const baseProps = {
  accounts,
  transactions: [] as Transaction[],
  categories,
  goals: [] as SavingsGoal[],
  recurring: [] as RecurringTransaction[],
  snapshots,
  assets: [] as Asset[],
  failedSources: [] as string[],
  today: TODAY,
};

const renderTab = (overrides: Partial<typeof baseProps> = {}) =>
  render(
    <TabProvider>
      <OverviewTab {...baseProps} {...overrides} />
    </TabProvider>,
  );

vi.mock('../../context/ToastContext', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }));

// Labels leave the year out only in the current one, so the clock is held still.
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 7, 2, 12) }); });
afterEach(() => { vi.useRealTimers(); });

describe('OverviewTab — beginning of month', () => {
  const julyOnly = [
    tx('2026-07-15', 3000, { category_id: 11 }),
    tx('2026-07-31', -2285.84),
  ];

  it('explains a zero month instead of showing bare zeroes', () => {
    renderTab({ transactions: julyOnly });

    expect(screen.getByText('No posted activity yet')).toBeInTheDocument();
    expect(screen.getByText(/August has just started/)).toBeInTheDocument();
  });

  it('shows the most recent posted transaction date', () => {
    renderTab({ transactions: julyOnly });

    expect(screen.getByText(/Last posted transaction: Jul 31/)).toBeInTheDocument();
  });

  it('keeps the spending value on screen rather than hiding it', () => {
    renderTab({ transactions: julyOnly });

    // The month totals now live in the secondary metric band, out of the
    // net-worth card, but they are still shown rather than suppressed.
    expect(screen.getByText('August spending')).toBeInTheDocument();
    // Spending is shown in plain ink, not as a red negative: it is not a verdict.
    expect(screen.getByText('August spending').closest('.metric-tile')).toHaveTextContent('$0.00');
    expect(screen.getByText('+$0.00 in')).toBeInTheDocument();
  });

  it('quotes last month as a labelled prior total, not a signed difference', () => {
    renderTab({ transactions: julyOnly });

    expect(screen.getByText('July spending')).toBeInTheDocument();
    expect(screen.getByText('July total: $2,285.84')).toBeInTheDocument();
    expect(screen.queryByText(/−\$2,285\.84 spending/)).not.toBeInTheDocument();
  });

  it('refuses to call the month empty when the transaction source failed', () => {
    renderTab({ transactions: [], failedSources: ['transactions'] });

    expect(screen.getByText('Activity may be incomplete')).toBeInTheDocument();
    expect(screen.queryByText('No transactions yet')).not.toBeInTheDocument();
  });

  it('qualifies the brief when any source failed', () => {
    renderTab({ transactions: [], failedSources: ['recurring'] });

    expect(screen.getByText('Some information could not be loaded')).toBeInTheDocument();
    // A failed recurring fetch says nothing about whether the month has
    // activity, so the hero is not falsely marked unknown.
    expect(screen.queryByText('Activity may be incomplete')).not.toBeInTheDocument();
  });
});

describe('OverviewTab — last year', () => {
  const link = () => screen.queryByRole('link', { name: 'Your 2026 on one page →' });
  const lastYear = [tx('2026-12-31', -20)];

  it('is offered in January, once there is a year to show', () => {
    renderTab({ transactions: lastYear, today: new Date(2027, 0, 1) });
    expect(link()).toHaveAttribute('href', '/year/2026');
  });

  it('is gone in February, and in a January with nothing behind it', () => {
    const { unmount } = renderTab({ transactions: lastYear, today: new Date(2027, 1, 1) });
    expect(link()).toBeNull();
    unmount();
    renderTab({ transactions: [tx('2027-01-01', -20)], today: new Date(2027, 0, 2) });
    expect(link()).toBeNull();
  });
});

describe('OverviewTab — quick actions', () => {
  it('no longer offers Transfer, Withdraw or Deposit', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)] });

    expect(screen.queryByRole('button', { name: 'Transfer' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Deposit' })).not.toBeInTheDocument();
  });

  it('replaces them with a current-status activity card', () => {
    renderTab({ transactions: [tx('2026-08-01', -20), tx('2026-08-02', -30)] });

    expect(screen.getByText('August activity')).toBeInTheDocument();
    expect(screen.getByText('transactions posted')).toBeInTheDocument();
    expect(screen.getByText('Last posted')).toBeInTheDocument();
    expect(screen.getByText('Aug 2')).toBeInTheDocument();
  });

  it('states a zero count in a quiet month without repeating the hero message', () => {
    renderTab({ transactions: [tx('2026-07-31', -40)] });

    expect(screen.getByText('0')).toBeInTheDocument();
    expect(screen.getByText('transactions posted')).toBeInTheDocument();
    // The explanation lives in exactly one place.
    expect(screen.getAllByText(/August has just started/).length).toBe(1);
  });
});

describe('OverviewTab — imported transaction review', () => {
  it('compresses to a success state when everything is categorized', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)] });

    expect(screen.getByText('All transactions categorized')).toBeInTheDocument();
    // The placeholder metadata is gone for good.
    expect(screen.queryByText(/Top none/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Savings 0%/i)).not.toBeInTheDocument();
  });

  it('counts older months too, because the queue it opens does', () => {
    renderTab({
      transactions: [tx('2026-08-01', -20), tx('2026-07-10', -5, { category_id: null })],
    });

    expect(screen.queryByText('All transactions categorized')).not.toBeInTheDocument();
    expect(screen.getByText('1 transaction needs a category')).toBeInTheDocument();
    expect(screen.getByText('1 from earlier months')).toBeInTheDocument();
  });

  it('keeps a route into the review even when nothing is outstanding', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)] });

    // Carries the tab, so the link lands on the review queue itself.
    expect(screen.getByText('Review →')).toHaveAttribute('href', '/transactions?tab=transactions');
  });

  it('expands with a clear action when imports are unresolved', () => {
    renderTab({
      transactions: [tx('2026-08-01', -20, { category_id: null }), tx('2026-07-02', -30, { category_id: null })],
    });

    const card = screen.getByText('2 transactions need a category').closest('a');
    expect(card).toHaveAttribute('href', '/transactions?tab=transactions');
    expect(card).toHaveTextContent('1 in August · 1 from earlier months');
  });
});

describe('OverviewTab — figures that are not known yet', () => {
  it('shows a dash for available to spend when the goals did not load, and still shows net worth', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)], failedSources: ['savings goals'] });

    expect(screen.getByText('Available to spend could not be worked out')).toBeInTheDocument();
    expect(screen.queryByText('$4,200.00', { selector: 'p.text-base' })).not.toBeInTheDocument();
    expect(document.querySelector('.value-display')).toHaveTextContent('$3,986.63');
  });

  it('shows a dash for net worth when holdings did not load', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)], failedSources: ['assets'] });

    expect(screen.getByText('Net worth could not be worked out')).toBeInTheDocument();
  });

  it('shows net worth while the transactions are still on their way', () => {
    render(<TabProvider><OverviewTab {...baseProps} pendingSources={['transactions']} /></TabProvider>);

    expect(document.querySelector('.value-display')).toHaveTextContent('$3,986.63');
    // Nothing below may talk about the month before its transactions are here.
    expect(screen.queryByText(/No transactions yet|No posted activity/)).not.toBeInTheDocument();
    expect(screen.queryByText('August spending')).not.toBeInTheDocument();
  });
});

describe('OverviewTab — credit cards', () => {
  it('renders a card balance as an amount owed', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)] });

    expect(screen.getByText('$213.37 owed')).toBeInTheDocument();
    expect(screen.getByText('$1,286.63 available')).toBeInTheDocument();
  });

  it('renders a cleared card as paid off', () => {
    renderTab({
      accounts: [accounts[0], { ...accounts[1], balance: 0 }],
      transactions: [tx('2026-08-01', -20)],
    });

    // Once on the account tile, once on the Cards metric — both correct.
    expect(screen.getAllByText('Paid off').length).toBeGreaterThan(0);
    expect(screen.getByText('Nothing outstanding')).toBeInTheDocument();
  });

  it('shows no Cards figure to someone without a credit card', () => {
    renderTab({ accounts: [accounts[0]], transactions: [tx('2026-08-01', -20)] });

    expect(screen.queryByText('Nothing outstanding')).not.toBeInTheDocument();
    expect(screen.queryByText('Paid off')).not.toBeInTheDocument();
  });
});

describe('OverviewTab — savings goals', () => {
  const goal = (overrides: Partial<SavingsGoal>): SavingsGoal => ({
    id: 1, user_id: 1, name: 'Education', target_amount: 10000,
    deadline: null, created_at: '', allocations: [], current_amount: 0, ...overrides,
  });

  it('marks a completed goal as complete, with a word not just a colour', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)], goals: [goal({ current_amount: 10000 })] });

    expect(screen.getByText('Complete')).toBeInTheDocument();
    expect(screen.getByText('100%')).toBeInTheDocument();
  });

  it('labels a partially funded goal as in progress', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)], goals: [goal({ current_amount: 4000 })] });

    expect(screen.getByText('In progress')).toBeInTheDocument();
    expect(screen.getByText('40%')).toBeInTheDocument();
  });

  it('announces status and progress without relying on the bar colour', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)], goals: [goal({ current_amount: 10000 })] });

    // The card is one link, and its name carries the whole status.
    expect(
      screen.getByRole('link', { name: /Education: Complete, 100 percent funded\. Open goal\./ }),
    ).toBeInTheDocument();
  });

  it('caps the bar at full for an overfunded goal but reports the real figure', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)], goals: [goal({ current_amount: 12500 })] });

    expect(screen.getByText('125%')).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: /125 percent funded/ }),
    ).toBeInTheDocument();
  });

  it('opens the Savings tab scrolled to the goal that was clicked', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)], goals: [goal({ id: 7, current_amount: 4000 })] });

    expect(screen.getByRole('link', { name: /Education/ }))
      .toHaveAttribute('href', '/portfolio?tab=savings&focusGoal=7');
  });
});

describe('OverviewTab — net worth hero', () => {
  it('states the timeframe behind the change', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)] });

    expect(screen.getByText('Since June 2026')).toBeInTheDocument();
  });

  it('explains itself when there is not enough history for a trend', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)], snapshots: [] });

    expect(screen.getByText('Not enough history yet')).toBeInTheDocument();
    expect(screen.getByText(/two months of history/)).toBeInTheDocument();
  });

  it('renames Spendable and offers a definition', () => {
    renderTab({ transactions: [tx('2026-08-01', -20)] });

    expect(screen.getByText('Available to spend')).toBeInTheDocument();
    expect(screen.queryByText('Spendable')).not.toBeInTheDocument();
    expect(screen.getByLabelText('What available to spend means')).toBeInTheDocument();
  });

  it('keeps holdings out of the net-worth card entirely', () => {
    renderTab({
      transactions: [tx('2026-08-01', -20)],
      assets: [
        { id: 1, user_id: 1, name: 'Car', type: 'vehicle', asset_class: 'physical', quantity: null, value_per_unit: null, total_value: 8000, currency: 'USD', purchase_date: null, created_at: '', updated_at: '' },
      ],
    });

    // They are secondary metrics with their own destination, not tiles inside
    // a card whose headline figure excludes them.
    const investments = screen.getByText('Investments').closest('a');
    expect(investments).toHaveAttribute('href', '/portfolio');
    expect(screen.getByText('+ $8,000.00 in assets')).toBeInTheDocument();
  });
});

describe('OverviewTab — morning brief', () => {
  it('comes right after net worth and the month strip', () => {
    const { container } = renderTab({ transactions: [tx('2026-08-01', -20)] });

    const sections = Array.from(container.querySelectorAll('section'));
    expect(sections[0]).toHaveAttribute('aria-labelledby', 'overview-net-worth-label');
    const brief = sections.findIndex(section => section.getAttribute('aria-labelledby') === 'morning-brief-heading');
    expect(brief).toBeGreaterThan(0);
    // First of the sections below the strip.
    expect(sections.slice(1, brief).every(section => !section.closest('.metric-strip'))).toBe(true);
  });

  it('leads with unresolved imports and links to the review', () => {
    renderTab({ transactions: [tx('2026-08-01', -20, { category_id: null })] });

    expect(screen.getByText('1 transaction still needs a category')).toBeInTheDocument();
    expect(screen.getByText('Review')).toHaveAttribute('href', '/transactions?tab=transactions');
  });

  it('admits a quiet morning instead of manufacturing an observation', () => {
    // A single categorized transaction, no goals, no bills, no history to
    // compare against — genuinely nothing to report.
    renderTab({ transactions: [tx('2026-08-01', -20)], accounts: [accounts[0]] });

    expect(screen.getByText('Nothing needs your attention this morning.')).toBeInTheDocument();
  });

  it('shows at most four lines', () => {
    const { container } = renderTab({
      transactions: [tx('2026-08-01', -20, { category_id: null })],
      failedSources: ['recurring'],
      goals: [{
        id: 1, user_id: 1, name: 'Education', target_amount: 10000,
        deadline: null, created_at: '', allocations: [], current_amount: 3000,
      }],
    });

    const brief = container.querySelector('section[aria-labelledby="morning-brief-heading"]');
    expect(brief?.querySelectorAll('li').length).toBeLessThanOrEqual(4);
  });
});

describe('OverviewTab — payday', () => {
  const line = { id: 1, goal_id: 2, goal_name: 'Trip', amount: '100.00', account_id: null, account_name: null, done: false, set_aside: false };
  const plan = (done = false, over: Partial<PaycheckPlan> = {}): PaycheckPlan => ({
    configured: true, notify: true, sources: [{ merchant_key: 'philips', name: 'PHILIPS' }], lines: [line], suggested_sources: [],
    gap_days: 14, paydays_per_month: '2.17',
    latest: {
      date: '2026-07-31', amount: '1000.00', deposits: [{ name: 'PHILIPS', amount: '1000.00', account_id: 1 }], next_payday: '2026-08-14',
      bills: [], bills_total: '0', lines: [{ ...line, done }], planned_total: '100', free: '900.00',
    },
    ...over,
  });
  const pay = [tx('2026-07-31', 1000, { category_id: 11, description: 'PHILIPS' })];
  const page = (over: object) => (
    <TabProvider><OverviewTab {...baseProps} transactions={pay} onPaycheckPlanChange={vi.fn()} {...over} /></TabProvider>
  );
  const heading = () => screen.queryByRole('heading', { name: /Payday Jul 31/ });

  it('shows the card in place of the brief line about the same money', async () => {
    render(page({ paycheckPlan: plan() }));
    expect(await screen.findByRole('heading', { name: /Payday Jul 31/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mark Trip done' })).toBeInTheDocument();
    expect(screen.queryByText(/arrived on Friday/)).not.toBeInTheDocument();
  });

  it('keeps the row just ticked until the page is left', async () => {
    const { rerender, unmount } = render(page({ paycheckPlan: plan() }));
    await screen.findByRole('button', { name: 'Mark Trip done' });
    rerender(page({ paycheckPlan: plan(true) }));
    expect(screen.getByRole('button', { name: 'Undo Trip' })).toBeInTheDocument();
    rerender(page({ paycheckPlan: plan(true, { dismissed_payday: '2026-07-31' }) }));
    expect(heading()).not.toBeInTheDocument();
    unmount();
    render(page({ paycheckPlan: plan(true) }));
    expect(heading()).not.toBeInTheDocument();
  });

  it('never holds back the hero while the plan is on its way', () => {
    render(page({ pendingSources: ['paycheck plan'] }));
    expect(document.querySelector('.value-display')).toHaveTextContent('$3,986.63');
    expect(heading()).not.toBeInTheDocument();
  });

  it('without a plan shows no card, only a way to make one', () => {
    render(page({ paycheckPlan: plan(false, { configured: false, latest: null }) }));
    expect(heading()).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Plan it' })).toHaveAttribute('href', '/portfolio?tab=savings');
  });
});
