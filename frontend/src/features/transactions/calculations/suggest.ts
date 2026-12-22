import type { Category, Transaction } from '../../../types';
import type { CategorizeSuggestion } from '../../../components/transactions/CategorizeSheet';
import { selectableCategories } from '../../../components/modals/categoryOptions';
import { merchantIdentity } from '../../analytics/calculations/transactions';

const LIMIT = 4;

/**
 * Categories to offer first for one transaction.
 *
 * What the same merchant was filed under before comes first, most used first.
 * The rest of the row is filled with the categories used most in general. Both
 * only count rows that move money the same way, and only offer categories that
 * can hold such a row: a salary is never suggested for a coffee.
 */
export function categorySuggester(transactions: Transaction[], categories: Category[]) {
  const incoming = (tx: Transaction) => Number(tx.amount) > 0;
  const byMerchant = new Map<string, Map<number, number>>();
  const overall = { in: new Map<number, number>(), out: new Map<number, number>() };
  const add = (counts: Map<number, number>, id: number) => counts.set(id, (counts.get(id) ?? 0) + 1);

  transactions.forEach(tx => {
    // A split row's main category says little about the merchant.
    if (tx.category_id == null || (tx.splits && tx.splits.length > 0)) return;
    const way = incoming(tx) ? 'in' : 'out';
    add(overall[way], tx.category_id);
    const merchant = merchantIdentity(tx);
    if (!merchant) return;
    const key = `${way}:${merchant}`;
    if (!byMerchant.has(key)) byMerchant.set(key, new Map());
    add(byMerchant.get(key)!, tx.category_id);
  });

  const ranked = (counts: Map<number, number> | undefined) =>
    Array.from(counts ?? []).sort((a, b) => b[1] - a[1]);

  return (tx: Transaction): CategorizeSuggestion[] => {
    const way = incoming(tx) ? 'in' : 'out';
    const offered = new Map(selectableCategories(categories, way === 'in' ? 'income' : 'expense').map(c => [c.id, c]));
    const merchant = merchantIdentity(tx);
    const picks = new Map<number, CategorizeSuggestion>();
    const take = (rows: [number, number][], fromMerchant: boolean) => rows.forEach(([id, count]) => {
      const category = offered.get(id);
      if (category && picks.size < LIMIT && !picks.has(id)) picks.set(id, { ...category, count, fromMerchant });
    });
    take(ranked(merchant ? byMerchant.get(`${way}:${merchant}`) : undefined), true);
    take(ranked(overall[way]), false);
    return Array.from(picks.values());
  };
}
