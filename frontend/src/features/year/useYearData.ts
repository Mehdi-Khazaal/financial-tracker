import { useCallback, useEffect, useState } from 'react';
import type { Account, Category, Collection, HoldingsValuation, InvestmentSummary, MonthSnapshot, Asset, Transaction } from '../../types';
import {
  fetchAllTransactions, getAccounts, getAssets, getCategories, getCollections, getHoldingValuations,
  getInvestmentAccounts, getNetWorthHistory,
} from '../../utils/api';
import { indexValuations, NO_VALUATIONS } from '../portfolio/calculations/investments';
import type { YearSources } from './calculations/yearReport';

const rows = <T,>(value: unknown): T[] => (Array.isArray(value) ? value as T[] : []);

/** The endpoint's longest window: three years of month ends. */
const HISTORY_MONTHS = 36;

/**
 * Everything the year page and the tax folder read. Transactions, accounts and
 * categories decide what counts as income or spending, so without any of them
 * there is no honest total and the page shows an error. The rest only adds.
 */
export function useYearData() {
  const [data, setData] = useState<(YearSources & { truncated: boolean }) | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const [page, accountsRes, categoriesRes, extras] = await Promise.all([
        fetchAllTransactions(), getAccounts(), getCategories(),
        Promise.allSettled([getCollections(), getNetWorthHistory(HISTORY_MONTHS), getAssets(), getHoldingValuations()]),
      ]);
      const accounts = rows<Account>(accountsRes.data);
      const [collections, snapshots, assets, valuations] = extras
        .map(r => (r.status === 'fulfilled' ? (r.value as { data: unknown }).data : null));
      const investments = accounts.some(a => a.type === 'capital')
        ? await getInvestmentAccounts().then(res => rows<InvestmentSummary>(res.data), () => null)
        : [];
      setData({
        transactions: rows<Transaction>(page.transactions),
        truncated: page.truncated,
        accounts,
        categories: rows<Category>(categoriesRes.data),
        collections: rows<Collection>(collections),
        snapshots: rows<MonthSnapshot>(snapshots),
        assets: assets ? rows<Asset>(assets) : null,
        valuations: valuations ? indexValuations(valuations as HoldingsValuation) : NO_VALUATIONS,
        investments,
      });
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  return { data, failed, load };
}
