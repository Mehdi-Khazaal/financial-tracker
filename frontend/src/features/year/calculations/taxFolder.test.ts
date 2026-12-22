import type { Asset } from '../../../types';
import { escapeCsvCell } from '../../../utils/export';
import { account, category, investment, move, sources, tx } from '../testData';
import {
  applyChanges, buildTaxFolder, taxCsvRows, toggleGroup, toggleItem, type TaxChoices, type TaxSectionId,
} from './taxFolder';
import type { YearSources } from './yearReport';

const TODAY = '2026-12-22';
const folder = (s: YearSources, choices: TaxChoices = {}, year = 2026, today = TODAY) => buildTaxFolder(year, s, choices, today);
const section = (id: TaxSectionId, ...args: Parameters<typeof folder>) => folder(...args).sections.find(x => x.id === id)!;
/** Every second Friday. */
const paydays = (payer: string, amount: number, from: Date, count: number, category_id = 16) =>
  Array.from({ length: count }, (_, i) => {
    const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 14 * i);
    return tx(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, amount, category_id, payer);
  });

describe('employers', () => {
  it('expects a W-2 from each job, a finished one included, and never adds the deposits up', () => {
    const s = sources({ transactions: [
      ...paydays('CAMPUS LIBRARY', 310, new Date(2026, 2, 6), 6), ...paydays('BLUE BISTRO', 420, new Date(2026, 8, 4), 8),
    ] });
    const w2 = section('w2', s);
    expect(w2.groups.map(g => [g.name, g.included, g.items.length])).toEqual([['Blue Bistro', 'all', 8], ['Campus Library', 'all', 6]]);
    expect(w2.total).toBeNull();
    expect(w2.description).toContain('not your W-2 wages');
  });

  it('asks about a payer it is not sure of, and leaves friends, interest and aid out', () => {
    const s = sources({ transactions: [
      tx('2026-04-02', 500, 16, 'ODD JOBS'), tx('2026-09-19', 500, 16, 'ODD JOBS'),
      tx('2026-04-02', 500, 16, 'VENMO CASHOUT'), tx('2026-09-19', 500, 16, 'VENMO CASHOUT'),
      tx('2026-05-01', 900, 16, 'STATE SCHOLARSHIP FUND'), tx('2026-05-02', 2, 13, 'MONTHLY CREDIT'),
      tx('2026-05-02', 350, 11, 'ONE OFF SHIFT'),
    ] });
    expect(section('w2', s).groups.map(g => [g.name, g.included])).toEqual([['One Off Shift', 'all'], ['Odd Jobs', 'none']]);
  });

  it('puts December 31 pay in one year and January 1 pay in the next', () => {
    const s = sources({ transactions: [tx('2026-12-31', 300, 11, 'BLUE BISTRO'), tx('2027-01-01', 320, 11, 'BLUE BISTRO')] });
    expect(section('w2', s, {}, 2026, '2027-01-20').groups[0].items.map(i => i.date)).toEqual(['2026-12-31']);
    expect(section('w2', s, {}, 2027, '2027-01-20').groups[0].items.map(i => i.date)).toEqual(['2027-01-01']);
  });
});

