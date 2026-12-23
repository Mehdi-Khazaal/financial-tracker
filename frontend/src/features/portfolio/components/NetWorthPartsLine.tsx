import React from 'react';
import { autoDollars, dollars } from '../../analytics/format';
import type { NetWorthParts } from '../calculations/wealth';

/**
 * What net worth is made of, in one line under the figure. Dashboard, Accounts
 * and Portfolio all print this one: they used to split the same total
 * differently, so the same money read as two different amounts "in accounts".
 */
const NetWorthPartsLine: React.FC<{ parts: NetWorthParts | null | undefined }> = ({ parts }) => (parts == null ? null : (
  <p className="font-mono tabular-nums text-xs mt-1" style={{ color: 'var(--dim)' }}>
    {[
      `${autoDollars(parts.accounts)} in accounts`,
      parts.holdings !== 0 ? `${dollars(parts.holdings)} in holdings` : null,
      parts.retirement !== 0 ? `${dollars(parts.retirement)} ${parts.retirementLabel}` : null,
    ].filter(Boolean).join(' · ')}
  </p>
));

export default NetWorthPartsLine;
