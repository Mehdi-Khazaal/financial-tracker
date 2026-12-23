import fs from 'fs';
import path from 'path';
import type { SavingsGoal } from '../../../types';
import { planGoals } from './goalPlan';

/** The server's copy (`services/goal_plan.py`) runs this same file. */
interface Case {
  name: string;
  goals: { id: number; remaining: number; deadline: string | null }[];
  monthly_saving: number | null;
  lines: Record<string, number>;
  to_retirement?: number;
  change?: { from_month: number; monthly_saving: number };
  expect: Record<string, { months: number | null; status: string }>;
}

const shared = JSON.parse(fs.readFileSync(
  path.join(__dirname, '../../../../../backend/tests/data/goal_plan_cases.json'), 'utf8',
)) as { today: string; cases: Case[] };

describe('goal plan, the cases the server runs too', () => {
  it.each(shared.cases.map(c => [c.name, c] as const))('%s', (_name, c) => {
    const result = planGoals({
      goals: c.goals.map(g => ({
        id: g.id, name: `Goal ${g.id}`, target_amount: g.remaining, current_amount: 0, deadline: g.deadline, allocations: [],
      }) as unknown as SavingsGoal),
      monthlySaving: c.monthly_saving,
      fromPaychecks: new Map(Object.entries(c.lines).map(([id, amount]) => [Number(id), amount])),
      toRetirement: c.to_retirement,
      today: new Date(`${shared.today}T00:00:00`),
      change: c.change ? { fromMonth: c.change.from_month, monthlySaving: c.change.monthly_saving } : null,
    });
    expect(Object.fromEntries(result.goals.map(p => [String(p.goal.id), { months: p.monthsToFinish, status: p.status }])))
      .toEqual(c.expect);
  });
});
