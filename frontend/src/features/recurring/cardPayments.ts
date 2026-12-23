/**
 * When cash leaves to pay a credit card, worked out from past payments.
 *
 * The bank does not give Fintrack a card's due date, so the cash calendar left
 * card payments out and said the money stayed. This finds the day of the month
 * a card is usually paid and the usual amount. It answers only on good
 * evidence: three or more payments in a row, about a month apart and always
 * around the same day. Anything less and the card is named as not estimated.
 *
 * A payment counts when both sides are known: money arriving on the card and
 * the same amount leaving checking or cash within a few days, or a transfer
 * recorded between the two. That keeps refunds and cash-back out.
 *
 * Purchases on a card that has an estimate are paid for by that payment. The
 * caller must leave them out of day-to-day spending (`coveredCardIds`), or the
 * same money would be counted twice.
 */

import type { Account, Transaction, Transfer } from '../../types';
import type { ClassificationContext } from '../analytics/types';
import {
  classifyTransaction, median, merchantKeyOf, normalizeMerchantName,
} from '../analytics/calculations/transactions';
import { SPENDABLE_TYPES, amountOwed } from '../accounts/calculations/totals';
import type { EstimatedFlow, Schedule } from './calendar';
import { addDays, daysApart, stepDate } from './schedule';

/** Days between the two sides of one payment. */
const MATCH_DAYS = 5;
const HISTORY_DAYS = 200;
const SAMPLE = 6;
const MIN_PAYMENTS = 3;
/** Every payment must sit this close to the usual day. */
const DAY_SPREAD = 4;
/** Two payments closer than this are not one a month. */
const MIN_GAP = 22;
const MAX_GAP = 40;
/** A payment not seen for longer than this has stopped being a habit. */
const STALE_DAYS = 45;
/** Within this long the statement is closed, so no more than today's debt is due. */
const STATEMENT_DAYS = 21;

interface Payment {
  date: string;
  amount: number;
  /** Names the payment goes by, to recognise a bill set up for it. */
  keys: string[];
  /** The rows on the paying account. */
  sourceIds: number[];
  accountId: number;
}

export interface CardPaymentOutlook {
  flows: EstimatedFlow[];
  /** Cards whose payments are on the calendar, estimated here or set up as a bill. */
  coveredCardIds: Set<number>;
  /** What pays each covered card: the start of its events' keys on the calendar. */
  payers: Map<number, string>;
  /** Rows that paid a card. Not day-to-day spending, whatever they are filed under. */
  paymentRowIds: Set<number>;
  /** Cards that owe money and have no usual payment to go on. */
  notEstimated: string[];
}

const dayOf = (iso: string) => iso.slice(0, 10);

