import { vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import type { SavingsGoal } from '../../../types';
import { describeGoalProgress } from '../../portfolio/calculations/goals';
import GoalItem from './GoalItem';

vi.mock('react-router-dom', async () => {
  const react = await vi.importActual<typeof import('react')>('react');
  return {
    Link: ({ to, children, ...rest }: { to: string; children: import('react').ReactNode }) =>
      react.createElement('a', { href: to, ...rest }, children),
  };
});

vi.mock('../../../context/ToastContext', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn(), info: vi.fn(), confirm: vi.fn() }) }));

/**
 * A goal in the list, opened.
 *
 * Every pace state gets a test, because the label is the whole product here:
 * the arithmetic is covered in `goals.test.ts`, and what matters at this layer
 * is that the goal says the right thing, withholds what it cannot support, and
 * never contradicts itself.
 */

const TODAY = new Date(2026, 7, 3);

let nextId = 1;
const goal = (overrides: Partial<SavingsGoal> = {}): SavingsGoal => ({
  id: nextId++,
  user_id: 1,
  name: 'Summer 2027',
  target_amount: 12000,
  deadline: null,
  created_at: '',
  allocations: [],
  current_amount: 0,
  ...overrides,
});

const renderGoal = (
  g: SavingsGoal,
  averageMonthlySaved: number | null = 500,
  averageMonths = 6,
  props: Partial<React.ComponentProps<typeof GoalItem>> = {},
) => {
  const progress = describeGoalProgress(g, { today: TODAY, averageMonthlySaved, averageMonths });
  const onSetAside = vi.fn();
  const onSpend = vi.fn();
  const onRemove = vi.fn();
  const none = vi.fn();
  const view = render(
    <GoalItem
      progress={progress} position={1} count={1} isOpen onToggle={none} onMove={none} onEdit={none} onPay={none} onChanged={none}
      onSetAside={onSetAside} onSpend={onSpend} onRemove={onRemove} {...props}
    />,
  );
  return { ...view, onSetAside, onSpend, onRemove, progress };
};

describe('pace states', () => {
  it('shows Complete for a funded goal, calmly', () => {
    renderGoal(goal({ current_amount: 12000 }));

    expect(screen.getByText('Complete')).toBeInTheDocument();
    expect(screen.getByText('Fully funded.')).toBeInTheDocument();
    // Nothing left to chase, so the schedule facts are gone.
    expect(screen.queryByText('Needed monthly')).not.toBeInTheDocument();
  });

  it('shows Overfunded with the true percentage', () => {
    renderGoal(goal({ current_amount: 15000 }));

    expect(screen.getByText('Overfunded')).toBeInTheDocument();
    expect(screen.getByText('125%')).toBeInTheDocument();
  });

  it('caps the bar at full while reporting past 100%', () => {
    renderGoal(goal({ current_amount: 15000 }));

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
  });

  it('shows Ahead of schedule', () => {
    renderGoal(goal({ deadline: '2027-08-03' }), 2000);

    expect(screen.getByText('Ahead of schedule')).toBeInTheDocument();
  });

  it('shows On track', () => {
    // 12 months to Aug 2027 → $1,000/month needed.
    renderGoal(goal({ deadline: '2027-08-03' }), 1000);

    expect(screen.getByText('On track')).toBeInTheDocument();
  });

  it('shows Behind schedule without alarming language', () => {
    renderGoal(goal({ deadline: '2027-08-03' }), 400);

    expect(screen.getByText('Behind schedule')).toBeInTheDocument();
    expect(screen.getByText(/Your recent rate is below what this goal needs/)).toBeInTheDocument();
  });

  it('reports a passed target date without blame, and points at the fix', () => {
    renderGoal(goal({ deadline: '2026-01-01' }));

    expect(screen.getByText('Target date passed')).toBeInTheDocument();
    expect(screen.getByText(/Adjusting the date keeps the goal useful/)).toBeInTheDocument();
  });

  it('treats a missing target date as normal, not a problem', () => {
    renderGoal(goal({ current_amount: 3000 }));

    expect(screen.getByText('No target date')).toBeInTheDocument();
    expect(screen.getByText(/no schedule to measure against/)).toBeInTheDocument();
  });

  it('says when there is not enough history to judge a pace', () => {
    renderGoal(goal({ deadline: '2027-08-03' }), 1000, 1);

    expect(screen.getByText('Not enough history')).toBeInTheDocument();
    expect(screen.getByText(/3 completed months/)).toBeInTheDocument();
  });
});

