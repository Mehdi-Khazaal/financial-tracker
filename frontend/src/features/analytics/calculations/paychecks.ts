/**
 * Paychecks still to come, from the rhythm of past pay.
 *
 * Pay that arrives every other week was invisible to the month-end outlook:
 * it counted only income already received, so on November 10 the Dashboard
 * said "On track to spend $33.41 more than you earn" with two paychecks due on
 * the 21st. Monthly income varies (three-paycheck months, overtime, a
 * scholarship), but the paycheck rhythm does not, so this projects the
 * paydays rather than the month.
 *
 * The detection mirrors `services/paycheck_plan.py`:
 * * A **payer** is a merchant whose income deposits come at a usual gap of
 *   one to five weeks, three or more times in the last 180 days. Deposits
 *   from one payer on one day are one paycheck (a split deposit).
 * * The **typical** paycheck is the median of the payer's recent paychecks
 *   (the last 90 days, or the last three when fewer). Recent, because pay
 *   changes: a move to part time should not be averaged with full-time pay.
 *   The range is the lowest and highest of the same paychecks.
 * * A payer silent for more than two gaps and a week has stopped paying and
 *   is not projected.
 *
 * Holidays move a payday by a day or three. A late one stays expected for
 * `PAY_GRACE_DAYS`; and one that came early or late does not shift the ones
 * after it, because they are counted from the usual day, not from that deposit.
 */

import type { RecurringTransaction, Transaction } from '../../../types';
import { PAY_GRACE_DAYS, addDays, daysApart as daysBetween, dueDates, inferAnchor, stepDate } from '../../recurring/schedule';
import type { ClassificationContext } from '../types';
import { classifyTransaction, median, merchantDisplayName, merchantKeyOf, normalizeMerchantName } from './transactions';

export const PAYCHECK_HISTORY_DAYS = 180;
export const RECENT_PAY_DAYS = 90;
/** A regular deposit smaller than this is interest or cashback, not pay. */
export const MIN_TYPICAL_PAYCHECK = 100;
const MIN_PAYCHECKS = 3;
const MIN_GAP_DAYS = 6;
const MAX_GAP_DAYS = 35;
/** Paydays read to find the usual weekday. */
const PHASE_SAMPLE = 5;

export interface PayerRhythm {
  key: string;
  name: string;
  gapDays: number;
  lastPaid: string;
  /** The payday `lastPaid` stands for: the usual day when it came early or late. */
  usualDay: string;
  /** Day of the month, for a payer who pays monthly. */
  anchorDay: number | null;
  typical: number;
  low: number;
  high: number;
}

export interface ExpectedPaycheck {
  key: string;
  name: string;
  /** The day to expect it: the payday, or today when it is already late. */
  on: string;
  late: boolean;
  typical: number;
  low: number;
  high: number;
}

/** Pay on a day of the month: gaps of 29 to 32 days, never a multiple of a week. */
const paysMonthly = (gapDays: number): boolean => gapDays >= 29 && gapDays <= 32;

/**
 * The payday the last deposit stands for. Paid every two weeks on a Friday and
 * once on the Thursday before Christmas, the next payday is still a Friday.
 */
function usualDayOf(dates: string[], gapDays: number): string {
  const last = dates[dates.length - 1];
  if (gapDays % 7 !== 0) return last;
  // Days each recent payday sits from the last one's place in the cycle, as a
  // number from -gap/2 to gap/2.
  const offsets = dates.slice(-PHASE_SAMPLE).map(d => {
    const r = ((daysBetween(last, d) % gapDays) + gapDays) % gapDays;
    return r > gapDays / 2 ? r - gapDays : r;
  });
  const count = (o: number) => offsets.filter(x => x === o).length;
  const usual = offsets.reduce((best, o) => (count(o) > count(best) ? o : best), 0);
  return usual !== 0 && Math.abs(usual) <= PAY_GRACE_DAYS ? addDays(last, usual) : last;
}