function paymentsTo(
  card: Account, transactions: Transaction[], transfers: Transfer[], ctx: ClassificationContext,
  spendable: Set<number>, since: string, today: string,
): Payment[] {
  const recent = transactions.filter(t => dayOf(t.transaction_date) >= since && dayOf(t.transaction_date) <= today);
  const outflows = recent.filter(t => {
    if (!spendable.has(t.account_id) || Number(t.amount) >= 0) return false;
    // Filed as a transfer, or not filed at all yet.
    return classifyTransaction(t, ctx) === 'transfer' || t.category_id == null;
  });
  const used = new Set<number>();
  const found: Payment[] = [];

  recent
    .filter(t => t.account_id === card.id && ['card-payment', 'transfer'].includes(classifyTransaction(t, ctx)) && Number(t.amount) > 0)
    .forEach(t => {
      const date = dayOf(t.transaction_date);
      const source = outflows
        .filter(o => !used.has(o.id)
          && Math.abs(Number(o.amount) + Number(t.amount)) < 0.005
          && Math.abs(daysApart(dayOf(o.transaction_date), date)) <= MATCH_DAYS)
        .sort((a, b) => Math.abs(daysApart(dayOf(a.transaction_date), date)) - Math.abs(daysApart(dayOf(b.transaction_date), date)))[0];
      if (!source) return;
      used.add(source.id);
      found.push({
        // The day it left the bank is the day that matters for cash.
        date: dayOf(source.transaction_date),
        amount: Number(t.amount),
        keys: [merchantKeyOf(source), merchantKeyOf(t)].filter(Boolean),
        sourceIds: [source.id],
        accountId: source.account_id,
      });
    });

  transfers.forEach(t => {
    const date = dayOf(t.transfer_date);
    if (t.to_account_id !== card.id || !spendable.has(t.from_account_id) || date < since || date > today) return;
    const amount = Number(t.amount);
    // Imported by the bank as well: one payment, already found above.
    if (found.some(p => Math.abs(p.amount - amount) < 0.005 && Math.abs(daysApart(p.date, date)) <= MATCH_DAYS)) return;
    found.push({ date, amount, keys: [], sourceIds: [], accountId: t.from_account_id });
  });

  // Two payments on one day are one visit to the bank.
  const byDay = new Map<string, Payment>();
  found.forEach(p => {
    const same = byDay.get(p.date);
    byDay.set(p.date, same
      ? { ...same, amount: same.amount + p.amount, keys: [...same.keys, ...p.keys], sourceIds: [...same.sourceIds, ...p.sourceIds] }
      : p);
  });
  return [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** `day` of the month holding `iso`, clamped, moved on by `months`. */
const dayInMonth = (iso: string, day: number, months: number): string => {
  let cursor = `${iso.slice(0, 7)}-01`;
  if (months < 0) cursor = `${addDays(cursor, -1).slice(0, 7)}-01`;
  if (months > 0) cursor = stepDate(cursor, 'monthly');
  const previousMonth = `${addDays(cursor, -1).slice(0, 7)}-01`;
  return stepDate(previousMonth, 'monthly', day);
};

const distanceTo = (iso: string, day: number): number =>
  Math.min(...[-1, 0, 1].map(m => Math.abs(daysApart(dayInMonth(iso, day, m), iso))));

/** The day of the month payments are made on, or null when there is no such day. */
export function usualPaymentDay(dates: string[]): number | null {
  if (dates.length < MIN_PAYMENTS) return null;
  const gaps = dates.slice(1).map((d, i) => daysApart(dates[i], d));
  if (gaps.some(g => g < MIN_GAP || g > MAX_GAP)) return null;
  const total = (day: number) => dates.reduce((s, d) => s + distanceTo(d, day), 0);
  const day = [...new Set(dates.map(d => Number(d.slice(8, 10))))]
    .reduce((best, candidate) => (total(candidate) < total(best) ? candidate : best));
  return dates.every(d => distanceTo(d, day) <= DAY_SPREAD) ? day : null;
}

/** Words of a card's name that say whose card it is. */
const nameWords = (name: string): string[] =>
  name.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 4 && !['card', 'credit', 'cash', 'rewards', 'bank', 'platinum', 'gold'].includes(w));

/** Is this bill, paid from checking, the payment of this card? */
function paysCard(bill: Schedule, card: Account, payments: Payment[], day: number | null, typical: number): boolean {
  const key = normalizeMerchantName(bill.name);
  if (key && payments.some(p => p.keys.includes(key))) return true;
  if (nameWords(card.name).some(w => bill.name.toLowerCase().split(/[^a-z0-9]+/).includes(w))) return true;
  return day != null && bill.period === 'monthly'
    && distanceTo(bill.nextDate, day) <= DAY_SPREAD
    && Math.abs(Math.abs(bill.amount) - typical) <= typical * 0.2;
}

export function cardPaymentOutlook(options: {
  accounts: Account[];
  transactions: Transaction[];
  transfers: Transfer[];
  ctx: ClassificationContext;
  /** Bills already on the calendar. */
  schedules: Schedule[];
  today: string;
  until: string;
}): CardPaymentOutlook {
  const { accounts, transactions, transfers, ctx, schedules, today, until } = options;
  const spendable = new Set(accounts.filter(a => SPENDABLE_TYPES.includes(a.type)).map(a => a.id));
  const accountName = new Map(accounts.map(a => [a.id, a.name]));
  const cashBills = schedules.filter(s => s.amount < 0 && (s.accountId == null || spendable.has(s.accountId)));
  const outlook: CardPaymentOutlook = { flows: [], coveredCardIds: new Set(), payers: new Map(), paymentRowIds: new Set(), notEstimated: [] };

  accounts.filter(a => a.type === 'credit_card').forEach(card => {
    const all = paymentsTo(card, transactions, transfers, ctx, spendable, addDays(today, -HISTORY_DAYS), today);
    all.forEach(p => p.sourceIds.forEach(id => outlook.paymentRowIds.add(id)));
    const sample = all.slice(-SAMPLE);
    const last = sample[sample.length - 1];
    const day = last && daysApart(last.date, today) <= STALE_DAYS ? usualPaymentDay(sample.map(p => p.date)) : null;
    const amounts = sample.map(p => p.amount);
    const typical = median(amounts);
    const owed = amountOwed(card);

    const bill = cashBills.find(b => paysCard(b, card, all, day, typical));
    if (bill) {
      outlook.coveredCardIds.add(card.id);
      outlook.payers.set(card.id, String(bill.id));
      return;
    }
    if (day == null) {
      if (owed > 0) outlook.notEstimated.push(card.name);
      return;
    }

    outlook.coveredCardIds.add(card.id);
    outlook.payers.set(card.id, `card-${card.id}`);
    // The first usual day that is not the one the last payment was for.
    let on = dayInMonth(last.date, day, -1);
    while (daysApart(last.date, on) < MIN_GAP - DAY_SPREAD) on = stepDate(on, 'monthly', day);
    for (; on <= until; on = stepDate(on, 'monthly', day)) {
      const late = daysApart(on, today);
      if (late > DAY_SPREAD) continue;
      const cap = daysApart(today, on) <= STATEMENT_DAYS ? owed : Infinity;
      const amount = Math.min(typical, cap);
      if (amount < 0.005) continue;
      outlook.flows.push({
        key: `card-${card.id}:${on}`,
        name: `${card.name} payment`,
        amount: -amount,
        date: late > 0 ? today : on,
        kind: 'card-payment',
        accountName: accountName.get(last.accountId) ?? null,
        low: Math.min(...amounts, cap),
        high: Math.min(Math.max(...amounts), cap),
      });
    }
  });
  return outlook;
}
