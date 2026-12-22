import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { plaidSyncStatus } from '../../../utils/api';
import { attentionFor, type Attention } from '../../settings/calculations/connectionAttention';
import type { PlaidSyncStatusRow } from '../../settings/types';

/**
 * One line on the Dashboard while a bank is not feeding it. Nothing otherwise,
 * including when the check itself fails: this must not become its own alarm.
 *
 * Reads `/plaid/sync-status`, which never calls Plaid. Loaded lazily, after
 * the numbers.
 */
const ACTION_LABEL = { reconnect: 'Reconnect', connect: 'Connect again' } as const;

const ConnectionStrip: React.FC = () => {
  const [broken, setBroken] = useState<{ name: string; attention: Attention }[]>([]);

  useEffect(() => {
    let cancelled = false;
    plaidSyncStatus()
      .then(res => {
        const rows: PlaidSyncStatusRow[] = Array.isArray(res.data?.items) ? res.data.items : [];
        const found = rows.flatMap(row => {
          const attention = attentionFor(row);
          return attention ? [{ name: row.institution_name || 'Your bank', attention }] : [];
        });
        if (!cancelled) setBroken(found);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  if (broken.length === 0) return null;
  const [first] = broken;
  const text = broken.length === 1
    ? `${first.name} ${first.attention.problem}`
    : `${broken.map(bank => bank.name).join(', ')} need attention.`;
  const action = broken.length === 1 && first.attention.action
    ? ACTION_LABEL[first.attention.action]
    : 'Check';

  return (
    <div
      role="status"
      className="flex items-center justify-between gap-4"
      style={{ borderTop: '1px solid var(--line)', borderBottom: '1px solid var(--line)' }}
    >
      <p className="text-sm min-w-0 py-2 flex items-baseline gap-2" style={{ color: 'var(--fg)' }}>
        <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: 'var(--warn)' }} aria-hidden="true" />
        <span>{text}</span>
      </p>
      <Link
        to="/settings?tab=connections"
        className="shrink-0 inline-flex items-center px-1 text-sm font-semibold"
        style={{ color: 'var(--accent)', minHeight: 44 }}
      >
        {action}
      </Link>
    </div>
  );
};

export default ConnectionStrip;
