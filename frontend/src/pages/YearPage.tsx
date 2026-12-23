import React, { useMemo } from 'react';
import { Link } from 'react-router-dom';
import YearFrame, { type YearViewProps } from '../features/year/components/YearFrame';
import { buildYearReport, type YearReport } from '../features/year/calculations/yearReport';
import CashFlowTrendCard from '../features/analytics/components/CashFlowTrendCard';
import { SectionHeader } from '../features/analytics/components/AnalyticsPrimitives';
import { autoDollars, dayLabel, dollars, monthLabel, percent, plural, signedDollars } from '../features/analytics/format';
import { merchantDisplayName } from '../features/analytics/calculations/transactions';
import { linkToAnalytics, linkToCollection, linkToTaxFolder, linkToYear } from '../lib/deepLinks';
import { printPDF } from '../utils/export';

/** Categories listed on the page; the printed report has all of them. */
const TOP_CATEGORIES = 8;
const NOT_A_SUM = 'A purchase can be in more than one collection, so these amounts overlap and are not added up. They are already in your spending.';

/** "since the end of March", or "since the year before ended". */
const sinceLabel = (year: number, month: string): string =>
  month === `${year - 1}-12` ? `the end of ${year - 1}` : `the end of ${monthLabel(month)}`;

/** The six figures, in one place so the page and the printout read the same. */
function figures(r: YearReport): { label: string; value: string; note?: string }[] {
  const { metrics: m, retirement, netWorth } = r;
  const retirementNotes = retirement ? [
    retirement.employerMatch > 0 ? `${dollars(retirement.employerMatch, 0)} employer match` : null,
    retirement.takenOut > 0 ? `${dollars(retirement.takenOut, 0)} taken out` : null,
    retirement.forYearBefore > 0 ? `${dollars(retirement.forYearBefore, 0)} counts for ${r.year - 1}` : null,
  ].filter((note): note is string => note != null).join('; ') : undefined;
  return [
    { label: 'Came in', value: dollars(m.income), note: 'take-home pay and other money received' },
    { label: 'Spent', value: dollars(m.expenses), note: m.refunds > 0 ? `after ${dollars(m.refunds, 0)} of refunds` : undefined },
    { label: m.net < 0 ? 'Spent past what came in' : 'Kept', value: dollars(m.net), note: m.investments > 0 ? `${dollars(m.investments, 0)} went into assets` : undefined },
    { label: 'Savings rate', value: m.savingsRate != null ? percent(m.savingsRate) : '—', note: m.savingsRate == null ? 'no money received' : undefined },
    {
      label: 'Into retirement',
      value: retirement ? dollars(retirement.added) : '—',
      note: !retirement ? 'could not be loaded' : retirementNotes || undefined,
    },
    {
      label: 'Net worth change',
      value: netWorth ? signedDollars(netWorth.change) : '—',
      note: netWorth ? undefined : 'needs two recorded months',
    },
  ];
}

const netWorthLine = (r: YearReport): string | null => (r.netWorth
  ? `Net worth went from ${autoDollars(r.netWorth.from)} at ${sinceLabel(r.year, r.netWorth.fromMonth)} to ${autoDollars(r.netWorth.to)}${r.period.isIncomplete ? ' now' : ''}.`
  : null);

const print = (r: YearReport) => {
  const rows: (string | number)[][] = [
    ...figures(r).map(f => [f.label, `${f.value}${f.note ? ` (${f.note})` : ''}`]),
    ['', ''], ['Month', 'Came in / spent / kept'],
    ...r.trend.map(m => [`${monthLabel(m.month)}${m.partial ? ' so far' : ''}`, `${dollars(m.income)} / ${dollars(m.expenses)} / ${autoDollars(m.net)}`]),
    ['', ''], ['Category', 'Spent'],
    ...r.categories.map(c => [c.name, dollars(c.current)]),
    ...(r.metrics.uncategorizedSpend > 0 ? [['Uncategorized', dollars(r.metrics.uncategorizedSpend)]] : []),
    ...(r.oneOffs.length > 0 ? [['', ''], ['Big one-offs', 'Amount'], ...r.oneOffs.map(o => [
      `${merchantDisplayName(o.transaction.description)}, ${dayLabel(o.transaction.transaction_date, r.period.start)}`, dollars(o.amount)])] : []),
    ...(r.collections.length > 0 ? [['', ''], ['Collections (they can overlap)', 'Spent'], ...r.collections.map(c => [c.collection.name, dollars(c.spent)])] : []),
    ['', ''], ...[...r.highlights, netWorthLine(r)].filter((l): l is string => !!l).map(line => [line, '']),
  ];
  printPDF(`Your ${r.year}${r.period.label === String(r.year) ? '' : ` — ${r.period.label}`}${r.period.isIncomplete ? ', so far' : ''}`, ['Figure', 'Amount'], rows);
};

