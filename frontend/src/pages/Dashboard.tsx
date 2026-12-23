import React, { Suspense, useEffect, useMemo, useState } from 'react';
import { useRouteTab } from '../context/TabContext';
import { SOURCES } from '../utils/sources';
import { useQueuedMutations } from '../hooks/useQueuedMutations';
import { useSources } from '../hooks/useSources';
import DataStatus, { UpdatedNote } from '../components/DataStatus';
import { indexValuations } from '../features/portfolio/calculations/investments';
import { useAuth } from '../context/AuthContext';
import { AppShell, PageLayout } from '../components/layout/AppShell';
import PageTabs from '../components/PageTabs';
import PullToRefresh from '../components/PullToRefresh';
import { usePullToRefresh } from '../hooks/usePullToRefresh';
import { HeroCardSkeleton } from '../components/Skeleton';
import { consumeQuickAction } from '../context/UIContext';
import AnalyticsSkeleton from '../features/analytics/components/AnalyticsSkeleton';
import OverviewTab from '../features/overview/OverviewTab';
import { useToday } from '../features/overview/useOverviewModel';
import { useDeepLinkParams } from '../hooks/useDeepLinkParams';
import { DEEP_LINK_KEYS, parseIdParam } from '../lib/deepLinks';
import { useOpenedOnce } from '../hooks/useOpenedOnce';

// Split out on its own: this subtree owns the charting library, the largest
// dependency in the app, and the dashboard opens on the Overview tab. Someone
// who never opens Analytics never downloads it.
const AnalyticsTab = React.lazy(() => import('../features/analytics/AnalyticsTab'));
// Opened by a tap, never on arrival, so they load on first open rather than
// in the code every visit downloads.
const AddTransactionModal = React.lazy(() => import('../components/modals/AddTransactionModal'));
const TransferModal = React.lazy(() => import('../components/modals/TransferModal'));
const ConnectionStrip = React.lazy(() => import('../features/overview/components/ConnectionStrip'));
const QueuedEntries = React.lazy(() => import('../features/transactions/components/QueuedEntries'));
const BudgetsSheet = React.lazy(() => import('../components/modals/BudgetsSheet'));

type Tab = 'overview' | 'analytics';

/** What Overview and Analytics are made of. A failure here is said on the page. */
const PAGE = {
  accounts: SOURCES.accounts,
  ledger: SOURCES.ledger,
  goals: SOURCES.goals,
  categories: SOURCES.categories,
  netWorthHistory: SOURCES.netWorthHistory,
  assets: SOURCES.assets,
  recurring: SOURCES.recurring,
  recurringOverview: SOURCES.recurringOverview,
  budgets: SOURCES.budgets,
};
/**
 * Failures here stay quiet. Without prices every holding counts at its
 * recorded value, which is still true; the others only add a card.
 */
const EXTRAS = {
  valuations: SOURCES.valuations,
  collections: SOURCES.collections,
  investmentAccounts: SOURCES.investmentAccounts,
  paycheckPlan: SOURCES.paycheckPlan,
};
const NONE: never[] = [];