/** Payers that look like pay, with the size and rhythm of their recent paychecks. */
export function payerRhythms(transactions: Transaction[], ctx: ClassificationContext, todayKey: string): PayerRhythm[] {
  const since = addDays(todayKey, -PAYCHECK_HISTORY_DAYS);
  const byPayer = new Map<string, { name: string; days: Map<string, number> }>();
  for (const tx of transactions) {
    const day = tx.transaction_date.slice(0, 10);
    if (day < since || day > todayKey || !(Number(tx.amount) > 0)) continue;
    if (classifyTransaction(tx, ctx) !== 'income') continue;
    const key = merchantKeyOf(tx);
    if (!key) continue;
    const payer = byPayer.get(key) ?? { name: merchantDisplayName(tx.description), days: new Map<string, number>() };
    payer.days.set(day, (payer.days.get(day) ?? 0) + Number(tx.amount));
    byPayer.set(key, payer);
  }

  const rhythms: PayerRhythm[] = [];
  byPayer.forEach((payer, key) => {
    const dates = [...payer.days.keys()].sort();
    if (dates.length < MIN_PAYCHECKS) return;
    const gapDays = Math.round(median(dates.slice(1).map((d, i) => daysBetween(dates[i], d))));
    if (gapDays < MIN_GAP_DAYS || gapDays > MAX_GAP_DAYS) return;
    const lastPaid = dates[dates.length - 1];
    if (daysBetween(lastPaid, todayKey) > gapDays * 2 + 7) return;

    const recentSince = addDays(todayKey, -RECENT_PAY_DAYS);
    const recentDates = dates.filter(d => d >= recentSince);
    const sample = (recentDates.length >= MIN_PAYCHECKS ? recentDates : dates.slice(-MIN_PAYCHECKS))
      .map(d => payer.days.get(d) ?? 0);
    const typical = median(sample);
    if (typical < MIN_TYPICAL_PAYCHECK) return;
    rhythms.push({
      key,
      name: payer.name,
      gapDays,
      lastPaid,
      usualDay: usualDayOf(dates, gapDays),
      anchorDay: paysMonthly(gapDays) ? inferAnchor(dates.slice(-PHASE_SAMPLE)) ?? Number(lastPaid.slice(8)) : null,
      typical,
      low: Math.min(...sample),
      high: Math.max(...sample),
    });
  });
  return rhythms.sort((a, b) => b.typical - a.typical || a.name.localeCompare(b.name));
}

const nextPayday = (payer: PayerRhythm, on: string): string =>
  payer.anchorDay != null ? stepDate(on, 'monthly', payer.anchorDay) : addDays(on, payer.gapDays);

const CYCLE_DAYS: Partial<Record<RecurringTransaction['period'], number>> = { weekly: 7, biweekly: 14, monthly: 30 };

/**
 * Is this recurring income entry the same pay under another name ("Salary" for
 * deposits from PHILIPS)? The same rhythm, about the same size, and a due date
 * within a few days of the payer's next payday.
 */
function sameAsPayer(rec: RecurringTransaction, payer: PayerRhythm): boolean {
  const cycle = CYCLE_DAYS[rec.period];
  if (cycle == null || Math.abs(cycle - payer.gapDays) > (rec.period === 'monthly' ? 3 : 1)) return false;
  const amount = Number(rec.amount);
  const sized = Math.abs(amount - payer.typical) <= payer.typical * 0.25 || (amount >= payer.low && amount <= payer.high);
  if (!sized) return false;
  const next = nextPayday(payer, payer.usualDay);
  return dueDates(rec.next_date, rec.period, rec.anchor_day, addDays(next, cycle))
    .some(due => Math.abs(daysBetween(due, next)) <= PAY_GRACE_DAYS);
}

/** The detected payer represented by each recurring-income row, one to one. */
export function recurringPayerPairs(
  rhythms: PayerRhythm[], recurring: RecurringTransaction[],
): Map<number, string> {
  const income = recurring.filter(r => r.is_active && Number(r.amount) > 0);
  const pairs = new Map<number, string>();
  const used = new Set<string>();

  for (const payer of rhythms) {
    const rec = income.find(row => normalizeMerchantName(row.description) === payer.key);
    if (rec) { pairs.set(rec.id, payer.key); used.add(payer.key); }
  }
  // A duplicate direct declaration must not be reused to claim another payer.
  const spare = income.filter(row => !rhythms.some(
    payer => payer.key === normalizeMerchantName(row.description),
  ));
  for (const payer of rhythms) {
    if (used.has(payer.key)) continue;
    const index = spare.findIndex(row => sameAsPayer(row, payer));
    if (index >= 0) {
      const [rec] = spare.splice(index, 1);
      pairs.set(rec.id, payer.key);
      used.add(payer.key);
    }
  }
  return pairs;
}

/** Payers no recurring income entry already speaks for. An entry speaks for one payer. */
export function undeclaredPayers(rhythms: PayerRhythm[], recurring: RecurringTransaction[]): PayerRhythm[] {
  const declared = new Set(recurringPayerPairs(rhythms, recurring).values());
  return rhythms.filter(payer => !declared.has(payer.key));
}

/**
 * Paydays from today through `endKey` that have not paid yet.
 *
 * A payer with an active recurring income entry of its own is left to that
 * entry, which the forecast already counts. A payday up to `PAY_GRACE_DAYS` ago
 * with no deposit is late, and still expected; one older than that is skipped,
 * not carried forward: the payer may simply not have paid.
 */
export function expectedPaychecks(
  rhythms: PayerRhythm[],
  todayKey: string,
  endKey: string,
  recurring: RecurringTransaction[] = [],
): ExpectedPaycheck[] {
  const expected: ExpectedPaycheck[] = [];
  for (const payer of undeclaredPayers(rhythms, recurring)) {
    for (let on = nextPayday(payer, payer.usualDay); on <= endKey; on = nextPayday(payer, on)) {
      const late = on < todayKey;
      if (late && daysBetween(on, todayKey) > PAY_GRACE_DAYS) continue;
      expected.push({
        key: payer.key, name: payer.name, on: late ? todayKey : on, late,
        typical: payer.typical, low: payer.low, high: payer.high,
      });
    }
  }
  return expected.sort((a, b) => a.on.localeCompare(b.on) || b.typical - a.typical);
}
