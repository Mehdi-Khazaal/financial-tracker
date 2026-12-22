import React from 'react';
import { Link, useParams } from 'react-router-dom';
import { AppShell, PageLayout } from '../../../components/layout/AppShell';
import LoadErrorBanner from '../../../components/LoadErrorBanner';
import { Skeleton } from '../../../components/Skeleton';
import { useToday } from '../../../hooks/useToday';
import { earliestMonthOf, type YearSources } from '../calculations/yearReport';
import { useYearData } from '../useYearData';

export interface YearViewProps {
  year: number;
  data: YearSources;
  today: Date;
  reload: () => Promise<void>;
}

interface Props {
  title: (year: number) => string;
  /** The same page for another year. */
  linkTo: (year: number) => string;
  back: (year: number) => { to: string; label: string };
  view: React.ComponentType<YearViewProps>;
}

const Note: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="py-10 text-[15px] leading-relaxed" style={{ color: 'var(--muted)', borderTop: '1px solid var(--line)' }}>{children}</div>
);

/**
 * The frame the year page and the tax folder share: which year, the way to the
 * years beside it, and the states in which there is nothing honest to show.
 */
const YearFrame: React.FC<Props> = ({ title, linkTo, back, view: View }) => {
  const { year: param = '' } = useParams();
  const today = useToday();
  const { data, failed, load } = useYearData();
  const current = today.getFullYear();
  const year = /^[12]\d{3}$/.test(param) ? Number(param) : null;
  const earliest = data && earliestMonthOf(data.transactions);
  const first = earliest ? Math.min(Number(earliest.slice(0, 4)), current) : current;
  const beside = year == null || !data ? [] : [year - 1, year + 1].filter(y => y >= first && y <= current);
  const backTo = back(year ?? current);

  let body: React.ReactNode;
  if (year == null) body = <Note>That isn't a year. <Link className="section-link" to={linkTo(current)}>Open {current}</Link></Note>;
  else if (year > current) body = <Note>{year} hasn't started yet. <Link className="section-link" to={linkTo(current)}>Open {current}</Link></Note>;
  else if (failed) body = <LoadErrorBanner message="Your transactions, accounts or categories could not be loaded, so the year cannot be added up." onRetry={() => void load()} />;
  else if (!data) {
    body = (
      <div className="space-y-6" aria-busy="true" role="status">
        <span className="sr-only">Loading</span>
        <Skeleton h={96} className="w-full" />
        <Skeleton h={240} className="w-full" />
      </div>
    );
  } else {
    body = (
      <>
        {data.truncated && (
          <p className="text-[13px]" role="status" style={{ color: 'var(--warn)' }}>
            Only your most recent {data.transactions.length.toLocaleString('en-US')} transactions were loaded, so an early year may be incomplete.
          </p>
        )}
        <View key={year} year={year} data={data} today={today} reload={load} />
      </>
    );
  }

  return (
    <AppShell>
      <PageLayout>
        <div className="report max-w-6xl mx-auto px-4 md:px-8 pt-6 md:pt-8 pb-10 space-y-8 md:space-y-10">
          <div className="product-page-header topbar-safe flex-wrap gap-3">
            <div className="min-w-0">
              <Link to={backTo.to} className="section-link inline-flex items-center min-h-[44px]">← {backTo.label}</Link>
              <h1 className="product-page-title">{title(year ?? current)}</h1>
            </div>
            {beside.length > 0 && (
              <nav className="flex gap-2 shrink-0" aria-label="Other years">
                {beside.map(y => (
                  <Link key={y} to={linkTo(y)} className="header-action text-sm tabular-nums">{y < (year ?? 0) ? `← ${y}` : `${y} →`}</Link>
                ))}
              </nav>
            )}
          </div>
          {body}
        </div>
      </PageLayout>
    </AppShell>
  );
};

export default YearFrame;
