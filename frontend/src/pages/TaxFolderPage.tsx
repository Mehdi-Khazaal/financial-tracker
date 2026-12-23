import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import YearFrame, { type YearViewProps } from '../features/year/components/YearFrame';
import {
  applyChanges, buildTaxFolder, TAX_CSV_HEADERS, taxCsvRows, toggleGroup, toggleItem,
  type TaxChanges, type TaxChoices, type TaxFolder, type TaxGroup, type TaxItem, type TaxSection,
} from '../features/year/calculations/taxFolder';
import { SectionHeader } from '../features/analytics/components/AnalyticsPrimitives';
import { autoDollars, dayLabel, plural } from '../features/analytics/format';
import LoadErrorBanner from '../components/LoadErrorBanner';
import { useToast } from '../context/ToastContext';
import { linkToTaxFolder, linkToYear } from '../lib/deepLinks';
import type { Transaction } from '../types';
import { getTaxFolder, saveTaxFolder } from '../utils/api';
import { localDateStr } from '../utils/date';
import { downloadCSV } from '../utils/export';

const EditTransactionModal = React.lazy(() => import('../components/modals/EditTransactionModal'));

interface Actions {
  year: number;
  choices: TaxChoices;
  save: (changes: TaxChanges) => void;
  open: (tx: Transaction) => void;
}

interface ChoiceSave {
  confirmed: boolean | null;
  desired: boolean | null;
  version: number;
  saving: boolean;
}

const Check: React.FC<{ checked: boolean; mixed?: boolean; label: string; onChange: (on: boolean) => void; children?: React.ReactNode }> = ({ checked, mixed, label, onChange, children }) => (
  <label className="inline-flex items-center justify-center gap-2 min-h-[44px] min-w-[44px] shrink-0 cursor-pointer text-xs" style={{ color: 'var(--muted)' }}>
    <input
      type="checkbox"
      className="w-4 h-4"
      aria-label={label}
      checked={checked}
      ref={el => { if (el) el.indeterminate = !!mixed; }}
      onChange={e => onChange(e.target.checked)}
    />
    {children}
  </label>
);

const Item: React.FC<{ section: TaxSection; group: TaxGroup; item: TaxItem; actions: Actions }> = ({ section, group, item, actions }) => {
  const { year, choices, save, open } = actions;
  const day = dayLabel(item.date, `${year}-01-01`);
  const row = (
    <>
      <span className="min-w-0 truncate"><span style={{ color: 'var(--muted)' }}>{day}</span> {item.description}{item.note && <span style={{ color: 'var(--muted)' }}> · {item.note}</span>}</span>
      <span className="tabular-nums shrink-0">{item.amount == null ? '—' : autoDollars(item.amount)}</span>
    </>
  );
  const cls = 'row-link flex-1 min-w-0 flex items-center justify-between gap-4 min-h-[44px] text-left text-sm';
  return (
    <li className="flex items-center gap-1">
      <Check checked={item.included} label={`Include ${item.description}, ${day}`} onChange={on => save(toggleItem(section.id, group, item, on, choices))} />
      {item.transaction
        ? <button type="button" className={cls} onClick={() => open(item.transaction!)}>{row}</button>
        : <Link className={cls} to={item.accountId != null ? `/investments/${item.accountId}` : '/portfolio'}>{row}</Link>}
    </li>
  );
};

const Group: React.FC<{ section: TaxSection; group: TaxGroup; actions: Actions }> = ({ section, group, actions }) => {
  const [expanded, setExpanded] = useState(false);
  const off = group.included === 'none';
  const count = plural(group.items.filter(i => off || i.included).length, section.id === 'w2' ? 'take-home deposit' : 'line');
  return (
    <li>
      <div className="flex flex-wrap items-center gap-x-2">
        <Check
          checked={group.included === 'all'}
          mixed={group.included === 'some'}
          label={`Include ${group.name}`}
          onChange={on => actions.save(toggleGroup(section.id, group, on, actions.choices))}
        />
        <button
          type="button"
          className="row-link flex-1 min-w-0 flex items-center justify-between gap-4 min-h-[44px] text-left text-sm"
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          <span className="min-w-0" style={{ color: off ? 'var(--muted)' : 'var(--fg)' }}>
            <span className="font-medium">{group.name}</span>
            <span style={{ color: 'var(--muted)' }}> · {off ? `not included, ${count}` : count} <span aria-hidden="true">{expanded ? '▴' : '▾'}</span></span>
          </span>
          {!off && section.total != null && group.items.some(i => i.amount != null) && <span className="tabular-nums shrink-0">{autoDollars(group.total)}</span>}
        </button>
        {!off && (
          <Check
            checked={group.received}
            label={`${section.document} received from ${group.name}`}
            onChange={on => actions.save({ [`d:${section.id}:${group.key}`]: on || null })}
          >
            {section.document} received
          </Check>
        )}
      </div>
      {expanded && (
        <ul className="pl-6 pb-2">
          {group.items.map(item => <Item key={item.id} section={section} group={group} item={item} actions={actions} />)}
        </ul>
      )}
    </li>
  );
};

