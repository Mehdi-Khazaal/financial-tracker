import React, { useEffect, useMemo, useState } from 'react';
import BottomSheet from '../../../components/BottomSheet';
import type { Account, PaycheckPlan, SavingsGoal } from '../../../types';
import { savePaycheckPlan } from '../../../utils/api';
import { useToast } from '../../../context/ToastContext';
import { dayLabel, dollars } from '../../analytics/format';
import { paceNote, roomWarning } from '../calculations/room';

/**
 * Set up the paycheck plan: which deposits are pay, and what each payday puts
 * toward each goal, kept in which account.
 *
 * Payers that deposit on a regular rhythm are offered as paychecks and start
 * ticked the first time, because that is almost always what they are; a
 * one-off like a scholarship is never offered.
 *
 * A retirement account can have a line too. Its suggestion is the pace that
 * fills the year's limit, and from January to April 15 there is one for each
 * open year, because which year a deposit counts for is the user's choice.
 */

interface Props {
  isOpen: boolean;
  onClose: () => void;
  plan: PaycheckPlan;
  goals: SavingsGoal[];
  accounts: Account[];
  onSaved: (plan: PaycheckPlan) => void;
}

interface LineDraft {
  amount: string;
  accountId: number | null;
}

const amountOf = (text: string | undefined) => parseFloat(text ?? '') || 0;

/** The payers ticked when the sheet opens. */
const startingSources = (plan: PaycheckPlan) =>
  new Set((plan.configured ? plan.sources : plan.suggested_sources).map(s => s.merchant_key));

