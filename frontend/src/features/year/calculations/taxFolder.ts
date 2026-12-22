/**
 * The papers and payments one tax year needs, found in the ledger.
 *
 * An organiser, not tax advice: it suggests lines, the person decides, and
 * nothing here works out a tax figure. A strong match (its category, or a word
 * that means only one thing) is ticked to begin with; a weak one is listed
 * unticked. Choices are kept as `g:` (a payer or payee), `i:` (one line) and
 * `d:` (its document has arrived), each followed by the section and the key.
 */

import type { Asset, Category, InvestmentSummary, Transaction } from '../../../types';
import { dollars, fullDayLabel, plural } from '../../analytics/format';
import { payerRhythms } from '../../analytics/calculations/paychecks';
import {
  buildClassificationContext, classifyTransaction, expandSplits, median, merchantDisplayName, merchantKeyOf,
} from '../../analytics/calculations/transactions';
import type { TransactionKind } from '../../analytics/types';
import { IRA_KINDS, movementsOf, type YearSources } from './yearReport';

export type TaxSectionId = 'w2' | 'tuition' | 'scholarships' | 'interest' | 'ira' | 'gold' | 'charity';
export type TaxChoices = Record<string, boolean>;
/** Null forgets a choice, so the suggestion stands again. */
export type TaxChanges = Record<string, boolean | null>;

export interface TaxItem {
  id: string;
  date: string;
  description: string;
  /** Null when the app does not know it (what a piece of gold cost). */
  amount: number | null;
  note?: string;
  suggested: boolean;
  included: boolean;
  transaction?: Transaction;
  /** The retirement account a contribution is in. */
  accountId?: number;
}

export interface TaxGroup {
  key: string;
  name: string;
  items: TaxItem[];
  /** Of the included lines. */
  total: number;
  included: 'all' | 'some' | 'none';
  received: boolean;
}

export interface TaxSection {
  id: TaxSectionId;
  title: string;
  description: string;
  /** The paper to expect from each payer or payee. */
  document: string;
  groups: TaxGroup[];
  notes: string[];
  /** Null for pay: adding up take-home deposits would read as wages. */
  total: number | null;
}

const TEXT: Record<TaxSectionId, Pick<TaxSection, 'title' | 'description' | 'document'>> = {
  w2: {
    title: 'Employers', document: 'W-2',
    description: 'Expect one W-2 from each. The deposits are take-home pay, after tax and deductions. They are not your W-2 wages: use the form for those.',
  },
  tuition: {
    title: 'Tuition and school', document: '1098-T',
    description: 'Payments to a school, less anything it paid back this year. The school\'s form has the official amounts.',
  },
  scholarships: {
    title: 'Scholarships and grants', document: 'Award letter',
    description: 'Money you received. Aid paid straight to the school does not pass through your accounts, so it is not here.',
  },
  interest: {
    title: 'Interest', document: '1099-INT',
    description: 'By account. Banks usually send a form when they paid you $10 or more; smaller amounts still belong here.',
  },
  ira: {
    title: 'IRA contributions', document: 'Form 5498',
    description: 'By the year each deposit counts for, which can be the year before for one made by April 15.',
  },
  gold: {
    title: 'Gold and funds bought', document: 'Receipt',
    description: 'Purchases only. Fintrack does not record sales, so look up anything you sold with the dealer or broker.',
  },
  charity: { title: 'Charitable gifts', document: 'Receipt', description: 'Gifts, less anything returned.' },
};

const PAY = /salar|payroll|paycheck|wages/i;
const SCHOOL_CATEGORY = /tuition|education|school/i;
const SCHOOL_TEXT = /tuition|bursar/i;
const COLLEGE = /universit|college/i;
const AID_CATEGORY = /scholarship|\bgrants?\b|fellowship|financial aid/i;
const AID_TEXT = /scholarship|fellowship|financial aid/i;
const MAYBE_AID = /\bgrants?\b|universit|college|bursar|student account/i;
const INTEREST = /\binterest\b|\bintrst\b/i;
const GOLD = /\bgold\b|\bgld\b|bullion|apmex/i;
const CHARITY = /charit|donation|giving|zakat|sadaqah|tithe/i;
const PERSON_TO_PERSON = /venmo|zelle|cash app|paypal|apple cash/i;

/** Deposits this small, or this few, are not worth asking about as pay. */
const MIN_MAYBE_PAY = 100;