const Dashboard: React.FC = () => {
  const { user } = useAuth();
  const [showBudgets, setShowBudgets]         = useState(false);
  const budgetsOpened = useOpenedOnce(showBudgets);
  const [tab, setTab]                         = useRouteTab('/');
  const [showTx, setShowTx]                   = useState(false);
  const txOpened = useOpenedOnce(showTx);
  const [txType, setTxType]                   = useState<'income' | 'expense'>('expense');
  const [showTransfer, setShowTransfer]       = useState(false);
  const transferOpened = useOpenedOnce(showTransfer);
  const [initialCategoryId, setInitialCategoryId] = useState<number | null>(null);

  const today = useToday();

  // Arriving from a category elsewhere in the app: open Analytics with that
  // category's drawer already showing, rather than the top of the page.
  useDeepLinkParams(params => {
    if (params.get(DEEP_LINK_KEYS.tab) === 'analytics') setTab('analytics');
    else if (params.get(DEEP_LINK_KEYS.tab) === 'overview') setTab('overview');
    setInitialCategoryId(parseIdParam(params.get(DEEP_LINK_KEYS.category)));
  });

  const queued = useQueuedMutations('transaction.create');
  const live = useSources(PAGE);
  const extras = useSources(EXTRAS);
  const accounts = live.data.accounts ?? NONE;
  const transactions = live.data.ledger?.transactions ?? NONE;
  const savingsGoals = live.data.goals ?? NONE;
  const categories = live.data.categories ?? NONE;
  const netWorthSnapshots = live.data.netWorthHistory ?? NONE;
  const assetsList = live.data.assets ?? NONE;
  const recurring = live.data.recurring ?? NONE;
  const recurringOverview = live.data.recurringOverview ?? null;
  const budgets = live.data.budgets ?? null;
  const collections = extras.data.collections ?? NONE;
  const investments = extras.data.investmentAccounts ?? NONE;
  const valuations = useMemo(() => indexValuations(extras.data.valuations), [extras.data.valuations]);
  const failedSources = live.missing;
  const pendingSources = useMemo(() => [...live.pending, ...extras.pending], [live.pending, extras.pending]);

  // Analytics never reads the paycheck plan, so it does not wait for it.
  const analyticsPending = pendingSources.some(source => source !== SOURCES.paycheckPlan.label);

  const loadAll = async () => { await Promise.all([live.reload(), extras.reload()]); };

  const { pulling, refreshing, pullDistance } = usePullToRefresh(loadAll);

  // Quick actions requested from the command palette (⌘K). The Transfer modal
  // has no button on this page any more — Fintrack imports activity rather than
  // having it typed in — but the palette command still routes here, so it stays
  // mounted and reachable.
  useEffect(() => {
    const apply = () => {
      const a = consumeQuickAction();
      if (!a) return;
      if (a === 'transfer') { setShowTransfer(true); }
      else if (a === 'budget') { setShowBudgets(true); }
      else { setTxType(a); setShowTx(true); }
    };
    apply();
    window.addEventListener('ft:quick-action', apply);
    return () => window.removeEventListener('ft:quick-action', apply);
  }, []);

  const monthLabel = today.toLocaleString('en-US', { month: 'long', year: 'numeric' });
  const hour = today.getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';

  // Every figure on Overview starts from the accounts. Without them there is
  // nothing honest to render, so the banner stands alone.
  const accountsMissing = failedSources.includes('accounts');
  const accountsPending = live.pending.includes('accounts');

  return (
    <AppShell>
      <PullToRefresh pulling={pulling} refreshing={refreshing} pullDistance={pullDistance} />
      <PageLayout>
        <div className="max-w-7xl mx-auto px-4 md:px-8 pt-6 md:pt-8 space-y-5 md:space-y-6 stagger-in">

          {/* ── Greeting ── */}
          <div className="product-page-header topbar-safe">
            <div>
              <h1 className="product-page-title">Dashboard</h1>
              <p className="text-[13px] mt-0.5" style={{ color: 'var(--muted)' }}>
                {greeting}, {user?.username} · {monthLabel}
              </p>
              <UpdatedNote live={live} />
            </div>
          </div>

          <PageTabs />

          {/* ── Desktop tab bar ── */}
          {/* Not sticky: a pinned bar covered the top of the page as it scrolled
              under it, half-hiding the controls there. */}
          <div className="hidden md:block">
            {/* The track was `--elev-1` with an active pill of `--bg`, which made
                the selected tab *darker* than its own container and left the whole
                control almost invisible against the page. Recessed track, raised
                pill — the conventional reading, and the same two-step separation
                the mobile segmented control already uses. */}
            <div
              className="inline-flex rounded-md overflow-hidden"
              style={{ border: '1px solid var(--line-strong)' }}
              role="tablist"
              aria-label="Dashboard views"
            >
              {(['overview', 'analytics'] as Tab[]).map(t => (
                <button key={t} onClick={() => setTab(t)}
                  role="tab"
                  aria-selected={tab === t}
                  className="px-4 py-2 text-sm capitalize transition-colors"
                  style={tab === t
                    ? { backgroundColor: 'var(--fg)', color: 'var(--bg)', fontWeight: 600 }
                    : { backgroundColor: 'var(--elev-1)', color: 'var(--fg)' }}>
                  {t.charAt(0).toUpperCase() + t.slice(1)}
                </button>
              ))}
            </div>
          </div>

          <Suspense fallback={null}><ConnectionStrip /></Suspense>

          <DataStatus live={live} />

          {queued.length > 0 && <Suspense fallback={null}><QueuedEntries /></Suspense>}

          {/* ══════════════════ OVERVIEW ══════════════════ */}
          {tab === 'overview' && accountsPending && <HeroCardSkeleton />}
          {tab === 'overview' && !accountsPending && !accountsMissing && (
            <OverviewTab
              accounts={accounts}
              transactions={transactions}
              categories={categories}
              goals={savingsGoals}
              recurring={recurring}
              recurringOverview={recurringOverview}
              snapshots={netWorthSnapshots}
              assets={assetsList}
              valuations={valuations}
              failedSources={failedSources}
              pendingSources={pendingSources}
              today={today}
              budgets={budgets}
              userId={user?.id ?? 0}
              onManageBudgets={() => setShowBudgets(true)}
              collections={collections}
              investments={investments}
              paycheckPlan={extras.data.paycheckPlan}
              onPaycheckPlanChange={next => extras.update('paycheckPlan', () => next)}
            />
          )}

          {/* ══════════════════ ANALYTICS ══════════════════ */}
          {/* Its own boundary, not the router's: the page header and the tab
              bar must stay put while the chunk arrives. Falling back to the
              router's boundary would blank the whole dashboard and leave the
              user unable to switch back. */}
          {tab === 'analytics' && analyticsPending && <AnalyticsSkeleton />}
          {tab === 'analytics' && !analyticsPending && (
            <React.Suspense
              fallback={(
                <div role="status" aria-live="polite" className="py-16 text-center">
                  <span className="text-xs" style={{ color: 'var(--dim)' }}>
                    Loading analytics…
                  </span>
                </div>
              )}
            >
            <AnalyticsTab
              transactions={transactions}
              categories={categories}
              accounts={accounts}
              goals={savingsGoals}
              recurring={recurring}
              recurringOverview={recurringOverview}
              snapshots={netWorthSnapshots}
              assets={assetsList}
              valuations={valuations}
              failedSources={failedSources}
              initialCategoryId={initialCategoryId}
              budgets={budgets}
              onManageBudgets={() => setShowBudgets(true)}
              collections={collections}
            />
            </React.Suspense>
          )}

          {/* Clears the mobile context tabs and dock on the last card. */}
          <div className="h-2 md:hidden" aria-hidden="true" />
        </div>
      </PageLayout>

      <Suspense fallback={null}>
        {txOpened && (
          <AddTransactionModal isOpen={showTx} onClose={() => setShowTx(false)} onSuccess={loadAll} defaultType={txType} />
        )}
        {transferOpened && (
          <TransferModal isOpen={showTransfer} onClose={() => setShowTransfer(false)} onSuccess={loadAll} />
        )}
        {budgetsOpened && (
          <BudgetsSheet
            isOpen={showBudgets}
            onClose={() => setShowBudgets(false)}
            onChanged={() => { /* The save made the budgets dirty; they reload by themselves. */ }}
            categories={categories}
            progress={budgets}
          />
        )}
      </Suspense>
    </AppShell>
  );
};

export default Dashboard;
