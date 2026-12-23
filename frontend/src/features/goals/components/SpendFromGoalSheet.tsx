import React, { useEffect, useId, useMemo, useState } from 'react';
import type { Account, Category, SavingsGoal, Transaction } from '../../../types';
import BottomSheet from '../../../components/BottomSheet';
import { cleanDescription } from '../../../utils/api';
import { useToast } from '../../../context/ToastContext';
import { localDateStr } from '../../../utils/date';
import { buildClassificationContext, classifyTransaction } from '../../analytics/calculations/transactions';
import { dayLabel, dollars } from '../../analytics/format';
import { errorText } from '../../collections/errors';
import { spendFromGoal } from '../api';
import { isLinked, leftToPay, sourcesFor } from '../calculations/pay';
import PayFromGoalForm from './PayFromGoalForm';

/**
 * Spend from a goal, starting from the goal: pick the purchase the bank already
 * sent. Typing one in is only for an account no bank feeds; anywhere else the
 * bank would send the same purchase again.
 */

interface Props {
  goal: SavingsGoal | null;
  goals: SavingsGoal[];
  accounts: Account[];
  categories: Category[];
  transactions: Transaction[];
  onClose: () => void;
  onChanged: () => void;
}

const RECENT_DAYS = 120;
const PAGE = 8;
type Step = 'pick' | 'pay' | 'hand';

