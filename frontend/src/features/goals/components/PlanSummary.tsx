import React from 'react';
import { dollars, plural, shortMonthLabel } from '../../analytics/format';
import type { UsualMonth } from '../../analytics/calculations/usualMonth';
import type { GoalPlan } from '../../portfolio/calculations/goalPlan';

/**
 * What the goals need a month beside what a usual month keeps, said once above
 * the list whose order decides who waits.
 *
 * A usual month leaves out big one-offs and what goals paid for: averaged in,
 * a motorcycle and a semester's tuition turned about $1,935 a month into $783.
 */

interface Props { plan: GoalPlan; usual?: Pick<UsualMonth, 'oneOffs' | 'oneOffMonthly' | 'fromGoalsMonthly'> | null; }

const SHOWN_ONE_OFFS = 3;
const Figure: React.FC<{ value: number }> = ({ value }) => (
  <span className="tabular-nums font-semibold" style={{ color: 'var(--fg)' }}>{dollars(value)}</span>
);

const PlanSummary: React.FC<Props> = ({ plan, usual = null }) => {
  const saving = plan.monthlySaving != null && plan.monthlySaving > 0 ? plan.monthlySaving : null;
  const shortfall = plan.neededMonthly - Math.max((saving ?? 0) - plan.toRetirement, plan.fromPaychecks);
  const { oneOffs = [], oneOffMonthly = 0, fromGoalsMonthly = 0 } = usual ?? {};

  return (
    <>
      <p className="text-sm mt-1 max-w-2xl" style={{ color: 'var(--muted)' }}>
        {plan.neededMonthly > 0 && <>Your goals need <Figure value={plan.neededMonthly} /> a month to finish on time. </>}
        {saving != null
          ? <>You keep about <Figure value={saving} /> in a usual month</>
          : plan.monthlySaving == null
            ? 'There is not enough saving history yet to plan with'
            // Two different facts: no history, or history showing nothing kept.
            : 'Over recent months you have spent about what you earned, so nothing is left over for goals'}
        {plan.fromPaychecks > 0 && <>, and your paycheck plan puts <Figure value={plan.fromPaychecks} /> a month toward goals</>}
        .
        {plan.toRetirement > 0 && <> <Figure value={plan.toRetirement} /> a month goes to retirement first, so goals cannot use it.</>}
        {plan.neededMonthly > 0 && shortfall > 0 && plan.hasCapacity && ' Not every goal can make its date, so the order decides which waits.'}
      </p>
      {oneOffs.length > 0 && (
        <p className="text-xs mt-1 max-w-2xl" style={{ color: 'var(--muted)' }}>
          A usual month leaves out {plural(oneOffs.length, 'big one-off')}, about{' '}
          <span className="tabular-nums">{dollars(oneOffMonthly, 0)}</span> a month:{' '}
          {oneOffs.slice(0, SHOWN_ONE_OFFS).map(o => `${o.transaction.description || 'Unnamed'} ${dollars(o.amount, 0)} (${shortMonthLabel(o.month)})`).join(', ')}
          {oneOffs.length > SHOWN_ONE_OFFS ? ` and ${oneOffs.length - SHOWN_ONE_OFFS} more` : ''}.
          Things like these are what goals are for. You can mark any transaction as a one-off or not when you edit it.
        </p>
      )}
      {fromGoalsMonthly >= 1 && (
        <p className="text-xs mt-1 max-w-2xl" style={{ color: 'var(--muted)' }}>
          It also leaves out what goals paid for, about <span className="tabular-nums">{dollars(fromGoalsMonthly, 0)}</span> a month.
        </p>
      )}
      {plan.goals.length > 1 && (
        <p className="text-xs mt-1" style={{ color: 'var(--muted)' }}>What you keep each month goes to the top goal first, then the next.</p>
      )}
    </>
  );
};

export default PlanSummary;