type Match = 'strong' | 'weak' | null;
interface Line { tx: Transaction; kind: TransactionKind; id: string; key: string; category: string; text: string }

const SECTION_KINDS: Record<TaxSectionId, TransactionKind[]> = {
  w2: ['income'], scholarships: ['income'], interest: ['income'], ira: [],
  tuition: ['expense', 'refund'], charity: ['expense', 'refund'], gold: ['investment', 'expense'],
};
const isMoneyIn = (section: TaxSectionId) => SECTION_KINDS[section][0] === 'income';

/** The lines of the year a section could hold: a split purchase is one per category. */
function linesFor(section: TaxSectionId, lines: Line[]): Line[] {
  return lines.filter(l => SECTION_KINDS[section].includes(l.kind) && (section !== 'gold' || Number(l.tx.amount) < 0));
}

function yearLines(sources: YearSources, year: number): Line[] {
  const ctx = buildClassificationContext(sources.accounts, sources.categories);
  const names = new Map<number, string>(sources.categories.map((c: Category) => [c.id, c.name]));
  return expandSplits(sources.transactions.filter(t => t.transaction_date.startsWith(`${year}-`))).map(tx => ({
    tx,
    kind: classifyTransaction(tx, ctx),
    id: `tx:${tx.id}${tx.splits?.length ? `:${tx.category_id}` : ''}`,
    key: (merchantKeyOf(tx) || `tx-${tx.id}`).slice(0, 150),
    category: tx.category_id != null ? names.get(tx.category_id) ?? '' : '',
    text: tx.description ?? '',
  }));
}

const isInterest = (l: { category: string; text: string }) => INTEREST.test(l.category) || INTEREST.test(l.text);
const isAid = (l: { category: string; text: string }) => AID_CATEGORY.test(l.category) || AID_TEXT.test(l.text);

/**
 * Payers whose deposits looked like pay at some point in the year. Looked at
 * month by month, and once more early the next year, because a job left in May
 * no longer looks like one in December but still sends a W-2.
 */