const SpendFromGoalSheet: React.FC<Props> = ({ goal, goals, accounts, categories, transactions, onClose, onChanged }) => {
  const toast = useToast();
  const formId = useId();
  const [step, setStep] = useState<Step>('pick');
  const [picked, setPicked] = useState<Transaction | null>(null);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [accountId, setAccountId] = useState('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [date, setDate] = useState(localDateStr());
  const [saving, setSaving] = useState(false);

  const byHand = accounts.filter(a => !a.bank_linked && ['checking', 'savings', 'cash', 'credit_card'].includes(a.type));
  const open = goal != null;
  const goalId = goal?.id;

  useEffect(() => {
    if (goalId == null) return;
    setStep('pick');
    setPicked(null);
    setSearch('');
    setLimit(PAGE);
    setAmount('');
    setNote('');
    setDate(localDateStr());
    const first = byHand.find(a => goal?.allocations.some(x => x.account_id === a.id)) ?? byHand[0];
    setAccountId(first ? String(first.id) : '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [goalId]);

  const purchases = useMemo(() => {
    if (!goal) return [];
    const ctx = buildClassificationContext(accounts, categories);
    const from = new Date();
    from.setDate(from.getDate() - RECENT_DAYS);
    const since = localDateStr(from);
    return transactions
      .filter(t => Number(t.amount) < 0 && (t.transaction_date >= since || isLinked(t, goal))
        && classifyTransaction(t, ctx) === 'expense' && leftToPay(t) > 0
        && !(t.paid_from ?? []).some(p => p.goal_id === goal.id))
      .sort((a, b) => Number(isLinked(b, goal)) - Number(isLinked(a, goal))
        || b.transaction_date.localeCompare(a.transaction_date) || b.id - a.id);
  }, [goal, accounts, categories, transactions]);

  if (!goal) return <BottomSheet isOpen={false} onClose={onClose}>{null}</BottomSheet>;

  const words = search.trim().toLowerCase();
  const found = words ? purchases.filter(t => cleanDescription(t.description).toLowerCase().includes(words) || String(Math.abs(Number(t.amount))).includes(words)) : purchases;
  const accountName = (id: number) => accounts.find(a => a.id === id)?.name ?? '';
  const value = Math.round((parseFloat(amount) || 0) * 100) / 100;

  const record = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!(value > 0) || !accountId) return;
    setSaving(true);
    try {
      await spendFromGoal(goal.id, {
        account_id: Number(accountId), amount: value, transaction_date: date,
        ...(note.trim() ? { description: note.trim() } : {}),
        sources: sourcesFor(goal, value, Number(accountId)),
      });
      toast.success(`Purchase added and paid from ${goal.name}`);
      onChanged();
      onClose();
    } catch (error) {
      toast.error(errorText(error, 'Could not add the purchase. Nothing changed.'));
    } finally { setSaving(false); }
  };

  return (
    <BottomSheet isOpen={open} onClose={onClose} placement="side" stepKey={step}
      title={step === 'hand' ? 'Add a purchase' : `Spend from ${goal.name}`}
      onBack={step === 'pick' ? undefined : () => setStep('pick')} backLabel="Back to purchases"
      footer={step === 'hand' ? (
        <>
          <button type="button" className="btn-ghost pressable flex-1" onClick={() => setStep('pick')}>Cancel</button>
          <button type="submit" form={formId} className="btn-gradient pressable flex-1" disabled={saving || !(value > 0) || !accountId}>
            {saving ? 'Saving…' : `Pay ${dollars(value)} from ${goal.name}`}
          </button>
        </>
      ) : undefined}>
      <div className="px-5 pb-6">
        {step === 'pick' && (
          <div className="space-y-4">
            <div>
              <label className="form-label" htmlFor="spend-search">Which purchase was it?</label>
              <input id="spend-search" type="search" className="input-dark" placeholder="Search recent purchases" value={search}
                onChange={e => { setSearch(e.target.value); setLimit(PAGE); }} autoComplete="off" />
            </div>
            {found.length === 0 ? (
              <p className="text-sm" style={{ color: 'var(--muted)' }}>{words ? 'No recent purchase matches that.' : 'No recent purchases to pay for.'}</p>
            ) : (
              <ul className="row-list">
                {found.slice(0, limit).map(t => (
                  <li key={t.id}>
                    <button type="button" className="row-link w-full flex items-center justify-between gap-3 py-2.5 text-left" style={{ minHeight: 52 }}
                      onClick={() => { setPicked(t); setStep('pay'); }}>
                      <span className="min-w-0">
                        <span className="block text-sm font-medium truncate" style={{ color: 'var(--fg)' }}>{cleanDescription(t.description)}</span>
                        <span className="block text-xs truncate" style={{ color: 'var(--muted)' }}>
                          {[dayLabel(t.transaction_date), accountName(t.account_id), isLinked(t, goal) ? goal.collection_name : null].filter(Boolean).join(' · ')}
                        </span>
                      </span>
                      <span className="text-sm font-medium tabular-nums shrink-0" style={{ color: 'var(--fg)' }}>{dollars(leftToPay(t))}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {found.length > limit && (
              <button type="button" className="text-sm font-medium" style={{ color: 'var(--accent)', minHeight: 44 }} onClick={() => setLimit(n => n + PAGE * 2)}>Show more</button>
            )}
            <div className="text-sm" style={{ color: 'var(--muted)' }}>
              <p>A purchase on a connected account appears here once your bank sends it.</p>
              {byHand.length > 0 && (
                <button type="button" className="font-medium" style={{ color: 'var(--accent)', minHeight: 44 }} onClick={() => setStep('hand')}>
                  Type in a purchase on another account
                </button>
              )}
            </div>
          </div>
        )}
        {step === 'pay' && picked && (
          <PayFromGoalForm key={picked.id} transaction={picked} goals={goals} accounts={accounts} goalId={goal.id}
            onPaid={() => { onChanged(); onClose(); }} onCancel={() => setStep('pick')} />
        )}
        {step === 'hand' && (
          <form id={formId} onSubmit={record} className="space-y-5">
            <div>
              <label className="form-label" htmlFor="hand-account">Paid with</label>
              <select id="hand-account" className="input-dark" value={accountId} onChange={e => setAccountId(e.target.value)}>
                {byHand.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
              </select>
              <p className="text-xs mt-1" style={{ color: 'var(--muted)' }}>Only accounts your bank does not send. This also lowers the account’s balance.</p>
            </div>
            <div>
              <label className="form-label" htmlFor="hand-amount">Amount</label>
              <input id="hand-amount" className="input-dark" type="number" inputMode="decimal" min="0.01" step="0.01" value={amount} onChange={e => setAmount(e.target.value)} required />
            </div>
            <div>
              <label className="form-label" htmlFor="hand-note">What was it?</label>
              <input id="hand-note" className="input-dark" type="text" maxLength={500} value={note} onChange={e => setNote(e.target.value)} placeholder={`Spent from ${goal.name}`} />
            </div>
            <div>
              <label className="form-label" htmlFor="hand-date">Date</label>
              <input id="hand-date" className="input-dark" type="date" value={date} onChange={e => setDate(e.target.value)} required />
            </div>
          </form>
        )}
      </div>
    </BottomSheet>
  );
};

export default SpendFromGoalSheet;
