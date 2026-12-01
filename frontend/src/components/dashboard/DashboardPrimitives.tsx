import React from 'react';
import { DashboardOverviewSkeleton } from '../Skeleton';

// Re-export under the historical name so existing imports keep working.
export const DashboardSkeleton = DashboardOverviewSkeleton;

export const ACCOUNT_TYPE_META: Record<string, { iconPath: string; iconColor: string; label: string; group: string }> = {
  checking:    { iconPath: 'M4 4a2 2 0 00-2 2v1h16V6a2 2 0 00-2-2H4zM18 9H2v5a2 2 0 002 2h12a2 2 0 002-2V9zM4 13a1 1 0 011-1h1a1 1 0 110 2H5a1 1 0 01-1-1zm5-1a1 1 0 100 2h1a1 1 0 100-2H9z', iconColor: 'var(--accent)', label: 'Checking', group: 'Spending' },
  savings:     { iconPath: 'M8.433 7.418c.155-.103.346-.196.567-.267v1.698a2.305 2.305 0 01-.567-.267C8.07 8.34 8 8.114 8 8c0-.114.07-.34.433-.582zM11 12.849v-1.698c.22.071.412.164.567.267.364.243.433.468.433.582 0 .114-.07.34-.433.582a2.305 2.305 0 01-.567.267zm4-4.849a3 3 0 11-6 0 3 3 0 016 0z M10 18a8 8 0 100-16 8 8 0 000 16z', iconColor: 'var(--pos)', label: 'Savings', group: 'Savings' },
  credit_card: { iconPath: 'M2 5a2 2 0 012-2h12a2 2 0 012 2v2H2V5zm0 4h16v7a2 2 0 01-2 2H4a2 2 0 01-2-2V9zm3 3a1 1 0 000 2h.01a1 1 0 000-2H5zm2 0a1 1 0 000 2h3a1 1 0 000-2H7z', iconColor: 'var(--neg)', label: 'Credit Card', group: 'Credit' },
  cash:        { iconPath: 'M4 4a2 2 0 00-2 2v4a2 2 0 002 2V6h10a2 2 0 00-2-2H4zm2 6a2 2 0 012-2h8a2 2 0 012 2v4a2 2 0 01-2 2H8a2 2 0 01-2-2v-4zm6 4a2 2 0 100-4 2 2 0 000 4z', iconColor: 'var(--warn)', label: 'Cash', group: 'Spending' },
  investment:  { iconPath: 'M2 11a1 1 0 011-1h2a1 1 0 011 1v5a1 1 0 01-1 1H3a1 1 0 01-1-1v-5zM8 7a1 1 0 011-1h2a1 1 0 011 1v9a1 1 0 01-1 1H9a1 1 0 01-1-1V7zM14 4a1 1 0 011-1h2a1 1 0 011 1v12a1 1 0 01-1 1h-2a1 1 0 01-1-1V4z', iconColor: 'var(--cat-4)', label: 'Brokerage', group: 'Other' },
  // A Roth IRA, 401(k) and the like: tracked by what was put in. The card shows
  // the account's kind in place of this label.
  capital:     { iconPath: 'M3 15a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1zM4 11.6l3.3-3.3a1 1 0 011.4 0l2 2 3.6-3.6H13a1 1 0 110-2h3.5a.5.5 0 01.5.5V8.7a1 1 0 11-2 0v-.3l-4.3 4.3a1 1 0 01-1.4 0l-2-2-2.6 2.6A1 1 0 014 11.6z', iconColor: 'var(--pos)', label: 'Investment', group: 'Investments' },
};

export const AccountTypeIcon: React.FC<{ type: string; className?: string; iconClassName?: string }> = ({
  type,
  className = 'w-8 h-8 md:w-9 md:h-9',
  iconClassName = 'w-4 h-4',
}) => {
  const meta = ACCOUNT_TYPE_META[type] ?? ACCOUNT_TYPE_META.checking;
  return (
    // A plain icon in muted ink: no tinted tile, no per-type colour.
    <div className={`${className} flex items-center justify-center shrink-0`} aria-hidden="true">
      <svg viewBox="0 0 20 20" fill="var(--muted)" className={iconClassName}>
        <path d={meta.iconPath} />
      </svg>
    </div>
  );
};
