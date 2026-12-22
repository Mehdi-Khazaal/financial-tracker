import React, { useEffect, useState } from 'react';
import BottomSheet from '../../../components/BottomSheet';
import type { PayrollKind } from '../../../types';
import { localDateStr } from '../../../utils/date';
import { shouldAutoFocus } from '../../../utils/device';
import { PAYROLL_LABELS } from '../calculations';

/**
 * Record a 401(k) contribution that came out of a paycheck before it reached
 * the bank, or the employer's match. No account is chosen because the money
 * never was in one.
 */

interface Props {
  isOpen: boolean;
  onClose: () => void;
  onSave: (contribution: { amount: number; date: string; kind: PayrollKind }) => Promise<void>;
}

const PayrollSheet: React.FC<Props> = ({ isOpen, onClose, onSave }) => {
  const [kind, setKind] = useState<PayrollKind>('own');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(localDateStr());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setKind('own');
    setAmount('');
    setDate(localDateStr());
    setError(null);
  }, [isOpen]);

  const value = Math.round(Number(amount) * 100) / 100;
  const valid = Number.isFinite(value) && value > 0 && Boolean(date);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!valid || saving) return;
    setSaving(true);
    setError(null);
    try {
      await onSave({ amount: value, date, kind });
      onClose();
    } catch (err: unknown) {
      const detail = (err as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail;
      setError(typeof detail === 'string' ? detail : 'Could not save this contribution.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <BottomSheet isOpen={isOpen} onClose={onClose} title="Add a contribution">
      <form onSubmit={submit} className="px-5 pb-6 space-y-4">
        <div className="inline-flex rounded-md overflow-hidden" style={{ border: '1px solid var(--line-strong)' }} role="group" aria-label="Whose money">
          {(Object.keys(PAYROLL_LABELS) as PayrollKind[]).map(option => (
            <button
              key={option}
              type="button"
              onClick={() => setKind(option)}
              aria-pressed={kind === option}
              className="px-4 min-h-[44px] text-sm"
              style={kind === option
                ? { backgroundColor: 'var(--fg)', color: 'var(--bg)', fontWeight: 600 }
                : { backgroundColor: 'var(--elev-1)', color: 'var(--fg)' }}
            >
              {PAYROLL_LABELS[option]}
            </button>
          ))}
        </div>
        <div>
          <label className="form-label" htmlFor="payroll-amount">Amount</label>
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 font-mono" style={{ color: 'var(--muted)' }}>$</span>
            <input
              id="payroll-amount" type="text" inputMode="decimal" value={amount} placeholder="0.00"
              onChange={event => { setAmount(event.target.value.replace(/[^0-9.]/g, '')); setError(null); }}
              className="input-dark pl-7 font-mono" autoFocus={shouldAutoFocus()}
            />
          </div>
          <p className="text-xs mt-1.5" style={{ color: 'var(--dim)' }}>
            From your pay stub. It never reaches your bank, so it is not income or spending.
          </p>
        </div>
        <div>
          <label className="form-label" htmlFor="payroll-date">Date</label>
          <input id="payroll-date" type="date" value={date} max={localDateStr()} onChange={event => { setDate(event.target.value); setError(null); }} className="input-dark" />
        </div>
        {error && <p role="alert" className="text-xs" style={{ color: 'var(--neg)' }}>{error}</p>}
        <div className="flex gap-2 pt-1">
          <button type="submit" disabled={!valid || saving} className="btn-gradient flex-1 min-h-[44px] py-2.5 text-sm disabled:opacity-40">
            {saving ? 'Saving…' : 'Save contribution'}
          </button>
          <button type="button" onClick={onClose} className="btn-ghost min-h-[44px] px-4 py-2.5 text-sm">Cancel</button>
        </div>
      </form>
    </BottomSheet>
  );
};

export default PayrollSheet;