/** Bring in a payer or payee the search for words and categories missed. */
const AddAnother: React.FC<{ section: TaxSection; folder: TaxFolder; actions: Actions }> = ({ section, folder, actions }) => {
  const [query, setQuery] = useState<string | null>(null);
  if (query == null) {
    return <button type="button" className="section-link w-full text-left min-h-[44px]" onClick={() => setQuery('')}>Add another</button>;
  }
  const found = folder.candidates(section.id, query);
  return (
    <div className="max-w-md">
      <input
        autoFocus
        type="search"
        className="input-dark"
        aria-label={`Search ${actions.year} for ${section.title.toLowerCase()}`}
        placeholder={`Name in your ${actions.year} transactions`}
        value={query}
        onChange={e => setQuery(e.target.value)}
      />
      <ul className="row-list">
        {found.map(c => (
          <li key={c.key}>
            <button
              type="button"
              className="row-link w-full flex items-center justify-between gap-4 min-h-[44px] text-left text-sm"
              onClick={() => { actions.save({ [`g:${section.id}:${c.key}`]: true }); setQuery(null); }}
            >
              <span className="min-w-0 truncate">Add {c.name} · {plural(c.count, 'line')}</span>
              <span className="tabular-nums shrink-0">{autoDollars(c.total)}</span>
            </button>
          </li>
        ))}
      </ul>
      {query.trim().length > 1 && found.length === 0 && <p className="text-sm py-2" style={{ color: 'var(--muted)' }}>Nothing else matches in {actions.year}.</p>}
    </div>
  );
};

const FolderView: React.FC<YearViewProps> = ({ year, data, today, reload }) => {
  const toast = useToast();
  const [choices, setChoices] = useState<TaxChoices | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<Transaction | null>(null);
  const saveQueues = useRef(new Map<string, ChoiceSave>());
  const todayKey = localDateStr(today);

  const loadChoices = useCallback(async () => {
    setFailed(false);
    try { setChoices((await getTaxFolder(year)).data.choices); } catch { setFailed(true); }
  }, [year]);
  useEffect(() => { void loadChoices(); }, [loadChoices]);

  const folder = useMemo(() => buildTaxFolder(year, data, choices ?? {}, todayKey), [year, data, choices, todayKey]);

  if (failed) return <LoadErrorBanner message="The choices you saved for this folder could not be loaded." onRetry={() => void loadChoices()} />;
  if (!choices) return <p role="status" className="text-sm" style={{ color: 'var(--muted)' }}>Loading your folder</p>;

  const sendNext = (key: string, queued: ChoiceSave) => {
    const sent = queued.desired;
    const sentVersion = queued.version;
    queued.saving = true;
    saveTaxFolder(year, { [key]: sent }).then(() => {
      queued.confirmed = sent;
      queued.saving = false;
      if (queued.version !== sentVersion && queued.desired !== queued.confirmed) sendNext(key, queued);
      else saveQueues.current.delete(key);
    }).catch(() => {
      queued.saving = false;
      toast.error('That change was not saved. Try again.');
      if (queued.version !== sentVersion) {
        sendNext(key, queued);
      } else {
        setChoices(now => applyChanges(now ?? {}, { [key]: queued.confirmed }));
        saveQueues.current.delete(key);
      }
    });
  };

  const save = (changes: TaxChanges) => {
    setChoices(now => applyChanges(now ?? {}, changes));
    Object.entries(changes).forEach(([key, desired]) => {
      const queued = saveQueues.current.get(key);
      if (queued) {
        queued.desired = desired;
        queued.version += 1;
        if (!queued.saving) sendNext(key, queued);
        return;
      }
      const next = { confirmed: choices[key] ?? null, desired, version: 1, saving: false };
      saveQueues.current.set(key, next);
      sendNext(key, next);
    });
  };
  const actions: Actions = {
    year, choices, save,
    // A split line opens the whole transaction it is part of.
    open: tx => setEditing(data.transactions.find(t => t.id === tx.id) ?? tx),
  };
  const expected = folder.sections.flatMap(s => s.groups.filter(g => g.included !== 'none'));
  const rows = taxCsvRows(year, folder.sections);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <p className="text-[15px] max-w-2xl" style={{ color: 'var(--muted)' }}>
          This is an organiser, not tax advice. Ticked lines are in your folder; untick what does not belong.
          {expected.length > 0 && ` ${expected.filter(g => g.received).length} of ${plural(expected.length, 'document')} received.`}
        </p>
        <button type="button" className="header-action text-sm" disabled={rows.length === 0} onClick={() => downloadCSV(`fintrack-tax-folder-${year}.csv`, TAX_CSV_HEADERS, rows)}>
          Export CSV
        </button>
      </div>

      {folder.sections.map(section => (
        <section key={section.id} className="report-section" aria-labelledby={`tax-${section.id}`}>
          <SectionHeader
            id={`tax-${section.id}`}
            eyebrow={section.document}
            title={section.title}
            description={section.description}
            right={section.total ? <span className="font-semibold tabular-nums">{autoDollars(section.total)}</span> : undefined}
          />
          {section.groups.length > 0
            ? <ul className="row-list">{section.groups.map(g => <Group key={g.key} section={section} group={g} actions={actions} />)}</ul>
            : <p className="text-sm" style={{ color: 'var(--muted)' }}>Nothing found for {year}.</p>}
          {section.notes.map(note => <p key={note} className="text-sm mt-2" style={{ color: 'var(--muted)' }}>{note}</p>)}
          {section.id !== 'ira' && <AddAnother section={section} folder={folder} actions={actions} />}
        </section>
      ))}

      {editing && (
        <Suspense fallback={null}>
          <EditTransactionModal isOpen transaction={editing} onClose={() => setEditing(null)} onSuccess={() => void reload()} />
        </Suspense>
      )}
    </>
  );
};

/** What to have at hand for one tax year, and which papers have arrived. */
const TaxFolderPage: React.FC = () => (
  <YearFrame title={y => `Tax folder ${y}`} linkTo={linkToTaxFolder} back={y => ({ to: linkToYear(y), label: `Your ${y}` })} view={FolderView} />
);

export default TaxFolderPage;
