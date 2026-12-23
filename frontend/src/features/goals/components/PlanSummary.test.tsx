import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import PlanSummary from './PlanSummary';
import { planGoals } from '../../portfolio/calculations/goalPlan';
import { summariseGoals } from '../../portfolio/calculations/goals';
import type { SavingsGoal } from '../../../types';

const TODAY = new Date(2026, 10, 10);

const goal = (id: number, name: string, target: number, saved: number, deadline: string | null, extra: Partial<SavingsGoal> = {}): SavingsGoal => ({
  id, user_id: 1, name, target_amount: target, current_amount: saved, deadline, priority: id,
  created_at: '', allocations: [], ...extra,
});

// The live account's four goals.
const goals = [
  goal(1, 'Emergency Funds', 5000, 500, '2026-07-01', { is_emergency_fund: true }),
  goal(2, 'Summer 2027', 20000, 4910, '2027-06-30'),
  goal(3, 'Education', 8000, 2500.04, '2027-01-31'),
  goal(4, 'Trip', 2500, 1000, '2026-12-31'),
];

const plan = (ordered = goals, saving: number | null = 783) =>
  planGoals({ goals: ordered, monthlySaving: saving, today: TODAY });

describe('PlanSummary', () => {
  it('states the gap once', () => {
    render(<PlanSummary plan={plan()} />);

    expect(screen.getByText('$6,405.69')).toBeInTheDocument();
    expect(screen.getByText('$783.00')).toBeInTheDocument();
    expect(screen.getByText(/not every goal can make its date/i)).toBeInTheDocument();
  });

  it('is honest when there is no saving history yet', () => {
    render(<PlanSummary plan={plan(goals, null)} />);
    expect(screen.getByText(/not enough saving history yet/i)).toBeInTheDocument();
  });

  it('tells apart no history from history showing nothing kept', () => {
    render(<PlanSummary plan={plan(goals, -250)} />);
    expect(screen.getByText(/spent about what you earned/i)).toBeInTheDocument();
    expect(screen.queryByText(/not enough saving history/i)).not.toBeInTheDocument();
  });

  it('says retirement money is not for goals', () => {
    render(<PlanSummary plan={planGoals({ goals, monthlySaving: 783, toRetirement: 200, today: TODAY })} />);
    expect(screen.getByText('$200.00').parentElement).toHaveTextContent('$200.00 a month goes to retirement first');
  });
});

describe('goal cards read the plan', () => {
  it('replaces the each-goal-alone projection with the plan date', () => {
    const ordered = [goals[3], goals[2], goals[1]];
    const planned = planGoals({ goals: ordered, monthlySaving: 783, today: TODAY });
    const summary = summariseGoals(ordered, {
      today: TODAY, averageMonthlySaved: 783, averageMonths: 6,
      plan: new Map(planned.goals.map(g => [g.goal.id, g])),
    });
    const alone = summariseGoals(ordered, { today: TODAY, averageMonthlySaved: 783, averageMonths: 6 });

    const summer = summary.goals.find(g => g.goal.id === 2)!;
    const summerAlone = alone.goals.find(g => g.goal.id === 2)!;
    // Waiting behind Trip and Education pushes Summer 2027 later than alone.
    expect(summer.monthsAtCurrentRate!).toBeGreaterThan(summerAlone.monthsAtCurrentRate!);
    expect(summer.projectedCompletion).toBe(planned.goals.find(g => g.goal.id === 2)!.finishLabel);
    expect(summer.pace).toBe('behind');
    expect(summer.paceDetail).toMatch(/^In your goal plan it is funded by .+ months after its date\./);
  });
});

describe('the usual month', () => {
  const oneOff = (description: string, amount: number, month: string) => ({
    transaction: {
      id: amount, user_id: 1, account_id: 1, category_id: null, amount: -amount, description,
      transaction_date: `${month}-15`, created_at: '',
    },
    month, amount, automatic: true,
  });
  // The live ledger's big one-offs, about $2,577 a month over eight months.
  const oneOffs = [
    oneOff('FALL 2026 TUITION', 8455, '2026-08'),
    oneOff('WITHDRAWAL *7190', 7000, '2026-06'),
    oneOff('Catalytic Converter', 3050, '2026-04'),
    oneOff('PSU TUITION', 2055, '2026-05'),
  ];

  it('names what it leaves out, one-offs and what goals paid for', () => {
    render(<PlanSummary plan={plan(goals, 1935)} usual={{ oneOffs, oneOffMonthly: 2570, fromGoalsMonthly: 125 }} />);

    expect(screen.getByText('$1,935.00').parentElement).toHaveTextContent('in a usual month');
    const note = screen.getByText(/A usual month leaves out 4 big one-offs/);
    expect(note).toHaveTextContent('$2,570 a month');
    expect(note).toHaveTextContent('FALL 2026 TUITION $8,455 (Aug 2026), WITHDRAWAL *7190 $7,000 (Jun 2026), Catalytic Converter $3,050 (Apr 2026) and 1 more.');
    expect(screen.getByText('$125').parentElement).toHaveTextContent('what goals paid for');
  });

  it('says nothing about either when there were none', () => {
    render(<PlanSummary plan={plan()} usual={{ oneOffs: [], oneOffMonthly: 0, fromGoalsMonthly: 0 }} />);

    expect(screen.queryByText(/leaves out/)).not.toBeInTheDocument();
  });
});