function employersIn(year: number, sources: YearSources, todayKey: string): Set<string> {
  const ctx = buildClassificationContext(sources.accounts, sources.categories);
  const names = new Map(sources.categories.map(c => [c.id, c.name]));
  const pay = sources.transactions.filter(t => {
    const line = { category: t.category_id != null ? names.get(t.category_id) ?? '' : '', text: t.description ?? '' };
    return !isInterest(line) && !isAid(line) && !PERSON_TO_PERSON.test(line.text);
  });
  const checks = [
    ...Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}-28`),
    `${year}-12-31`, `${year + 1}-01-31`, todayKey,
  ];
  const keys = new Set<string>();
  checks.filter(day => day <= todayKey).forEach(day => payerRhythms(pay, ctx, day).forEach(p => keys.add(p.key.slice(0, 150))));
  return keys;
}

const isGoldAsset = (a: Asset) => a.metal === 'gold' || GOLD.test(a.name) || GOLD.test(a.type);

export interface TaxCandidate { key: string; name: string; count: number; total: number }

export interface TaxFolder { sections: TaxSection[]; candidates: (section: TaxSectionId, query: string) => TaxCandidate[] }

export function buildTaxFolder(year: number, sources: YearSources, choices: TaxChoices, todayKey: string): TaxFolder {
  const lines = yearLines(sources, year);
  const employers = employersIn(year, sources, todayKey);
  const amounts = new Map<string, number[]>();
  linesFor('w2', lines).forEach(l => amounts.set(l.key, [...(amounts.get(l.key) ?? []), Number(l.tx.amount)]));

  const match: Record<TaxSectionId, (l: Line) => Match> = {
    w2: l => {
      if (isInterest(l) || isAid(l)) return null;
      if (employers.has(l.key) || PAY.test(l.category) || /payroll/i.test(l.text)) return 'strong';
      const all = amounts.get(l.key) ?? [];
      return all.length >= 2 && median(all) >= MIN_MAYBE_PAY && !PERSON_TO_PERSON.test(l.text) && !MAYBE_AID.test(l.text) ? 'weak' : null;
    },
    tuition: l => (SCHOOL_CATEGORY.test(l.category) || SCHOOL_TEXT.test(l.text) ? 'strong' : COLLEGE.test(l.text) ? 'weak' : null),
    scholarships: l => (isInterest(l) ? null : isAid(l) ? 'strong'
      : MAYBE_AID.test(l.text) && !employers.has(l.key) && !PAY.test(l.category) && !/payroll/i.test(l.text) ? 'weak' : null),
    interest: l => (isInterest(l) ? 'strong' : null),
    gold: l => (GOLD.test(l.category) || GOLD.test(l.text) ? 'strong' : l.kind === 'investment' ? 'weak' : null),
    charity: l => (CHARITY.test(l.category) ? 'strong' : null),
    ira: () => null,
  };

  const accountNames = new Map(sources.accounts.map(a => [a.id, a.name]));
  type Draft = { name: string; items: TaxItem[] };

  const draftsFor = (section: TaxSectionId): Map<string, Draft> => {
    const drafts = new Map<string, Draft>();
    const add = (key: string, name: string, item: Omit<TaxItem, 'included'>) => {
      const draft = drafts.get(key) ?? { name, items: [] };
      draft.items.push({ ...item, included: choices[`i:${section}:${item.id}`] ?? choices[`g:${section}:${key}`] ?? item.suggested });
      drafts.set(key, draft);
    };
    const addLine = (l: Line, key: string, name: string, suggested: boolean) => add(key, name, {
      id: l.id, date: l.tx.transaction_date.slice(0, 10), description: merchantDisplayName(l.tx.description), suggested,
      amount: isMoneyIn(section) ? Number(l.tx.amount) : -Number(l.tx.amount), transaction: l.tx,
    });

    const unmatched: Line[] = [];
    linesFor(section, lines).forEach(l => {
      const found = match[section](l);
      if (!found) { unmatched.push(l); return; }
      if (section === 'interest') addLine(l, `account-${l.tx.account_id}`, accountNames.get(l.tx.account_id) ?? 'Unknown account', true);
      else addLine(l, l.key, merchantDisplayName(l.tx.description), found === 'strong');
    });
    // Added by hand: every line of that payer or payee.
    const suggestedKeys = new Set(drafts.keys());
    unmatched.forEach(l => {
      if (choices[`g:${section}:${l.key}`] === true && !suggestedKeys.has(l.key)) addLine(l, l.key, merchantDisplayName(l.tx.description), false);
    });

    if (section === 'gold') {
      const bought = [...drafts.values()].some(d => d.items.some(i => i.suggested));
      (sources.assets ?? []).filter(a => isGoldAsset(a) && a.purchase_date?.startsWith(`${year}-`)).forEach(a => add('portfolio', 'Recorded in Portfolio', {
        id: `as:${a.id}`, date: a.purchase_date!.slice(0, 10), description: a.name, amount: null, note: 'cost not recorded',
        // The payment is already on the list: the same piece twice helps nobody.
        suggested: !bought,
      }));
    }
    if (section === 'ira') {
      movementsOf(sources.investments ?? [], IRA_KINDS).forEach(({ account, movement: m }) => {
        const madeIn = Number(m.date.slice(0, 4));
        if (Number(m.amount) <= 0 || (m.year ?? madeIn) !== year) return;
        add(`account-${account.account_id}`, account.name, {
          id: `mv:${m.transfer_id}`, date: m.date.slice(0, 10), description: `From ${m.other_account_name}`, amount: Number(m.amount),
          note: madeIn === year ? undefined : `made ${fullDayLabel(m.date)}, for ${year}`, suggested: true, accountId: account.account_id,
        });
      });
    }
    return drafts;
  };

  const ids: TaxSectionId[] = ['w2', 'tuition', 'scholarships', 'interest', 'ira', 'gold'];
  if (sources.categories.some(c => c.type === 'expense' && CHARITY.test(c.name))) ids.push('charity');

  const sections = ids.map((id): TaxSection => {
    const groups = [...draftsFor(id)].map(([key, draft]): TaxGroup => {
      const items = draft.items.sort((a, b) => a.date.localeCompare(b.date));
      const inside = items.filter(i => i.included);
      return {
        key, name: draft.name, items,
        total: inside.reduce((s, i) => s + (i.amount ?? 0), 0),
        included: inside.length === 0 ? 'none' : inside.length === items.length ? 'all' : 'some',
        received: choices[`d:${id}:${key}`] === true,
      };
    }).sort((a, b) => Number(a.included === 'none') - Number(b.included === 'none') || b.total - a.total || a.name.localeCompare(b.name));
    return {
      id, ...TEXT[id], groups,
      notes: id === 'ira' ? iraNotes(sources.investments, year) : id === 'gold' && !sources.assets ? ['Your Portfolio could not be loaded, so pieces recorded there are missing.'] : [],
      total: id === 'w2' ? null : groups.reduce((s, g) => s + g.total, 0),
    };
  });

  const candidates = (section: TaxSectionId, query: string): TaxCandidate[] => {
    const q = query.trim().toLowerCase();
    if (q.length < 2) return [];
    const taken = new Set(sections.find(s => s.id === section)?.groups.map(g => g.key));
    const found = new Map<string, TaxCandidate>();
    linesFor(section, lines).forEach(l => {
      if (taken.has(l.key) || match[section](l) || !`${l.text} ${l.key} ${l.category}`.toLowerCase().includes(q)) return;
      const c = found.get(l.key) ?? { key: l.key, name: merchantDisplayName(l.tx.description), count: 0, total: 0 };
      found.set(l.key, c);
    });
    // Adding takes every line of the payer, so that is what is counted.
    linesFor(section, lines).forEach(l => {
      const c = found.get(l.key);
      if (c && !match[section](l)) { c.count += 1; c.total += isMoneyIn(section) ? Number(l.tx.amount) : -Number(l.tx.amount); }
    });
    return [...found.values()].sort((a, b) => b.total - a.total).slice(0, 6);
  };
  return { sections, candidates };
}

/** What is known about a year's contributions that is not a dated deposit. */
function iraNotes(investments: InvestmentSummary[] | null, year: number): string[] {
  if (!investments) return ['Your investment accounts could not be loaded, so contributions are missing here.'];
  const accounts = investments.filter(a => a.kind != null && IRA_KINDS.includes(a.kind));
  const notes: string[] = [];
  accounts.forEach(a => {
    if (Number(a.before_tracking) > 0) notes.push(`${a.name} also has ${dollars(Number(a.before_tracking))} from before tracking, with no year recorded.`);
    const waiting = a.deposits_to_add.filter(d => d.years.includes(year)).length;
    if (waiting > 0) notes.push(`${a.name} has ${plural(waiting, 'transfer')} waiting to be added as a deposit.`);
  });
  const before = movementsOf(accounts, IRA_KINDS)
    .filter(({ movement: m }) => Number(m.amount) > 0 && m.date.startsWith(`${year}-`) && m.year === year - 1)
    .reduce((s, { movement: m }) => s + Number(m.amount), 0);
  if (before > 0) notes.push(`${dollars(before)} deposited in ${year} counts for ${year - 1}, so it is in that year's folder.`);
  return notes;
}

