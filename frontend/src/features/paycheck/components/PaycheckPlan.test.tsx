import { vi, type Mock } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import PaycheckPlanCard, { daysUntil } from './PaycheckPlanCard';
import PaycheckPlanSheet from './PaycheckPlanSheet';
import { MemoryRouter } from 'react-router-dom';
import { answerPayer, dismissPayday, savePaycheckPlan, tickPaycheckLine, untickPaycheckLine } from '../../../utils/api';
import type { Account, PaycheckPlan, PaydayLine, PlanTarget, SavingsGoal } from '../../../types';

vi.mock('../../../utils/api', () => ({
  __esModule: true,
  savePaycheckPlan: vi.fn(),
  tickPaycheckLine: vi.fn(),
  untickPaycheckLine: vi.fn(),
  answerPayer: vi.fn(),
  dismissPayday: vi.fn(),
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), confirm: vi.fn() }));
vi.mock('../../../context/ToastContext', () => ({ useToast: () => toast }));

const TODAY = new Date(2026, 10, 10);

const accounts = [
  { id: 47, user_id: 1, name: 'Spend', type: 'checking', balance: 693.28, credit_limit: null, currency: 'USD', created_at: '', updated_at: '' },
  { id: 52, user_id: 1, name: 'Home', type: 'cash', balance: 4910, credit_limit: null, currency: 'USD', created_at: '', updated_at: '' },
  { id: 49, user_id: 1, name: 'VentureOne', type: 'credit_card', balance: -384.92, credit_limit: 2750, currency: 'USD', created_at: '', updated_at: '' },
] as Account[];

const goals = [
  { id: 2, user_id: 1, name: 'Summer 2027', target_amount: 20000, deadline: '2027-06-30', created_at: '', allocations: [], current_amount: 4910 },
  { id: 4, user_id: 1, name: 'Trip', target_amount: 2500, deadline: '2026-12-31', created_at: '', allocations: [], current_amount: 1000 },
] as SavingsGoal[];

const suggestions = [
  { merchant_key: 'philips', name: 'PHILIPS', count: 11, typical_amount: '1835.29', gap_days: 14 },
  { merchant_key: 'passavant', name: 'Passavant', count: 18, typical_amount: '1187.06', gap_days: 14 },
];

const unconfigured: PaycheckPlan = {
  configured: false, notify: true, sources: [], lines: [], suggested_sources: suggestions,
  gap_days: 14, paydays_per_month: '2.17', latest: null,
};

const line = { id: 11, goal_id: 2, goal_name: 'Summer 2027', amount: '1500.00', account_id: 52, account_name: 'Home' };

const configured = (overrides: Partial<PaycheckPlan['latest'] & object> = {}, lineState = { done: false, set_aside: false }): PaycheckPlan => ({
  configured: true, notify: true,
  sources: [{ merchant_key: 'philips', name: 'PHILIPS' }, { merchant_key: 'passavant', name: 'Passavant' }],
  lines: [line], suggested_sources: suggestions, gap_days: 14, paydays_per_month: '2.17',
  latest: {
    date: '2026-11-07', amount: '3022.35',
    deposits: [{ name: 'PHILIPS', amount: '1835.29', account_id: 47 }, { name: 'Passavant', amount: '1187.06', account_id: 47 }],
    next_payday: '2026-11-21',
    bills: [
      { name: 'Spotify', amount: '7.48', date: '2026-11-09', paid: true },
      { name: 'Planet Fitness', amount: '25.40', date: '2026-11-18', paid: false },
    ],
    bills_total: '32.88',
    lines: [{ ...line, ...lineState }],
    planned_total: '1500.00',
    free: '1489.47',
    ...overrides,
  },
});

const renderCard = (plan: PaycheckPlan | null, handlers: { onPlanChange?: Mock; onGoalsChanged?: Mock } = {}) =>
  render(
    <PaycheckPlanCard plan={plan} goals={goals} accounts={accounts} today={TODAY}
      onPlanChange={handlers.onPlanChange ?? vi.fn()} onGoalsChanged={handlers.onGoalsChanged ?? vi.fn()} />,
  );

