import React from 'react';
import { Link } from 'react-router-dom';
import type { RecurringOutlook } from '../types';
import { dollars, plural } from '../format';
import { linkToRecurring } from '../../../lib/deepLinks';
import { SectionHeader } from './AnalyticsPrimitives';

/**
 * What repeats, in a few lines. The Recurring page has the bills, their dates
 * and their groups; this keeps only what that page does not add up: the next
 * thirty days, the yearly cost, and two services that look like one.
 */
const RecurringSummaryCard: React.FC<{ outlook: RecurringOutlook }> = ({ outlook }) => {
  const { subscriptions: subs, upcoming, next30DaysCount, next30DaysTotal } = outlook;
  const overdue = upcoming.filter(bill => bill.daysUntil < 0);
  const next = upcoming.find(bill => bill.daysUntil >= 0);

  return (
    <section className="report-section" aria-labelledby="analytics-recurring-heading">
      <SectionHeader
        id="analytics-recurring-heading"
        eyebrow="Bills"
        title="Recurring charges"
        hint="Weekly, quarterly and yearly charges are converted to a monthly equivalent. Charges whose amount varies count at their latest amount, so the totals are estimates."
        right={<Link to={linkToRecurring()} className="section-link inline-flex items-center min-h-[44px]">Open Recurring →</Link>}
      />
      <div className="space-y-1.5 text-[15px] leading-relaxed" style={{ color: 'var(--muted)' }}>
        {subs.count === 0 ? (
          <p>Nothing recurring is tracked yet. Add your bills to see what they cost and to split spending into bills and day-to-day.</p>
        ) : (
          <>
            <p style={{ color: 'var(--fg)' }}>
              <span className="font-semibold tabular-nums">{dollars(subs.monthlyTotal)}</span> a month across {plural(subs.count, 'charge')},{' '}
              <span className="tabular-nums">{dollars(subs.annualized, 0)}</span> a year.
            </p>
            <p className="tabular-nums">
              {next30DaysCount > 0
                ? `${dollars(next30DaysTotal)} due in the next 30 days (${plural(next30DaysCount, 'charge')})${next ? `, starting with ${next.name}` : ''}.`
                : 'Nothing is due in the next 30 days.'}
              {overdue.length > 0 && ` ${plural(overdue.length, 'overdue charge')}, ${dollars(overdue.reduce((s, b) => s + b.amount, 0))}.`}
            </p>
          </>
        )}
        {subs.increased.map(item => (
          <p key={item.name} className="tabular-nums">{item.name} went up from {dollars(item.from)} to {dollars(item.to)}.</p>
        ))}
        {subs.possibleDuplicates.map(({ names }) => (
          <p key={names.join('|')}>{names.join(' and ')} could be the same service. Worth checking before either renews.</p>
        ))}
        {subs.detected.length > 0 && (
          <p>{plural(subs.detected.length, 'possible recurring charge')} found and not tracked, so not counted here.</p>
        )}
      </div>
    </section>
  );
};

export default RecurringSummaryCard;
