import { renderHook } from '@testing-library/react';
import { useAnalyticsModel } from '../../analytics/useAnalyticsModel';
import { account, investment, move, sources, tx } from '../testData';
import { buildYearReport, movementsOf, netWorthInYear, retirementInYear, type YearSources } from './yearReport';

const TODAY = new Date(2026, 11, 22);

const year2026 = () => [
  tx('2026-03-02', 2000, 11, 'ACME PAY'), tx('2026-04-02', 2100.37, 11, 'ACME PAY'),
  tx('2026-03-05', -80.11, 10, 'GROCER'), tx('2026-04-05', -90.13, 10, 'GROCER'), tx('2026-04-06', 20.07, 10, 'GROCER'),
  // Split over two categories.
  tx('2026-04-10', -100.1, 10, 'WAREHOUSE', { splits: [{ category_id: 10, amount: -60.05 }, { category_id: 15, amount: -40.05 }] as never }),
  tx('2026-05-01', -500, 14, 'APMEX'), tx('2026-05-02', -300, 17, 'CARD PAYMENT'), tx('2026-05-03', -12.5, null, 'MYSTERY'),
];

const analytics = (s: YearSources, today: Date, periodId: 'this-year' | 'last-year') =>
  renderHook(() => useAnalyticsModel({
    accounts: s.accounts, transactions: s.transactions, categories: s.categories, recurring: [], goals: [], assets: [], snapshots: [],
    collections: [], valuations: {},
  }, { periodId, customMonth: '2026-12', netWorthWindow: 12 }, today)).result.current;

describe('buildYearReport', () => {
  it('matches Analytics to the cent, refunds and splits included, while the year runs and after it', () => {
    const s = sources({ transactions: year2026() });
    ([[TODAY, 'this-year'], [new Date(2027, 0, 3), 'last-year']] as const).forEach(([today, id]) => {
      const report = buildYearReport(2026, s, today);
      const model = analytics(s, today, id);
      expect(report.period).toEqual(model.period);
      expect(report.metrics).toEqual(model.metrics);
      const shown = (list: { id: number; current: number }[]) => list.filter(c => c.current !== 0).map(c => [c.id, c.current]);
      expect(shown(report.categories)).toEqual(shown(model.categories));
      expect(report.trend.map(m => [m.month, m.income, m.expenses, m.net])).toEqual(model.trend.map(m => [m.month, m.income, m.expenses, m.net]));
    });
    const { metrics, categories, trend } = buildYearReport(2026, s, TODAY);
    expect(metrics.income).toBeCloseTo(4100.37, 2);
    expect(metrics.expenses).toBeCloseTo(80.11 + 90.13 - 20.07 + 100.1 + 12.5, 2);
    expect(categories.find(c => c.id === 15)?.current).toBeCloseTo(40.05, 2);
    // Categories and the uncategorized rest are the whole of what was spent.
    expect(categories.reduce((sum, c) => sum + c.current, 0) + metrics.uncategorizedSpend).toBeCloseTo(metrics.expenses, 2);
    expect(trend).toHaveLength(10);
  });

  it('ends on December 31 and starts on January 1, and a refund counts where it arrives', () => {
    const s = sources({ transactions: [
      tx('2026-12-31', -200, 10, 'SHOP'), tx('2027-01-01', -30, 10, 'SHOP'), tx('2027-01-05', 25, 10, 'SHOP'),
    ] });
    const today = new Date(2027, 0, 20);
    expect(buildYearReport(2026, s, today).metrics).toMatchObject({ expenses: 200, refunds: 0 });
    expect(buildYearReport(2027, s, today).metrics).toMatchObject({ expenses: 5, refunds: 25 });
  });

  it('is empty, not broken, for a year with nothing in it', () => {
    const report = buildYearReport(2025, sources({ transactions: year2026() }), TODAY);
    expect(report.metrics).toMatchObject({ transactionCount: 0, income: 0, expenses: 0, savingsRate: null });
    expect(report).toMatchObject({ categories: [], oneOffs: [], highlights: [], netWorth: null });
    expect(buildYearReport(2026, sources(), TODAY).metrics.transactionCount).toBe(0);
  });

  it('states facts from finished months, the largest purchase and the place paid most often', () => {
    const visits = Array.from({ length: 5 }, (_, i) => tx(`2026-04-${11 + i}`, -4, 10, 'CORNER CAFE'));
    const s = sources({ transactions: [...year2026(), ...visits, tx('2026-12-10', -9000, 10, 'CAR DEALER')] });
    expect(buildYearReport(2026, s, TODAY).highlights).toEqual([
      'Most left after spending was in March 2026: $1,919.89.',
      'You spent the most in April 2026: $190.16.',
      'Largest purchase: Car Dealer, $9,000.00 on Dec 10.',
      'Where you paid most often: Corner Cafe, 5 times, $20.00 in all.',
    ]);
  });

  it('lists a purchase under every collection it is in, and leaves the year total alone', () => {
    const shared = tx('2026-06-01', -400, 10, 'HOTEL', { collection_ids: [1, 2] } as never);
    const collection = (id: number, name: string) => ({ id, name, transaction_count: 1 }) as unknown as YearSources['collections'][number];
    const report = buildYearReport(2026, sources({ transactions: [shared], collections: [collection(1, 'Trip'), collection(2, 'Summer')] }), TODAY);
    expect(report.collections.map(c => c.spent)).toEqual([400, 400]);
    expect(report.metrics.expenses).toBe(400);
  });

  it('uses today for the running month of net worth, and only when assets are known', () => {
    const s = sources({ accounts: [account(1, 'Everyday', 'checking', 900)], transactions: year2026(), snapshots: [{ month: '2026-03', net_worth: 100 }, { month: '2026-12', net_worth: 500 }] });
    expect(buildYearReport(2026, s, TODAY).netWorth).toMatchObject({ from: 100, to: 900, change: 800 });
    expect(buildYearReport(2026, { ...s, assets: null }, TODAY).netWorth).toMatchObject({ to: 500 });
    expect(buildYearReport(2026, { ...s, investments: null }, TODAY).retirement).toBeNull();
  });
});

