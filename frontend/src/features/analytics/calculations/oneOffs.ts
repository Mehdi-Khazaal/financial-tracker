/**
 * Big one-off spending, left out of a usual month.
 *
 * The goal plan funds goals from what a month keeps. As a plain average that
 * figure absorbed every large purchase: on the live ledger a $7,000
 * motorcycle, a $3,050 car repair and $10,510 of tuition pulled "you keep"
 * down to $783 a month, against about $1,935 in a typical month, and counted
 * tuition twice (once as past spending, again as the Education goal saving
 * for the next semester).
 *
 * A one-off is an expense of at least `ONE_OFF_MIN` that is not routine:
 * routine means the same merchant charged a similar amount (within
 * `SIMILAR_SHARE`) in at least `ROUTINE_OTHER_MONTHS` other months, like rent.
 * The user's own mark (`Transaction.one_off`) overrides the rule either way.
 *
 * What a goal was for is left out too (`outsideUsualMonth`): money saved for a
 * trip and spent on the trip says nothing about an ordinary month.
 *
 * Mirrors `services/one_offs.py`; the two must agree.
 */

import type { Transaction } from '../../../types';
import type { ClassificationContext } from '../types';
import { dollars } from '../format';
import { classifyTransaction, merchantKeyOf } from './transactions';

export const ONE_OFF_MIN = 1000;
const SIMILAR_SHARE = 0.25;
const ROUTINE_OTHER_MONTHS = 2;

export interface OneOff {
  transaction: Transaction;
  month: string;
  /** Amount spent, positive. */
  amount: number;
  /** True when the rule decided; false when the user marked it. */
  automatic: boolean;
}

/** What the rule alone says, ignoring the user's mark. */
function ruleSaysOneOff(
  tx: Transaction,
  amount: number,
  byMerchant: Map<string, { month: string; amount: number }[]>,
): boolean {
  if (amount < ONE_OFF_MIN) return false;
  const month = tx.transaction_date.slice(0, 7);
  const similarMonths = new Set(
    (byMerchant.get(merchantKeyOf(tx)) ?? [])
      .filter(o => o.month !== month && Math.abs(o.amount - amount) <= amount * SIMILAR_SHARE)
      .map(o => o.month),
  );
  return similarMonths.size < ROUTINE_OTHER_MONTHS;
}

function spendingByMerchant(transactions: Transaction[], ctx: ClassificationContext) {
  const spending = transactions
    .filter(tx => classifyTransaction(tx, ctx) === 'expense')
    .map(tx => ({ tx, amount: Math.abs(Number(tx.amount)) }));
  const byMerchant = new Map<string, { month: string; amount: number }[]>();
  spending.forEach(({ tx, amount }) => {
    const key = merchantKeyOf(tx);
    byMerchant.set(key, [...(byMerchant.get(key) ?? []), { month: tx.transaction_date.slice(0, 7), amount }]);
  });
  return { spending, byMerchant };
}

/**
 * Every one-off among `transactions`, keyed by transaction id. Routine is
 * judged against the same list, so pass enough history for a monthly charge
 * to show up in other months.
 */
export function findOneOffs(transactions: Transaction[], ctx: ClassificationContext): Map<number, OneOff> {
  const { spending, byMerchant } = spendingByMerchant(transactions, ctx);
  const found = new Map<number, OneOff>();
  spending.forEach(({ tx, amount }) => {
    const marked = tx.one_off;
    const isOneOff = marked == null ? ruleSaysOneOff(tx, amount, byMerchant) : marked;
    if (isOneOff) found.set(tx.id, { transaction: tx, month: tx.transaction_date.slice(0, 7), amount, automatic: marked == null });
  });
  return found;
}

/**
 * Whether the rule, with no mark from the user, would call `tx` a one-off;
 * null when it is not spending at all. The edit form uses it to show the
 * current answer and to hand a transaction back to the rule.
 */
