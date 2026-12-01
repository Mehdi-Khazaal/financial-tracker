import type { Account } from '../../types';
import { netWorthParts } from './useOverviewModel';
import { netWorthFromAccounts } from '../accounts/calculations/totals';

const account = (over: Partial<Account>): Account => ({
  id: 1, user_id: 1, name: 'Spend', type: 'checking', balance: 693.28, credit_limit: null, currency: 'USD',
  created_at: '', updated_at: '', ...over,
});

const roth = account({ id: 60, name: 'Fidelity Roth IRA', type: 'capital', investment_kind: 'roth_ira', balance: 1000 });

describe('net worth parts', () => {
  it('counts a Roth IRA at what was put in, and names it on its own', () => {
    const accounts = [account({}), account({ id: 2, type: 'credit_card', balance: -384.92 }), roth];
    const total = netWorthFromAccounts(accounts);
    expect(total).toBeCloseTo(1308.36, 2);

    const parts = netWorthParts(accounts, total, 0, false);
    expect(parts).toEqual({
      accounts: expect.closeTo(308.36, 2),
      holdings: 0,
      retirement: 1000,
      retirementLabel: 'in retirement accounts',
    });
  });

  it('says "invested" when a brokerage is among the capital accounts', () => {
    const brokerage = account({ id: 61, type: 'capital', investment_kind: 'brokerage', balance: 200 });
    expect(netWorthParts([roth, brokerage], 1200, 0, false)?.retirementLabel).toBe('invested');
  });

  it('stays out of the way when everything is an ordinary account', () => {
    expect(netWorthParts([account({})], 693.28, 0, false)).toBeNull();
    expect(netWorthParts([account({})], 693.28, 500, true)).toMatchObject({ accounts: 693.28, holdings: 500, retirement: 0 });
  });
});