describe('netWorthInYear', () => {
  const points = [{ month: '2026-03', net_worth: 10 }, { month: '2026-12', net_worth: 40 }, { month: '2027-01', net_worth: 45 }, { month: '2027-06', net_worth: 70 }];
  it('starts from the December before, or the first recorded month', () => {
    expect(netWorthInYear(points, 2026)).toEqual({ from: 10, fromMonth: '2026-03', to: 40, toMonth: '2026-12', change: 30 });
    expect(netWorthInYear(points, 2027)).toMatchObject({ fromMonth: '2026-12', change: 30 });
  });
  it('needs two points', () => {
    expect(netWorthInYear(points, 2025)).toBeNull();
    expect(netWorthInYear(points.slice(0, 1), 2026)).toBeNull();
  });
});

describe('retirementInYear', () => {
  it('counts deposits by the day they were made, and names the ones for the year before', () => {
    const accounts = [
      investment(5, 'roth_ira', [move(1, '2027-01-10', 500, 2026), move(2, '2027-02-10', 300, 2027), move(3, '2026-12-31', 200, 2026), move(4, '2027-03-01', -50, null)]),
      investment(6, 'brokerage', [move(5, '2027-01-10', 999, null)]),
    ];
    expect(retirementInYear(accounts, 2027)).toEqual({ added: 800, employerMatch: 0, takenOut: 50, forYearBefore: 500 });
    expect(retirementInYear(accounts, 2026)).toEqual({ added: 200, employerMatch: 0, takenOut: 0, forYearBefore: 0 });
  });

  it('does not count a move between two retirement accounts', () => {
    const accounts = [investment(5, 'roth_ira', [move(1, '2026-05-01', 700, 2026, 6)]), investment(6, 'traditional_ira', [move(1, '2026-05-01', -700, null, 5)])];
    expect(retirementInYear(accounts, 2026)).toEqual({ added: 0, employerMatch: 0, takenOut: 0, forYearBefore: 0 });
    expect(movementsOf(accounts, ['roth_ira'])).toHaveLength(1);
  });

  it('counts dated 401(k) payroll money and identifies the employer match', () => {
    const accounts = [investment(5, '401k', [move(1, '2026-05-01', 200, null)], {
      payroll: [
        { id: 1, date: '2026-06-15', amount: 300, kind: 'own' },
        { id: 2, date: '2026-06-15', amount: 150, kind: 'employer' },
        { id: 3, date: '2025-12-31', amount: 999, kind: 'own' },
      ],
    })];

    expect(retirementInYear(accounts, 2026)).toEqual({
      added: 650, employerMatch: 150, takenOut: 0, forYearBefore: 0,
    });
  });
});
