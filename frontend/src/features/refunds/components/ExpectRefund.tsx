import React, { useEffect, useState } from 'react';
import AmountInput from '../../../components/AmountInput';
import { useToast } from '../../../context/ToastContext';
import { useSources } from '../../../hooks/useSources';
import type { Transaction } from '../../../types';
import { expectRefund } from '../../../utils/api';
import { shortDay } from '../../../utils/date';
import { SOURCES } from '../../../utils/sources';
import { dollars } from '../../analytics/format';
import { errorText } from '../../collections/errors';
import { useRefundActions } from '../useRefundActions';

/**
 * "Expecting a refund" on a purchase. Saying so changes no total: it puts the
 * purchase on the list in Review until the money is back.
 */
const REFUNDS = { refunds: SOURCES.refunds };

const ExpectRefund: React.FC<{ transaction: Transaction }> = ({ transaction: tx }) => {
  const toast = useToast();
  const live = useSources(REFUNDS);
  const { busy, received, stop } = useRefundActions();
  const paid = Math.abs(Number(tx.amount));
  const waiting = live.data.refunds?.find(r => r.purchase.id === tx.id);
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState('');
  const [by, setBy] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => { setOpen(false); }, [tx.id]);

  const start = () => {
    setAmount(String(waiting ? Number(waiting.amount) : paid));
    setBy(waiting?.expected_by ?? '');
    setOpen(true);
  };
  const value = parseFloat(amount);
  const valid = value > 0 && value <= paid;

  const save = async () => {
    setSaving(true);
    try {
      await expectRefund(tx.id, { amount: value.toFixed(2), expected_by: by || null });
      toast.success('It is on your list in Review');
      setOpen(false);
    } catch (error) {
      toast.error(errorText(error, 'Could not save that. Nothing changed.'));
    } finally {
      setSaving(false);
    }
  };

  if (!live.data.refunds) return null;
  if (open) {
    return (
      <section className="mt-4 space-y-3" aria-label="Expecting a refund">
        <p className="form-label mb-0">How much is coming back?</p>
        <AmountInput id="refund-amount" value={amount} onChange={setAmount} autoFocus={false} />
        {amount !== '' && value > paid && <p className="text-sm" role="alert" style={{ color: 'var(--neg)' }}>You paid {dollars(paid)}.</p>}
        <div>
          <label className="form-label" htmlFor="refund-by">Expected by (optional)</label>
          <input id="refund-by" type="date" className="input-dark" value={by} min={tx.transaction_date} onChange={e => setBy(e.target.value)} />
        </div>
        <div className="flex gap-2">
          <button type="button" className="btn-ghost flex-1" onClick={() => setOpen(false)}>Cancel</button>
          <button type="button" className="btn-gradient flex-1" disabled={!valid || saving} onClick={() => { void save(); }}>{saving ? 'Saving…' : 'Watch for it'}</button>
        </div>
      </section>
    );
  }
  if (!waiting) {
    return (
      <button type="button" className="detail-row" onClick={start}>
        <span className="text-sm font-medium" style={{ color: 'var(--accent)' }}>Expecting a refund</span>
        <span aria-hidden="true" style={{ color: 'var(--accent)' }}>→</span>
      </button>
    );
  }
  const link = 'text-sm font-medium pressable min-h-[44px]';
  return (
    <section className="mt-4 py-2" aria-label="Expecting a refund" style={{ borderTop: '1px solid var(--line)', borderBottom: '1px solid var(--line)' }}>
      <p className="text-sm font-medium tabular-nums pt-1" style={{ color: 'var(--fg)' }}>Waiting for {dollars(Number(waiting.amount))} back</p>
      <p className="text-xs" style={{ color: 'var(--muted)' }}>
        {waiting.arrived ? 'A deposit in Review looks like it' : waiting.expected_by ? `${waiting.late ? 'Late, expected' : 'Expected'} by ${shortDay(waiting.expected_by)}` : 'No date set'}
      </p>
      <div className="flex flex-wrap gap-x-5" style={{ color: 'var(--accent)' }}>
        <button type="button" className={link} disabled={busy != null} onClick={() => { void received(waiting, waiting.arrived?.id ?? null); }}>It came</button>
        <button type="button" className={link} disabled={busy != null} onClick={start}>Change</button>
        <button type="button" className={link} disabled={busy != null} onClick={() => { void stop(waiting); }}>Stop waiting</button>
      </div>
    </section>
  );
};

export default ExpectRefund;
