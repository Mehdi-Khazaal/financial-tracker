import React from 'react';
import { Link } from 'react-router-dom';
import type { InvestmentSummary } from '../../../types';
import ProgressBar from '../../../components/ProgressBar';
import { dollars } from '../../analytics/format';
import {
  ESTIMATE_NOTE, PUT_IN_NOTE, depositsToAddLabel, idleCashLabel, linkToInvestment, meterAmounts,
  meterDetail, meterPercent, negativeCashNote, num, positionsLine,
} from '../calculations';

/**
 * A Roth IRA (or other capital account): the money put in, what it is
 * invested in and how much of the year's limit is used. No market value
 * anywhere: Fidelity shows that, and the growth is money the owner won't touch.
 *
 * Two places, chosen by the owner after living with a louder version:
 *
 *   • `column` — the Dashboard's right column, under Accounts. Reference, not
 *     headline: it used to sit right under net worth and outranked this
 *     month's spending, which felt wrong for money put away for decades.
 *   • `band` — the top of Portfolio → Investments, beside GLD and the gold,
 *     so everything invested lives in one place.
 *
 * Loaded on its own (see `OverviewTab`) so the Dashboard's first download
 * does not grow for everyone without one.
 */

interface Props {
  accounts: InvestmentSummary[];
  layout?: 'column' | 'band';
}

const InvestmentAccountBlock: React.FC<{ summary: InvestmentSummary }> = ({ summary }) => {
  const toAdd = depositsToAddLabel(summary);
  const idle = idleCashLabel(summary);
  const negative = negativeCashNote(summary);
  const estimated = summary.limit_years.some(m => m.limit_estimated);

  return (
    <section aria-labelledby={`investment-${summary.account_id}-heading`} className="min-w-0">
      <div className="flex items-baseline justify-between gap-3 mb-2">
        <h2 className="section-title truncate" id={`investment-${summary.account_id}-heading`}>
          {summary.name}
          <span className="ml-2 text-[13px] font-normal" style={{ color: 'var(--muted)' }}>{summary.kind_label}</span>
        </h2>
        <Link to={linkToInvestment(summary.account_id)} className="section-link shrink-0" aria-label={`Open ${summary.name}`}>
          Open →
        </Link>
      </div>

      <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3">
        <div className="min-w-0">
          <p className="font-mono tabular-nums text-2xl font-semibold leading-tight" style={{ color: 'var(--fg)' }}>
            {dollars(num(summary.put_in))}
          </p>
          <p className="text-xs mt-0.5" style={{ color: 'var(--dim)' }}>{PUT_IN_NOTE}</p>
        </div>
        <p className="font-mono tabular-nums text-xs min-w-0" style={{ color: 'var(--muted)' }}>
          {positionsLine(summary)}
        </p>
      </div>

      {summary.limit_years.map(meter => (
        <div key={meter.year} className="mt-4">
          <div className="flex items-baseline justify-between gap-2 mb-1.5 text-xs">
            <span className="font-medium" style={{ color: 'var(--fg)' }}>{meter.year} limit</span>
            <span className="font-mono tabular-nums" style={{ color: 'var(--muted)' }}>{meterAmounts(meter)}</span>
          </div>
          <ProgressBar
            value={meterPercent(meter)}
            semantics="progress"
            colorAuto={num(meter.over) <= 0}
            color={num(meter.over) > 0 ? 'var(--neg)' : undefined}
            height={5}
            label={`${summary.name} ${meter.year} contributions: ${meterAmounts(meter)}`}
          />
          <p className="text-[11px] mt-1.5 tabular-nums" style={{ color: num(meter.over) > 0 ? 'var(--neg)' : 'var(--dim)' }}>
            {meterDetail(meter)}
          </p>
        </div>
      ))}
      {estimated && <p className="text-[10px] mt-1" style={{ color: 'var(--dim)' }}>{ESTIMATE_NOTE}</p>}

      {(toAdd || idle || negative) && (
        <ul className="mt-3 space-y-1">
          {toAdd && (
            <li>
              <Link to={linkToInvestment(summary.account_id)} className="text-xs font-medium" style={{ color: 'var(--accent)' }}>
                {toAdd} →
              </Link>
            </li>
          )}
          {idle && <li className="text-xs tabular-nums" style={{ color: 'var(--warn)' }}>{idle}</li>}
          {negative && <li className="text-xs" style={{ color: 'var(--muted)' }}>{negative}</li>}
        </ul>
      )}
    </section>
  );
};

const RETIREMENT_KINDS = new Set(['roth_ira', 'traditional_ira', '401k']);

const InvestmentCard: React.FC<Props> = ({ accounts, layout = 'column' }) => {
  if (accounts.length === 0) return null;
  const blocks = accounts.map(summary => (
    <InvestmentAccountBlock key={summary.account_id} summary={summary} />
  ));

  if (layout === 'band') {
    const label = accounts.every(a => RETIREMENT_KINDS.has(a.kind ?? '')) ? 'Retirement' : 'Investment accounts';
    return (
      <section aria-label={label} className="pb-6 mb-6" style={{ borderBottom: '1px solid var(--line)' }}>
        <p className="label mb-3">{label}</p>
        <div className="grid gap-x-12 gap-y-8 md:grid-cols-2">{blocks}</div>
        <p className="text-[11px] mt-4" style={{ color: 'var(--dim)' }}>
          Counted at what you put in, so it is not part of the portfolio value below.
        </p>
      </section>
    );
  }
  return <div className="space-y-9">{blocks}</div>;
};

export default InvestmentCard;
