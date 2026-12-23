import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useRouteTab } from '../context/TabContext';
import { localDateStr } from '../utils/date';
import { useToday } from '../hooks/useToday';
import { Transaction, Account, Category } from '../types';
import {
  deleteTransaction, cleanDescription, updateTransaction, addToCollection,
} from '../utils/api';
import {
  buildClassificationContext, classifyTransaction,
} from '../features/analytics/calculations/transactions';
import { calculatePeriodMetrics } from '../features/analytics/calculations/metrics';
import type { ClassificationContext } from '../features/analytics/types';
import { useDeepLinkParams } from '../hooks/useDeepLinkParams';
import { DEEP_LINK_KEYS, linkToCategoryAnalytics, linkToCollection, parseIdParam } from '../lib/deepLinks';
import { downloadCSV, printPDF } from '../utils/export';
import { AppShell, PageLayout } from '../components/layout/AppShell';
import PageTabs from '../components/PageTabs';
import BottomSheet from '../components/BottomSheet';
import AddTransactionModal from '../components/modals/AddTransactionModal';
import EditTransactionModal from '../components/modals/EditTransactionModal';
import TransferModal from '../components/modals/TransferModal';
import ImportSheet from '../components/modals/ImportSheet';
import TransactionCard, { type CollectionChip } from '../components/transactions/TransactionCard';
import AddToCollectionSheet, { addedMessage } from '../features/collections/components/AddToCollectionSheet';
import CategorizeSheet from '../components/transactions/CategorizeSheet';
import CategoryBoard from '../features/transactions/components/CategoryBoard';
import TransferSuggestions from '../features/transactions/components/TransferSuggestions';
import CollectionsView from '../features/collections/components/CollectionsView';
import DayHeader from '../features/transactions/components/DayHeader';
import { buildBoard } from '../features/transactions/calculations/board';
import { firstRows, groupByDay } from '../features/transactions/calculations/timeline';
import { applyTransactionFilters, type TransactionFilters } from '../features/transactions/calculations/filters';
import { categorySuggester } from '../features/transactions/calculations/suggest';
import ExpectedRefunds from '../features/refunds/components/ExpectedRefunds';
import RowMenu from '../features/settings/components/RowMenu';
import QueuedEntries from '../features/transactions/components/QueuedEntries';
import { readableOn } from '../utils/contrast';
import PullToRefresh from '../components/PullToRefresh';
import { useAuth } from '../context/AuthContext';
import { useToast } from '../context/ToastContext';
import { usePullToRefresh } from '../hooks/usePullToRefresh';
import DataStatus from '../components/DataStatus';
import { SOURCES } from '../utils/sources';
import { useSources } from '../hooks/useSources';
import { TransactionListSkeleton } from '../components/Skeleton';

type Tab = 'transactions' | 'list' | 'recurring' | 'collections';

const PAGE = { ledger: SOURCES.ledger, accounts: SOURCES.accounts, categories: SOURCES.categories };
/** Collections only decorate this page, so a failure there stays quiet. */
const EXTRAS = { collections: SOURCES.collections };
const NONE: never[] = [];

/** Review across every month: all that still needs a category. */
const ALL_MONTHS = 'all';

const fmt = (n: number) =>
  Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Timeline rows drawn at a time; more are added as you scroll. */
const TIMELINE_CHUNK = 150;

const formatMonth = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  return new Date(y, m - 1).toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
};

