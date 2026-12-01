/**
 * Investment (capital) accounts: a Roth IRA or 401(k) tracked by what was put
 * in, never by what it is worth. The server does the arithmetic
 * (`backend/services/investment_accounts.py`); these helpers only word it.
 *
 * Kept small and free of React so the Accounts page can import the labels
 * without pulling the Roth screen into its chunk.
 */

import type { Account, InvestmentKind, InvestmentLimitYear, InvestmentSummary } from '../../types';
import { dayLabel, dollars, plural } from '../analytics/format';

export const KIND_LABELS: Record<InvestmentKind, string> = {
  roth_ira: 'Roth IRA',
  traditional_ira: 'Traditional IRA',
  '401k': '401(k)',
  brokerage: 'Brokerage',
};

export const KIND_OPTIONS: { value: InvestmentKind; label: string }[] = (
  Object.keys(KIND_LABELS) as InvestmentKind[]
).map(value => ({ value, label: KIND_LABELS[value] }));

export const isCapital = (account: Pick<Account, 'type'> | null | undefined): boolean =>
  account?.type === 'capital';

export const kindLabel = (kind: InvestmentKind | null | undefined): string =>
  (kind && KIND_LABELS[kind]) || 'Investment account';

export const linkToInvestment = (accountId: number): string => `/investments/${accountId}`;

/** What the number on a capital account means, said everywhere it appears. */
export const PUT_IN_NOTE = 'What you put in, not market value';

export const num = (value: number | string | null | undefined): number => Number(value) || 0;

/** 0–100 of the year's limit used. */
export const meterPercent = (meter: InvestmentLimitYear): number => {
  const limit = num(meter.limit);
  return limit > 0 ? Math.min(100, (num(meter.contributed) / limit) * 100) : 0;
};

/** "$1,000.00 of $7,500" — the limit in whole dollars, as the IRS states it. */
export const meterAmounts = (meter: InvestmentLimitYear): string =>
  `${dollars(num(meter.contributed))} of ${dollars(num(meter.limit), 0)}${meter.limit_estimated ? '*' : ''}`;

/**
 * The line under a meter: time left and the pace that would use the room, or
 * what went wrong.
 */
export function meterDetail(meter: InvestmentLimitYear): string {
  const over = num(meter.over);
  if (over > 0) {
    return `${dollars(over)} over the limit. An excess contribution is taxed 6% a year until it is removed, so ask your provider to take it out before ${dayLabel(meter.deadline)}.`;
  }
  if (num(meter.remaining) <= 0) return `${meter.year} is maxed out.`;
  const days = meter.days_left === 1 ? '1 day left' : `${meter.days_left} days left`;
  if (!meter.pace) return `${days} · until ${dayLabel(meter.deadline)}`;
  const per = meter.pace.per === 'paycheck' ? 'a paycheck' : 'a month';
  return `${days} · about ${dollars(num(meter.pace.amount), 0)} ${per} to max it`;
}

export const ESTIMATE_NOTE = '* This year’s limit isn’t in Fintrack yet, so last year’s is shown.';

/** "SPY $999.60 · Cash $0.40", in the order the server sorted them. */
export function positionsLine(summary: InvestmentSummary): string {
  const parts = summary.positions.map(p => `${p.symbol} ${dollars(num(p.amount))}`);
  const cash = num(summary.cash);
  if (cash !== 0 || parts.length === 0) {
    parts.push(cash < 0 ? `Cash −${dollars(cash)}` : `Cash ${dollars(cash)}`);
  }
  return parts.join(' · ');
}

/** "1 deposit to add" when the bank shows money sent here that isn't counted yet. */
export const depositsToAddLabel = (summary: InvestmentSummary): string | null =>
  summary.deposits_to_add.length > 0 ? `${plural(summary.deposits_to_add.length, 'deposit')} to add` : null;

/** "$500.00 not invested since Nov 24", or null. */
export const idleCashLabel = (summary: InvestmentSummary): string | null =>
  summary.idle_cash_since ? `${dollars(num(summary.cash))} not invested since ${dayLabel(summary.idle_cash_since)}` : null;

/**
 * Cash below zero means buys were recorded before the deposit that paid for
 * them was added, which is how the owner's first day went.
 */
export const negativeCashNote = (summary: InvestmentSummary): string | null =>
  num(summary.cash) < 0
    ? `Buys add up to ${dollars(-num(summary.cash))} more than you've put in. Add the deposit that paid for them.`
    : null;

/**
 * The tax years a deposit made on `isoDate` may count for, newest first: the
 * year it was made, plus the year before until April 15. Mirrors
 * `years_for_deposit` on the server, which has the final say.
 */
export function yearsForDeposit(isoDate: string): number[] {
  const year = Number(isoDate.slice(0, 4));
  const monthDay = isoDate.slice(5, 10);
  return monthDay <= '04-15' ? [year, year - 1] : [year];
}

/** "For 2026" / "For 2026 or 2025" — the years a deposit on this date may count for. */
export const yearChoiceLabel = (years: number[]): string =>
  `For ${[...years].sort((a, b) => b - a).join(' or ')}`;
