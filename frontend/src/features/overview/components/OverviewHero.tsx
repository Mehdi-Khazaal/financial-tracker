import React from 'react';
import CountUp from '../../../components/CountUp';
import Sparkline from '../../../components/Sparkline';
import { InfoHint } from '../../analytics/components/AnalyticsPrimitives';
import { dollars, signedPercent } from '../../analytics/format';

/** A balance can be negative; `dollars` drops the sign. */
const signedDollars = (value: number) => (value < 0 ? '−' : '') + dollars(Math.abs(value));
import type { MonthActivity, SpendingComparison } from '../types';
import type { NetWorthParts, NetWorthTrend } from '../useOverviewModel';

/**
 * The net-worth hero.
 *
 * The loudest thing on the page, and now the only thing in this card: what you
 * are worth, how that has moved, and what you can actually spend today.
 *
 * Net worth counts holdings: account balances plus everything you hold at its
 * current value. It used to be balances only, with a second "including
 * holdings" figure beside it, so buying gold read as a loss and the page
 * carried two net worths. The split now sits under the one number instead.
 */

export const NET_WORTH_DEFINITION =
  'Your account balances (checking, savings, cash, with credit-card balances subtracting) plus everything you hold at its current value: a market price for stocks, funds and coins, and what you recorded for the rest. Retirement accounts such as a Roth IRA count at what you put in, not their market value. Buying an asset with cash, or moving money into a retirement account, leaves it unchanged. The same figure as Analytics, Portfolio, Accounts, the charts and Fin.';

export const AVAILABLE_DEFINITION =
  'Money in checking and cash accounts that is not set aside for a goal, so you can spend it without breaking a promise to one. Savings balances, investments and credit are excluded.';

export type FigureState = 'ready' | 'pending' | 'missing';

interface Props {
  netWorth: NetWorthTrend;
  availableToSpend: number;
  /**
   * What each figure still waits for. `pending`: on its way. `missing`: it
   * could not be loaded, so the figure is a dash rather than a wrong number.
   */
  worth?: FigureState;
  available?: FigureState;
  /** False until the transactions the lower lines are about have arrived. */
  showActivity?: boolean;
  /** The parts of net worth, or null when it is all ordinary accounts. */
  parts: NetWorthParts | null;
  activity: MonthActivity;
  comparison: SpendingComparison;
}

const toneColor: Record<SpendingComparison['tone'], string> = {
  positive: 'var(--pos)',
  negative: 'var(--neg)',
  neutral: 'var(--muted)',
};

/** Stands where a figure will be, or says that it is not known. */
const Waiting: React.FC<{ state: FigureState; what: string }> = ({ state, what }) => (
  <>
    <span aria-hidden="true">{state === 'missing' ? '—' : <span className="skeleton rounded-md inline-block align-middle" style={{ width: '4.5em', height: '0.8em' }} />}</span>
    <span className="sr-only">{what} {state === 'missing' ? 'could not be worked out' : 'is loading'}</span>
  </>
);

