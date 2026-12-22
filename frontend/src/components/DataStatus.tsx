import React from 'react';
import { useAuth } from '../context/AuthContext';
import type { LiveSources } from '../hooks/useSources';
import LoadErrorBanner from './LoadErrorBanner';

type Status = Pick<LiveSources<any>, 'missing' | 'stale' | 'refreshing' | 'updatedAt' | 'reload'>;

const clock = (at: number) => {
  const then = new Date(at);
  const time = then.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return then.toDateString() === new Date().toDateString()
    ? time
    : `${then.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`;
};

/** Too fresh for its age to be worth a line. */
const justNow = (at: number) => Date.now() - at < 60_000;

/** "Updated 8:12 AM, refreshing": only while the page shows earlier figures. */
export const UpdatedNote: React.FC<{ live: Status }> = ({ live }) => {
  const { connection } = useAuth();
  const { updatedAt, refreshing } = live;
  const offline = connection === 'unreachable' || live.stale.length > 0;
  if (updatedAt === null || (!offline && (!refreshing || justNow(updatedAt)))) return null;
  return (
    <p className="text-[13px] mt-0.5" style={{ color: 'var(--muted)' }} aria-live="polite">
      Updated {clock(updatedAt)}{refreshing ? ', refreshing' : ''}
    </p>
  );
};

/** What a page could not load, and what it is showing instead. */
const DataStatus: React.FC<{ live: Status }> = ({ live }) => {
  const { connection, retryConnection } = useAuth();
  const { missing, stale, updatedAt, reload } = live;
  const retry = () => { void reload(); };

  if (connection === 'unreachable') {
    return (
      <LoadErrorBanner
        title="Can’t reach the server"
        message={`${updatedAt ? `These figures were saved at ${clock(updatedAt)}. ` : ''}Fintrack keeps trying.`}
        onRetry={() => { retryConnection(); retry(); }}
      />
    );
  }
  if (missing.length > 0) {
    return <LoadErrorBanner message={`Could not load: ${missing.join(', ')}. Figures that need them show a dash.`} onRetry={retry} />;
  }
  if (stale.length > 0) {
    return <LoadErrorBanner message={`Could not refresh: ${stale.join(', ')}. Showing the last figures${updatedAt ? `, from ${clock(updatedAt)}` : ''}.`} onRetry={retry} />;
  }
  return null;
};

export default DataStatus;
