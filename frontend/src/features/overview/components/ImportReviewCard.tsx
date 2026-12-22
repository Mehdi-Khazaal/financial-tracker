import React from 'react';
import { Link } from 'react-router-dom';
import { plural, verbFor } from '../../analytics/format';
import type { ImportReview } from '../calculations/review';
import { linkToReview } from '../../../lib/deepLinks';

/** "3 in August · 4 from earlier months". Empty when one part says it all. */
function breakdown(review: ImportReview, monthName: string): string {
  const parts = [
    review.unreviewed > 0 ? `${review.unreviewed} in ${monthName}` : null,
    review.olderUnreviewed > 0 ? `${review.olderUnreviewed} from earlier months` : null,
  ].filter(Boolean);
  return parts.join(' · ');
}

/**
 * Compact when there is nothing to do, expanded when there is.
 *
 * The old card was full height whatever it had to say, and padded itself out
 * with "Savings 0%" and "Top none". A savings rate has no bearing on whether
 * imports are filed, and "none" is a placeholder pretending to be data. Both
 * are gone: an empty fact is now simply absent rather than printed as a word.
 *
 * The route into the Review tab survives in both states — finishing the queue
 * should not hide the way back to it.
 */

interface Props {
  review: ImportReview;
  monthName: string;
}

const ImportReviewCard: React.FC<Props> = ({ review, monthName }) => {
  if (review.unfiled === 0) {
    return (
      <section className="py-3" aria-labelledby="overview-review-heading" style={{ borderTop: '1px solid var(--line)', borderBottom: '1px solid var(--line)' }}>
        <div className="flex items-center gap-3">
          <svg
            viewBox="0 0 20 20" fill="none" stroke="var(--pos)" strokeWidth={1.7}
            strokeLinecap="round" strokeLinejoin="round"
            className="w-[18px] h-[18px] shrink-0" aria-hidden="true"
          >
            <path d="M6.5 10.5l2.5 2.5 4.5-5M10 17.5a7.5 7.5 0 110-15 7.5 7.5 0 010 15z" />
          </svg>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold" id="overview-review-heading" style={{ color: 'var(--fg)' }}>
              {review.total === 0 ? 'Nothing to review' : 'All transactions categorized'}
            </p>
          </div>
          <Link
            to={linkToReview()}
            className="section-link shrink-0 flex items-center px-1"
            style={{ minHeight: 36 }}
          >
            Review →
          </Link>
        </div>
      </section>
    );
  }

  return (
    <Link
      to={linkToReview()}
      className="row-link block py-4"
      style={{ borderTop: '1px solid var(--line)', borderBottom: '1px solid var(--line)' }}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[13px] mb-0.5" style={{ color: 'var(--muted)' }}>Transaction review</p>
          <p className="text-sm font-semibold" style={{ color: 'var(--fg)' }}>
            {plural(review.unfiled, 'transaction')} {verbFor(review.unfiled, 'need')} a category
          </p>
          <p className="text-xs mt-1" style={{ color: 'var(--muted)' }}>{breakdown(review, monthName)}</p>
        </div>
        <span className="section-link shrink-0" aria-hidden="true">Review →</span>
      </div>
    </Link>
  );
};

export default ImportReviewCard;
