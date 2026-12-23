/**
 * The cash calendar: bills and pay on the days they land, and what the
 * spendable balance should be at the end of each day.
 *
 * It starts from "available to spend" today (checking and cash, less the money
 * set aside for goals) and walks forward one day at a time. A bill or payday
 * moves that balance only when it is paid from, or into, a spendable account: a
 * bill on a credit card is listed, but cash stays put until the card itself is
 * paid. Pay and card payments that are not set up as recurring come in as
 * estimates (`cardPayments.ts`, and `paychecks.ts` in Analytics). An optional typical day-to-day amount comes off every day after today, so the
 * low point is not flattered by pretending groceries are free.
 *
 * Pure and date-string based (`YYYY-MM-DD`), so it is tested without a clock.
 */

import type { RecurringPeriod } from '../../types';
import { PAY_GRACE_DAYS, addDays, daysApart, dueDates } from './schedule';

/** A recurring charge or payment, as the calendar needs it. */
export interface Schedule {
  id: number;
  name: string;
  /** Signed: bills negative, pay positive. */
  amount: number;
  nextDate: string;
  period: RecurringPeriod;
  accountId: number | null;
  accountName: string | null;
  isVariable: boolean;
  /** The day of the month it falls on, when known. */
  anchorDay?: number | null;
}

/**
 * Money expected to move but not set up as recurring: pay seen in past
 * deposits, or a card's usual payment. Always shown as an estimate.
 */
export interface EstimatedFlow {
  key: string;
  name: string;
  /** Signed, like a schedule. */
  amount: number;
  date: string;
  kind: 'income' | 'card-payment';
  accountName: string | null;
  /** The smallest and largest recent amounts, unsigned. */
  low: number;
  high: number;
}

export interface CalendarEvent {
  /** Unique per occurrence: the schedule id and the date. */
  key: string;
  name: string;
  amount: number;
  date: string;
  kind: 'bill' | 'income' | 'card-payment';
  /** Paid from or into checking or cash, so it moves the balance shown. */
  movesCash: boolean;
  accountName: string | null;
  isVariable: boolean;
  /** Was due before today and is still open; shown on today. */
  overdue: boolean;
  /** The part already kept out of the balance: cash held to pay for something from a goal. */
  held: number;
  /** Worked out from history rather than set up; the recent range comes with it. */
  estimate: { low: number; high: number } | null;
}

export interface CalendarDay {
  date: string;
  events: CalendarEvent[];
  /** Expected spendable balance at the end of the day. */
  balance: number;
}

export interface CashCalendar {
  days: CalendarDay[];
  /** The day the balance is lowest (the first, if it repeats). */
  lowest: CalendarDay | null;
  /** The first day the balance ends below the warning line. */
  firstBelow: CalendarDay | null;
  nextIncome: CalendarEvent | null;
  billsTotal: number;
  billCount: number;
}

/** The last day of the month after `iso`'s: the calendar's horizon. */
export const endOfNextMonth = (iso: string): string => {
  const [y, m] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);
};

/**
 * Every firing of every schedule between `from` and `to`, inclusive. A charge
 * still open from before `from` is owed, so it appears once, on `from`. Pay is
 * expected late only for a few days: after that it cannot be counted on.
 */
export function occurrences(
  schedules: Schedule[],
  from: string,
  to: string,
  spendableAccountIds: Set<number>,
): CalendarEvent[] {
  const events: CalendarEvent[] = [];
  schedules.forEach(s => {
    if (s.amount === 0) return;
    const kind = s.amount < 0 ? 'bill' : 'income';
    const movesCash = s.accountId == null || spendableAccountIds.has(s.accountId);
    let overdueShown = false;
    dueDates(s.nextDate, s.period, s.anchorDay, to).forEach(due => {
      const overdue = due < from;
      if (overdue && (overdueShown || (kind === 'income' && daysApart(due, from) > PAY_GRACE_DAYS))) return;
      events.push({
        key: `${s.id}:${due}`,
        name: s.name,
        amount: s.amount,
        date: overdue ? from : due,
        kind,
        movesCash,
        accountName: s.accountName,
        isVariable: s.isVariable,
        overdue,
        held: 0,
        estimate: null,
      });
      if (overdue) overdueShown = true;
    });
  });
  return events.sort((a, b) => a.date.localeCompare(b.date) || a.amount - b.amount);
}

export function buildCashCalendar(options: {
  schedules: Schedule[];
  /** Expected pay and card payments that are not set up as recurring. */
  estimates?: EstimatedFlow[];
  startBalance: number;
  spendableAccountIds: Set<number>;
  today: string;
  /** Last day to project, inclusive. */
  until: string;
  /**
   * Cash held for card payments that `startBalance` already leaves out, by what
   * pays the card (`CardPaymentOutlook.payers`). It leaves the balance once.
   */
  held?: Map<string, number>;
  /** Typical day-to-day spending, taken off each day after today. */
  dailySpend: number;
  /** Warn when a day ends below this. */
  threshold: number | null;
}): CashCalendar {
  const { schedules, startBalance, spendableAccountIds, today, until, dailySpend, threshold, estimates = [] } = options;
  const events = [
    ...occurrences(schedules, today, until, spendableAccountIds),
    ...estimates
      .filter(e => e.date >= today && e.date <= until)
      .map((e): CalendarEvent => ({
        key: e.key,
        name: e.name,
        amount: e.amount,
        date: e.date,
        kind: e.kind,
        movesCash: true,
        accountName: e.accountName,
        isVariable: true,
        overdue: false,
        held: 0,
        estimate: { low: e.low, high: e.high },
      })),
  ].sort((a, b) => a.date.localeCompare(b.date) || a.amount - b.amount);
  const left = new Map(options.held);
  events.forEach(e => {
    const payer = e.key.split(':')[0];
    if (!e.movesCash || e.amount >= 0 || !left.get(payer)) return;
    e.held = Math.min(left.get(payer) ?? 0, -e.amount);
    left.set(payer, (left.get(payer) ?? 0) - e.held);
  });
  const byDate = new Map<string, CalendarEvent[]>();
  events.forEach(e => byDate.set(e.date, [...(byDate.get(e.date) ?? []), e]));

  const days: CalendarDay[] = [];
  let balance = startBalance;
  for (let date = today, i = 0; date <= until && i < 400; date = addDays(date, 1), i += 1) {
    if (i > 0) balance -= dailySpend;
    const dayEvents = byDate.get(date) ?? [];
    dayEvents.forEach(e => { if (e.movesCash) balance += e.amount + e.held; });
    days.push({ date, events: dayEvents, balance });
  }

  const lowest = days.reduce<CalendarDay | null>((low, d) => (low == null || d.balance < low.balance ? d : low), null);
  const bills = events.filter(e => e.kind === 'bill');
  return {
    days,
    lowest,
    firstBelow: threshold == null ? null : days.find(d => d.balance < threshold) ?? null,
    nextIncome: events.find(e => e.kind === 'income') ?? null,
    billsTotal: bills.reduce((s, e) => s + Math.abs(e.amount), 0),
    billCount: bills.length,
  };
}
