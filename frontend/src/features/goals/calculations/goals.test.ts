import type { Account, SavingsGoal, Transaction } from '../../../types';
import type { GoalPlanData } from '../../portfolio/calculations/goalPlanData';
import { planGoals } from '../../portfolio/calculations/goalPlan';
import { goalsFor, leftToPay, previewPay, returnedText, sourcesFor, suggestedGoal } from './pay';
import { extraToMakeIt, finishDate, planWhatIf, type WhatIf } from './planner';
import { splitByAccount } from '../components/Unallocated';

const goal = (over: Partial<SavingsGoal> = {}): SavingsGoal => ({
  id: 1, user_id: 1, name: 'Trip', target_amount: 5000, current_amount: 2000, deadline: null, created_at: '', priority: 1,
  allocations: [{ id: 1, account_id: 1, account_name: 'Savings', amount: 1500 }, { id: 2, account_id: 2, account_name: 'Checking', amount: 500 }],
  ...over,
});
const tx = (over: Partial<Transaction> = {}): Transaction => ({
  id: 9, user_id: 1, account_id: 2, category_id: 1, amount: -500, description: 'Delta', transaction_date: '2026-12-01', created_at: '', ...over,
});

describe('paying a purchase from a goal', () => {
  it('moves 500 from set aside to used and leaves what is still to save alone', () => {
    const { before, after, covered, uncovered } = previewPay(goal(), 500, 2);
    expect(before).toMatchObject({ used: 0, setAside: 2000, remaining: 3000 });
    expect(after).toMatchObject({ used: 500, setAside: 1500, remaining: 3000, progress: 2000 });
    expect([covered, uncovered]).toEqual([500, 0]);
  });

  it('uses the paying account first, then the largest amount', () => {
    expect(sourcesFor(goal(), 700, 2)).toEqual([{ account_id: 2, amount: 500 }, { account_id: 1, amount: 200 }]);
    expect(sourcesFor(goal(), 700, 99)).toEqual([{ account_id: 1, amount: 700 }]);
    expect(sourcesFor(goal(), 700, 2, 2)).toEqual([{ account_id: 2, amount: 500 }]);
  });

  it('counts more than is set aside as used, without going below zero', () => {
    const { after, covered, uncovered } = previewPay(goal(), 2600, 2);
    expect([covered, uncovered]).toEqual([2000, 600]);
    expect(after).toMatchObject({ used: 2600, setAside: 0, remaining: 2400 });
  });

  it('an emergency fund has to be filled again', () => {
    const { after } = previewPay(goal({ is_emergency_fund: true }), 500, 2);
    expect(after).toMatchObject({ used: 500, setAside: 1500, progress: 1500, remaining: 3500 });
  });

  it('adds cents without drift', () => {
    const { after } = previewPay(goal({ target_amount: 1, allocations: [{ id: 1, account_id: 1, account_name: 'S', amount: 0.3 }], current_amount: 0.3 }), 0.1, 1);
    expect(after).toMatchObject({ used: 0.1, setAside: 0.2, progress: 0.3, remaining: 0.7 });
  });

  it('knows the part no goal has paid', () => {
    const part = { spend_id: 1, goal_id: 1, goal_name: 'Trip', amount: '200.10', refunded: '0.00', needs_review: false };
    expect(leftToPay(tx({ paid_from: [part] }))).toBe(299.9);
  });

  it('offers a goal unasked only for its own collection', () => {
    const goals = [goal(), goal({ id: 2, name: 'Spain', priority: 2, collection_id: 7 }), goal({ id: 3, archived_at: '2026-11-01', collection_id: 7 })];
    expect(suggestedGoal(tx(), goals)).toBeNull();
    expect(suggestedGoal(tx({ collection_ids: [7] }), goals)?.id).toBe(2);
    expect(goalsFor(tx({ collection_ids: [7] }), goals).map(g => g.id)).toEqual([2, 1]);
  });

  it('says plainly what could not go back', () => {
    expect(returnedText({ restored: '300.00', not_restored: '200.00' }))
      .toBe('$300.00 is set aside again. $200.00 could not be set aside again, because the account no longer has it free.');
  });
});