export function automaticOneOff(
  tx: Transaction,
  transactions: Transaction[],
  ctx: ClassificationContext,
): boolean | null {
  if (classifyTransaction(tx, ctx) !== 'expense') return null;
  const { byMerchant } = spendingByMerchant(transactions, ctx);
  return ruleSaysOneOff(tx, Math.abs(Number(tx.amount)), byMerchant);
}

/** What goals paid of a purchase, less what this row gave back to one. */
const goalPart = (tx: Transaction): number =>
  (tx.paid_from ?? []).reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
  - (tx.refund_of ?? []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

interface Outside {
  month: string;
  amount: number;
  /** The part of `amount` goals paid. */
  goals: number;
}

/**
 * What a usual month leaves out of spending, by transaction id. A one-off goes
 * whole, so the part a goal paid is never left out twice. A refund of a
 * goal-paid purchase is negative: it already lowers its month's spending.
 */
export function outsideUsualMonth(
  transactions: Transaction[],
  ctx: ClassificationContext,
): Map<number, Outside> {
  const out = new Map<number, Outside>();
  findOneOffs(transactions, ctx).forEach((o, id) => out.set(id, {
    month: o.month, amount: o.amount, goals: Math.max(0, Math.min(goalPart(o.transaction), o.amount)),
  }));
  transactions.forEach(tx => {
    const part = goalPart(tx);
    if (Math.abs(part) < 0.005 || out.has(tx.id)) return;
    const kind = classifyTransaction(tx, ctx);
    const size = Math.abs(Number(tx.amount));
    const amount = part > 0 && kind === 'expense' ? Math.min(part, size)
      : part < 0 && kind === 'refund' ? Math.max(part, -size) : 0;
    if (amount !== 0) out.set(tx.id, { month: tx.transaction_date.slice(0, 7), amount, goals: amount });
  });
  return out;
}

/** What is left out of a comparison with a usual month, for saying so. */
export interface LeftOut {
  /** All of it: subtract this from complete spending to get the everyday part. */
  total: number;
  /** The part goals paid. The rest is big one-offs. */
  goals: number;
}

export interface Everyday {
  /** The same rows with only their everyday part; rows with none are gone. */
  transactions: Transaction[];
  /** What was taken out of these rows, which may be any subset of the history. */
  leftOut: (rows: Transaction[]) => LeftOut;
}

/**
 * The history as a usual month sees it. Every comparison with a usual or
 * typical month uses this on both sides; anything else reads a trip its goal
 * paid for as overspending. Totals, budgets and month-against-month figures
 * stay complete.
 */
export function everydaySpending(transactions: Transaction[], ctx: ClassificationContext): Everyday {
  const outside = outsideUsualMonth(transactions, ctx);
  const rows = outside.size === 0 ? transactions : transactions.flatMap(tx => {
    const part = outside.get(tx.id);
    if (!part) return [tx];
    const share = 1 - Math.abs(part.amount) / Math.abs(Number(tx.amount));
    if (share < 0.00001) return [];
    return [{
      ...tx,
      amount: Number(tx.amount) * share,
      splits: tx.splits?.map(split => ({ ...split, amount: String(Number(split.amount) * share) })),
    }];
  });
  return {
    transactions: rows,
    leftOut: subset => subset.reduce<LeftOut>((sum, tx) => {
      const part = outside.get(tx.id);
      return part ? { total: sum.total + part.amount, goals: sum.goals + part.goals } : sum;
    }, { total: 0, goals: 0 }),
  };
}

/** "not counting $1,060 paid from goals", or null when nothing was left out. */
export function leftOutText({ total, goals }: LeftOut): string | null {
  const parts = [
    goals >= 1 ? `${dollars(goals, 0)} paid from goals` : null,
    total - goals >= 1 ? `${dollars(total - goals, 0)} in big one-offs` : null,
  ].filter(Boolean);
  return parts.length > 0 ? `not counting ${parts.join(' and ')}` : null;
}