/** Take a payer in or out whole: single lines that disagreed follow along. */
export function toggleGroup(section: TaxSectionId, group: TaxGroup, on: boolean, choices: TaxChoices): TaxChanges {
  const changes: TaxChanges = { [`g:${section}:${group.key}`]: on };
  group.items.forEach(i => { if (choices[`i:${section}:${i.id}`] != null) changes[`i:${section}:${i.id}`] = null; });
  return changes;
}

/** One line in or out. Agreeing with its group again forgets the exception. */
export function toggleItem(section: TaxSectionId, group: TaxGroup, item: TaxItem, on: boolean, choices: TaxChoices): TaxChanges {
  const usual = choices[`g:${section}:${group.key}`] ?? item.suggested;
  return { [`i:${section}:${item.id}`]: on === usual ? null : on };
}

export function applyChanges(choices: TaxChoices, changes: TaxChanges): TaxChoices {
  const next = { ...choices };
  Object.entries(changes).forEach(([key, value]) => { if (value == null) delete next[key]; else next[key] = value; });
  return next;
}

export const TAX_CSV_HEADERS = ['Tax year', 'Section', 'From', 'Date', 'Description', 'Amount', 'Note', 'Document', 'Received'];

/** The included lines, one a row. `downloadCSV` escapes each cell. */
export function taxCsvRows(year: number, sections: TaxSection[]): string[][] {
  return sections.flatMap(s => s.groups.flatMap(g => g.items.filter(i => i.included).map(i => [
    String(year), s.title, g.name, i.date, i.transaction?.description ?? i.description, i.amount == null ? '' : i.amount.toFixed(2),
    s.id === 'w2' ? 'Take-home deposit, not W-2 wages' : i.note ?? '', s.document, g.received ? 'yes' : 'no',
  ])));
}
