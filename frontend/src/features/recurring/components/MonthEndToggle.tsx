import React from 'react';
import type { RecurringPeriod } from '../../../types';
import { shortDate } from '../calculations';
import { isMonthBased, isShortMonthEnd, stepDate } from '../schedule';

/**
 * February 28 can mean the 28th or the last day of the month, and only the
 * person entering the bill knows which. Shown for such a date and no other.
 */
const MonthEndToggle: React.FC<{
  date: string;
  period: RecurringPeriod;
  checked: boolean;
  /** The day the bill already has, while the box is untouched. */
  anchorDay?: number | null;
  onChange: (checked: boolean) => void;
}> = ({ date, period, checked, anchorDay, onChange }) => {
  if (!isMonthBased(period) || !isShortMonthEnd(date)) return null;
  return (
    <label className="flex items-center gap-3 mt-2 text-sm cursor-pointer" style={{ minHeight: 44, color: 'var(--fg)' }}>
      <input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} className="w-5 h-5 shrink-0" style={{ accentColor: 'var(--accent)' }} />
      <span>
        Always the last day of the month
        <span className="block text-xs" style={{ color: 'var(--muted)' }}>
          Next after this: {shortDate(stepDate(date, period, checked ? 31 : anchorDay))}
        </span>
      </span>
    </label>
  );
};

export default MonthEndToggle;
