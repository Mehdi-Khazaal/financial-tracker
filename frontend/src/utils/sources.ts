/**
 * The shared reads a page can be built from: which cached read, and how to get
 * the page's shape out of the answer. An answer of an unexpected shape throws,
 * so it shows as "could not load" and never as an empty list.
 */
import type {
  Account, Asset, BudgetProgressSummary, Category, Collection, ExpectedRefund, HoldingsValuation, InvestmentSummary, Loan,
  MonthSnapshot, PaycheckPlan, RecurringOverview, RecurringTransaction, SavingsGoal, Transaction,
} from '../types';
import {
  fetchAllTransactions, getAccountHistories, getAccounts, getAssets, getBudgetProgress, getCategories, getCollections,
  getHoldingValuations, getInvestmentAccounts, getLoans, getNetWorthHistory, getPaycheckPlan, getRecurring,
  getRecurringOverview, getRefunds, getSavingsGoals,
} from './api';

export interface Source<T> {
  /** What a banner calls it when it could not be loaded. */
  label: string;
  /** Its key in the read cache. */
  key: string;
  read: () => Promise<unknown>;
  pick: (answer: any) => T;
}

const rows = <T,>(label: string, key: string, read: () => Promise<unknown>): Source<T[]> => ({
  label, key, read,
  pick: answer => {
    if (!Array.isArray(answer?.data)) throw new Error(`Unexpected ${label}`);
    return answer.data;
  },
});
const body = <T,>(label: string, key: string, read: () => Promise<unknown>): Source<T> => ({
  label, key, read,
  pick: answer => {
    if (!answer?.data || typeof answer.data !== 'object') throw new Error(`Unexpected ${label}`);
    return answer.data;
  },
});

export interface Ledger { transactions: Transaction[]; truncated: boolean; loaded: number; }

export const SOURCES = {
  accounts: rows<Account>('accounts', 'accounts', () => getAccounts()),
  ledger: {
    label: 'transactions', key: 'transactions:all', read: () => fetchAllTransactions(), pick: answer => answer,
  } as Source<Ledger>,
  goals: rows<SavingsGoal>('savings goals', 'savings-goals', () => getSavingsGoals()),
  categories: rows<Category>('categories', 'categories', () => getCategories()),
  netWorthHistory: rows<MonthSnapshot>('net worth history', 'net-worth:24', () => getNetWorthHistory(24)),
  assets: rows<Asset>('assets', 'assets', () => getAssets()),
  valuations: body<HoldingsValuation>('market prices', 'valuations', () => getHoldingValuations()),
  recurring: rows<RecurringTransaction>('recurring', 'recurring', () => getRecurring()),
  recurringOverview: body<RecurringOverview>('recurring overview', 'recurring-overview', () => getRecurringOverview()),
  budgets: body<BudgetProgressSummary>('budgets', 'budget-progress', () => getBudgetProgress()),
  collections: rows<Collection>('collections', 'collections', () => getCollections()),
  refunds: rows<ExpectedRefund>('refunds', 'refunds', () => getRefunds()),
  investmentAccounts: rows<InvestmentSummary>('retirement accounts', 'investments', () => getInvestmentAccounts()),
  loans: rows<Loan>('loans', 'loans', () => getLoans()),
  accountHistories: body<Record<number, MonthSnapshot[]>>('history', 'account-histories', () => getAccountHistories(6)),
  paycheckPlan: body<PaycheckPlan>('paycheck plan', 'paycheck-plan', () => getPaycheckPlan()),
};