describe('PaycheckPlanCard', () => {
  it('offers to set up, naming the payers that look like paychecks', () => {
    renderCard(unconfigured);
    expect(screen.getByText(/PHILIPS and Passavant look like paychecks/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Set up the plan' })).toBeInTheDocument();
  });

  it('works the latest payday through the plan', () => {
    renderCard(configured());

    expect(screen.getByRole('heading', { name: /payday nov 7 \$3,022\.35/i })).toBeInTheDocument();
    expect(screen.getByText('Next payday Nov 21, in 11 days')).toBeInTheDocument();
    expect(screen.getByText('$32.88')).toBeInTheDocument();
    expect(screen.getByText('Into Home')).toBeInTheDocument();
    expect(screen.getByText('$1,489.47')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /bills before nov 21/i }));
    expect(screen.getByText('Spotify · paid Nov 9')).toBeInTheDocument();
    expect(screen.getByText('Planet Fitness · due Nov 18')).toBeInTheDocument();
  });

  it('ticking sets the money aside and reloads the goals', async () => {
    const onPlanChange = vi.fn();
    const onGoalsChanged = vi.fn();
    (tickPaycheckLine as Mock).mockResolvedValue({ data: configured({}, { done: true, set_aside: true }) });
    renderCard(configured(), { onPlanChange, onGoalsChanged });

    fireEvent.click(screen.getByRole('button', { name: 'Mark Summer 2027 done' }));

    await waitFor(() => expect(tickPaycheckLine).toHaveBeenCalledWith('2026-11-07', 11, true));
    expect(onPlanChange).toHaveBeenCalled();
    expect(onGoalsChanged).toHaveBeenCalled();
  });

  it('says when the account does not hold the money yet, and can mark it done only', async () => {
    (tickPaycheckLine as Mock)
      .mockRejectedValueOnce({ response: { status: 409, data: { detail: { message: 'Home has $0.00 not set aside yet.', available: '0' } } } })
      .mockResolvedValueOnce({ data: configured({}, { done: true, set_aside: false }) });
    const onGoalsChanged = vi.fn();
    renderCard(configured(), { onGoalsChanged });

    fireEvent.click(screen.getByRole('button', { name: 'Mark Summer 2027 done' }));
    expect(await screen.findByText('Home has $0.00 not set aside yet.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mark done without setting aside' }));
    await waitFor(() => expect(tickPaycheckLine).toHaveBeenLastCalledWith('2026-11-07', 11, false));
    expect(onGoalsChanged).not.toHaveBeenCalled();
  });

  it('undoes a tick', async () => {
    (untickPaycheckLine as Mock).mockResolvedValue({ data: configured() });
    const onGoalsChanged = vi.fn();
    renderCard(configured({}, { done: true, set_aside: true }), { onGoalsChanged });

    expect(screen.getByText('Set aside in Home')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo Summer 2027' }));

    await waitFor(() => expect(untickPaycheckLine).toHaveBeenCalledWith('2026-11-07', 11));
    expect(onGoalsChanged).toHaveBeenCalled();
  });

  it('warns when the plan asks for more than the paycheck', () => {
    renderCard(configured({ free: '-210.00' }));
    expect(screen.getByText('−$210.00')).toBeInTheDocument();
    expect(screen.getByText(/asks for more than this paycheck/)).toBeInTheDocument();
  });

  it('renders nothing while the plan is unavailable', () => {
    const { container } = renderCard(null);
    expect(container).toBeEmptyDOMElement();
  });
});

const target = (over: Partial<PlanTarget['years'][number]> = {}): PlanTarget => ({
  account_id: 60, name: 'Fidelity Roth IRA', kind_label: 'Roth IRA',
  years: [{ year: 2026, limit_estimated: false, remaining: '2000', over: '0', deadline: '2027-04-15', suggested: '181', paydays_left: 11, ...over }],
});
const rothLine = (over: Partial<PaydayLine> = {}): PaydayLine => ({
  id: 12, goal_id: null, investment_account_id: 60, goal_name: 'Fidelity Roth IRA', amount: '300.00',
  account_id: null, account_name: null, done: false, set_aside: false, deposited: '0', ...over,
});

