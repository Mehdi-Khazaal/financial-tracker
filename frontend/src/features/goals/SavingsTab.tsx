import React, { useEffect, useMemo, useState } from 'react';
import type { Account, Category, PaycheckPlan, SavingsGoal, Transaction } from '../../types';
import { deleteSavingsGoal, setGoalOrder } from '../../utils/api';
import { useToast } from '../../context/ToastContext';
import AddSavingsGoalModal from '../../components/modals/AddSavingsGoalModal';
import ManageAllocationsModal from '../../components/modals/ManageAllocationsModal';
import BottomSheet from '../../components/BottomSheet';
import PaycheckPlanCard from '../paycheck/components/PaycheckPlanCard';
import { InfoHint } from '../analytics/components/AnalyticsPrimitives';
import { buildClassificationContext, classifyTransaction } from '../analytics/calculations/transactions';
import { dollars } from '../analytics/format';
import { MIN_PROJECTION_MONTHS, summariseGoals } from '../portfolio/calculations/goals';
import { byPriority, describePlannedGoal } from '../portfolio/calculations/goalPlan';
import { buildGoalPlan } from '../portfolio/calculations/goalPlanData';
import { errorText } from '../collections/errors';
import { archiveGoal } from './api';
import { isLinked, leftToPay } from './calculations/pay';
import ArchivedGoals from './components/ArchivedGoals';
import GoalItem from './components/GoalItem';
import PayFromGoalForm from './components/PayFromGoalForm';
import PlanSummary from './components/PlanSummary';
import SpendFromGoalSheet from './components/SpendFromGoalSheet';
import Unallocated from './components/Unallocated';
import WhatWouldItTake, { type GoalDraft } from './components/WhatWouldItTake';

/**
 * Savings: am I getting there? One list of goals in the order they are funded,
 * each opening into its detail, and one line for the money no goal has.
 */

interface Props {
  accounts: Account[];
  goals: SavingsGoal[];
  transactions: Transaction[];
  categories: Category[];
  paycheckPlan: PaycheckPlan | null;
  today: Date;
  /** The history could not be loaded, so nothing is said about pace. */
  historyUnavailable: boolean;
  focusGoalId: number | null;
  /** The goal a link pointed at has been scrolled to and marked long enough. */
  onFocusShown: () => void;
  /** The page's "+ Goal" button. */
  adding: boolean;
  onAdd: () => void;
  onAddClosed: () => void;
  onGoals: (goals: SavingsGoal[]) => void;
  onPlanChange: (plan: PaycheckPlan) => void;
  reload: () => void;
}

