import type { Account, Category, PaycheckPlan, SavingsGoal, Transaction } from '../../../types';
import { buildGoalPlan } from './goalPlanData';

/** Four finished months of $3,000 in and $1,000 out, and a December that is still running. */
const TODAY = new Date(2026, 11, 22);
const accounts = [{ id: 1, name: 'Checking', type: 'checking', balance: 9000 }] as unknown as Account[];
const categories = [
  { id: 1, name: 'Salary', type: 'income', color: '#000' },
  { id: 2, name: 'Living', type: 'expense', color: '#000' },
] as unknown as Category[];

let nextId = 1;
const tx = (date: string, amount: number, extra: Partial<Transaction> = {}): Transaction => ({
  id: nextId++, account_id: 1, category_id: amount > 0 ? 1 : 2, amount, description: amount > 0 ? 'Pay' : 'Shop', transaction_date: date, ...extra,
} as unknown as Transaction);
const month = (key: string) => [tx(`${key}-01`, 3000), tx(`${key}-05`, -500), tx(`${key}-15`, -500)];

const goal = (id: number, remaining: number): SavingsGoal => ({
  id, user_id: 1, name: `Goal ${id}`, target_amount: remaining, current_amount: 0,
  deadline: null, priority: id, created_at: '', allocations: [],
} as unknown as SavingsGoal);

const paycheckPlan = (configured = true): PaycheckPlan => ({
  configured, paydays_per_month: '2',
  lines: [{ id: 1, goal_id: 2, amount: '250.00' }, { id: 2, goal_id: null, investment_account_id: 9, amount: '150.00' }],
} as unknown as PaycheckPlan);

const months = ['2026-08', '2026-09', '2026-10', '2026-11'];
const history = () => months.flatMap(month);
const build = (transactions: Transaction[], plan: PaycheckPlan | null = null, goals = [goal(1, 3500)]) =>
  buildGoalPlan({ goals, accounts, categories, transactions, paycheckPlan: plan, today: TODAY });

describe('buildGoalPlan', () => {
  it('funds goals with what a finished month keeps, whatever this month has done so far', () => {
    const data = build([...history(), tx('2026-12-03', -5000)]);
    expect(data.monthlySaving).toBeCloseTo(2000, 2);
    expect(data.monthlyIncome).toBeCloseTo(3000, 2);
    expect(data.plan.goals[0].monthsToFinish).toBe(2);
  });

  it('does not call a month poorer because a goal paid for a flight in it', () => {
    const flight = tx('2026-10-20', -900, { paid_from: [{ goal_id: 1, goal_name: 'Trip', amount: '900.00' }] } as unknown as Partial<Transaction>);
    expect(build([...history(), flight]).monthlySaving).toBeCloseTo(2000, 2);
  });

  it('turns paycheck lines into monthly amounts and keeps retirement money away from goals', () => {
    const data = build(history(), paycheckPlan(), [goal(1, 3500), goal(2, 1000)]);
    expect([data.paydaysPerMonth, data.toRetirement]).toEqual([2, 300]);
    expect(Array.from(data.fromPaychecks)).toEqual([[2, 500]]);
    // $2,000 less $300 for retirement; goal 2 takes its own $500 for two months first.
    expect(data.plan.goals.map(g => [g.goal.id, g.monthsToFinish])).toEqual([[1, 3], [2, 2]]);
    const alone = build(history(), { ...paycheckPlan(), lines: paycheckPlan().lines.slice(1) });
    expect(alone.plan.goals[0].monthsToFinish).toBe(3);
  });

  it('ignores a paycheck plan that has no paycheck chosen', () => {
    const data = build(history(), paycheckPlan(false));
    expect([data.paydaysPerMonth, data.toRetirement, data.fromPaychecks.size]).toEqual([0, 0, 0]);
    expect(data.plan.goals[0].monthsToFinish).toBe(2);
  });

  it('names no pace and no date before there is history to stand on', () => {
    for (const transactions of [[], month('2026-12')]) {
      const data = build(transactions);
      expect([data.monthlySaving, data.monthlyIncome]).toEqual([null, null]);
      expect(data.plan.goals[0].monthsToFinish).toBeNull();
    }
  });
});