describe('a line into a retirement account', () => {
  const show = (line: PaydayLine, years = target()) => render(
    <MemoryRouter>
      <PaycheckPlanCard plan={{ ...configured({ lines: [line] }), investment_targets: [years] }} goals={goals} accounts={accounts}
        today={TODAY} onPlanChange={vi.fn()} onGoalsChanged={vi.fn()} />
    </MemoryRouter>,
  );

  it('has no button to tick and points to Review until the deposit is in', () => {
    show(rothLine());
    expect(screen.queryByRole('button', { name: /Fidelity Roth IRA/ })).not.toBeInTheDocument();
    expect(screen.getByText('Done when its deposit is added')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review the deposit into Fidelity Roth IRA' })).toHaveAttribute('href', '/transactions?tab=transactions');
  });

  it('shows a partial deposit and the finished one', () => {
    const { unmount } = show(rothLine({ deposited: '100.00' }));
    expect(screen.getByText(/of/, { selector: 'p.truncate' })).toHaveTextContent('$100.00 of $300.00 put in');
    unmount();
    show(rothLine({ deposited: '300.00', done: true }));
    expect(screen.getByText(/put in/)).toHaveTextContent('$300.00 put in');
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('warns when what is left of the line is more than the room', () => {
    const { unmount } = show(rothLine(), target({ remaining: '200' }));
    expect(screen.getByText(/Only \$200\.00 of room is left for 2026/)).toBeInTheDocument();
    unmount();
    show(rothLine({ deposited: '100' }), target({ remaining: '200' }));
    expect(screen.queryByText(/room is left/)).not.toBeInTheDocument();
  });
});

describe('questions about payers', () => {
  const clinic = { merchant_key: 'clinic', name: 'New Clinic', count: 2, typical_amount: '900', gap_days: 14, last_on: '2026-11-09' };

  it('adds a new payer, or remembers that it is not a paycheck, with one tap', async () => {
    const onPlanChange = vi.fn();
    (answerPayer as Mock).mockResolvedValue({ data: configured() });
    renderCard({ ...configured(), new_payers: [clinic] }, { onPlanChange });

    expect(screen.getByText('New regular deposit from New Clinic. Is this a paycheck?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, add it: New Clinic' }));
    await waitFor(() => expect(answerPayer).toHaveBeenCalledWith(clinic, 'paycheck'));
    expect(onPlanChange).toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Not a paycheck: New Clinic' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Not a paycheck: New Clinic' }));
    await waitFor(() => expect(answerPayer).toHaveBeenLastCalledWith(clinic, 'not_paycheck'));
  });

  it('offers to take out a payer that went quiet', async () => {
    (answerPayer as Mock).mockResolvedValue({ data: configured() });
    const quiet = { merchant_key: 'philips', name: 'PHILIPS', last_on: '2026-09-20' };
    renderCard({ ...configured(), quiet_payers: [quiet] });
    expect(screen.getByText('PHILIPS has not paid since Sep 20. Take it out of the plan?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Take it out: PHILIPS' }));
    await waitFor(() => expect(answerPayer).toHaveBeenCalledWith(quiet, 'retire'));
  });

  it('shows only the question on the Dashboard when no payday is current', () => {
    render(<PaycheckPlanCard dashboard="question" plan={{ ...configured(), new_payers: [clinic] }} goals={goals} accounts={accounts}
      today={TODAY} onPlanChange={vi.fn()} onGoalsChanged={vi.fn()} />);
    expect(screen.getByText(/Is this a paycheck/)).toBeInTheDocument();
    expect(screen.queryByText('Left from this paycheck')).not.toBeInTheDocument();
  });
});

