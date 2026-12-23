import React, { useEffect, useState } from 'react';
import { isPushConfigured, isPushSupported } from '../../../utils/push';
import { SettingRow, Switch } from '../components/Switch';
import type { UsePushPreference } from '../hooks/usePushPreference';
import type { AlertKind, UseAutomationPreference } from '../hooks/useAutomationPreference';

/**
 * Notifications: this device, then every alert, then quiet hours.
 *
 * The first switch is a subscription held by one browser; the rest are saved
 * on the account and follow the user everywhere. The two are in separate
 * blocks with separate wording, because showing a device's subscription as a
 * saved preference would be a lie (see `usePushPreference`).
 *
 * Every alert Fintrack can send has a switch here. One added on the server
 * needs a row in `ALERTS`.
 */

interface Props {
  push: UsePushPreference;
  automation: UseAutomationPreference;
}

const ALERTS: readonly { kind: AlertKind; title: string; description: string }[] = [
  { kind: 'bill_reminders_enabled', title: 'Bills', description: 'A few days before one is due, when one has not shown up, and when a price goes up.' },
  { kind: 'budget_alerts_enabled', title: 'Budgets', description: 'The first time in a month that spending passes the allowance.' },
  { kind: 'low_balance_alerts_enabled', title: 'Low balance', description: 'When an account drops below an amount you choose.' },
  { kind: 'payday_alerts_enabled', title: 'Payday', description: 'When your paycheck lands, with your plan for it.' },
  { kind: 'goal_alerts_enabled', title: 'Savings goals', description: 'When a goal reaches halfway, or is complete.' },
  { kind: 'weekly_summary_enabled', title: 'Weekly summary', description: 'Sunday morning: last week in one message, and the bills coming up.' },
  { kind: 'sync_alerts_enabled', title: 'New transactions', description: 'When your bank sends new ones.' },
  { kind: 'connection_alerts_enabled', title: 'Bank problems', description: 'When a bank needs you to sign in again, or stops updating.' },
  { kind: 'idle_cash_alerts_enabled', title: 'Money not invested yet', description: 'When cash in your Roth IRA has waited a week.' },
];

/**
 * The low-balance threshold: typed, saved on blur or Enter, shown as the
 * server stored it. Local state holds the draft so a keystroke is not a
 * request; the parent's value wins whenever it changes.
 */
const ThresholdField: React.FC<{
  value: string;
  disabled: boolean;
  onSave: (value: string) => Promise<string | null>;
}> = ({ value, disabled, onSave }) => {
  const [draft, setDraft] = useState(value);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setDraft(value); setError(null); }, [value]);

  const commit = async () => {
    if (draft.trim() === value) return;
    setError(await onSave(draft));
  };

  return (
    <div className="mt-3">
      <label className="label mb-2 block" htmlFor="low-balance-threshold">Warn me below</label>
      <div className="relative w-40">
        <span className="absolute left-3 top-1/2 -translate-y-1/2 font-mono" style={{ color: 'var(--muted)' }}>$</span>
        <input
          id="low-balance-threshold"
          type="text"
          inputMode="decimal"
          value={draft}
          disabled={disabled}
          onChange={event => setDraft(event.target.value)}
          onBlur={() => { void commit(); }}
          onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void commit(); } }}
          className="input-dark pl-7 font-mono text-sm"
          aria-invalid={!!error}
          aria-describedby={error ? 'low-balance-threshold-error' : undefined}
        />
      </div>
      {error && <p id="low-balance-threshold-error" className="text-xs mt-1.5" role="alert" style={{ color: 'var(--neg)' }}>{error}</p>}
      <p className="text-xs mt-1.5" style={{ color: 'var(--dim)' }}>
        Checking, savings and cash accounts. Sent once when a balance drops under this, again only after it recovers.
      </p>
    </div>
  );
};

const hourLabel = (hour: number) =>
  new Date(2000, 0, 1, hour).toLocaleTimeString('en-US', { hour: 'numeric' });