describe('school, aid and interest', () => {
  it('takes a school refund off the year it arrived in', () => {
    const s = sources({ transactions: [
      tx('2026-08-20', -4000, 12, 'STATE UNIVERSITY'), tx('2026-09-02', 250, 12, 'STATE UNIVERSITY'), tx('2027-01-08', 100, 12, 'STATE UNIVERSITY'),
    ] });
    expect(section('tuition', s).total).toBe(3750);
    expect(section('tuition', s, {}, 2027, '2027-01-20').total).toBe(-100);
  });

  it('lists only the school line of a split purchase', () => {
    const s = sources({ transactions: [tx('2026-08-20', -120, 10, 'BOOKSTORE', { splits: [{ category_id: 12, amount: -90 }, { category_id: 10, amount: -30 }] as never })] });
    expect(section('tuition', s).groups[0].items).toMatchObject([{ amount: 90, included: true }]);
  });

  it('does not tick a university it only knows by name', () => {
    const s = sources({ transactions: [tx('2026-08-20', -9, 10, 'UNIVERSITY CAFE'), tx('2026-08-21', 700, 16, 'STATE UNIVERSITY')] });
    expect(section('tuition', s)).toMatchObject({ total: 0, groups: [{ included: 'none' }] });
    expect(section('scholarships', s)).toMatchObject({ total: 0, groups: [{ included: 'none' }] });
  });

  it('groups interest by account and ignores interest charged', () => {
    const s = sources({
      accounts: [account(1, 'Everyday'), account(2, 'High Yield', 'savings')],
      transactions: [
        tx('2026-05-31', 3.2, 16, 'INTEREST PAID', { account_id: 2 }), tx('2026-06-30', 3.4, 13, 'CREDIT', { account_id: 2 }),
        tx('2026-06-30', -18, 10, 'INTEREST CHARGE'), tx('2026-06-30', 40, 16, 'PINTEREST'),
      ],
    });
    expect(section('interest', s).groups).toMatchObject([{ name: 'High Yield', key: 'account-2' }]);
    expect(section('interest', s).total).toBeCloseTo(6.6, 2);
  });
});

describe('IRA contributions', () => {
  const ira = investment(5, 'roth_ira', [move(1, '2026-06-01', 1000, 2026), move(2, '2027-01-10', 500, 2026), move(3, '2027-02-01', 200, 2027), move(4, '2026-07-01', -50, null)], {
    before_tracking: 3000,
    deposits_to_add: [{ transaction_id: 9, date: '2027-01-12', amount: 100, account_id: 1, account_name: 'Everyday', description: '', years: [2026, 2027] }],
  });

  it('files a January deposit under the year it counts for', () => {
    const s = sources({ investments: [ira, investment(6, 'brokerage', [move(7, '2026-06-01', 9, null)])] });
    const then = section('ira', s, {}, 2026, '2027-02-20');
    expect(then.total).toBe(1500);
    expect(then.groups[0].items[1]).toMatchObject({ note: 'made Jan 10, 2027, for 2026', accountId: 5 });
    expect(then.notes).toEqual([
      'Roth IRA also has $3,000.00 from before tracking, with no year recorded.',
      'Roth IRA has 1 transfer waiting to be added as a deposit.',
    ]);
    const next = section('ira', s, {}, 2027, '2027-02-20');
    expect(next.total).toBe(200);
    expect(next.notes).toContain("$500.00 deposited in 2027 counts for 2026, so it is in that year's folder.");
  });

  it('says so when the accounts could not be loaded', () => {
    expect(section('ira', sources({ investments: null })).notes[0]).toContain('could not be loaded');
  });
});

describe('gold and gifts', () => {
  const coin: Asset = { id: 3, user_id: 1, name: 'Eagle coin', type: 'gold', asset_class: 'physical', quantity: 1, value_per_unit: null, total_value: 0, currency: 'USD', purchase_date: '2026-06-03', metal: 'gold', created_at: '', updated_at: '' };

  it('lists purchases, not sales, and does not tick the same piece twice', () => {
    const bought = [tx('2026-06-03', -2400, 14, 'APMEX'), tx('2026-07-03', -50, 14, 'BROKER BUY'), tx('2026-08-03', 900, 14, 'APMEX')];
    const gold = section('gold', sources({ transactions: bought, assets: [coin] }));
    expect(gold.total).toBe(2400);
    expect(gold.groups.map(g => [g.name, g.included])).toEqual([['Apmex', 'all'], ['Broker Buy', 'none'], ['Recorded in Portfolio', 'none']]);
    expect(gold.description).toContain('does not record sales');
    const alone = section('gold', sources({ assets: [coin] }));
    expect(alone.groups[0]).toMatchObject({ included: 'all', items: [{ amount: null, note: 'cost not recorded' }] });
    expect(section('gold', sources({ assets: null })).notes).toHaveLength(1);
  });

  it('has a gifts section only when there is a category for them', () => {
    const s = sources({ transactions: [tx('2026-03-20', -50, 20, 'MOSQUE')] });
    expect(section('charity', s)).toBeUndefined();
    expect(section('charity', { ...s, categories: [...s.categories, category(20, 'Charity', 'expense')] }).total).toBe(50);
  });
});