const OverviewHero: React.FC<Props> = ({
  netWorth, availableToSpend, parts, activity, comparison, worth = 'ready', available = 'ready', showActivity = true,
}) => {
  const sparkValues = netWorth.points.map(p => p.value);

  // Spoken equivalent of the sparkline, so the trend is not sighted-only.
  const chartSummary = netWorth.hasTrend
    ? `Net worth over ${netWorth.timeframeLabel.toLowerCase()}: ${dollars(netWorth.start)} in ${netWorth.points[0].label}, ${dollars(netWorth.current)} now, a change of ${netWorth.change < 0 ? 'minus ' : ''}${dollars(Math.abs(netWorth.change))}.`
    : '';

  return (
    <section
      className="pb-7"
      aria-labelledby="overview-net-worth-label"
      style={{ borderBottom: '1px solid var(--line)' }}
    >
      {/* One question: what am I worth, and what can I spend. No box around
          it; the size of the number carries the hierarchy. */}
      <div className="flex flex-wrap items-end gap-x-10 gap-y-6">
        <div className="min-w-0 mr-auto">
          <div className="flex items-center gap-1.5 mb-2">
            <h2 className="text-[13px] font-medium" id="overview-net-worth-label" style={{ color: 'var(--muted)' }}>Net Worth</h2>
            <InfoHint label="How net worth is calculated" text={NET_WORTH_DEFINITION} />
          </div>

          <p className="value-display" style={{ fontSize: 'clamp(2.5rem, 5vw, 3.5rem)', letterSpacing: '-0.025em' }}>
            {worth === 'ready'
              ? <>$<CountUp value={netWorth.current} duration={900} still /></>
              : <Waiting state={worth} what="Net worth" />}
          </p>

          {/* Timeframe, dollar change and percentage change — all three named. */}
          {worth === 'ready' && <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-3 text-sm" style={{ color: 'var(--muted)' }}>
            <span>{netWorth.timeframeLabel}</span>
            {netWorth.hasTrend && netWorth.change !== 0 && (
              <>
                <span
                  className="font-mono tabular-nums font-semibold"
                  style={{ color: netWorth.change >= 0 ? 'var(--pos)' : 'var(--neg)' }}
                >
                  {netWorth.change >= 0 ? '+' : '−'}{dollars(Math.abs(netWorth.change))}
                  {netWorth.pctChange != null && ` · ${signedPercent(netWorth.pctChange)}`}
                </span>
                <span className="font-mono tabular-nums" style={{ color: 'var(--dim)' }}>
                  from {dollars(netWorth.start)}
                </span>
              </>
            )}
            {!netWorth.hasTrend && (
              <span style={{ color: 'var(--dim)' }}>
                A trend appears once there are two months of history.
              </span>
            )}
          </div>}

          {/* What the number is made of. Suppressed when nothing is held,
              because then it is all accounts. */}
          {worth === 'ready' && parts != null && (
            <p className="font-mono tabular-nums text-xs mt-1" style={{ color: 'var(--dim)' }}>
              {[
                `${signedDollars(parts.accounts)} in accounts`,
                parts.holdings !== 0 ? `${dollars(parts.holdings)} in holdings` : null,
                parts.retirement !== 0 ? `${dollars(parts.retirement)} ${parts.retirementLabel}` : null,
              ].filter(Boolean).join(' · ')}
            </p>
          )}
        </div>

        {worth === 'ready' && sparkValues.length > 1 && (
          <figure className="blurrable m-0 w-full sm:w-[340px]" style={{ height: 72 }} role="img" aria-label={chartSummary}>
            <Sparkline data={sparkValues} height={72} color="var(--accent)" />
          </figure>
        )}
      </div>

      <div className="flex flex-wrap gap-x-10 gap-y-4 mt-6">
        <div>
          <div className="flex items-center gap-1.5 mb-1">
            <p className="text-[13px]" style={{ color: 'var(--muted)' }}>Available to spend</p>
            <InfoHint label="What available to spend means" text={AVAILABLE_DEFINITION} />
          </div>
          <p className="font-mono tabular-nums text-base font-semibold" style={{ color: 'var(--fg)' }}>
            {available === 'ready' ? dollars(availableToSpend) : <Waiting state={available} what="Available to spend" />}
          </p>
        </div>

        {showActivity && comparison.kind !== 'none' && (
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 mb-1">
              <p className="text-[13px]" style={{ color: 'var(--muted)' }}>{comparison.label}</p>
              <InfoHint label="What this comparison measures" text={comparison.hint} />
            </div>
            {/* Sans with tabular figures: it is a sentence, not a number.
                The `tabular-nums` class is also what privacy mode blurs. */}
            <p className="text-base font-medium tabular-nums" style={{ color: toneColor[comparison.tone] }}>
              {comparison.text}
            </p>
            {comparison.note && <p className="text-xs mt-0.5 tabular-nums" style={{ color: 'var(--muted)' }}>{comparison.note}</p>}
          </div>
        )}
      </div>

      {/* Why the numbers above look the way they do. Only when they need saying. */}
      {showActivity && activity.headline && (
        <div className="mt-5 flex flex-wrap items-baseline gap-x-2 gap-y-1" role="status">
          <p className="text-sm font-medium" style={{ color: 'var(--fg)' }}>{activity.headline}</p>
          {activity.detail && (
            <p className="text-xs" style={{ color: 'var(--muted)' }}>{activity.detail}</p>
          )}
          {activity.lastPostedLabel && activity.lastPostedIsEarlier && (
            <p className="text-xs font-mono" style={{ color: 'var(--dim)' }}>
              Last posted transaction: {activity.lastPostedLabel}
            </p>
          )}
        </div>
      )}
    </section>
  );
};

export default OverviewHero;