describe('schedule facts', () => {
  it('shows the required monthly contribution when a future date exists', () => {
    renderGoal(goal({ deadline: '2027-08-03' }), 1000);

    expect(screen.getByText('Needed monthly')).toBeInTheDocument();
    expect(screen.getByText('$1,000.00')).toBeInTheDocument();
  });

  it('withholds it without a target date', () => {
    renderGoal(goal({ current_amount: 3000 }));

    expect(screen.queryByText('Needed monthly')).not.toBeInTheDocument();
  });

  it('withholds it once the date has passed', () => {
    renderGoal(goal({ deadline: '2026-01-01' }));

    expect(screen.queryByText('Needed monthly')).not.toBeInTheDocument();
  });

  it('shows a projected completion when the history supports one', () => {
    renderGoal(goal({ current_amount: 2000 }), 1000);

    expect(screen.getByText('Reached in')).toBeInTheDocument();
    expect(screen.getByText('June 2027')).toBeInTheDocument();
  });

  it('withholds the projection on a thin history', () => {
    renderGoal(goal({ current_amount: 2000 }), 1000, 2);

    expect(screen.queryByText('Reached in')).not.toBeInTheDocument();
  });

  it('withholds the projection when it would contradict the pace label', () => {
    // Needs $2,222/month, saving $2,000 — behind, yet the projection rounds
    // into the same month as the target. Showing both reads as nonsense.
    renderGoal(goal({ target_amount: 20000, deadline: '2027-06-01' }), 2000);

    expect(screen.getByText('Behind schedule')).toBeInTheDocument();
    expect(screen.queryByText('Reached in')).not.toBeInTheDocument();
  });

  it('shows the projection when it genuinely differs from the target', () => {
    renderGoal(goal({ target_amount: 20000, deadline: '2027-06-01' }), 800);

    expect(screen.getByText('Reached in')).toBeInTheDocument();
  });

  it('always shows what remains on an unfinished goal', () => {
    renderGoal(goal({ current_amount: 4000 }));

    expect(screen.getByText('$8,000.00 still to save')).toBeInTheDocument();
  });
});

describe('allocation links', () => {
  const accounts = [
    { id: 3, account_id: 3, account_name: 'Emergency Fund', amount: 4000 },
    { id: 4, account_id: 4, account_name: 'Everyday', amount: 500 },
  ];

  it('lists the accounts the money actually sits in', () => {
    renderGoal(goal({ current_amount: 4500, allocations: accounts }));

    expect(screen.getByText('Set aside in')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Emergency Fund: \$4,000\.00 set aside/ })).toBeInTheDocument();
  });

  it('links each one to its filtered timeline', () => {
    renderGoal(goal({ current_amount: 4500, allocations: accounts }));

    expect(screen.getByRole('link', { name: /Emergency Fund/ }))
      .toHaveAttribute('href', '/transactions?tab=list&account=3');
  });

  it('says nothing about allocations when there are none', () => {
    renderGoal(goal());

    expect(screen.queryByText('Set aside in')).not.toBeInTheDocument();
  });

  it('keeps allocation chips touch-sized', () => {
    renderGoal(goal({ current_amount: 4500, allocations: accounts }));

    const link = screen.getByRole('link', { name: /Emergency Fund/ });
    expect(link.getAttribute('style')).toContain('min-height');
  });
});

describe('actions', () => {
  it('offers setting money aside', () => {
    const { onSetAside } = renderGoal(goal());

    fireEvent.click(screen.getByRole('button', { name: 'Set money aside' }));
    expect(onSetAside).toHaveBeenCalled();
  });

  it('offers to spend even with nothing set aside: the purchase still counts as used', () => {
    const { onSpend } = renderGoal(goal());

    fireEvent.click(screen.getByRole('button', { name: 'Spend from goal' }));
    expect(onSpend).toHaveBeenCalled();
  });

  it('names the destructive action for assistive tech and keeps it quiet', () => {
    const { onRemove } = renderGoal(goal());

    const del = screen.getByRole('button', { name: 'Delete goal Summer 2027' });
    fireEvent.click(del);
    expect(onRemove).toHaveBeenCalled();

    // Plain text, not a filled or outlined control.
    expect(del.className).not.toContain('btn-gradient');
    expect(del.className).not.toContain('rounded-lg');
  });
});