describe('choices', () => {
  const s = sources({ transactions: [
    tx('2026-08-20', -100, 12, 'STATE UNIVERSITY', { id: 901 }), tx('2026-09-20', -40, 12, 'STATE UNIVERSITY', { id: 902 }),
    tx('2026-09-21', -70, 10, 'EXAM BOARD', { id: 903 }), tx('2026-10-21', -30, 10, 'EXAM BOARD', { id: 904 }),
  ] });

  it('keeps an exception to the group, forgets it on agreement, and clears it with the group', () => {
    let choices: TaxChoices = {};
    const now = () => section('tuition', s, choices).groups[0];
    choices = applyChanges(choices, toggleItem('tuition', now(), now().items[1], false, choices));
    expect(choices).toEqual({ 'i:tuition:tx:902': false });
    expect(now()).toMatchObject({ included: 'some', total: 100 });
    choices = applyChanges(choices, toggleItem('tuition', now(), now().items[1], true, choices));
    expect(choices).toEqual({});
    choices = applyChanges(choices, toggleItem('tuition', now(), now().items[1], false, choices));
    choices = applyChanges(choices, toggleGroup('tuition', now(), true, choices));
    expect(now()).toMatchObject({ included: 'all', total: 140 });
    choices = applyChanges(choices, toggleGroup('tuition', now(), false, choices));
    expect(now()).toMatchObject({ included: 'none', total: 0 });
  });

  it('finds a payee it missed, and adds all of its lines', () => {
    expect(folder(s).candidates('tuition', 'e')).toEqual([]);
    expect(folder(s).candidates('tuition', 'university')).toEqual([]);
    const [found] = folder(s).candidates('tuition', 'exam');
    expect(found).toMatchObject({ name: 'Exam Board', count: 2, total: 100 });
    const choices = { [`g:tuition:${found.key}`]: true };
    expect(section('tuition', s, choices).total).toBe(240);
    expect(folder(s, choices).candidates('tuition', 'exam')).toEqual([]);
  });

  it('exports included lines only, safe to open in a spreadsheet', () => {
    const evil = sources({ transactions: [
      tx('2026-08-20', -100, 12, '=HYPERLINK("http://x")'), tx('2026-08-21', -5, 10, 'UNIVERSITY CAFE'), tx('2026-04-03', 300, 11, 'BLUE BISTRO'),
    ] });
    const key = section('tuition', evil).groups[0].key;
    const rows = taxCsvRows(2026, folder(evil, { [`d:tuition:${key}`]: true }).sections);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(['2026', 'Employers', 'Blue Bistro', '2026-04-03', 'BLUE BISTRO', '300.00', 'Take-home deposit, not W-2 wages', 'W-2', 'no']);
    expect(rows[1].slice(3)).toEqual(['2026-08-20', '=HYPERLINK("http://x")', '100.00', '', '1098-T', 'yes']);
    expect(escapeCsvCell(rows[1][4])).toBe('"\'=HYPERLINK(""http://x"")"');
  });

  it('is empty for a year with nothing in it', () => {
    const empty = folder(s, {}, 2025);
    expect(empty.sections.every(x => x.groups.length === 0)).toBe(true);
    expect(taxCsvRows(2025, empty.sections)).toEqual([]);
  });
});
