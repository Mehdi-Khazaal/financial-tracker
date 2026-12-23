import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  Account,
  Asset,
  BudgetProgressSummary,
  Category,
  Collection,
  InvestmentSummary,
  MonthSnapshot,
  PaycheckPlan,
  RecurringOverview,
  RecurringTransaction,
  SavingsGoal,
  Transaction,
} from '../../types';
import { useOverviewModel } from './useOverviewModel';
import type { GoalPlan } from '../portfolio/calculations/goalPlan';
import type { Valuations } from '../portfolio/calculations/investments';
import MorningBrief from './components/MorningBrief';
import { Skeleton } from '../../components/Skeleton';
import OverviewHero, { type FigureState } from './components/OverviewHero';
import MetricRow from './components/MetricRow';
import MonthActivityCard from './components/MonthActivityCard';
import ImportReviewCard from './components/ImportReviewCard';
import AccountsGrid from './components/AccountsGrid';
import GoalsList from './components/GoalsList';
import BudgetsCard from './components/BudgetsCard';
import { paydayCardView } from '../paycheck/calculations/payday';
import { goalMoney } from './calculations/goals';
import { dateKey } from '../analytics/period';
import { linkToBanking, linkToYear } from '../../lib/deepLinks';

// Only a new account sees it, so nobody else downloads it on arrival.
const SetupChecklist = React.lazy(() => import('./components/SetupChecklist'));

// Only someone with a Roth IRA or other capital account sees this card, so it
// loads on its own rather than growing the Dashboard's first download.
const InvestmentCard = React.lazy(() => import('../investments/components/InvestmentCard'));
// The same reason: shown for a few days after a paycheck, on the first run,
// and while a collection is running.
const PaycheckPlanCard = React.lazy(() => import('../paycheck/components/PaycheckPlanCard'));
const CollectionsNowCard = React.lazy(() => import('./components/CollectionsNowCard'));

/**
 * Overview — "where am I right now, and what needs my attention?"
 *
 * Read top to bottom, the page is meant to answer seven questions in about
 * thirty seconds:
 *
 *   1. What should I care about today?   → payday card, Morning Brief
 *   2. How much am I worth?              → hero
 *   3. What can I actually spend?        → hero
 *   4. Am I on track this month?         → metric band (spending vs usual)
 *   5. How are my holdings doing?        → metric band
 *   6. Did anything post?                → activity card
 *   7. What is waiting on me?            → review card, goals
 *
 * The order is the hierarchy: brief and net worth are primary, the metric band
 * is secondary, accounts and goals are reference. Analytics answers what
 * happened and why; nothing on this page should need a chart to be understood.
 */

export interface OverviewTabProps {
  accounts: Account[];
  transactions: Transaction[];
  categories: Category[];
  goals: SavingsGoal[];
  recurring: RecurringTransaction[];
  recurringOverview?: RecurringOverview | null;
  snapshots: MonthSnapshot[];
  assets: Asset[];
  /** The server's valuation of each holding. */
  valuations?: Valuations;
  failedSources: string[];
  /** Labels of sources still on their way for the first time. */
  pendingSources?: string[];
  today: Date;
  budgets?: BudgetProgressSummary | null;
  /** Owner of the per-user setup flags. */
  userId?: number;
  /** Trips, holidays, moves. */
  collections?: Collection[];
  /** Roth IRA and other capital accounts: what was put in and the yearly limit. */
  investments?: InvestmentSummary[];
  onManageBudgets?: () => void;
  /** Null until it loads, or when it could not be. */
  paycheckPlan?: PaycheckPlan | null;
  onPaycheckPlanChange?: (plan: PaycheckPlan) => void;
}

const NOTHING_PENDING: string[] = [];

/** `missing` beats `pending`: waiting longer would not complete the figure. */
const figureState = (failed: string[], pending: string[], needs: string[]): FigureState =>
  needs.some(n => failed.includes(n)) ? 'missing' : needs.some(n => pending.includes(n)) ? 'pending' : 'ready';