describe('accessibility and privacy', () => {
  it('exposes progress and pace on the bar itself', () => {
    renderGoal(goal({ current_amount: 3000, deadline: '2027-08-03' }), 1000);

    expect(
      // $9,000 over 12 months needs $750/month; saving $1,000 is ahead.
      screen.getByRole('progressbar', { name: /Summer 2027: In progress, 25 percent of \$12,000\.00\. Ahead of schedule\./ }),
    ).toBeInTheDocument();
  });

  it('states status in words as well as colour', () => {
    renderGoal(goal({ deadline: '2027-08-03' }), 400);

    // The pace chip is text; a colour-blind or greyscale reader loses nothing.
    expect(screen.getByText('Behind schedule')).toBeInTheDocument();
  });

  it('puts the blur hook on money and leaves the explanation readable', () => {
    renderGoal(goal({ current_amount: 3000, deadline: '2027-08-03' }), 400);

    expect(screen.getByText('$3,000.00 set aside').parentElement!.className).toContain('tabular-nums');
    expect(screen.getByText(/Your recent rate is below/).className).not.toContain('tabular-nums');
  });
});

describe('edge cases', () => {
  it('does not print a percentage for a goal with no target', () => {
    renderGoal(goal({ target_amount: 0, current_amount: 100 }));

    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('never shows a negative remaining', () => {
    renderGoal(goal({ current_amount: 20000 }));

    expect(screen.queryByText('Needed monthly')).not.toBeInTheDocument();
    expect(screen.getByText('Overfunded')).toBeInTheDocument();
  });
});

describe('a goal that paid for something', () => {
  // The owner's own example: a 5,000 trip with 2,000 set aside, and a 500 flight.
  const trip = (over: Partial<SavingsGoal> = {}) => goal({
    name: 'Trip', target_amount: 5000, current_amount: 1500, set_aside_amount: 1500, used_amount: 500, progress_amount: 2000, remaining_amount: 3000, spend_count: 0, ...over,
  });

  it('shows used, set aside and still to save, each with its own mark', () => {
    renderGoal(trip());

    expect(screen.getByText('$500.00 used')).toBeInTheDocument();
    expect(screen.getByText('$1,500.00 set aside')).toBeInTheDocument();
    expect(screen.getByText('$3,000.00 still to save')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');
  });

  it('never counts money used from an emergency fund as progress', () => {
    renderGoal(goal({ is_emergency_fund: true, target_amount: 5000, current_amount: 4000, set_aside_amount: 4000, used_amount: 1000, progress_amount: 4000, remaining_amount: 1000 }));

    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '80');
    expect(screen.getByText('$1,000.00 still to save')).toBeInTheDocument();
    expect(screen.getByText('$1,000.00 used from it so far')).toBeInTheDocument();
  });

  it('says what is held for the card', () => {
    renderGoal(trip({ card_holds: [{ card_account_id: 9, card_name: 'Visa', amount: 500 }] }));

    expect(screen.getByText('$500.00').parentElement).toHaveTextContent('$500.00 held for your card payment');
    expect(screen.getByRole('button', { name: 'Visa is already paid' })).toBeInTheDocument();
  });

  it('is archived rather than deleted once it has paid', () => {
    renderGoal(trip({ spend_count: 1 }));

    expect(screen.getByRole('button', { name: 'Archive goal Trip' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delete/ })).not.toBeInTheDocument();
  });

  it('keeps a refund that is not one put away on this device', () => {
    const refund = { goal_id: 1, goal_name: 'Trip', spend_id: 4, transaction_id: 77, amount: 100, date: '2026-08-01', description: 'DELTA AIR', purchase_description: 'Delta', purchase_date: '2026-07-20', likely: true };
    const first = renderGoal(trip({ refund_suggestions: [refund] }));
    expect(screen.getByText(/came back from DELTA AIR/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'No, DELTA AIR is not a refund' }));
    expect(screen.queryByText(/came back from/)).not.toBeInTheDocument();
    first.unmount();

    renderGoal(trip({ refund_suggestions: [refund] }));
    expect(screen.queryByText(/came back from/)).not.toBeInTheDocument();
  });

  it('shows the trip total beside what is used and set aside', () => {
    renderGoal(trip({ collection_id: 3, collection_name: 'Spain', collection_total: 1240 }));

    const line = screen.getByRole('link', { name: 'Spain' }).parentElement;
    expect(line).toHaveTextContent('Spain cost $1,240.00 in total, $500.00 paid from this goal, $1,500.00 still set aside.');
  });
});