describe('what would it take', () => {
  const today = new Date(2026, 11, 22);
  const goals = [
    goal({ target_amount: 1200, current_amount: 0, allocations: [], deadline: '2027-06-30' }),
    goal({ id: 2, name: 'Car', priority: 2, target_amount: 1000, current_amount: 0, allocations: [] }),
  ];
  const data = (over: Partial<GoalPlanData> = {}): GoalPlanData => ({
    plan: planGoals({ goals, monthlySaving: 100, today }), monthlySaving: 100, monthlyIncome: 3000,
    fromPaychecks: new Map(), toRetirement: 0, paydaysPerMonth: 2, savings: {} as GoalPlanData['savings'], usual: {} as GoalPlanData['usual'], ...over,
  });
  const ask = (over: Partial<WhatIf> = {}): WhatIf => ({ goalId: 1, extra: 0, per: 'month', target: null, deadline: '2027-06-30', takeHome: null, ...over });
  const months = (plan: ReturnType<typeof planWhatIf>) => plan.goals.map(p => p.monthsToFinish);

  it('changes nothing when nothing is changed', () => {
    expect(months(planWhatIf(data(), goals, ask(), today))).toEqual(months(data().plan));
  });

  it('moves every goal when one gets more', () => {
    // 100 a month: 12 then 10 more. With 100 extra for the first: 6, then 100 + the freed 100.
    expect(months(data().plan)).toEqual([12, 22]);
    expect(months(planWhatIf(data(), goals, ask({ extra: 100 }), today))).toEqual([6, 11]);
    expect(months(planWhatIf(data(), goals, ask({ extra: 50, per: 'paycheck' }), today))).toEqual([6, 11]);
  });

  it('finds the smallest extra that makes the date', () => {
    const extra = extraToMakeIt(data(), goals, ask(), today)!;
    expect(extra).toBe(100);
    expect(planWhatIf(data(), goals, ask({ extra }), today).goals[0].status).toBe('on-time');
    expect(planWhatIf(data(), goals, ask({ extra: extra - 5 }), today).goals[0].status).toBe('late');
    expect(extraToMakeIt(data(), goals, ask({ deadline: '2028-06-30' }), today)).toBe(0);
    expect(extraToMakeIt(data(), goals, ask({ deadline: null }), today)).toBeNull();
  });

  it('uses the new target, not what the server worked out for the old one', () => {
    const known = [goal({ ...goals[0], remaining_amount: 1200, used_amount: 0, set_aside_amount: 0, progress_amount: 0 }), goals[1]];
    expect(planWhatIf(data(), known, ask({ target: 600 }), today).goals[0].remaining).toBe(600);
  });

  it('applies a new take-home from its month on, keeping spending as it is', () => {
    // From March (3 months away) 3,500 a month: 100 + 100, then 600 a month.
    const plan = planWhatIf(data(), goals, ask({ takeHome: { from: '2027-03', amount: 3500 } }), today);
    expect(months(plan)).toEqual([4, 6]);
    expect(months(planWhatIf(data(), goals, ask({ takeHome: { from: '2027-01', amount: 2000 } }), today))).toEqual([null, null]);
  });

  it('names a date the plan really reaches', () => {
    expect(finishDate(data().plan.goals[0], today)).toBe('2027-12-31');
  });
});

describe('unallocated money', () => {
  it('leaves out what is set aside and what a card is owed', () => {
    const account = (id: number, type: Account['type'], balance: number, held = 0): Account => ({
      id, user_id: 1, name: `A${id}`, type, balance, credit_limit: null, currency: 'USD', created_at: '', updated_at: '', held_for_cards: held,
    });
    const rows = splitByAccount([account(1, 'savings', 2000, 100), account(2, 'checking', 400), account(3, 'credit_card', 50)], [goal()]);
    expect(rows.map(x => [x.account.id, x.setAside, x.held, x.free])).toEqual([[1, 1500, 100, 400], [2, 500, 0, 0]]);
  });
});