// ── Category detail modal ─────────────────────────────────────────────────────
interface CatDetailProps {
  cat: Category | null;
  allTransactions: Transaction[];
  accounts: Account[];
  /** Shared classifier, so this drawer agrees with the board behind it. */
  classification: ClassificationContext;
  onClose: () => void;
  onEditTx: (tx: Transaction) => void;
  defaultMonth?: string;
}
const CategoryDetailModal: React.FC<CatDetailProps> = ({ cat, allTransactions, accounts, classification, onClose, onEditTx, defaultMonth }) => {
  const [localMonth, setLocalMonth] = useState(defaultMonth ?? '');

  // Reset to the board's selected month each time a (new) category is opened
  useEffect(() => {
    if (cat) setLocalMonth(defaultMonth ?? '');
  }, [cat, defaultMonth]);

  // All transactions for this category (all time)
  const allCatTxs = cat
    ? allTransactions.filter(t => t.category_id === cat.id)
    : [];

  // Months that have at least one transaction in this category, newest first
  const catMonths = Array.from(
    new Set(allCatTxs.map(t => t.transaction_date.slice(0, 7)))
  ).sort().reverse();

  // Active month: honour the local pick if valid, otherwise fall back to most recent
  const effectiveMonth = catMonths.includes(localMonth) ? localMonth : (catMonths[0] ?? '');

  // Displayed list: filtered by month, sorted newest first
  const catTxs = allCatTxs
    .filter(t => !effectiveMonth || t.transaction_date.startsWith(effectiveMonth))
    .sort((a, b) => b.transaction_date.localeCompare(a.transaction_date));

  // Net of refunds, and never counting a card payment as income — the same
  // rules the category columns and every other screen apply.
  const metrics = calculatePeriodMetrics(catTxs, classification);
  const spent = metrics.expenses;
  const income = metrics.income;
  const refunds = metrics.refunds;

  return (
    <BottomSheet isOpen={!!cat} onClose={onClose}>
      {cat && (
        <>
          {/* Modal header */}
          <div className="flex items-center justify-between px-5 py-4" style={{ borderBottom: '1px solid var(--line)' }}>
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
                style={{ backgroundColor: `${cat.color}15`, border: `1px solid ${cat.color}25` }}>
                <div className="w-3 h-3 rounded-full" style={{ backgroundColor: cat.color }} />
              </div>
              <div>
                <h2 className="font-bold text-[15px]" style={{ color: 'var(--fg)' }}>{cat.name}</h2>
                <p className="text-xs mt-0.5" style={{ color: 'var(--dim)' }}>
                  {catTxs.length} transaction{catTxs.length !== 1 ? 's' : ''}
                  {spent > 0 && <> · <span style={{ color: 'var(--fg)' }}>−${fmt(spent)}</span></>}
                  {income > 0 && <> · <span style={{ color: 'var(--pos)' }}>+${fmt(income)}</span></>}
                  {refunds > 0 && <> · <span style={{ color: 'var(--pos)' }}>${fmt(refunds)} refunded</span></>}
                </p>
              </div>
            </div>
            <button onClick={onClose}
              className="w-11 h-11 md:w-8 md:h-8 rounded-full flex items-center justify-center transition-colors"
              aria-label="Close"
              style={{ backgroundColor: 'var(--elev-sub)', color: 'var(--muted)' }}>
              <svg viewBox="0 0 20 20" fill="currentColor" className="w-4 h-4" aria-hidden="true">
                <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
              </svg>
            </button>
          </div>

          {/* Where this category goes next: the Analytics drawer for the same
              category, which carries its trend and comparison against average. */}
          <div className="px-5 py-2.5 flex items-center justify-between gap-3" style={{ borderBottom: '1px solid var(--line)' }}>
            <p className="text-xs" style={{ color: 'var(--dim)' }}>Spending here over time</p>
            <Link
              to={linkToCategoryAnalytics(cat.id)}
              onClick={onClose}
              className="text-xs font-semibold shrink-0 flex items-center px-1"
              style={{ color: 'var(--accent)', minHeight: 36 }}
            >
              Compare in Analytics →
            </Link>
          </div>

          {/* Month pills */}
          {catMonths.length > 0 && (
            <div
              className="flex gap-1.5 px-5 py-3 overflow-x-auto hide-scrollbar shrink-0"
              style={{ borderBottom: '1px solid var(--line)' }}
            >
              {catMonths.map(m => (
                <button
                  key={m}
                  onClick={() => setLocalMonth(m)}
                  className="shrink-0 px-3 py-1 rounded-full text-xs font-semibold transition-all"
                  style={effectiveMonth === m
                    ? { backgroundColor: cat.color, color: readableOn(cat.color) }
                    : { backgroundColor: 'var(--elev-sub)', color: 'var(--muted)', border: '1px solid var(--line)' }}
                >
                  {formatMonth(m)}
                </button>
              ))}
            </div>
          )}

          {/* Transaction list */}
          {catTxs.length === 0 ? (
            <div className="py-14 text-center">
              <p className="text-sm font-medium" style={{ color: 'var(--fg)' }}>Nothing in this month</p>
              <p className="text-xs mt-1.5" style={{ color: 'var(--muted)' }}>
                Pick another month above, or drag a transaction onto this category.
              </p>
            </div>
          ) : (
            <div className="pb-6">
              {catTxs.map((tx, i) => {
                const pos = Number(tx.amount) >= 0;
                const accName = accounts.find(a => a.id === tx.account_id)?.name ?? '';
                const dateStr = new Date(tx.transaction_date + 'T00:00:00').toLocaleDateString('en-US', {
                  month: 'short', day: 'numeric', year: 'numeric',
                });
                return (
                  <button key={tx.id} type="button"
                    onClick={() => { onClose(); onEditTx(tx); }}
                    className="w-full text-left flex items-center gap-3 px-5 py-3.5 cursor-pointer transition-colors"
                    style={{ borderBottom: i < catTxs.length - 1 ? '1px solid var(--line)' : 'none' }}
                    onMouseEnter={e => (e.currentTarget.style.backgroundColor = 'var(--elev-sub)')}
                    onMouseLeave={e => (e.currentTarget.style.backgroundColor = 'transparent')}
                  >
                    <span className="block flex-1 min-w-0">
                      <span className="block text-sm font-medium truncate" style={{ color: 'var(--fg)' }}>
                        {cleanDescription(tx.description)}
                      </span>
                      <span className="block text-xs mt-0.5" style={{ color: 'var(--muted)' }}>
                        {accName} · {dateStr}
                      </span>
                    </span>
                    <span className="flex items-center gap-2 shrink-0">
                      <span className="block font-mono font-bold text-sm"
                        style={{ color: pos ? 'var(--pos)' : 'var(--fg)', fontVariantNumeric: 'tabular-nums' }}>
                        {pos ? '+' : '−'}${fmt(Math.abs(Number(tx.amount)))}
                      </span>
                      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5"
                        className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--dim)' }}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M8.25 4.5l7.5 7.5-7.5 7.5" />
                      </svg>
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </>
      )}
    </BottomSheet>
  );
};

// ── Main Component ─────────────────────────────────────────────────────────────
const Transactions: React.FC = () => {
  const toast = useToast();
  const [tab, setTab] = useRouteTab('/transactions');
  const navigate = useNavigate();
  const { connection } = useAuth();

  // Recurring bills have their own page. The tab stays in the switcher so the
  // three views of money-in-and-out remain together, but choosing it goes
  // there — and this page falls back to the Timeline for the return trip.
  useEffect(() => {
    if (tab !== 'recurring') return;
    setTab('list');
    navigate('/recurring');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const live = useSources(PAGE);
  const extras = useSources(EXTRAS);
  const accounts = live.data.accounts ?? NONE;
  const categories = live.data.categories ?? NONE;
  const collections = extras.data.collections ?? NONE;
  const failedSources = live.missing;
  const ledger = live.data.ledger;
  // Not an error: there is more history than the page will hold, and that has
  // to be said rather than shown as a complete list.
  const truncatedAt = ledger?.truncated ? ledger.loaded : null;

  // Categories picked here that the server has not confirmed yet, laid over
  // the ledger so a row moves the moment it is filed.
  const [filing, setFiling] = useState<ReadonlyMap<number, number | null>>(new Map());
  const transactions = useMemo<Transaction[]>(() => {
    const rows = ledger?.transactions ?? NONE;
    if (filing.size === 0) return rows;
    return rows.map(t => (filing.has(t.id) ? { ...t, category_id: filing.get(t.id)! } : t));
  }, [ledger, filing]);

  const [showTx, setShowTx]             = useState(false);
  const [txType, setTxType]             = useState<'income' | 'expense'>('expense');
  const [showTransfer, setShowTransfer] = useState(false);
  const [showImport, setShowImport]     = useState(false);
  const [editTx, setEditTx]             = useState<Transaction | null>(null);

  const [selectedMonth, setSelectedMonth]   = useState(ALL_MONTHS);
  const [draggingTxId, setDraggingTxId]     = useState<number | null>(null);
  const [dragOverTarget, setDragOverTarget] = useState<number | 'uncategorized' | null>(null);
  const [detailCat, setDetailCat]           = useState<Category | null>(null);
  const [mobileView, setMobileView]         = useState<'queue' | 'categories'>('queue');
  const [categorizeTx, setCategorizeTx]     = useState<Transaction | null>(null);
  const [showMonthPicker, setShowMonthPicker] = useState(false);
  const [showAddMenu, setShowAddMenu]         = useState(false);
  const [showExportMenu, setShowExportMenu]   = useState(false);
  const [showFilters, setShowFilters]         = useState(false);

  // Collections: chips on the timeline, the filter, and select mode for
  // putting several transactions in one at once.
  const [selectMode, setSelectMode]           = useState(false);
  const [selectedIds, setSelectedIds]         = useState<Set<number>>(new Set());
  const [showAddToCollection, setShowAddToCollection] = useState(false);
  // Set when the user came from a collection's "Add from Timeline".
  const [collectTarget, setCollectTarget]     = useState<number | null>(null);
  const [openNewCollection, setOpenNewCollection] = useState(false);
  const [pendingCollection, setPendingCollection] = useState('');

  // List tab — pending (form inputs) + applied (what filteredList uses)
  const [pendingDateFrom, setPendingDateFrom] = useState('');
  const [pendingDateTo, setPendingDateTo]     = useState('');
  const [pendingAccount, setPendingAccount]   = useState('');
  const [pendingCategory, setPendingCategory] = useState('');
  const [pendingType, setPendingType]         = useState<'all' | 'income' | 'expense'>('all');
  const [pendingAmountMin, setPendingAmountMin] = useState('');
  const [pendingAmountMax, setPendingAmountMax] = useState('');
  const [appliedFilters, setAppliedFilters]   = useState<TransactionFilters>({
    dateFrom: '', dateTo: '', account: '', category: '',
    type: 'all', amountMin: '', amountMax: '', query: '', collection: '',
  });
  // Search is applied as it is typed — the ledger is already in memory, so
  // there is nothing to wait for — and sits in the same filter set as the
  // panel so "Clear" and the count treat it like any other filter.
  const [searchQuery, setSearchQuery] = useState('');
  useEffect(() => {
    setAppliedFilters(prev => (prev.query === searchQuery ? prev : { ...prev, query: searchQuery }));
  }, [searchQuery]);

  const MAX_TX_SHOWN = 3;

  // refs for the scrollable category grid and the mirrored top scrollbar
  const monthPickerRef  = useRef<HTMLDivElement>(null);
  const addMenuRef      = useRef<HTMLDivElement>(null);
  const exportMenuRef   = useRef<HTMLDivElement>(null);

  // Reads a save has touched come back by themselves; this asks for the rest.
  const { reload } = live;
  const { reload: reloadExtras } = extras;
  const load = useCallback(async () => { await Promise.all([reload(), reloadExtras()]); }, [reload, reloadExtras]);
  const { pulling, refreshing, pullDistance } = usePullToRefresh(load);

  // Arriving from an account card, a category column, or an Analytics drawer.
  // The filter is applied and shown in the Filters panel, so the user can see
  // and change what the link did rather than wondering why the list is short.
  useDeepLinkParams(params => {
    const requestedTab = params.get(DEEP_LINK_KEYS.tab);
    if (requestedTab === 'list' || requestedTab === 'transactions' || requestedTab === 'recurring' || requestedTab === 'collections') {
      setTab(requestedTab);
    }

    const query = params.get(DEEP_LINK_KEYS.query);
    if (query) setSearchQuery(query);
    if (params.get(DEEP_LINK_KEYS.importCsv)) setShowImport(true);
    if (params.get(DEEP_LINK_KEYS.newCollection)) setOpenNewCollection(true);
    const collect = parseIdParam(params.get(DEEP_LINK_KEYS.collect));
    if (collect != null) {
      setTab('list');
      setCollectTarget(collect);
      setSelectMode(true);
      setSelectedIds(new Set());
    }

    const account = parseIdParam(params.get(DEEP_LINK_KEYS.account));
    const category = parseIdParam(params.get(DEEP_LINK_KEYS.category));
    if (account == null && category == null) return;

    const accountValue = account == null ? '' : String(account);
    const categoryValue = category == null ? '' : String(category);
    setPendingAccount(accountValue);
    setPendingCategory(categoryValue);
    setAppliedFilters(prev => ({ ...prev, account: accountValue, category: categoryValue }));
  });

  // ── Month derivations ────────────────────────────────────────────────────────
  const availableMonths = useMemo(() => {
    const s = new Set(transactions.map(t => t.transaction_date.slice(0, 7)));
    return Array.from(s).sort().reverse();
  }, [transactions]);

  const reviewAll = selectedMonth === ALL_MONTHS;
  // The board and the month totals always show one month: the one picked, or
  // this one while the queue covers every month. Local month, not UTC.
  const today = useToday();
  const currentMonth = localDateStr(today).slice(0, 7);
  const boardMonth = !reviewAll
    ? selectedMonth
    : availableMonths.includes(currentMonth) ? currentMonth : availableMonths[0] ?? currentMonth;

  useEffect(() => {
    if (!showMonthPicker && !showAddMenu && !showExportMenu) return;
    const handler = (e: MouseEvent) => {
      if (monthPickerRef.current && !monthPickerRef.current.contains(e.target as Node)) setShowMonthPicker(false);
      if (addMenuRef.current && !addMenuRef.current.contains(e.target as Node)) setShowAddMenu(false);
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) setShowExportMenu(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showMonthPicker, showAddMenu, showExportMenu]);

  const monthPhrase = boardMonth === currentMonth ? 'this month' : `in ${formatMonth(boardMonth)}`;

  const monthTransactions = useMemo(
    () => transactions.filter(t => t.transaction_date.startsWith(boardMonth)),
    [transactions, boardMonth],
  );

  // The same rows the Dashboard's review card counts.
  const uncategorized = useMemo(
    () => (reviewAll ? transactions : monthTransactions).filter(t => t.category_id == null),
    [reviewAll, transactions, monthTransactions],
  );

  // Every month together can be hundreds of rows, so the queue is drawn in
  // chunks like the Timeline.
  const [queueShown, setQueueShown] = useState(TIMELINE_CHUNK);
  const queueRows = uncategorized.slice(0, queueShown);
  const moreQueue = uncategorized.length > queueShown && (
    <button
      type="button"
      onClick={() => setQueueShown(count => count + TIMELINE_CHUNK)}
      className="w-full text-xs font-semibold"
      style={{ minHeight: 44, color: 'var(--accent)' }}
    >
      Show more ({(uncategorized.length - queueShown).toLocaleString()} left)
    </button>
  );

  // The same classifier Dashboard and Analytics use. Counting by raw sign made
  // a credit-card payment read as income and a refund read as income, so this
  // page quoted different totals from the rest of the app for the same month.
  const classification = useMemo(
    () => buildClassificationContext(accounts, categories),
    [accounts, categories],
  );

  const monthMetrics = useMemo(
    () => calculatePeriodMetrics(monthTransactions, classification),
    [monthTransactions, classification],
  );
  const monthIncome = monthMetrics.income;
  const monthExpenses = monthMetrics.expenses;
  const monthNet = monthMetrics.net;

  const reviewTotal = reviewAll ? transactions.length : monthTransactions.length;
  const reviewRate = reviewTotal > 0 ? Math.floor(((reviewTotal - uncategorized.length) / reviewTotal) * 100) : 100;
  const filteredList = useMemo(
    () => applyTransactionFilters(transactions, appliedFilters),
    [transactions, appliedFilters],
  );

  const filteredMetrics = useMemo(
    () => calculatePeriodMetrics(filteredList, classification),
    [filteredList, classification],
  );

  // Sort categories alphabetically A → Z
  const sortedCategories = useMemo(() =>
    [...categories].sort((a, b) => a.name.localeCompare(b.name)),
    [categories],
  );

  const suggestFor = useMemo(() => categorySuggester(transactions, categories), [transactions, categories]);

  const board = useMemo(
    () => buildBoard(sortedCategories, monthTransactions, classification),
    [sortedCategories, monthTransactions, classification],
  );

  const timelineDays = useMemo(
    () => groupByDay(filteredList, classification, today),
    [filteredList, classification, today],
  );

  // Draw the timeline in chunks. Rendering every row at once (thousands after
  // a few years of bank sync) took seconds and grew with every import; totals,
  // search and "select all" still use the whole filtered list.
  const [shownCount, setShownCount] = useState(TIMELINE_CHUNK);
  useEffect(() => { setShownCount(TIMELINE_CHUNK); }, [appliedFilters]);
  const shownDays = useMemo(() => firstRows(timelineDays, shownCount), [timelineDays, shownCount]);
  const hiddenCount = Math.max(0, filteredList.length - shownCount);
  const moreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = moreRef.current;
    if (!el || hiddenCount === 0 || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setShownCount(count => count + TIMELINE_CHUNK);
    }, { rootMargin: '800px 0px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [hiddenCount, shownDays]);

  // ── Handlers ──────────────────────────────────────────────────────────────────
  const handleDelete = async (id: number) => {
    const ok = await toast.confirm('Delete this transaction?', { danger: true });
    if (!ok) return;
    try { await deleteTransaction(id); load(); toast.success('Transaction deleted'); }
    catch { toast.error('Failed to delete transaction'); }
  };

  /**
   * Optimistically file a transaction. Resolves `true` on success.
   *
   * The caller needs the outcome, not just the side effect: the categorize
   * sheet moves on to the next transaction immediately and has to be able to
   * come back to this one if the write turns out to have failed.
   */
  const handleCategorize = async (txId: number, categoryId: number | null): Promise<boolean> => {
    const previousTx = transactions.find(t => t.id === txId);
    if (!previousTx) return false;

    setFiling(prev => new Map(prev).set(txId, categoryId));
    try {
      // The saved row replaces the one in the ledger before this resolves.
      await updateTransaction(txId, { category_id: categoryId });
      return true;
    } catch {
      toast.error('Failed to update category');
      return false;
    } finally {
      setFiling(prev => {
        // Filed again in the meantime: the newer choice keeps its place.
        if (prev.get(txId) !== categoryId) return prev;
        const next = new Map(prev);
        next.delete(txId);
        return next;
      });
    }
  };

  const handleDragOver = (target: number | 'uncategorized') => (e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDragOverTarget(target);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOverTarget(null);
  };

  const handleDrop = (categoryId: number | null) => (e: React.DragEvent) => {
    e.preventDefault();
    const txId = parseInt(e.dataTransfer.getData('txId'));
    if (txId) handleCategorize(txId, categoryId);
    setDragOverTarget(null);
    setDraggingTxId(null);
  };

  const exportCurrentView = (format: 'csv' | 'pdf') => {
    const txs = tab === 'list' ? filteredList : monthTransactions;
    const { dateFrom, dateTo } = appliedFilters;
    const title = tab === 'list'
      ? `Transactions${dateFrom || dateTo ? ` (${dateFrom}${dateFrom && dateTo ? ' – ' : ''}${dateTo})` : ' — All'}`
      : `Transactions — ${formatMonth(boardMonth)}`;
    const headers = ['Date', 'Description', 'Account', 'Category', 'Amount', 'Type'];
    const rows = txs.map(t => [
      t.transaction_date,
      cleanDescription(t.description),
      accounts.find(a => a.id === t.account_id)?.name ?? '',
      categories.find(c => c.id === t.category_id)?.name ?? 'Uncategorized',
      Number(t.amount).toFixed(2),
      Number(t.amount) >= 0 ? 'Income' : 'Expense',
    ]);
    if (format === 'csv') {
      downloadCSV(`transactions-${new Date().toISOString().slice(0, 10)}.csv`, [...headers, 'Note', 'Tags'],
        rows.map((row, i) => [...row, txs[i].note ?? '', (txs[i].tags ?? []).join(', ')]));
    }
    else printPDF(title, headers, rows);
    setShowExportMenu(false);
  };

  const hasActiveFilters =
    appliedFilters.dateFrom !== '' || appliedFilters.dateTo !== '' ||
    appliedFilters.account !== '' || appliedFilters.category !== '' ||
    appliedFilters.type !== 'all' || appliedFilters.amountMin !== '' || appliedFilters.amountMax !== '' ||
    Boolean(appliedFilters.collection);

  const activeFilterCount = [
    appliedFilters.dateFrom, appliedFilters.dateTo, appliedFilters.account,
    appliedFilters.category, appliedFilters.amountMin, appliedFilters.amountMax, appliedFilters.collection,
  ].filter(Boolean).length + (appliedFilters.type !== 'all' ? 1 : 0);

  const applyFilters = () => setAppliedFilters({
    query: searchQuery,
    dateFrom: pendingDateFrom, dateTo: pendingDateTo,
    account: pendingAccount, category: pendingCategory,
    type: pendingType, amountMin: pendingAmountMin, amountMax: pendingAmountMax,
    collection: pendingCollection,
  });

  const clearFilters = () => {
    setPendingDateFrom(''); setPendingDateTo(''); setPendingAccount('');
    setPendingCategory(''); setPendingType('all'); setPendingAmountMin(''); setPendingAmountMax('');
    setPendingCollection('');
    setSearchQuery('');
    setAppliedFilters({ dateFrom: '', dateTo: '', account: '', category: '', type: 'all', amountMin: '', amountMax: '', query: '', collection: '' });
  };

  // ── Collections ───────────────────────────────────────────────────────────────
  const collectionChips = useMemo(() => {
    const map = new Map<number, CollectionChip>();
    collections.forEach(c => map.set(c.id, { id: c.id, name: c.name, emoji: c.emoji, color: c.color }));
    return map;
  }, [collections]);
  const chipsFor = (tx: Transaction): CollectionChip[] =>
    (tx.collection_ids ?? []).map(id => collectionChips.get(id)).filter((c): c is CollectionChip => Boolean(c));
  const targetCollection = collectTarget != null ? collections.find(c => c.id === collectTarget) ?? null : null;

  const toggleSelected = (id: number) => setSelectedIds(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedIds(new Set());
    setCollectTarget(null);
  };
  const selectedSpan = useMemo(() => {
    const dates = transactions.filter(t => selectedIds.has(t.id)).map(t => t.transaction_date).sort();
    return dates.length > 0 ? { from: dates[0], to: dates[dates.length - 1] } : null;
  }, [transactions, selectedIds]);
  const allShownSelected = filteredList.length > 0 && filteredList.every(t => selectedIds.has(t.id));

  const addSelectedToTarget = async () => {
    if (!targetCollection || selectedIds.size === 0) return;
    try {
      const res = await addToCollection(targetCollection.id, Array.from(selectedIds));
      toast.success(addedMessage(res.data));
      exitSelectMode();
      navigate(linkToCollection(targetCollection.id));
    } catch {
      toast.error('Could not add to the collection');
    }
  };

  const getCategory = (id: number | null) => categories.find(c => c.id === id);

  // ── Drag card helper ──────────────────────────────────────────────────────────
  const makeDragHandlers = (tx: Transaction) => ({
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData('txId', String(tx.id));
      e.dataTransfer.effectAllowed = 'move';
      // Defer so React's re-render (which changes visibleCategories)
      // doesn't fire mid-dragstart and cancel the gesture in some browsers.
      setTimeout(() => setDraggingTxId(tx.id), 0);
    },
    onDragEnd: () => { setDraggingTxId(null); setDragOverTarget(null); },
    onClick: () => setEditTx(tx),
    onDelete: () => handleDelete(tx.id),
  });

  // ── Loading skeleton ──────────────────────────────────────────────────────────
  if (live.pending.length > 0) {
    return (
      <AppShell>
        <PageLayout>
          <TransactionListSkeleton />
        </PageLayout>
      </AppShell>
    );
  }

  const TABS: { id: Tab; label: string }[] = [
    { id: 'list',         label: 'Timeline' },
    { id: 'transactions', label: 'Review' },
    { id: 'recurring',    label: 'Recurring' },
    { id: 'collections',  label: 'Collections' },
  ];

  return (
    <AppShell>
      <PullToRefresh pulling={pulling} refreshing={refreshing} pullDistance={pullDistance} />

      <PageLayout scrollRegion="contained">
        {/* ── Header ── */}
        <div className="product-page-header product-page-header--bleed topbar-safe shrink-0 flex-wrap justify-start gap-2 md:gap-3 px-4 md:px-5 py-2.5 border-b" style={{ borderColor: 'var(--line)' }}>

          <PageTabs />

          {/* Tab switcher, desktop only */}
          <div className="hidden md:inline-flex rounded-md overflow-hidden shrink-0" style={{ border: '1px solid var(--line-strong)' }}>
            {TABS.map(t => (
              <button key={t.id} onClick={() => setTab(t.id)}
                className="px-4 py-2 text-sm font-semibold transition-colors"
                style={tab === t.id
                  ? { backgroundColor: 'var(--fg)', color: 'var(--bg)' }
                  : { backgroundColor: 'var(--elev-1)', color: 'var(--fg)', fontWeight: 400 }}>
                {t.label}
              </button>
            ))}
          </div>

          {/* Month dropdown */}
          {tab === 'transactions' && (
            <div ref={monthPickerRef} className="relative">
              <button
                onClick={() => setShowMonthPicker(v => !v)}
                className="header-action text-sm"
                aria-haspopup="listbox" aria-expanded={showMonthPicker}
              >
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M13.25 3v2.25M3 8.25h14M5.25 3.75h9.5A2.25 2.25 0 0117 6v10.5A2.25 2.25 0 0114.75 18.75H5.25A2.25 2.25 0 013 16.5V6A2.25 2.25 0 015.25 3.75z" />
                </svg>
                <span>{reviewAll ? 'All unfiled' : formatMonth(selectedMonth)}</span>
                <svg viewBox="0 0 20 20" fill="currentColor" className="w-3 h-3 shrink-0" style={{ color: 'var(--dim)', transform: showMonthPicker ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }}>
                  <path fillRule="evenodd" d="M5.293 7.293a1 1 0 011.414 0L10 10.586l3.293-3.293a1 1 0 111.414 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 010-1.414z" clipRule="evenodd" />
                </svg>
              </button>

              {showMonthPicker && availableMonths.length > 0 && (
                <div className="menu-surface absolute top-full left-0 mt-1.5 min-w-[170px] py-1" role="listbox" aria-label="Transaction month">
                  {[ALL_MONTHS, ...availableMonths].map(m => (
                    <button key={m}
                      onClick={() => { setSelectedMonth(m); setShowMonthPicker(false); }}
                      className="menu-item justify-between text-sm font-medium"
                      role="option" aria-selected={m === selectedMonth}
                      style={m === selectedMonth
                        ? { backgroundColor: 'color-mix(in oklab, var(--accent) 12%, transparent)', color: 'var(--accent)' }
                        : { color: 'var(--fg)' }}
                    >
                      {m === ALL_MONTHS ? 'All unfiled' : formatMonth(m)}
                      {m === selectedMonth && (
                        <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5 shrink-0">
                          <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
                        </svg>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Search (list tab): instant, over the loaded ledger. */}
          {tab === 'list' && (
            <div className="relative flex-1 md:flex-none md:w-[220px] min-w-0">
              <label className="sr-only" htmlFor="transaction-search">Search transactions</label>
              <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round"
                className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" style={{ color: 'var(--dim)' }} aria-hidden="true">
                <path d="M13.5 13.5L17 17M9 14.5a5.5 5.5 0 110-11 5.5 5.5 0 010 11z" />
              </svg>
              <input
                id="transaction-search"
                type="search"
                value={searchQuery}
                onChange={event => setSearchQuery(event.target.value)}
                className="input-dark w-full text-sm pl-8"
                style={{ minHeight: 40 }}
                placeholder="Search"
                autoComplete="off"
              />
            </div>
          )}

          {/* Filters button (list tab) */}
          {tab === 'list' && (
            <button
              onClick={() => setShowFilters(v => !v)}
              className={`header-action text-sm ${showFilters || hasActiveFilters ? 'header-action--fit' : 'hidden md:inline-flex'}`}
              style={{
                backgroundColor: showFilters || hasActiveFilters ? 'color-mix(in oklab, var(--accent) 15%, transparent)' : 'var(--elev-1)',
                color: showFilters || hasActiveFilters ? 'var(--accent)' : 'var(--fg)',
                border: `1px solid ${showFilters || hasActiveFilters ? 'color-mix(in oklab, var(--accent) 30%, transparent)' : 'var(--line)'}`,
              }}
            >
              <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5 shrink-0">
                <path fillRule="evenodd" d="M3 3a1 1 0 011-1h12a1 1 0 011 1v3a1 1 0 01-.293.707L12 11.414V15a1 1 0 01-.293.707l-2 2A1 1 0 018 17v-5.586L3.293 6.707A1 1 0 013 6V3z" clipRule="evenodd" />
              </svg>
              <span>Filters</span>
              {hasActiveFilters && (
                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full leading-none"
                  style={{ backgroundColor: 'var(--accent)', color: 'var(--ink-on-fill)' }}>
                  {activeFilterCount}
                </span>
              )}
            </button>
          )}

          {/* Select mode (list tab): put several transactions in a collection */}
          {tab === 'list' && (
            <button
              type="button"
              onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
              className={`header-action text-sm ${selectMode ? 'header-action--fit' : 'hidden md:inline-flex'}`}
              aria-pressed={selectMode}
              style={selectMode ? { color: 'var(--accent)', border: '1px solid color-mix(in oklab, var(--accent) 30%, transparent)' } : undefined}
            >
              {selectMode ? 'Done' : 'Select'}
            </button>
          )}

          {/* Phone: everything but search is in one menu, and adding is the
              top bar's +. Six wrapped buttons used to push the list down. */}
          {(tab === 'transactions' || tab === 'list') && (
            <span className="md:hidden shrink-0">
              <RowMenu
                label="More for transactions"
                items={[
                  ...(tab === 'list' ? [
                    { label: showFilters ? 'Hide filters' : 'Filters', onSelect: () => setShowFilters(v => !v) },
                    { label: selectMode ? 'Stop selecting' : 'Select', onSelect: () => (selectMode ? exitSelectMode() : setSelectMode(true)) },
                  ] : []),
                  { label: 'Export CSV', onSelect: () => exportCurrentView('csv') },
                  { label: 'Print or save PDF', onSelect: () => exportCurrentView('pdf') },
                  { label: 'Import CSV', onSelect: () => setShowImport(true) },
                ]}
              />
            </span>
          )}

          {/* Spacer */}
          <div className="hidden md:block flex-1" />

          {/* Export dropdown */}
          {(tab === 'transactions' || tab === 'list') && (
            <div ref={exportMenuRef} className="relative shrink-0 hidden md:block">
              <button
                onClick={() => setShowExportMenu(v => !v)}
                className="header-action text-sm"
                aria-haspopup="menu" aria-expanded={showExportMenu}
              >
                <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }}>
                  <path fillRule="evenodd" d="M3 17a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1zm3.293-7.707a1 1 0 011.414 0L9 10.586V3a1 1 0 112 0v7.586l1.293-1.293a1 1 0 111.414 1.414l-3 3a1 1 0 01-1.414 0l-3-3a1 1 0 010-1.414z" clipRule="evenodd" />
                </svg>
                <span>Export</span>
              </button>
              {showExportMenu && (
                <div className="menu-surface absolute top-full right-0 mt-1.5 min-w-[156px] py-1" role="menu">
                  {[
                    {
                      label: 'CSV', hint: 'Spreadsheet', color: 'var(--muted)',
                      icon: <path fillRule="evenodd" d="M3 17a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1zm3.293-7.707a1 1 0 011.414 0L9 10.586V3a1 1 0 112 0v7.586l1.293-1.293a1 1 0 111.414 1.414l-3 3a1 1 0 01-1.414 0l-3-3a1 1 0 010-1.414z" clipRule="evenodd" />,
                      action: () => exportCurrentView('csv'),
                    },
                    {
                      label: 'PDF', hint: 'Print or save as PDF', color: 'var(--muted)',
                      icon: <path fillRule="evenodd" d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4zm2 6a1 1 0 011-1h6a1 1 0 110 2H7a1 1 0 01-1-1zm1 3a1 1 0 100 2h6a1 1 0 100-2H7z" clipRule="evenodd" />,
                      action: () => exportCurrentView('pdf'),
                    },
                  ].map(item => (
                    <button key={item.label} onClick={item.action}
                      className="menu-item"
                      role="menuitem"
                    >
                      <div className="w-5 h-6 flex items-center justify-center shrink-0">
                        <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" style={{ color: item.color }}>{item.icon}</svg>
                      </div>
                      <div className="text-left">
                        <p className="text-sm font-semibold leading-tight" style={{ color: 'var(--fg)' }}>{item.label}</p>
                        <p className="text-[10px] leading-none mt-0.5" style={{ color: 'var(--dim)' }}>{item.hint}</p>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Add dropdown (transactions / list tab) */}
          {(tab === 'transactions' || tab === 'list') && (
            <div ref={addMenuRef} className="relative shrink-0 hidden md:block">
              <button
                onClick={() => setShowAddMenu(v => !v)}
                className="header-action header-action--primary text-sm"
                aria-haspopup="menu" aria-expanded={showAddMenu}
              >
                <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }}>
                  <path fillRule="evenodd" d="M10 3a1 1 0 011 1v5h5a1 1 0 110 2h-5v5a1 1 0 11-2 0v-5H4a1 1 0 110-2h5V4a1 1 0 011-1z" clipRule="evenodd" />
                </svg>
                <span>Add</span>
                <svg viewBox="0 0 20 20" fill="currentColor" className="w-3 h-3 shrink-0" style={{ color: 'var(--dim)', transform: showAddMenu ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }}>
                  <path fillRule="evenodd" d="M5.293 7.293a1 1 0 011.414 0L10 10.586l3.293-3.293a1 1 0 111.414 1.414l-4 4a1 1 0 01-1.414 0l-4-4a1 1 0 010-1.414z" clipRule="evenodd" />
                </svg>
              </button>

              {showAddMenu && (
                <div className="menu-surface absolute top-full right-0 mt-1.5 min-w-[168px] py-1" role="menu">
                  {[
                    {
                      label: 'Income', hint: 'Money in',
                      bg: 'color-mix(in oklab, var(--pos) 15%, transparent)', color: 'var(--pos)',
                      icon: <path fillRule="evenodd" d="M3.293 9.707a1 1 0 010-1.414l6-6a1 1 0 011.414 0l6 6a1 1 0 01-1.414 1.414L11 5.414V17a1 1 0 11-2 0V5.414L4.707 9.707a1 1 0 01-1.414 0z" clipRule="evenodd" />,
                      action: () => { setTxType('income'); setShowTx(true); setShowAddMenu(false); },
                    },
                    {
                      label: 'Expense', hint: 'Money out',
                      bg: 'color-mix(in oklab, var(--neg) 15%, transparent)', color: 'var(--neg)',
                      icon: <path fillRule="evenodd" d="M16.707 10.293a1 1 0 010 1.414l-6 6a1 1 0 01-1.414 0l-6-6a1 1 0 111.414-1.414L9 14.586V3a1 1 0 012 0v11.586l4.293-4.293a1 1 0 011.414 0z" clipRule="evenodd" />,
                      action: () => { setTxType('expense'); setShowTx(true); setShowAddMenu(false); },
                    },
                  ].map(item => (
                    <button key={item.label} onClick={item.action}
                      className="menu-item"
                      role="menuitem"
                    >
                      <div className="w-5 h-6 flex items-center justify-center shrink-0">
                        <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" style={{ color: item.color }}>{item.icon}</svg>
                      </div>
                      <div className="text-left">
                        <p className="text-sm font-semibold leading-tight" style={{ color: 'var(--fg)' }}>{item.label}</p>
                        <p className="text-[10px] leading-none mt-0.5" style={{ color: 'var(--dim)' }}>{item.hint}</p>
                      </div>
                    </button>
                  ))}
                  <div className="mx-3.5 my-1" style={{ height: 1, backgroundColor: 'var(--line)' }} />
                  <button
                    onClick={() => { setShowTransfer(true); setShowAddMenu(false); }}
                    className="menu-item"
                    role="menuitem"
                  >
                    <div className="w-5 h-6 flex items-center justify-center shrink-0">
                      <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }}>
                        <path d="M8 5a1 1 0 100 2h5.586l-1.293 1.293a1 1 0 001.414 1.414l3-3a1 1 0 000-1.414l-3-3a1 1 0 10-1.414 1.414L13.586 5H8zM12 15a1 1 0 100-2H6.414l1.293-1.293a1 1 0 10-1.414-1.414l-3 3a1 1 0 000 1.414l3 3a1 1 0 001.414-1.414L6.414 15H12z" />
                      </svg>
                    </div>
                    <div className="text-left">
                      <p className="text-sm font-semibold leading-tight" style={{ color: 'var(--fg)' }}>Transfer</p>
                      <p className="text-[10px] leading-none mt-0.5" style={{ color: 'var(--dim)' }}>Between accounts</p>
                    </div>
                  </button>
                  <button
                    onClick={() => { setShowImport(true); setShowAddMenu(false); }}
                    className="menu-item"
                    role="menuitem"
                  >
                    <div className="w-5 h-6 flex items-center justify-center shrink-0">
                      <svg viewBox="0 0 20 20" fill="currentColor" className="w-3.5 h-3.5" style={{ color: 'var(--muted)' }}>
                        <path fillRule="evenodd" d="M3 17a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1zM6.293 6.707a1 1 0 010-1.414l3-3a1 1 0 011.414 0l3 3a1 1 0 01-1.414 1.414L11 5.414V13a1 1 0 11-2 0V5.414L7.707 6.707a1 1 0 01-1.414 0z" clipRule="evenodd" />
                      </svg>
                    </div>
                    <div className="text-left">
                      <p className="text-sm font-semibold leading-tight" style={{ color: 'var(--fg)' }}>Import CSV</p>
                      <p className="text-[10px] leading-none mt-0.5" style={{ color: 'var(--dim)' }}>From a bank export</p>
                    </div>
                  </button>
                </div>
              )}
            </div>
          )}

        </div>

        {/* ── Board Tab ── */}
        {(failedSources.length > 0 || live.stale.length > 0 || connection === 'unreachable') && (
          <div className="shrink-0 px-3 pt-3 md:px-4"><DataStatus live={live} /></div>
        )}

        {/* Not an error — a limit. Every total on this page is computed from
            what was loaded, so if that is not the whole ledger the page has to
            say so rather than presenting a confident subtotal. */}
        {truncatedAt != null && (
          <div className="card p-3 mb-3" role="status">
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              Showing your {truncatedAt.toLocaleString()} most recent transactions.
              Older entries are not included, so totals and charts on this page
              cover that range only.
            </p>
          </div>
        )}

        {tab === 'transactions' && !failedSources.some(source => source === 'transactions' || source === 'categories') && (
          availableMonths.length === 0 ? (
            <div className="flex-1 flex items-center justify-center">
              <div className="text-center">
                <p className="font-semibold text-text mb-1">No transactions to review yet</p>
                <p className="text-sm text-muted mb-5 max-w-sm mx-auto leading-relaxed">
                  Linked accounts import their activity automatically, so this fills up on its own.
                  Nothing is wrong — there is simply nothing here yet.
                </p>
                <button onClick={() => setShowTx(true)} className="btn-ghost px-6 py-2.5 text-sm">
                  Add one manually
                </button>
              </div>
            </div>
          ) : (
            <>
            {/* ── Desktop board (md+) ── */}
            <div className="ledger-panel mx-3 md:mx-4 mt-3 mb-3 p-3 md:p-4 shrink-0">
              <div className="flex flex-col md:flex-row md:items-center gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-3 mb-2">
                    <div>
                      <p className="label mb-1">Transaction review</p>
                      <p className="text-sm md:text-base font-semibold" style={{ color: 'var(--fg)' }}>
                        {uncategorized.length > 0
                          ? `${uncategorized.length} without a category${reviewAll ? '' : ` ${monthPhrase}`}`
                          : reviewAll ? 'Everything has a category' : 'Month is fully categorized'}
                      </p>
                    </div>
                    <span className="font-mono text-sm font-bold" style={{ color: uncategorized.length > 0 ? 'var(--accent)' : 'var(--pos)' }}>
                      {reviewRate}%
                    </span>
                  </div>
                  <div className="review-meter"><span style={{ width: `${reviewRate}%` }} /></div>
                </div>
                <div className="hidden md:grid grid-cols-3 gap-2 md:w-[420px]">
                  {[
                    { label: 'In', value: `+$${fmt(monthIncome)}`, color: 'var(--pos)' },
                    { label: 'Out', value: `−$${fmt(monthExpenses)}`, color: 'var(--fg)' },
                    { label: 'Net', value: `${monthNet >= 0 ? '+' : '−'}$${fmt(Math.abs(monthNet))}`, color: monthNet >= 0 ? 'var(--pos)' : 'var(--neg)' },
                  ].map(item => (
                    <div key={item.label} className="ledger-cell px-3 py-2">
                      <p className="label mb-1">{item.label}{reviewAll ? ` ${monthPhrase}` : ''}</p>
                      <p className="font-mono text-xs font-bold truncate" style={{ color: item.color, fontVariantNumeric: 'tabular-nums' }}>{item.value}</p>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <QueuedEntries className="mx-3 md:mx-4 mb-3 shrink-0 max-h-[40vh] overflow-y-auto" />
            <TransferSuggestions accounts={accounts} onChanged={() => void load()} />
            <ExpectedRefunds />

            <div className="hidden md:flex flex-1 overflow-hidden">

              {/* ── Inbox: uncategorized queue ── */}
              <div
                className="flex flex-col shrink-0 overflow-hidden"
                style={{ width: '240px', borderRight: '1px solid var(--line)' }}
              >
                {/* Inbox header */}
                <div className="px-4 py-3 shrink-0" style={{ borderBottom: '1px solid var(--line)' }}>
                  <div className="flex items-center justify-between mb-1.5">
                    <div className="flex items-center gap-1.5">
                      {uncategorized.length > 0 && (
                        <div className="w-1.5 h-1.5 rounded-full pulse-dot shrink-0" style={{ backgroundColor: 'var(--neg)' }} />
                      )}
                      <p className="text-xs font-bold" style={{ color: 'var(--dim)' }}>Inbox</p>
                    </div>
                    <span
                      className="text-[11px] font-bold px-2 py-0.5 rounded-full leading-none"
                      style={uncategorized.length > 0
                        ? { backgroundColor: 'color-mix(in oklab, var(--neg) 15%, transparent)', color: 'var(--neg)' }
                        : { backgroundColor: 'color-mix(in oklab, var(--pos) 12%, transparent)', color: 'var(--pos)' }}
                    >
                      {uncategorized.length}
                    </span>
                  </div>
                  <p className="text-[10px]" style={{ color: uncategorized.length === 0 ? 'var(--pos)' : 'var(--dim)' }}>
                    {uncategorized.length === 0 ? 'All categorized ✓' : reviewAll ? 'across every month' : `of ${monthTransactions.length} ${monthPhrase}`}
                  </p>
                  {reviewTotal > 0 && (
                    <div className="mt-2 rounded-full overflow-hidden" style={{ height: '2px', backgroundColor: 'var(--line)' }}>
                      <div style={{
                        height: '100%',
                        borderRadius: 9999,
                        width: `${reviewRate}%`,
                        backgroundColor: uncategorized.length === 0 ? 'var(--pos)' : 'var(--accent)',
                        transition: 'width 0.5s ease',
                      }} />
                    </div>
                  )}
                </div>

                {/* Inbox list — is also the drag-to-uncategorize drop zone */}
                <div
                  className="app-scrollbar flex-1 overflow-y-auto"
                  style={{
                    backgroundColor: dragOverTarget === 'uncategorized' ? 'color-mix(in oklab, var(--neg) 4%, transparent)' : 'transparent',
                    transition: 'background-color 0.15s',
                  }}
                  onDragOver={handleDragOver('uncategorized')}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop(null)}
                >
                  {dragOverTarget === 'uncategorized' && (
                    <div className="mx-3 mt-2 mb-1 rounded-lg border border-dashed py-1.5 text-center"
                      style={{ borderColor: 'color-mix(in oklab, var(--neg) 50%, transparent)' }}>
                      <p className="text-[9px] font-semibold" style={{ color: 'var(--neg)' }}>Remove category</p>
                    </div>
                  )}
                  {uncategorized.length === 0 && dragOverTarget !== 'uncategorized' ? (
                    <div className="py-12 text-center">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
                        className="w-7 h-7 mx-auto mb-2" style={{ color: 'var(--pos)' }}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                      <p className="text-[10px] font-semibold" style={{ color: 'var(--pos)' }}>Inbox clear</p>
                      <p className="text-[10px] mt-1 px-3 leading-relaxed" style={{ color: 'var(--dim)' }}>
                        Newly imported transactions land here.
                      </p>
                    </div>
                  ) : (
                    <>
                      {queueRows.map(tx => (
                        <TransactionCard key={tx.id} tx={tx} accounts={accounts}
                          isDragging={draggingTxId === tx.id} {...makeDragHandlers(tx)} />
                      ))}
                      {moreQueue}
                    </>
                  )}
                </div>
              </div>

              {/* ── Category area: wrapping grid ── */}
              <div className="app-scrollbar flex-1 overflow-y-auto">
                <div className="pt-3">
                  <CategoryBoard
                    layout={board}
                    monthPhrase={monthPhrase}
                    maxPreview={MAX_TX_SHOWN}
                    draggingTxId={draggingTxId}
                    dragOverTarget={dragOverTarget}
                    onDragOver={handleDragOver}
                    onDragLeave={handleDragLeave}
                    onDrop={handleDrop}
                    onOpenCategory={setDetailCat}
                    makeDragHandlers={makeDragHandlers}
                  />
                </div>
              </div>

            </div>

            {/* ── Mobile board (< md) — tap-to-categorize ── */}
            <div className="md:hidden flex-1 flex flex-col overflow-hidden">

              {/* View toggle */}
              <div className="flex gap-1.5 px-3 py-2 shrink-0" style={{ borderBottom: '1px solid var(--line)' }}>
                <button
                  onClick={() => setMobileView('queue')}
                  className="flex-1 py-2 rounded-xl text-xs font-semibold transition-all flex items-center justify-center gap-1.5"
                  style={mobileView === 'queue'
                    ? { backgroundColor: 'var(--elev-1)', color: 'var(--fg)' }
                    : { color: 'var(--muted)' }}>
                  Uncategorized
                  {uncategorized.length > 0 && (
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full leading-none"
                      style={{ backgroundColor: 'color-mix(in oklab, var(--neg) 15%, transparent)', color: 'var(--neg)' }}>
                      {uncategorized.length}
                    </span>
                  )}
                </button>
                <button
                  onClick={() => setMobileView('categories')}
                  className="flex-1 py-2 rounded-xl text-xs font-semibold transition-all"
                  style={mobileView === 'categories'
                    ? { backgroundColor: 'var(--elev-1)', color: 'var(--fg)' }
                    : { color: 'var(--muted)' }}>
                  By Category
                </button>
              </div>

              {/* Uncategorized queue */}
              {mobileView === 'queue' && (
                <div className="app-scrollbar flex-1 overflow-y-auto p-3 space-y-2 mobile-dock-spacer md:pb-4">
                  {uncategorized.length === 0 ? (
                    <div className="py-16 text-center">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
                        className="w-10 h-10 mx-auto mb-3" style={{ color: 'var(--pos)' }}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                      <p className="font-semibold" style={{ color: 'var(--pos)' }}>Nothing left to review</p>
                      <p className="text-sm mt-1 max-w-xs mx-auto" style={{ color: 'var(--muted)' }}>
                        {reviewAll ? 'Every transaction has a category.' : `Every transaction ${monthPhrase} has a category.`}
                      </p>
                      <button
                        onClick={() => setMobileView('categories')}
                        className="mt-4 px-4 text-xs font-semibold rounded-lg"
                        style={{ minHeight: 40, color: 'var(--accent)', border: '1px solid var(--line)' }}
                      >
                        Review by category
                      </button>
                    </div>
                  ) : queueRows.map(tx => (
                    <TransactionCard key={tx.id} tx={tx} accounts={accounts} isDragging={false} noDrag mobileCard
                      onDragStart={() => {}} onDragEnd={() => {}}
                      onClick={() => setCategorizeTx(tx)}
                      onDelete={() => handleDelete(tx.id)} />
                  ))}
                  {moreQueue}
                </div>
              )}

              {/* By-category list — the same board, one or two columns wide */}
              {mobileView === 'categories' && (
                <div className="app-scrollbar flex-1 overflow-y-auto pt-3 mobile-dock-spacer md:pb-4">
                  <CategoryBoard
                    layout={board}
                    monthPhrase={monthPhrase}
                    maxPreview={MAX_TX_SHOWN}
                    draggingTxId={null}
                    dragOverTarget={null}
                    onDragOver={handleDragOver}
                    onDragLeave={handleDragLeave}
                    onDrop={handleDrop}
                    onOpenCategory={setDetailCat}
                    makeDragHandlers={makeDragHandlers}
                    compact={false}
                  />
                </div>
              )}
            </div>

            </>
          )
        )}

        {/* ── Collections Tab ── */}
        {tab === 'collections' && (
          <CollectionsView openNew={openNewCollection} onOpenNewHandled={() => setOpenNewCollection(false)} />
        )}

        {/* ── List Tab ── */}
        {tab === 'list' && !failedSources.includes('transactions') && (
          <div className="flex-1 flex flex-col overflow-hidden">

            {/* Collapsible filter panel */}
            {showFilters && (
              <div className="shrink-0 p-3 space-y-3" style={{ borderBottom: '1px solid var(--line)', backgroundColor: 'var(--elev-1)' }}>
                <div className="grid grid-cols-2 gap-2.5">

                  {/* Type */}
                  <div className="col-span-2">
                    <p className="text-xs font-semibold mb-1.5" style={{ color: 'var(--dim)' }}>Type</p>
                    <div className="flex p-0.5 rounded-xl" style={{ backgroundColor: 'var(--bg)', border: '1px solid var(--line)' }}>
                      {(['all', 'income', 'expense'] as const).map(t => (
                        <button key={t} onClick={() => setPendingType(t)}
                          className="flex-1 py-2 text-xs font-semibold rounded-lg capitalize transition-all"
                          style={pendingType === t
                            ? {
                                backgroundColor: t === 'income' ? 'color-mix(in oklab, var(--pos) 20%, transparent)' : t === 'expense' ? 'color-mix(in oklab, var(--neg) 20%, transparent)' : 'var(--elev-1)',
                                color: t === 'income' ? 'var(--pos)' : t === 'expense' ? 'var(--neg)' : 'var(--fg)',
                              }
                            : { color: 'var(--muted)' }}>
                          {t}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* From */}
                  <div>
                    <p className="text-xs font-semibold mb-1.5" style={{ color: 'var(--dim)' }}>From</p>
                    <input type="date" value={pendingDateFrom} onChange={e => setPendingDateFrom(e.target.value)}
                      className="w-full text-xs px-2.5 py-2.5 rounded-xl"
                      style={{ backgroundColor: 'var(--bg)', border: '1px solid var(--line)', color: pendingDateFrom ? 'var(--fg)' : 'var(--dim)', outline: 'none' }} />
                  </div>

                  {/* To */}
                  <div>
                    <p className="text-xs font-semibold mb-1.5" style={{ color: 'var(--dim)' }}>To</p>
                    <input type="date" value={pendingDateTo} onChange={e => setPendingDateTo(e.target.value)}
                      className="w-full text-xs px-2.5 py-2.5 rounded-xl"
                      style={{ backgroundColor: 'var(--bg)', border: '1px solid var(--line)', color: pendingDateTo ? 'var(--fg)' : 'var(--dim)', outline: 'none' }} />
                  </div>

                  {/* Account */}
                  <div>
                    <p className="text-xs font-semibold mb-1.5" style={{ color: 'var(--dim)' }}>Account</p>
                    <select value={pendingAccount} onChange={e => setPendingAccount(e.target.value)}
                      className="w-full text-xs px-2.5 py-2.5 rounded-xl"
                      style={{ backgroundColor: 'var(--bg)', border: '1px solid var(--line)', color: 'var(--fg)', outline: 'none' }}>
                      <option value="">All accounts</option>
                      {accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                    </select>
                  </div>

                  {/* Category */}
                  <div>
                    <p className="text-xs font-semibold mb-1.5" style={{ color: 'var(--dim)' }}>Category</p>
                    <select value={pendingCategory} onChange={e => setPendingCategory(e.target.value)}
                      className="w-full text-xs px-2.5 py-2.5 rounded-xl"
                      style={{ backgroundColor: 'var(--bg)', border: '1px solid var(--line)', color: 'var(--fg)', outline: 'none' }}>
                      <option value="">All categories</option>
                      <option value="none">Uncategorized</option>
                      {sortedCategories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                  </div>

                  {/* Min $ */}
                  <div>
                    <p className="text-xs font-semibold mb-1.5" style={{ color: 'var(--dim)' }}>Min $</p>
                    <input type="number" min="0" step="0.01" value={pendingAmountMin}
                      onChange={e => setPendingAmountMin(e.target.value)} placeholder="0.00"
                      className="w-full text-xs px-2.5 py-2.5 rounded-xl"
                      style={{ backgroundColor: 'var(--bg)', border: '1px solid var(--line)', color: 'var(--fg)', outline: 'none' }} />
                  </div>

                  {/* Max $ */}
                  <div>
                    <p className="text-xs font-semibold mb-1.5" style={{ color: 'var(--dim)' }}>Max $</p>
                    <input type="number" min="0" step="0.01" value={pendingAmountMax}
                      onChange={e => setPendingAmountMax(e.target.value)} placeholder="Any"
                      className="w-full text-xs px-2.5 py-2.5 rounded-xl"
                      style={{ backgroundColor: 'var(--bg)', border: '1px solid var(--line)', color: 'var(--fg)', outline: 'none' }} />
                  </div>

                  {/* Collection */}
                  {collections.length > 0 && (
                    <div className="col-span-2">
                      <label htmlFor="filter-collection" className="block text-xs font-semibold mb-1.5" style={{ color: 'var(--dim)' }}>Collection</label>
                      <select id="filter-collection" value={pendingCollection} onChange={e => setPendingCollection(e.target.value)}
                        className="w-full text-xs px-2.5 py-2.5 rounded-xl"
                        style={{ backgroundColor: 'var(--bg)', border: '1px solid var(--line)', color: 'var(--fg)', outline: 'none' }}>
                        <option value="">Any</option>
                        <option value="none">In no collection</option>
                        {collections.map(c => <option key={c.id} value={c.id}>{c.emoji ? `${c.emoji} ` : ''}{c.name}</option>)}
                      </select>
                    </div>
                  )}

                </div>

                {/* Apply + Clear */}
                <div className="flex gap-2">
                  <button onClick={() => { applyFilters(); setShowFilters(false); }}
                    className="flex-1 py-2.5 text-sm font-bold rounded-xl transition-all active:scale-95"
                    style={{ backgroundColor: 'var(--accent)', color: 'var(--ink-on-fill)' }}>
                    Apply Filters
                  </button>
                  <button onClick={clearFilters}
                    className="px-4 py-2.5 text-sm font-semibold rounded-xl transition-all active:scale-95"
                    style={{ color: 'var(--neg)', border: '1px solid color-mix(in oklab, var(--neg) 25%, transparent)', backgroundColor: 'color-mix(in oklab, var(--neg) 7%, transparent)' }}>
                    Clear
                  </button>
                </div>
              </div>
            )}

            {/* Summary strip */}
            {filteredList.length > 0 && (
              <div className="shrink-0 flex items-center gap-4 px-4 py-2 text-[11px]"
                style={{ borderBottom: '1px solid var(--line)', backgroundColor: 'var(--elev-1)' }}>
                <span style={{ color: 'var(--muted)' }}>{filteredList.length} transaction{filteredList.length !== 1 ? 's' : ''}</span>
                {filteredMetrics.income > 0 && (
                  <span className="font-mono font-semibold" style={{ color: 'var(--pos)', fontVariantNumeric: 'tabular-nums' }}>
                    +${fmt(filteredMetrics.income)}
                  </span>
                )}
                {filteredMetrics.expenses > 0 && (
                  <span className="font-mono font-semibold" style={{ color: 'var(--fg)', fontVariantNumeric: 'tabular-nums' }}>
                    −${fmt(filteredMetrics.expenses)}
                  </span>
                )}
                {filteredMetrics.cardPayments > 0 && (
                  <span className="font-mono" style={{ color: 'var(--dim)', fontVariantNumeric: 'tabular-nums' }}
                    title="Payments into a credit-card account. Excluded from income because the original purchases were already counted as spending.">
                    ${fmt(filteredMetrics.cardPayments)} card payments
                  </span>
                )}
              </div>
            )}

            {/* Transaction list, grouped by day */}
            <div className="flex-1 overflow-y-auto app-scrollbar mobile-dock-spacer md:pb-4">
              <QueuedEntries className="px-4 pt-3" />
              {filteredList.length === 0 ? (
                <div className="py-16 px-6 text-center">
                  <p className="text-sm font-medium" style={{ color: 'var(--fg)' }}>
                    {hasActiveFilters
                      ? 'No transactions match these filters'
                      : transactions.length === 0
                        ? 'No transactions yet'
                        : 'Nothing to show'}
                  </p>
                  <p className="text-xs mt-1.5 max-w-xs mx-auto leading-relaxed" style={{ color: 'var(--muted)' }}>
                    {hasActiveFilters
                      ? `${activeFilterCount} ${activeFilterCount === 1 ? 'filter is' : 'filters are'} active. Widen the date range or clear them to see more.`
                      : transactions.length === 0
                        ? 'Linked accounts import their activity automatically. Anything imported will appear here.'
                        : 'Every transaction is outside the current filters.'}
                  </p>
                  {hasActiveFilters && (
                    <button
                      onClick={clearFilters}
                      className="mt-4 px-4 text-xs font-semibold rounded-lg"
                      style={{ minHeight: 40, color: 'var(--accent)', border: '1px solid var(--line)' }}
                    >
                      Clear filters
                    </button>
                  )}
                </div>
              ) : (
                shownDays.map(({ day, rows }) => (
                  <section key={day.date} aria-label={day.label}>
                    <DayHeader day={day} />
                    {rows.map(tx => (
                      <TransactionCard
                        key={tx.id}
                        tx={tx}
                        accounts={accounts}
                        isDragging={false}
                        noDrag
                        kind={classifyTransaction(tx, classification)}
                        categoryName={getCategory(tx.category_id)?.name ?? null}
                        collections={chipsFor(tx)}
                        selectable={selectMode}
                        selected={selectedIds.has(tx.id)}
                        onToggleSelect={() => toggleSelected(tx.id)}
                        onDragStart={() => {}}
                        onDragEnd={() => {}}
                        onClick={() => setEditTx(tx)}
                        onDelete={() => handleDelete(tx.id)}
                      />
                    ))}
                  </section>
                ))
              )}
              {hiddenCount > 0 && (
                <div ref={moreRef} className="py-4 text-center">
                  <button
                    type="button"
                    onClick={() => setShownCount(count => count + TIMELINE_CHUNK)}
                    className="text-xs font-semibold px-4 rounded-lg"
                    style={{ minHeight: 40, color: 'var(--accent)', border: '1px solid var(--line)' }}
                  >
                    Show more ({hiddenCount.toLocaleString()} left)
                  </button>
                </div>
              )}
            </div>

            {/* Select mode actions */}
            {selectMode && (
              <div className="shrink-0 px-3 py-2.5 flex items-center gap-2 flex-wrap select-bar"
                style={{ borderTop: '1px solid var(--line)', backgroundColor: 'var(--elev-1)' }}
                role="region" aria-label="Selected transactions">
                <p className="text-xs font-semibold mr-auto" style={{ color: 'var(--fg)' }} aria-live="polite">
                  {selectedIds.size === 0
                    ? (targetCollection ? `Pick transactions for ${targetCollection.name}` : 'Pick transactions')
                    : `${selectedIds.size} selected`}
                </p>
                <button type="button" className="text-xs font-semibold px-2 pressable" style={{ color: 'var(--accent)', minHeight: 40 }}
                  onClick={() => setSelectedIds(allShownSelected ? new Set() : new Set(filteredList.map(t => t.id)))}>
                  {allShownSelected ? 'Select none' : `Select all ${filteredList.length}`}
                </button>
                <button type="button" disabled={selectedIds.size === 0}
                  onClick={() => (targetCollection ? void addSelectedToTarget() : setShowAddToCollection(true))}
                  className="btn-gradient px-4 min-h-[40px] text-sm disabled:opacity-40">
                  {targetCollection ? `Add to ${targetCollection.name}` : 'Add to collection'}
                </button>
              </div>
            )}
          </div>
        )}

      </PageLayout>

      {/* ── Categorize picker (mobile) ── */}
      <CategorizeSheet
        initialTransaction={categorizeTx}
        queue={uncategorized}
        categories={sortedCategories}
        suggestFor={suggestFor}
        onAssign={handleCategorize}
        onClose={() => setCategorizeTx(null)}
        onDelete={tx => { setCategorizeTx(null); handleDelete(tx.id); }}
        onEdit={tx => { setCategorizeTx(null); setEditTx(tx); }}
        onGoalChanged={load}
      />

      <AddTransactionModal isOpen={showTx} onClose={() => setShowTx(false)} onSuccess={load} defaultType={txType} />
      <EditTransactionModal isOpen={!!editTx} onClose={() => setEditTx(null)} onSuccess={load} transaction={editTx} history={transactions} />
      <ImportSheet isOpen={showImport} onClose={() => setShowImport(false)} onImported={() => { void load(); }} accounts={accounts} />
      <TransferModal isOpen={showTransfer} onClose={() => setShowTransfer(false)} onSuccess={load} />
      <AddToCollectionSheet
        isOpen={showAddToCollection}
        onClose={() => setShowAddToCollection(false)}
        collections={collections}
        transactionIds={Array.from(selectedIds)}
        span={selectedSpan}
        todayKey={localDateStr(today)}
        onAdded={() => { exitSelectMode(); void load(); }}
      />
      <CategoryDetailModal
        cat={detailCat}
        allTransactions={transactions}
        accounts={accounts}
        classification={classification}
        onClose={() => setDetailCat(null)}
        onEditTx={tx => setEditTx(tx)}
        defaultMonth={boardMonth}
      />
    </AppShell>
  );
};

export default Transactions;