it('can be put away on the Dashboard only', async () => {
  (dismissPayday as Mock).mockResolvedValue({ data: configured() });
  const { unmount } = renderCard(configured());
  expect(screen.queryByRole('button', { name: 'Hide this payday' })).not.toBeInTheDocument();
  unmount();
  render(<PaycheckPlanCard dashboard="split" plan={configured()} goals={goals} accounts={accounts} today={TODAY}
    onPlanChange={vi.fn()} onGoalsChanged={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Hide this payday' }));
  await waitFor(() => expect(dismissPayday).toHaveBeenCalledWith('2026-11-07'));
});

it('undoes a tick on the payday it was made for', async () => {
  (untickPaycheckLine as Mock).mockResolvedValue({ data: configured() });
  renderCard(configured({ lines: [{ ...line, done: true, set_aside: false, ticked_on: '2026-11-08' }] }));
  fireEvent.click(screen.getByRole('button', { name: 'Undo Summer 2027' }));
  await waitFor(() => expect(untickPaycheckLine).toHaveBeenCalledWith('2026-11-08', 11));
});

describe('PaycheckPlanSheet', () => {
  it('puts an amount into a retirement account from the suggested pace', async () => {
    (savePaycheckPlan as Mock).mockResolvedValue({ data: configured() });
    render(<PaycheckPlanSheet isOpen onClose={vi.fn()} plan={{ ...unconfigured, investment_targets: [target()] }} goals={goals}
      accounts={accounts} onSaved={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: '$181 fills 2026 by Apr 15, 2027' }));
    expect(screen.getByLabelText('Fidelity Roth IRA')).toHaveValue(181);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Fidelity Roth IRA'), { target: { value: '300' } });
    expect(screen.getByRole('status')).toHaveTextContent('At this amount you reach the 2026 limit after 6 paydays.');
    fireEvent.change(screen.getByLabelText('Fidelity Roth IRA'), { target: { value: '2500' } });
    expect(screen.getByRole('status')).toHaveTextContent('Only $2,000.00 of room is left for 2026.');
    fireEvent.change(screen.getByLabelText('Fidelity Roth IRA'), { target: { value: '300' } });

    fireEvent.click(screen.getByRole('checkbox', { name: /Passavant/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save plan' }));
    await waitFor(() => expect(savePaycheckPlan).toHaveBeenCalledWith({
      sources: [{ merchant_key: 'philips', name: 'PHILIPS' }],
      lines: [{ investment_account_id: 60, amount: 300 }],
      notify: true,
      not_paychecks: [{ merchant_key: 'passavant', name: 'Passavant' }],
    }));
  });


  it('starts with the suggested payers ticked and saves what was entered', async () => {
    (savePaycheckPlan as Mock).mockResolvedValue({ data: configured() });
    const onSaved = vi.fn();
    render(<PaycheckPlanSheet isOpen onClose={vi.fn()} plan={unconfigured} goals={goals} accounts={accounts} onSaved={onSaved} />);

    expect(screen.getByRole('checkbox', { name: /PHILIPS/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Passavant/ })).toBeChecked();
    // Cards cannot hold goal money.
    const accountsFor = within(screen.getByRole('combobox', { name: 'Account for Summer 2027' })).getAllByRole('option').map(o => o.textContent);
    expect(accountsFor).toEqual(['No account', 'Spend', 'Home']);

    fireEvent.change(screen.getByLabelText('Summer 2027'), { target: { value: '1500' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Account for Summer 2027' }), { target: { value: '52' } });
    expect(screen.getByText('$1,500.00 a payday to goals, about $3,255.00 a month.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save plan' }));

    await waitFor(() => expect(savePaycheckPlan).toHaveBeenCalledWith({
      sources: [{ merchant_key: 'philips', name: 'PHILIPS' }, { merchant_key: 'passavant', name: 'Passavant' }],
      lines: [{ goal_id: 2, amount: 1500, account_id: 52 }],
      notify: true,
    }));
    expect(onSaved).toHaveBeenCalled();
  });

  it('keeps an existing plan as it was saved', () => {
    render(<PaycheckPlanSheet isOpen onClose={vi.fn()} plan={{ ...configured(), sources: [{ merchant_key: 'philips', name: 'PHILIPS' }] }}
      goals={goals} accounts={accounts} onSaved={vi.fn()} />);

    expect(screen.getByRole('checkbox', { name: /PHILIPS/ })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /Passavant/ })).not.toBeChecked();
    expect(screen.getByLabelText('Summer 2027')).toHaveValue(1500);
  });
});

describe('daysUntil', () => {
  it('counts calendar days from today', () => {
    expect(daysUntil('2026-11-21', TODAY)).toBe(11);
    expect(daysUntil('2026-11-10', TODAY)).toBe(0);
    expect(daysUntil('2026-11-07', TODAY)).toBe(-3);
  });
});
