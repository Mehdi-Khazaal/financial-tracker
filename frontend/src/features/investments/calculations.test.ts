import type { InvestmentLimitYear, InvestmentSummary } from '../../types';
import {
  depositsToAddLabel, idleCashLabel, kindLabel, meterAmounts, meterDetail, meterPercent, negativeCashNote,
  positionsLine, yearChoiceLabel, yearsForDeposit,
} from './calculations';

/** The owner's Roth after the first deposit and the two SPY buys. */
const summary = (over: Partial<InvestmentSummary> = {}): InvestmentSummary => ({
  account_id: 60, name: 'Fidelity Roth IRA', kind: 'roth_ira', kind_label: 'Roth IRA',
  put_in: '1000.00', before_tracking: '0.00',
  positions: [{ symbol: 'SPY', amount: '999.60' }], invested: '999.60', cash: '0.40', idle_cash_since: null,
  limit_years: [], movements: [], trades: [], deposits_to_add: [],
  ...over,
});

const meter = (over: Partial<InvestmentLimitYear> = {}): InvestmentLimitYear => ({
  year: 2026, limit: '7500', limit_estimated: false, contributed: '1000.00', remaining: '6500.00', over: '0',
  deadline: '2027-04-15', days_left: 136, pace: { per: 'month', amount: '1300.00', count: 5 },
  ...over,
});

describe('positions', () => {
  it('lists each fund and the cash left over', () => {
    expect(positionsLine(summary())).toBe('SPY $999.60 · Cash $0.40');
  });

  it('leaves cash out once everything is invested', () => {
    expect(positionsLine(summary({ cash: '0' }))).toBe('SPY $999.60');
  });

  it('shows cash alone before anything is bought', () => {
    expect(positionsLine(summary({ positions: [], cash: '1000' }))).toBe('Cash $1,000.00');
  });

  it('explains cash below zero instead of hiding it', () => {
    const early = summary({ put_in: '0', cash: '-999.60' });
    expect(positionsLine(early)).toBe('SPY $999.60 · Cash −$999.60');
    expect(negativeCashNote(early)).toMatch(/\$999\.60 more than you've put in/);
    expect(negativeCashNote(summary())).toBeNull();
  });
});

describe('the yearly limit', () => {
  it('measures what was put in against the limit', () => {
    expect(meterPercent(meter())).toBeCloseTo(13.33, 1);
    expect(meterAmounts(meter())).toBe('$1,000.00 of $7,500');
    expect(meterDetail(meter())).toBe('136 days left · about $1,300 a month to max it');
  });

  it('paces per paycheck when the paycheck plan knows the paydays', () => {
    expect(meterDetail(meter({ pace: { per: 'paycheck', amount: '722.22', count: 9 } })))
      .toBe('136 days left · about $722 a paycheck to max it');
  });

  it('says when the year is maxed out, and warns when it is over', () => {
    expect(meterDetail(meter({ contributed: '7500', remaining: '0', pace: null }))).toBe('2026 is maxed out.');
    const over = meter({ contributed: '8000', remaining: '0', over: '500', pace: null });
    expect(meterPercent(over)).toBe(100);
    expect(meterDetail(over)).toMatch(/^\$500\.00 over the limit\. .*taxed 6% a year.*before Apr 15/);
  });

  it('marks a limit that is only an estimate', () => {
    expect(meterAmounts(meter({ year: 2027, limit_estimated: true }))).toBe('$1,000.00 of $7,500*');
  });
});

describe('tax years', () => {
  it('lets a deposit count for the year before until April 15', () => {
    expect(yearsForDeposit('2027-01-01')).toEqual([2027, 2026]);
    expect(yearsForDeposit('2027-04-15')).toEqual([2027, 2026]);
    expect(yearsForDeposit('2027-04-16')).toEqual([2027]);
    expect(yearsForDeposit('2026-11-24')).toEqual([2026]);
    expect(yearChoiceLabel([2026, 2027])).toBe('For 2027 or 2026');
  });
});

describe('notes', () => {
  it('names deposits waiting to be added and cash sitting idle', () => {
    expect(depositsToAddLabel(summary())).toBeNull();
    const waiting = summary({
      deposits_to_add: [{ transaction_id: 1, date: '2026-11-24', amount: '1000', account_id: 48, account_name: 'Reserve', description: 'Fidelity', years: [2026] }],
    });
    expect(depositsToAddLabel(waiting)).toBe('1 deposit to add');
    expect(idleCashLabel(summary())).toBeNull();
    expect(idleCashLabel(summary({ cash: '500', idle_cash_since: '2026-11-24' }))).toBe('$500.00 not invested since Nov 24');
  });

  it('labels each kind of account', () => {
    expect(kindLabel('roth_ira')).toBe('Roth IRA');
    expect(kindLabel('401k')).toBe('401(k)');
    expect(kindLabel(null)).toBe('Investment account');
  });
});