const Row: React.FC<{ name: React.ReactNode; detail?: string; amount: number }> = ({ name, detail, amount }) => (
  <span className="flex items-baseline justify-between gap-4 py-2.5 text-sm">
    <span className="min-w-0 truncate" style={{ color: 'var(--fg)' }}>
      {name}{detail && <span style={{ color: 'var(--muted)' }}> · {detail}</span>}
    </span>
    <span className="tabular-nums shrink-0" style={{ color: 'var(--fg)' }}>{dollars(amount)}</span>
  </span>
);

const YearView: React.FC<YearViewProps> = ({ year, data, today }) => {
  const report = useMemo(() => buildYearReport(year, data, today), [year, data, today]);
  const { period, metrics, categories, oneOffs, collections } = report;
  const taxLink = <Link to={linkToTaxFolder(year)} className="section-link inline-flex items-center min-h-[44px]">Tax folder for {year} →</Link>;

  if (metrics.transactionCount === 0) {
    return (
      <div className="py-10 text-[15px]" style={{ color: 'var(--muted)', borderTop: '1px solid var(--line)' }}>
        <p>No activity recorded in {year}.</p>
        {taxLink}
      </div>
    );
  }

  const lines = [...report.highlights, netWorthLine(report)].filter((l): l is string => !!l);
  const rest = categories.slice(TOP_CATEGORIES);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <p className="text-[15px]" style={{ color: 'var(--muted)' }}>
          {period.label === String(year) ? `January to ${period.isIncomplete ? 'today' : 'December'}` : period.label}
          {period.isIncomplete && ', so far'}. {plural(metrics.transactionCount, 'transaction')}.
        </p>
        <div className="flex flex-wrap items-center gap-4">
          {taxLink}
          <button type="button" className="header-action text-sm" onClick={() => print(report)}>Print</button>
        </div>
      </div>

      <dl className="metric-strip metric-strip--dense grid grid-cols-2 lg:grid-cols-6" style={{ borderTop: '1px solid var(--line)' }}>
        {figures(report).map(f => (
          <div key={f.label} className="metric-tile min-w-0">
            <dt className="metric-label truncate">{f.label}</dt>
            <dd className="metric-value mt-1">{f.value}</dd>
            {f.note && <dd className="metric-note" style={{ whiteSpace: 'normal' }}>{f.note}</dd>}
          </div>
        ))}
      </dl>

      <CashFlowTrendCard
        trend={report.trend}
        incomeLabel="Came in"
        incomeDescription="Money received"
        averageIncomeLabel="Average received"
        emptyBody="The trend appears once there are two months with money received or spending to compare."
      />

      {lines.length > 0 && (
        <section className="report-section" aria-labelledby="year-facts">
          <SectionHeader id="year-facts" eyebrow="Facts" title="In short" />
          <ul className="space-y-1.5 text-[15px] leading-relaxed" style={{ color: 'var(--fg)' }}>
            {lines.map(line => <li key={line}>{line}</li>)}
          </ul>
        </section>
      )}

      <section className="report-section" aria-labelledby="year-categories">
        <SectionHeader id="year-categories" eyebrow="Spending" title="Biggest categories" />
        <ul className="row-list">
          {categories.slice(0, TOP_CATEGORIES).map(c => (
            <li key={c.id}><Row name={c.name} detail={percent(c.share, 0)} amount={c.current} /></li>
          ))}
          {rest.length > 0 && <li><Row name={plural(rest.length, 'smaller category')} amount={rest.reduce((s, c) => s + c.current, 0)} /></li>}
          {metrics.uncategorizedSpend > 0 && <li><Row name="Uncategorized" amount={metrics.uncategorizedSpend} /></li>}
        </ul>
      </section>

      {oneOffs.length > 0 && (
        <section className="report-section" aria-labelledby="year-oneoffs">
          <SectionHeader id="year-oneoffs" eyebrow="One-offs" title="Big one-offs" description="Large purchases that do not repeat. They are in the totals above." />
          <ul className="row-list">
            {oneOffs.map(o => (
              <li key={o.transaction.id}>
                <Row name={merchantDisplayName(o.transaction.description)} detail={dayLabel(o.transaction.transaction_date, period.start)} amount={o.amount} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {collections.length > 0 && (
        <section className="report-section" aria-labelledby="year-collections">
          <SectionHeader id="year-collections" eyebrow="Collections" title="Trips and events" description={NOT_A_SUM} />
          <ul className="row-list">
            {collections.map(({ collection, spent, count }) => (
              <li key={collection.id}>
                <Link to={linkToCollection(collection.id)} className="row-link block">
                  <Row name={collection.name} detail={plural(count, 'transaction')} amount={spent} />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <p className="text-xs pt-6 leading-relaxed max-w-3xl" style={{ color: 'var(--dim)', borderTop: '1px solid var(--line)' }}>
        The same figures as Analytics. Transfers between your accounts are left out, and a refund comes off the year it arrived in.
        Past months of net worth count holdings at the value you recorded; this month uses today's prices.
      </p>
    </>
  );
};

/** One year on a page: what came in, what went out, and what was kept. */
const YearPage: React.FC = () => (
  <YearFrame title={y => `Your ${y}`} linkTo={linkToYear} back={() => ({ to: linkToAnalytics(), label: 'Analytics' })} view={YearView} />
);

export default YearPage;
