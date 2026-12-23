import React, { useState } from 'react';
import BottomSheet from '../../../components/BottomSheet';
import { useSources } from '../../../hooks/useSources';
import type { ExpectedRefund } from '../../../types';
import { cleanDescription } from '../../../utils/api';
import { shortDay } from '../../../utils/date';
import { SOURCES } from '../../../utils/sources';
import { dollars } from '../../analytics/format';
import { useRefundActions } from '../useRefundActions';

/**
 * "Refunds you are waiting for", in Review beside the moves to check, and laid
 * out like them: one row that opens a sheet on a phone, a list on desktop.
 * Fintrack points at the deposit that looks like each one; the user confirms.
 */
const REFUNDS = { refunds: SOURCES.refunds };

const detail = (r: ExpectedRefund): string => {
  if (r.arrived) return `${dollars(Number(r.arrived.amount))} from ${cleanDescription(r.arrived.description)} on ${shortDay(r.arrived.transaction_date)} looks like it`;
  if (!r.expected_by) return `Bought ${shortDay(r.purchase.transaction_date)}`;
  return `${r.late ? 'Late, expected' : 'Expected'} by ${shortDay(r.expected_by)}`;
};

const ExpectedRefunds: React.FC = () => {
  const live = useSources(REFUNDS);
  const { busy, received, stop } = useRefundActions();
  const [sheetOpen, setSheetOpen] = useState(false);
  const refunds = live.data.refunds ?? [];
  if (refunds.length === 0) return null;

  const total = dollars(refunds.reduce((sum, r) => sum + Number(r.amount), 0));
  const arrived = refunds.filter(r => r.arrived).length;
  const button = 'btn-ghost px-3 text-xs font-semibold shrink-0 min-h-[44px] md:min-h-[34px]';
  const list = (
    <ul className="row-list">
      {refunds.map(r => {
        const name = cleanDescription(r.purchase.description);
        return (
          <li key={r.id} className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2 py-2.5">
            <div className="min-w-0 flex-1 basis-48">
              <p className="text-sm font-medium flex gap-2" style={{ color: 'var(--fg)' }}>
                <span className="truncate">{name}</span>
                <span className="font-mono tabular-nums shrink-0">{dollars(Number(r.amount))}</span>
              </p>
              <p className="text-xs" style={{ color: r.late || r.arrived ? 'var(--fg)' : 'var(--dim)' }}>{detail(r)}</p>
            </div>
            <div className="flex gap-2">
              <button type="button" className={button} disabled={busy != null} aria-label={`Stop waiting for ${name}`} onClick={() => { void stop(r); }}>Stop waiting</button>
              <button type="button" className={button} disabled={busy != null}
                aria-label={r.arrived ? `Yes, that is the refund for ${name}` : `The refund for ${name} came`}
                onClick={() => { void received(r, r.arrived?.id ?? null); }}>
                {r.arrived ? 'That is it' : 'It came'}
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );

  return (
    <>
      <button type="button" className="md:hidden mx-3 mb-2 px-3 shrink-0 flex items-center justify-between gap-3 text-left"
        style={{ minHeight: 48, borderTop: '1px solid var(--line)', borderBottom: '1px solid var(--line)' }}
        onClick={() => setSheetOpen(true)} aria-haspopup="dialog">
        <span className="text-sm tabular-nums" style={{ color: 'var(--fg)' }}>
          {arrived > 0 ? `${arrived === 1 ? 'A refund' : `${arrived} refunds`} may have arrived` : `Waiting for ${total} back`}
        </span>
        <span className="section-link" aria-hidden="true">Review →</span>
      </button>
      <BottomSheet isOpen={sheetOpen} onClose={() => setSheetOpen(false)} title="Refunds you are waiting for">
        <div className="px-5 pb-6">{list}</div>
      </BottomSheet>
      <section className="hidden md:block mx-4 mb-3 shrink-0" aria-labelledby="refunds-heading">
        <h2 className="section-title mb-1" id="refunds-heading">
          Refunds you are waiting for
          <span className="font-mono tabular-nums ml-2 text-[13px]" style={{ color: 'var(--muted)' }}>{total}</span>
        </h2>
        <div className="app-scrollbar overflow-y-auto" style={{ maxHeight: '30vh' }}>{list}</div>
      </section>
    </>
  );
};

export default ExpectedRefunds;