const PaycheckPlanSheet: React.FC<Props> = ({ isOpen, onClose, plan, goals, accounts, onSaved }) => {
  const toast = useToast();
  const [sources, setSources] = useState<Set<string>>(new Set());
  const [lines, setLines] = useState<Record<number, LineDraft>>({});
  const [investing, setInvesting] = useState<Record<number, string>>({});
  const [notify, setNotify] = useState(true);
  const [saving, setSaving] = useState(false);

  const payers = useMemo(() => {
    const byKey = new Map<string, { merchant_key: string; name: string; detail: string | null }>();
    [...plan.suggested_sources, ...(plan.new_payers ?? [])].forEach(s => byKey.set(s.merchant_key, {
      merchant_key: s.merchant_key,
      name: s.name,
      detail: `every ${s.gap_days} days · usually ${dollars(Number(s.typical_amount))}`,
    }));
    plan.sources.forEach(s => { if (!byKey.has(s.merchant_key)) byKey.set(s.merchant_key, { ...s, detail: null }); });
    return Array.from(byKey.values());
  }, [plan]);

  const holdingAccounts = accounts.filter(a => a.type !== 'credit_card');
  const targets = plan.investment_targets ?? [];

  useEffect(() => {
    if (!isOpen) return;
    setSources(startingSources(plan));
    const drafts: Record<number, LineDraft> = {};
    const invest: Record<number, string> = {};
    plan.lines.forEach(l => {
      if (l.goal_id != null) drafts[l.goal_id] = { amount: String(Number(l.amount)), accountId: l.account_id };
      else if (l.investment_account_id != null) invest[l.investment_account_id] = String(Number(l.amount));
    });
    setLines(drafts);
    setInvesting(invest);
    setNotify(plan.notify);
  }, [isOpen, plan]);

  const toInvestments = targets.reduce((s, t) => s + amountOf(investing[t.account_id]), 0);
  // IRAs share one limit, so their lines are measured together.
  const toIras = targets.filter(t => t.years.length > 0).reduce((s, t) => s + amountOf(investing[t.account_id]), 0);
  const limitYears = targets.find(t => t.years.length > 0)?.years ?? [];
  const overRoom = roomWarning(limitYears, toIras);
  const pace = paceNote(limitYears, toIras);
  const perPayday = Object.values(lines).reduce((s, l) => s + amountOf(l.amount), 0) + toInvestments;
  const perMonth = perPayday * (Number(plan.paydays_per_month) || 0);

  const setLine = (goalId: number, patch: Partial<LineDraft>) =>
    setLines(prev => {
      const current: LineDraft = prev[goalId] ?? { amount: '', accountId: null };
      return { ...prev, [goalId]: { ...current, ...patch } };
    });

  const toggleSource = (key: string) => setSources(prev => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const before = startingSources(plan);
      const unticked = payers.filter(p => before.has(p.merchant_key) && !sources.has(p.merchant_key));
      const res = await savePaycheckPlan({
        sources: payers.filter(p => sources.has(p.merchant_key)).map(p => ({ merchant_key: p.merchant_key, name: p.name })),
        lines: [
          ...goals
            .filter(g => amountOf(lines[g.id]?.amount) > 0)
            .map(g => ({ goal_id: g.id, amount: parseFloat(lines[g.id].amount), account_id: lines[g.id].accountId ?? null })),
          ...targets
            .filter(t => amountOf(investing[t.account_id]) > 0)
            .map(t => ({ investment_account_id: t.account_id, amount: amountOf(investing[t.account_id]) })),
        ],
        notify,
        not_paychecks: unticked.length > 0 ? unticked.map(({ merchant_key, name }) => ({ merchant_key, name })) : undefined,
      });
      onSaved(res.data);
      toast.success('Paycheck plan saved');
      onClose();
    } catch {
      toast.error('Could not save the paycheck plan');
    } finally {
      setSaving(false);
    }
  };

  return (
    <BottomSheet isOpen={isOpen} onClose={onClose} title="Paycheck plan">
      <form onSubmit={save} className="px-5 pb-6 space-y-6">
        <fieldset>
          <legend className="label mb-2">Which deposits are paychecks?</legend>
          {payers.length === 0 ? (
            <p className="text-sm" style={{ color: 'var(--muted)' }}>
              No regular deposits yet. Once a payer has paid you three times on a rhythm, it shows up here.
            </p>
          ) : (
            <ul className="row-list">
              {payers.map(p => (
                <li key={p.merchant_key}>
                  <label className="flex items-center gap-3 py-2.5 min-h-[44px] cursor-pointer">
                    <input type="checkbox" className="w-4 h-4" checked={sources.has(p.merchant_key)} onChange={() => toggleSource(p.merchant_key)} />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium" style={{ color: 'var(--fg)' }}>{p.name}</span>
                      {p.detail && <span className="block text-xs" style={{ color: 'var(--muted)' }}>{p.detail}</span>}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </fieldset>

        <fieldset>
          <legend className="label mb-1">From each payday</legend>
          <p className="text-xs mb-2" style={{ color: 'var(--muted)' }}>
            How much goes to each goal, and the account you keep it in. Leave a goal empty to keep it out of the plan.
          </p>
          {goals.length === 0 ? (
            <p className="text-sm" style={{ color: 'var(--muted)' }}>Add a savings goal first.</p>
          ) : (
            <ul className="row-list">
              {goals.map(g => (
                <li key={g.id} className="py-2.5 grid grid-cols-[1fr_7rem] sm:grid-cols-[1fr_7rem_9rem] gap-2 items-center">
                  <label className="text-sm font-medium truncate" htmlFor={`line-amount-${g.id}`} style={{ color: 'var(--fg)' }}>{g.name}</label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted font-mono text-sm">$</span>
                    <input
                      id={`line-amount-${g.id}`}
                      type="number" step="0.01" min="0" inputMode="decimal"
                      className="input-dark pl-6"
                      placeholder="0"
                      value={lines[g.id]?.amount ?? ''}
                      onChange={e => setLine(g.id, { amount: e.target.value })}
                    />
                  </div>
                  <select
                    aria-label={`Account for ${g.name}`}
                    className="input-dark col-span-2 sm:col-span-1"
                    value={lines[g.id]?.accountId ?? ''}
                    onChange={e => setLine(g.id, { accountId: e.target.value ? Number(e.target.value) : null })}
                  >
                    <option value="">No account</option>
                    {holdingAccounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                </li>
              ))}
            </ul>
          )}
          {targets.length > 0 && (
            <>
              <p className="text-xs mt-4 mb-1" style={{ color: 'var(--muted)' }}>
                Into retirement accounts. You move the money; the line completes when you add the deposit.
              </p>
              <ul className="row-list">
                {targets.map(t => (
                  <li key={t.account_id} className="py-2.5 grid grid-cols-[1fr_7rem] gap-2 items-center">
                    <label className="text-sm font-medium truncate" htmlFor={`invest-amount-${t.account_id}`} style={{ color: 'var(--fg)' }}>{t.name}</label>
                    <div className="relative">
                      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted font-mono text-sm">$</span>
                      <input
                        id={`invest-amount-${t.account_id}`}
                        type="number" step="0.01" min="0" inputMode="decimal"
                        className="input-dark pl-6"
                        placeholder="0"
                        value={investing[t.account_id] ?? ''}
                        onChange={e => setInvesting(prev => ({ ...prev, [t.account_id]: e.target.value }))}
                      />
                    </div>
                    {t.years.some(y => y.suggested != null) && (
                      <div className="col-span-2 flex flex-wrap gap-x-4">
                        {t.years.filter(y => y.suggested != null).map(y => (
                          <button key={y.year} type="button" className="section-link text-left min-h-[44px] tabular-nums"
                            onClick={() => setInvesting(prev => ({ ...prev, [t.account_id]: String(Number(y.suggested)) }))}>
                            {dollars(Number(y.suggested), 0)} fills {y.year} by {dayLabel(y.deadline)}
                          </button>
                        ))}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              {(overRoom || pace) && (
                <p className="text-xs mt-2 tabular-nums" role="status" style={{ color: overRoom ? 'var(--warn)' : 'var(--muted)' }}>{overRoom ?? pace}</p>
              )}
            </>
          )}
          {perPayday > 0 && (
            <p className="text-xs mt-2 tabular-nums" style={{ color: 'var(--muted)' }}>
              {dollars(perPayday)} a payday to goals{toInvestments > 0 ? ' and retirement' : ''}, about {dollars(perMonth)} a month.
            </p>
          )}
        </fieldset>

        <label className="flex items-start gap-3 cursor-pointer min-h-[44px]">
          <input type="checkbox" className="mt-1 w-4 h-4" checked={notify} onChange={e => setNotify(e.target.checked)} />
          <span className="text-sm" style={{ color: 'var(--fg)' }}>
            Notify me when a paycheck lands, with the split
          </span>
        </label>

        <button type="submit" disabled={saving} className="btn-gradient w-full py-3.5 disabled:opacity-40">
          {saving ? 'Saving…' : 'Save plan'}
        </button>
      </form>
    </BottomSheet>
  );
};

export default PaycheckPlanSheet;
