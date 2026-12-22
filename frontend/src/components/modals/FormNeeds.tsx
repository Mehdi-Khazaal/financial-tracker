import React from 'react';
import type { LiveSources } from '../../hooks/useSources';

/**
 * Stands in for a form until the accounts it needs are here. "Add an account
 * first" may only be said once the server has answered that there are none.
 */
const FormNeeds: React.FC<{ live: Pick<LiveSources<any>, 'missing' | 'refreshing' | 'reload'> }> = ({ live }) => (
  live.missing.length > 0 && !live.refreshing ? (
    <div className="py-8 text-center" role="alert">
      <p className="text-sm font-medium" style={{ color: 'var(--fg)' }}>Your {live.missing.join(' and ')} could not be loaded</p>
      <p className="text-sm mt-1 mb-4" style={{ color: 'var(--muted)' }}>The server may be waking up.</p>
      <button type="button" className="header-action header-action--primary" onClick={() => { void live.reload(); }}>Try again</button>
    </div>
  ) : (
    <p className="text-sm text-center py-8" style={{ color: 'var(--muted)' }} role="status">Loading your accounts…</p>
  )
);

export default FormNeeds;
