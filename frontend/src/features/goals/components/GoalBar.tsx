import React from 'react';
import { dollars } from '../../analytics/format';
import type { GoalMoney } from '../../overview/calculations/goals';

/**
 * How a goal's target is made up: used, set aside, still to save. Used is
 * striped and set aside is solid, so the two can be told apart without colour,
 * and the same marks sit beside the figures below the bar.
 */

const STRIPES = 'repeating-linear-gradient(135deg, var(--accent) 0 2px, transparent 2px 5px)';

const Mark: React.FC<{ kind: 'used' | 'aside' | 'left' }> = ({ kind }) => (
  <span
    aria-hidden="true"
    className="inline-block w-2.5 h-2.5 shrink-0 mr-1.5"
    style={{
      border: `1px solid ${kind === 'left' ? 'var(--line-strong)' : 'var(--accent)'}`,
      background: kind === 'used' ? STRIPES : kind === 'aside' ? 'var(--accent)' : 'transparent',
    }}
  />
);

interface Props {
  money: GoalMoney;
  /** Money used from an emergency fund has to be put back, so it is not progress. */
  isEmergency?: boolean;
  label: string;
}

const GoalBar: React.FC<Props> = ({ money, isEmergency = false, label }) => {
  const { target, used, setAside, remaining, progress } = money;
  const showUsed = used > 0 && !isEmergency;
  // Past the target the whole bar is what there is, so it never overflows.
  const whole = Math.max(target, progress, 0.01);
  const width = (value: number) => `${Math.max(0, Math.min(100, (value / whole) * 100))}%`;

  return (
    <div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(Math.min(100, target > 0 ? (progress / target) * 100 : 0))}
        className="flex w-full h-2 overflow-hidden"
        style={{ backgroundColor: 'var(--elev-sub)', border: '1px solid var(--line-strong)', borderRadius: 2 }}
      >
        {showUsed && <span className="block h-full" style={{ width: width(used), background: STRIPES, borderRight: '1px solid var(--accent)' }} />}
        <span className="block h-full" style={{ width: width(setAside), backgroundColor: 'var(--accent)' }} />
      </div>
      <p className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-xs tabular-nums" style={{ color: 'var(--fg)' }}>
        {used > 0 && !isEmergency && <span className="flex items-center"><Mark kind="used" />{dollars(used)} used</span>}
        <span className="flex items-center"><Mark kind="aside" />{dollars(setAside)} set aside</span>
        <span className="flex items-center" style={{ color: 'var(--muted)' }}><Mark kind="left" />{dollars(remaining)} still to save</span>
      </p>
      {used > 0 && isEmergency && (
        <p className="text-xs mt-1 tabular-nums" style={{ color: 'var(--muted)' }}>{dollars(used)} used from it so far</p>
      )}
    </div>
  );
};

export default GoalBar;