const Block: React.FC<{ rows: number }> = ({ rows }) => (
  <div className="space-y-3" aria-hidden="true">
    <Skeleton h={14} w={130} />
    {Array.from({ length: rows }, (_, i) => <Skeleton key={i} h={13} w={`${90 - i * 12}%`} />)}
  </div>
);

const noop = () => { /* A tick makes the goals dirty; they reload by themselves. */ };

const OverviewTab: React.FC<OverviewTabProps> = props => {
  const { accounts, goals, failedSources, today } = props;
  const pending = props.pendingSources ?? NOTHING_PENDING;
  const waiting = (...needs: string[]) => needs.some(n => pending.includes(n));
  const noLedger = failedSources.includes('transactions');

  // Ticking the last line leaves the card up until the page is left, so the
  // row just tapped, and its Undo, do not vanish.
  const plan = props.paycheckPlan ?? null;
  const shownFor = useRef<string | null>(null);
  let payday = paydayCardView(plan, today);
  if (payday === 'split') shownFor.current = plan?.latest?.date ?? null;
  else if (shownFor.current && shownFor.current === plan?.latest?.date
    && !((plan.dismissed_payday ?? '') >= shownFor.current)) payday = 'split';

  // When the featured goal is reached. The plan loads behind the page: until it
  // has, the brief gives the goal's progress without a date.
  const [goalPlan, setGoalPlan] = useState<GoalPlan | null>(null);
  const planReady = goals.length > 0 && !noLedger && !waiting('transactions', 'accounts', 'categories', 'savings goals', 'paycheck plan');
  useEffect(() => {
    if (!planReady) { setGoalPlan(null); return undefined; }
    let left = false;
    import('../portfolio/calculations/goalPlanData')
      .then(m => {
        if (left) return;
        setGoalPlan(m.buildGoalPlan({
          goals, accounts, categories: props.categories, transactions: props.transactions, paycheckPlan: plan, today,
        }).plan);
      })
      .catch(() => { if (!left) setGoalPlan(null); });
    return () => { left = true; };
  }, [planReady, goals, accounts, props.categories, props.transactions, plan, today]);

  const model = useOverviewModel(
    {
      accounts: props.accounts,
      transactions: props.transactions,
      categories: props.categories,
      goals: props.goals,
      recurring: props.recurring,
      recurringOverview: props.recurringOverview ?? null,
      snapshots: props.snapshots,
      assets: props.assets,
      valuations: props.valuations,
      failedSources: props.failedSources,
      collections: props.collections,
      paycheckPlan: plan,
      paydayShown: payday === 'split',
      goalPlan,
    },
    today,
  );

  const goalsFailed = failedSources.includes('savings goals');
  const allocatedToGoals = goalsFailed
    ? 0
    : goals.reduce((sum, g) => sum + goalMoney(g).setAside, 0);

  const lastYear = today.getFullYear() - 1;
  const showLastYear = today.getMonth() === 0
    && props.transactions.some(t => t.transaction_date.startsWith(`${lastYear}-`));

  return (
    <div>
      {/* ── First run ── */}
      {props.userId != null && props.onManageBudgets && !waiting('budgets') && !failedSources.includes('budgets') && (
        <div className="mb-6">
          <React.Suspense fallback={null}>
          <SetupChecklist
            userId={props.userId}
            hasAccounts={accounts.length > 0}
            hasBudget={(props.budgets?.budgets.length ?? 0) > 0}
            onSetBudget={props.onManageBudgets}
          />
          </React.Suspense>
        </div>
      )}

      {showLastYear && (
        <Link to={linkToYear(lastYear)} className="section-link inline-flex items-center min-h-[44px]">Your {lastYear} on one page →</Link>
      )}

      {/* ── Primary: what you are worth, then this month in one strip ── */}
      <OverviewHero
        netWorth={model.netWorth}
        availableToSpend={model.availableToSpend}
        parts={model.netWorthParts}
        activity={model.activity}
        comparison={model.comparison}
        worth={figureState(failedSources, pending, ['accounts', 'assets', 'market prices'])}
        available={figureState(failedSources, pending, ['accounts', 'savings goals'])}
        showActivity={!waiting('transactions', 'categories')}
      />

      {waiting('transactions', 'categories', 'savings goals', 'assets', 'market prices', 'recurring', 'recurring overview') ? (
        <div className="metric-strip grid grid-cols-2 lg:grid-cols-4" aria-hidden="true">
          {[0, 1, 2, 3].map(i => (
            <div key={i} className="metric-tile space-y-2"><Skeleton h={11} w="60%" /><Skeleton h={20} w="75%" /></div>
          ))}
        </div>
      ) : <MetricRow
        missing={failedSources}
        monthName={model.activity.monthName}
        income={model.metrics.income}
        expenses={model.metrics.expenses}
        pace={model.pace}
        physicalAssets={model.physicalAssets}
        investments={model.investments}
        cardDebt={model.cardDebt}
        cardUtilization={model.cardUtilization}
        hasCards={model.hasCards}
        showAssets={!failedSources.includes('assets')}
        allocatedToGoals={allocatedToGoals}
        goalCount={goalsFailed ? 0 : goals.length}
        recurringMonth={model.recurringMonth}
        recurringCount={model.recurringCount}
      />}

      {/* ── Then what needs you, and the reference lists ── */}
      <div className="grid lg:grid-cols-[3fr_2fr] gap-x-12 gap-y-9 pt-8 items-start">
        <div className="space-y-9 min-w-0">
          {waiting('transactions', 'categories', 'savings goals', 'recurring', 'recurring overview', 'paycheck plan') ? <Block rows={4} /> : <>
          {payday && plan && props.onPaycheckPlanChange && (
            // The placeholder is as tall as the card, so nothing below moves.
            <React.Suspense fallback={<Skeleton h={payday === 'split' ? 155 + 65 * (plan.latest?.lines.length ?? 0) : 100} className="w-full" />}>
              <PaycheckPlanCard
                plan={plan}
                goals={goals}
                accounts={accounts}
                today={today}
                onPlanChange={props.onPaycheckPlanChange}
                onGoalsChanged={noop}
                dashboard={payday}
              />
            </React.Suspense>
          )}
          <MorningBrief
            items={model.brief}
            dateLabel={today.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}
          />
          {!noLedger && <ImportReviewCard review={model.review} monthName={model.activity.monthName} />}
          {!noLedger && <MonthActivityCard
            activity={model.activity}
            nextCharge={model.nextCharge}
            invested={model.metrics.investments}
            showNextCharge={!model.brief.some(item => item.id === 'bill-due')}
          />}
          </>}
          {/* Goals sit in the wide column: a name, an amount and a bar read
              well at width, and the right column ran long while this one
              stopped halfway down the page. */}
          {!goalsFailed && !waiting('savings goals') && <GoalsList goals={goals} today={today} />}
        </div>

        <div className="space-y-9 min-w-0">
          {model.collections.length > 0 && (
            <React.Suspense fallback={null}>
              <CollectionsNowCard items={model.collections} todayKey={dateKey(today)} />
            </React.Suspense>
          )}
          {props.onManageBudgets && (waiting('budgets') ? <Block rows={2} /> : (
            <BudgetsCard
              summary={props.budgets ?? null}
              today={today}
              onManage={props.onManageBudgets}
              unavailable={failedSources.includes('budgets')}
            />
          ))}
          <section aria-labelledby="overview-accounts-heading">
            <div className="flex items-baseline justify-between mb-2">
              <h2 className="section-title" id="overview-accounts-heading">Accounts</h2>
              <Link to={linkToBanking()} className="section-link">
                View all →
              </Link>
            </div>
            <AccountsGrid accounts={accounts.filter(a => a.type !== 'capital')} />
          </section>
          {/* Reference, like the accounts above it: money put away for decades
              should not outrank this month. */}
          {(props.investments?.length ?? 0) > 0 && (
            <React.Suspense fallback={null}>
              <InvestmentCard accounts={props.investments ?? []} />
            </React.Suspense>
          )}
        </div>
      </div>
    </div>
  );
};

export default OverviewTab;
