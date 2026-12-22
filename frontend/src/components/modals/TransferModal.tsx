import React, { useState, useEffect } from 'react';
import BottomSheet from '../BottomSheet';
import AmountInput from '../AmountInput';
import { createTransfer } from '../../utils/api';
import { SOURCES } from '../../utils/sources';
import { useSources } from '../../hooks/useSources';
import FormNeeds from './FormNeeds';
import { yearsForDeposit } from '../../features/investments/calculations';
import { Account } from '../../types';
import { localDateStr } from '../../utils/date';
import { useToast } from '../../context/ToastContext';
import { accountOptionLabel } from './accountOptions';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  preselectedFromId?: number;   // e.g. for the record-a-card-payment flow
  preselectedToId?: number;
}

const NEEDS = { accounts: SOURCES.accounts };
const NONE: Account[] = [];

const TransferModal: React.FC<Props> = ({ isOpen, onClose, onSuccess, preselectedFromId, preselectedToId }) => {
  const toast = useToast();
  const live = useSources(NEEDS, isOpen);
  const accounts = live.data.accounts ?? NONE;
  const [fromId, setFromId] = useState('');
  const [toId, setToId] = useState('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [year, setYear] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (isOpen) {
      if (preselectedFromId) setFromId(String(preselectedFromId));
      if (preselectedToId)   setToId(String(preselectedToId));
      // Only fill what is empty or gone: the list may refresh while the form is open.
      const keep = (current: string, fallback?: Account) =>
        (accounts.some(a => String(a.id) === current) || !fallback ? current : String(fallback.id));
      if (!preselectedFromId) setFromId(current => keep(current, accounts[0]));
      if (!preselectedToId) setToId(current => keep(current, accounts[1]));
    }
  }, [isOpen, accounts, preselectedFromId, preselectedToId]);

  const fromAccount = accounts.find(a => a.id === parseInt(fromId));
  const toAccount   = accounts.find(a => a.id === parseInt(toId));
  // Into a Roth IRA or other investment account the deposit counts toward a
  // tax year; until April 15 that can be last year.
  const intoInvestment = toAccount?.type === 'capital';
  const depositYears = intoInvestment ? yearsForDeposit(localDateStr()) : [];
  const chosenYear = year != null && depositYears.includes(year) ? year : depositYears[0];

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!amount || parseFloat(amount) <= 0) return;
    if (fromId === toId) { toast.error('Cannot transfer to the same account'); return; }
    setLoading(true);
    try {
      await createTransfer({
        from_account_id: parseInt(fromId),
        to_account_id:   parseInt(toId),
        amount: parseFloat(amount),
        note: note || null,
        transfer_date: localDateStr(),
        ...(intoInvestment && chosenYear != null ? { contribution_year: chosenYear } : {}),
      });
      onSuccess(); onClose();
      setAmount(''); setNote('');
    } catch (err: any) {
      toast.error(err.response?.data?.detail || 'Transfer failed');
    } finally { setLoading(false); }
  };

  const isPayCard = toAccount?.type === 'credit_card';

  return (
    <BottomSheet isOpen={isOpen} onClose={onClose} title={isPayCard ? 'Pay Credit Card' : 'Transfer Money'}>
      {!live.data.accounts ? <div className="px-5 pb-6"><FormNeeds live={live} /></div> : <form onSubmit={handleSubmit} className="px-5 pb-6 space-y-4">
        <AmountInput value={amount} onChange={setAmount} />

        {/* From */}
        <div>
          <p className="label mb-2">From Account</p>
          <select value={fromId} onChange={e => setFromId(e.target.value)} className="input-dark">
            {accounts.filter(a => String(a.id) !== toId).map(a => (
              <option key={a.id} value={a.id}>
                {accountOptionLabel(a)}
              </option>
            ))}
          </select>
        </div>

        {/* To */}
        <div>
          <p className="label mb-2">To Account</p>
          <select value={toId} onChange={e => setToId(e.target.value)} className="input-dark">
            {accounts.filter(a => String(a.id) !== fromId).map(a => (
              <option key={a.id} value={a.id}>
                {accountOptionLabel(a)}
              </option>
            ))}
          </select>
        </div>

        {intoInvestment && (
          <div>
            {depositYears.length > 1 && (
              <>
                <label className="label mb-2 block" htmlFor="transfer-year">Counts for</label>
                <select id="transfer-year" value={chosenYear} onChange={e => setYear(Number(e.target.value))} className="input-dark mb-2">
                  {depositYears.map(y => <option key={y} value={y}>{y} tax year</option>)}
                </select>
              </>
            )}
            <p className="text-xs text-muted">
              If your bank will show this move, skip this and add the bank's row from the account's page instead, so it is counted once and stays out of your spending.
            </p>
          </div>
        )}

        {/* Flow summary */}
        {fromAccount && toAccount && amount && parseFloat(amount) > 0 && (
          <div className="rounded-xl p-3 text-sm text-center" style={{ backgroundColor: 'var(--bg)', border: '1px solid var(--line)' }}>
            <span className="text-muted">{fromAccount.name}</span>
            <span className="mx-2 font-bold" style={{ color: 'var(--accent)' }}>→</span>
            <span className="text-muted">{toAccount.name}</span>
            <p className="text-text font-mono font-bold mt-1">${parseFloat(amount).toFixed(2)}</p>
          </div>
        )}

        <div>
          <p className="label mb-2">Note <span className="text-dim">(optional)</span></p>
          <input type="text" value={note} onChange={e => setNote(e.target.value)}
            className="input-dark" placeholder={isPayCard ? 'Card payment' : 'Transfer note'} />
        </div>

        <button type="submit" disabled={loading || !amount || fromId === toId}
          className="btn-gradient w-full py-3.5 disabled:opacity-40">
          {/* "Record payment", not "Pay Card". This writes a transfer between
              two Fintrack accounts and contacts no bank, so the button the user
              actually presses must not claim otherwise — the trigger on the
              account card was relabelled for the same reason. */}
          {loading ? 'Processing…' : isPayCard ? 'Record payment' : 'Transfer'}
        </button>
      </form>}
    </BottomSheet>
  );
};

export default TransferModal;