const HourSelect: React.FC<{ id: string; label: string; value: number; disabled: boolean; onChange: (hour: number) => void }> = ({
  id, label, value, disabled, onChange,
}) => (
  <div className="flex-1">
    <label className="form-label" htmlFor={id}>{label}</label>
    <select id={id} className="input-dark" value={value} disabled={disabled} onChange={event => onChange(Number(event.target.value))}>
      {Array.from({ length: 24 }, (_, hour) => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}
    </select>
  </div>
);

const NotificationsSection: React.FC<Props> = ({ push, automation }) => {
  const { alerts } = automation;
  const locked = automation.busy || automation.state === 'loading' || automation.state === 'error';
  // No paycheck plan means no payday to announce.
  const shown = ALERTS.filter(({ kind }) => alerts[kind] !== null);

  return (
    <div className="space-y-4">
      <section className="card p-5" aria-labelledby="settings-device-heading">
        <h2 className="label mb-4" id="settings-device-heading">This device</h2>
        {!isPushSupported() ? (
          <p className="text-sm text-muted">
            {isPushConfigured()
              ? 'This browser cannot receive notifications. On an iPhone, add Fintrack to your Home Screen and open it from there.'
              : 'Push notifications are not set up for Fintrack yet, so this device cannot receive them.'}
          </p>
        ) : (
          <>
            <SettingRow
              title="Push notifications"
              description={
                push.state === 'checking'
                  ? 'Checking this device…'
                  : push.state === 'error'
                    ? 'Could not check this device'
                    : push.enabled ? 'This device gets the alerts below.' : 'This device gets no alerts.'
              }
              control={(
                <Switch
                  label="Push notifications"
                  checked={push.enabled}
                  disabled={push.busy || push.state === 'checking'}
                  busy={push.state === 'checking' || push.busy}
                  onToggle={() => { void push.toggle(); }}
                />
              )}
            />
            {push.enabled && (
              <button
                type="button"
                onClick={() => { void push.sendTest(); }}
                disabled={push.busy}
                className="btn-ghost mt-3 px-3 text-sm disabled:opacity-50"
                style={{ minHeight: 44 }}
              >
                Send test notification
              </button>
            )}
          </>
        )}
      </section>

      <section className="card p-5" aria-labelledby="settings-alerts-heading">
        <h2 className="label mb-4" id="settings-alerts-heading">Alerts</h2>
        {automation.state === 'error' ? (
          <div role="alert">
            <p className="text-sm text-muted">Your alert settings could not be loaded.</p>
            <button type="button" onClick={automation.reload} className="btn-ghost mt-3" style={{ minHeight: 44 }}>Try again</button>
          </div>
        ) : (
          <>
            <div className="space-y-4">
              {shown.map(({ kind, title, description }) => (
                <React.Fragment key={kind}>
                  <SettingRow
                    title={title}
                    description={description}
                    control={(
                      <Switch
                        label={title}
                        checked={!!alerts[kind]}
                        disabled={locked}
                        busy={automation.busy}
                        onToggle={() => { void automation.toggleAlert(kind); }}
                      />
                    )}
                  />
                  {kind === 'low_balance_alerts_enabled' && alerts.low_balance_alerts_enabled && (
                    <ThresholdField value={alerts.low_balance_threshold} disabled={locked} onSave={automation.setThreshold} />
                  )}
                </React.Fragment>
              ))}
            </div>
            <p className="text-xs mt-4" style={{ color: 'var(--dim)' }}>These apply to all your devices.</p>
          </>
        )}
      </section>

      {automation.state !== 'error' && (
        <section className="card p-5" aria-labelledby="settings-quiet-heading">
          <h2 className="label mb-4" id="settings-quiet-heading">Quiet hours</h2>
          <SettingRow
            title="Hold alerts at night"
            description="Alerts that come up during these hours arrive after they end."
            control={(
              <Switch
                label="Quiet hours"
                checked={alerts.quiet_hours_enabled}
                disabled={locked}
                busy={automation.busy}
                onToggle={() => { void automation.toggleAlert('quiet_hours_enabled'); }}
              />
            )}
          />
          {alerts.quiet_hours_enabled && (
            <div className="flex gap-3 mt-4 max-w-xs">
              <HourSelect id="quiet-start" label="From" value={alerts.quiet_start_hour} disabled={locked}
                onChange={hour => { void automation.setQuietHour('quiet_start_hour', hour); }} />
              <HourSelect id="quiet-end" label="Until" value={alerts.quiet_end_hour} disabled={locked}
                onChange={hour => { void automation.setQuietHour('quiet_end_hour', hour); }} />
            </div>
          )}
          {alerts.quiet_hours_enabled && alerts.quiet_start_hour === alerts.quiet_end_hour && (
            <p className="text-xs mt-3" role="status" style={{ color: 'var(--muted)' }}>The same hour twice means all day: no alert will arrive.</p>
          )}
        </section>
      )}
    </div>
  );
};

export default NotificationsSection;