const SavingsTab: React.FC<Props> = ({
  accounts, goals, transactions, categories, paycheckPlan, today, historyUnavailable, focusGoalId, onFocusShown,
  adding, onAdd, onAddClosed, onGoals, onPlanChange, reload,
}) => {
  const toast = useToast();
  const [openGoals, setOpenGoals] = useState<number[]>([]);
  const [moving, setMoving] = useState(false);
  const [asideId, setAsideId] = useState<number | null>(null);
  const [editId, setEditId] = useState<number | null>(null);
  const [draft, setDraft] = useState<GoalDraft | null>(null);
  const [spendId, setSpendId] = useState<number | null>(null);
  const [paying, setPaying] = useState<{ goalId: number; transaction: Transaction } | null>(null);
  const [whatIf, setWhatIf] = useState<number | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  // Sheets hold a goal by id, so a reload behind them shows the new figures.
  const byId = (id: number | null) => goals.find(g => g.id === id) ?? null;

  useEffect(() => {
    if (focusGoalId == null) return undefined;
    setOpenGoals(prev => (prev.includes(focusGoalId) ? prev : [...prev, focusGoalId]));
    // Here rather than on the page, which cannot tell when this tab has loaded.
    document.getElementById(`goal-${focusGoalId}`)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    const timer = window.setTimeout(onFocusShown, 2400);
    return () => window.clearTimeout(timer);
  }, [focusGoalId, onFocusShown]);

  const data = useMemo(
    () => buildGoalPlan({ goals, accounts, categories, transactions, paycheckPlan, today }),
    [goals, accounts, categories, transactions, paycheckPlan, today],
  );
  const planned = useMemo(() => new Map(data.plan.goals.map(p => [p.goal.id, p])), [data]);
  const summary = useMemo(() => summariseGoals(byPriority(goals), {
    today,
    averageMonthlySaved: data.savings.averageMonthlySaved,
    averageMonths: data.savings.averageMonths,
    historyUnavailable,
    plan: historyUnavailable ? undefined : planned,
    monthlySpending: data.savings.averageMonths >= MIN_PROJECTION_MONTHS ? data.usual.usualMonthlySpending : null,
  }), [goals, data, planned, today, historyUnavailable]);

  /** Purchases in a goal's collection still to pay, newest first. */
  const purchases = useMemo(() => {
    const ctx = buildClassificationContext(accounts, categories);
    const linked = goals.filter(g => g.collection_id != null);
    if (linked.length === 0) return new Map<number, Transaction[]>();
    const open = transactions.filter(t => (t.collection_ids ?? []).length > 0 && leftToPay(t) > 0 && classifyTransaction(t, ctx) === 'expense');
    return new Map(linked.map(g => [g.id, open.filter(t => isLinked(t, g) && !(t.paid_from ?? []).some(p => p.goal_id === g.id))
      .sort((a, b) => b.transaction_date.localeCompare(a.transaction_date) || b.id - a.id)]));
  }, [goals, accounts, categories, transactions]);

  const move = async (index: number, delta: -1 | 1) => {
    const order = summary.goals.map(p => p.goal);
    const target = index + delta;
    if (target < 0 || target >= order.length) return;
    [order[index], order[target]] = [order[target], order[index]];
    setMoving(true);
    try {
      const res = await setGoalOrder(order.map(g => g.id));
      onGoals(Array.isArray(res.data) ? res.data as SavingsGoal[] : order);
    } catch {
      toast.error('Could not change the order');
    } finally { setMoving(false); }
  };

  const remove = async (goal: SavingsGoal) => {
    const archive = (goal.spend_count ?? 0) > 0;
    const ok = await toast.confirm(
      archive
        ? 'Whatever is still set aside becomes free. What it paid for stays paid from it, and you can bring the goal back.'
        : 'Whatever is set aside becomes free. This cannot be undone.',
      { title: `${archive ? 'Archive' : 'Delete'} ${goal.name}?`, danger: !archive, confirmLabel: archive ? 'Archive' : 'Delete' },
    );
    if (!ok) return;
    try {
      await (archive ? archiveGoal(goal.id) : deleteSavingsGoal(goal.id));
      reload();
      toast.success(archive ? 'Goal archived' : 'Goal deleted');
    } catch (error) {
      toast.error(errorText(error, `Could not ${archive ? 'archive' : 'delete'} the goal`));
    }
  };

  const facts: [string, string][] = [
    ['Still to save', dollars(summary.totalRemaining)],
    ...(summary.totalUsed > 0 ? [['Used', dollars(summary.totalUsed)] as [string, string]] : []),
    ['Complete', String(summary.completeCount)],
    ...(summary.behindCount > 0 ? [['Behind schedule', String(summary.behindCount)] as [string, string]] : []),
  ];

  return (
    <>
      <div className="pb-6" style={{ borderBottom: '1px solid var(--line)' }}>
        <div className="flex items-center gap-1.5 mb-1">
          <p className="label">Set aside across goals</p>
          <InfoHint
            label="What set aside means"
            text="Money in your accounts that you have labelled against a goal. It is a label on a balance you already hold, not a separate pot, and it is not the same as income minus expenses. When a goal pays for something, that money moves from set aside to used."
          />
        </div>
        <p className="value-display mb-1" style={{ fontSize: 'clamp(2rem, 4vw, 3rem)' }}>{dollars(summary.totalSetAside)}</p>
        {summary.overallProgress != null && (
          <p className="text-xs mb-3" style={{ color: 'var(--muted)' }}>
            <span className="tabular-nums">{summary.overallProgress.toFixed(0)}%</span> of{' '}
            <span className="tabular-nums">{dollars(summary.totalTarget)}</span> across {goals.length === 1 ? '1 goal' : `${goals.length} goals`}
          </p>
        )}
        <dl className="flex gap-6 flex-wrap pt-3" style={{ borderTop: '1px solid var(--line)' }}>
          {facts.map(([label, value]) => (
            <div key={label}>
              <dt className="text-xs mb-0.5" style={{ color: 'var(--muted)' }}>{label}</dt>
              <dd className="tabular-nums text-sm font-semibold" style={{ color: 'var(--fg)' }}>{value}</dd>
            </div>
          ))}
        </dl>
      </div>

      <PaycheckPlanCard plan={paycheckPlan} goals={goals} accounts={accounts} today={today} onPlanChange={onPlanChange} onGoalsChanged={reload} />

      <section aria-labelledby="goals-heading">
        <div className="flex items-center justify-between gap-3">
          <h2 className="section-title" id="goals-heading">Goals</h2>
          <div className="flex items-center gap-4">
            {goals.length > 0 && !historyUnavailable && (
              <button type="button" className="section-link" style={{ minHeight: 44 }} onClick={() => setWhatIf(summary.goals[0]?.goal.id ?? null)}>What would it take?</button>
            )}
            <button type="button" className="section-link" style={{ minHeight: 44 }} onClick={onAdd}>+ New goal</button>
          </div>
        </div>
        {goals.length === 0 ? (
          <div className="py-10 text-center" style={{ borderTop: '1px solid var(--line)', borderBottom: '1px solid var(--line)' }}>
            <p className="font-semibold mb-1" style={{ color: 'var(--fg)' }}>No savings goals</p>
            <p className="text-sm mb-4" style={{ color: 'var(--muted)' }}>Set a target, then set money aside for it from your accounts</p>
            <button type="button" onClick={onAdd} className="btn-gradient px-5 py-2 text-sm" style={{ minHeight: 44 }}>Create first goal</button>
          </div>
        ) : (
          <>
            {!historyUnavailable && <PlanSummary plan={data.plan} usual={data.usual} />}
            <ol className="row-list mt-3">
              {summary.goals.map((progress, index) => {
                const { goal } = progress;
                const inPlan = planned.get(goal.id);
                return (
                  <GoalItem
                    key={goal.id}
                    progress={progress}
                    planLine={!historyUnavailable && inPlan ? describePlannedGoal(inPlan) : null}
                    position={index + 1}
                    count={summary.goals.length}
                    isFocused={focusGoalId === goal.id}
                    isOpen={openGoals.includes(goal.id)}
                    onToggle={() => setOpenGoals(prev => (prev.includes(goal.id) ? prev.filter(id => id !== goal.id) : [...prev, goal.id]))}
                    collectionPurchases={purchases.get(goal.id)}
                    moving={moving}
                    onMove={delta => { void move(index, delta); }}
                    onSetAside={() => setAsideId(goal.id)}
                    onEdit={() => { setDraft(null); setEditId(goal.id); }}
                    onSpend={() => setSpendId(goal.id)}
                    onPay={transaction => setPaying({ goalId: goal.id, transaction })}
                    onWhatIf={historyUnavailable ? undefined : () => setWhatIf(goal.id)}
                    onRemove={() => { void remove(goal); }}
                    onChanged={reload}
                  />
                );
              })}
            </ol>
          </>
        )}
        <Unallocated accounts={accounts} goals={goals} />
        <button type="button" className="text-sm font-medium" style={{ color: 'var(--muted)', minHeight: 44 }} onClick={() => setShowArchived(true)}>Archived goals</button>
      </section>

      <AddSavingsGoalModal isOpen={adding} onClose={onAddClosed} onSuccess={reload} goals={goals} />
      <AddSavingsGoalModal isOpen={editId != null && byId(editId) != null} onClose={() => { setEditId(null); setDraft(null); }} onSuccess={reload} goal={byId(editId)} goals={goals} draft={draft} />
      <ManageAllocationsModal isOpen={byId(asideId) != null} onClose={() => setAsideId(null)} onSuccess={reload} goal={byId(asideId)} allGoals={goals} accounts={accounts} />
      <SpendFromGoalSheet goal={byId(spendId)} goals={goals} accounts={accounts} categories={categories} transactions={transactions} onClose={() => setSpendId(null)} onChanged={reload} />
      <BottomSheet isOpen={paying != null} onClose={() => setPaying(null)} title="Pay from a goal" placement="side">
        <div className="px-5 pb-6">
          {paying && (
            <PayFromGoalForm transaction={paying.transaction} goals={goals} accounts={accounts} goalId={paying.goalId}
              onPaid={() => { setPaying(null); reload(); }} onCancel={() => setPaying(null)} />
          )}
        </div>
      </BottomSheet>
      <WhatWouldItTake isOpen={whatIf != null} onClose={() => setWhatIf(null)} data={data} goals={goals} goalId={whatIf} today={today}
        onUse={next => { setWhatIf(null); setDraft(next); setEditId(next.goal.id); }} />
      <ArchivedGoals isOpen={showArchived} onClose={() => setShowArchived(false)} onChanged={reload} />
    </>
  );
};

export default SavingsTab;
