import React, { useCallback, useEffect, useState } from 'react';
import { adminGetCron, type CronJobStatus } from '../../../utils/api';
import { relativeTime, exactTime } from '../calculations/connectionHealth';
import type { LoadStatus } from '../types';
import { LoadingBlock, SectionErrorBlock } from './SettingsPrimitives';

/**
 * Whether the nightly jobs still run. They are started by a service outside
 * Fintrack, so one that stops fails silently: this is where it shows.
 */
const WORDS: Record<CronJobStatus['status'], { label: string; color: string }> = {
  ok: { label: 'On time', color: 'var(--muted)' },
  waiting: { label: 'Not seen yet', color: 'var(--dim)' },
  overdue: { label: 'Overdue', color: 'var(--warn)' },
  failed: { label: 'Failed', color: 'var(--neg)' },
};

const ScheduledJobs: React.FC = () => {
  const [status, setStatus] = useState<LoadStatus>('loading');
  const [jobs, setJobs] = useState<CronJobStatus[]>([]);

  const load = useCallback(async () => {
    setStatus('loading');
    try {
      setJobs((await adminGetCron()).data.jobs);
      setStatus('ready');
    } catch {
      setStatus('error');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (status === 'loading') return <LoadingBlock label="Loading scheduled jobs" />;
  if (status === 'error') {
    return <SectionErrorBlock message="Scheduled jobs could not be loaded." onRetry={() => { void load(); }} />;
  }
  const late = jobs.filter(job => job.status === 'overdue').map(job => job.label);
  return (
    <div className="card overflow-hidden">
      {late.length > 0 && (
        <p role="alert" className="px-4 py-3 text-sm" style={{ color: 'var(--warn)', borderBottom: '1px solid var(--line)' }}>
          {late.join(', ')} did not run when expected. Check the scheduler that calls /cron.
        </p>
      )}
      <ul>
        {jobs.map((job, index) => {
          const words = WORDS[job.status];
          const last = relativeTime(job.last_started_at);
          return (
            <li
              key={job.job}
              className="px-4 py-2.5 flex items-baseline justify-between gap-4 text-sm"
              style={index ? { borderTop: '1px solid var(--line)' } : undefined}
            >
              <div className="min-w-0">
                <p className="font-medium text-text">{job.label}</p>
                <p className="text-xs text-muted" title={exactTime(job.last_started_at) ?? undefined}>
                  {job.schedule}{last ? ` · last run ${last}` : ''}
                </p>
              </div>
              <p className="shrink-0 text-xs text-right" style={{ color: words.color }}>
                {words.label}{job.status === 'failed' && job.last_error ? ` · ${job.last_error}` : ''}
              </p>
            </li>
          );
        })}
      </ul>
    </div>
  );
};

export default ScheduledJobs;
