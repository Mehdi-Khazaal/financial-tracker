import React, { useEffect, useState } from 'react';
import { isPushConfigured, isPushSupported } from '../../../utils/push';
import { getThemePreference, setThemePreference, type ThemePreference } from '../../../utils/theme';
import type { UsePushPreference } from '../hooks/usePushPreference';
import type { UseAutomationPreference } from '../hooks/useAutomationPreference';

/**
 * Preferences: two switches that are not the same kind of thing.
 *
 * **Automation** is an account setting, stored server-side, and follows the
 * user everywhere. **Notifications** is a subscription held by one browser.
 * They are deliberately in separate blocks with separate wording, because
 * presenting a device subscription as a saved preference is the specific lie
 * this section has always avoided — see `usePushPreference`.
 *
 * Only settings with something real behind them appear here. There is no
 * recurring-detection switch, no budget-alert switch and no per-notification
 * types, because none of that is controllable yet; an inert toggle promises
 * control the backend cannot honour.
 */

interface Props {
  push: UsePushPreference;
  automation: UseAutomationPreference;
}

/** The shared switch. One implementation, so the two rows cannot drift apart. */
const Switch: React.FC<{
  label: string;
  checked: boolean;
  disabled: boolean;
  busy: boolean;
  onToggle: () => void;
}> = ({ label, checked, disabled, busy, onToggle }) => (
  <button
    onClick={onToggle}
    disabled={disabled}
    className="relative w-12 h-11 shrink-0 rounded-full transition-colors duration-200 disabled:opacity-50"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    aria-busy={busy}
    style={{ backgroundColor: checked ? 'var(--accent)' : 'var(--line)' }}
  >
    <span
      className="absolute top-3 left-1.5 w-5 h-5 bg-white rounded-full shadow transition-transform duration-200"
      style={{ transform: checked ? 'translateX(20px)' : 'translateX(0)' }}
    />
  </button>
);

const Row: React.FC<{
  title: string;
  description: React.ReactNode;
  control: React.ReactNode;
}> = ({ title, description, control }) => (
  <div className="flex items-center justify-between gap-4">
    <div className="min-w-0">
      <p className="text-sm font-medium text-text">{title}</p>
      <div className="text-xs text-muted mt-0.5">{description}</div>
    </div>
    {control}
  </div>
);

const AUTOMATION_DESCRIPTION =
  'Choose a category for new transactions when you have not picked one, based on how you '
  + 'have filed the same place before.';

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

const THEME_OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

/** Light, dark, or whatever the device uses. Saved on this device. */
export const AppearanceSetting: React.FC = () => {
  const [mode, setMode] = useState<ThemePreference>(() => getThemePreference());
  const choose = (value: ThemePreference) => {
    setMode(value);
    setThemePreference(value);
  };
  return (
    <section className="card p-5" aria-labelledby="settings-appearance-heading">
      <h2 className="label mb-3" id="settings-appearance-heading">Appearance</h2>
      <div role="radiogroup" aria-labelledby="settings-appearance-heading"
        className="inline-flex rounded-md overflow-hidden" style={{ border: '1px solid var(--line-strong)' }}>
        {THEME_OPTIONS.map(option => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={mode === option.value}
            onClick={() => choose(option.value)}
            className="px-4 text-sm"
            style={{
              minHeight: 40,
              fontWeight: mode === option.value ? 600 : 400,
              background: mode === option.value ? 'var(--fg)' : 'var(--elev-1)',
              color: mode === option.value ? 'var(--bg)' : 'var(--fg)',
            }}
          >
            {option.label}
          </button>
        ))}
      </div>
      <p className="text-xs mt-3" style={{ color: 'var(--dim)' }}>
        System switches between light and dark with your device. Saved on this device.
      </p>
    </section>
  );
};

const PreferencesSection: React.FC<Props> = ({ push, automation }) => (
  <div className="space-y-4">
    <AppearanceSetting />

    <section className="card p-5" aria-labelledby="settings-automation-heading">
      <h2 className="label mb-4" id="settings-automation-heading">Automation</h2>

      <Row
        title="Automatic categorization"
        description={
          automation.state === 'loading'
            ? 'Checking…'
            : automation.state === 'error'
              ? 'Could not load this setting'
              : automation.unavailable
                // Named as a state rather than shown as OFF: the user's choice
                // is still on, and telling them otherwise would have them flip
                // a switch that is already where they want it.
                ? 'Unavailable — temporarily turned off by Fintrack.'
                : AUTOMATION_DESCRIPTION
        }
        control={(
          <Switch
            label="Automatic categorization"
            checked={automation.enabled}
            disabled={
              automation.busy
              || automation.state === 'loading'
              || automation.state === 'error'
              || automation.unavailable
            }
            busy={automation.busy || automation.state === 'loading'}
            onToggle={() => { void automation.toggle(); }}
          />
        )}
      />

      {/* Announced, so a screen reader hears the outcome of a change without
          the section being re-read; and offered as a retry when the setting
          could not be read at all. */}
      <p className="sr-only" role="status" aria-live="polite">
        {automation.state === 'loading'
          ? 'Loading automatic categorization setting'
          : automation.state === 'error'
            ? 'Automatic categorization setting could not be loaded'
            : automation.unavailable
              ? 'Automatic categorization is unavailable'
              : `Automatic categorization ${automation.enabled ? 'on' : 'off'}`}
      </p>

      {automation.state === 'error' && (
        <button
          type="button"
          onClick={automation.reload}
          className="mt-3 min-h-[44px] px-3 py-1.5 text-xs font-semibold rounded-lg"
          style={{ backgroundColor: 'var(--elev-sub)', color: 'var(--fg)', border: '1px solid var(--line)' }}
        >
          Try again
        </button>
      )}

      {!automation.unavailable && automation.state !== 'error' && (
        <p className="text-xs mt-3" style={{ color: 'var(--dim)' }}>
          Turning this off leaves new transactions uncategorized — nothing already
          filed changes, and you can still categorize anything yourself.
        </p>
      )}
    </section>

    <section className="card p-5" aria-labelledby="settings-alerts-heading">
      <h2 className="label mb-4" id="settings-alerts-heading">Alerts</h2>
      <div className="space-y-4">
        <Row
          title="Bill reminders"
          description="A few days before a tracked bill is due, and when a bank-linked bill has not shown up or went up in price."
          control={(
            <Switch
              label="Bill reminders"
              checked={automation.alerts.bill_reminders_enabled}
              disabled={automation.busy || automation.state === 'loading' || automation.state === 'error'}
              busy={automation.busy}
              onToggle={() => { void automation.toggleAlert('bill_reminders_enabled'); }}
            />
          )}
        />
        <Row
          title="Budget alerts"
          description="Once a month per budget, the first time spending passes the allowance."
          control={(
            <Switch
              label="Budget alerts"
              checked={automation.alerts.budget_alerts_enabled}
              disabled={automation.busy || automation.state === 'loading' || automation.state === 'error'}
              busy={automation.busy}
              onToggle={() => { void automation.toggleAlert('budget_alerts_enabled'); }}
            />
          )}
        />
        <Row
          title="Weekly summary"
          description="On Sunday mornings: what you spent last week and where most of it went, the bills due this week, and any budget that is nearly used up."
          control={(
            <Switch
              label="Weekly summary"
              checked={automation.alerts.weekly_summary_enabled}
              disabled={automation.busy || automation.state === 'loading' || automation.state === 'error'}
              busy={automation.busy}
              onToggle={() => { void automation.toggleAlert('weekly_summary_enabled'); }}
            />
          )}
        />
        <Row
          title="Low balance alerts"
          description="When an account drops below an amount you choose."
          control={(
            <Switch
              label="Low balance alerts"
              checked={automation.alerts.low_balance_alerts_enabled}
              disabled={automation.busy || automation.state === 'loading' || automation.state === 'error'}
              busy={automation.busy}
              onToggle={() => { void automation.toggleAlert('low_balance_alerts_enabled'); }}
            />
          )}
        />
        {automation.alerts.low_balance_alerts_enabled && (
          <ThresholdField
            value={automation.alerts.low_balance_threshold}
            disabled={automation.busy || automation.state !== 'on' && automation.state !== 'off' && automation.state !== 'unavailable'}
            onSave={automation.setThreshold}
          />
        )}
      </div>
      <p className="text-xs mt-4" style={{ color: 'var(--dim)' }}>
        These are account settings: they decide what Fintrack sends. Whether this device receives it is the switch below.
      </p>
    </section>

    <section className="card p-5" aria-labelledby="settings-preferences-heading">
      <h2 className="label mb-4" id="settings-preferences-heading">Notifications</h2>

      {!isPushSupported() ? (
        <p className="text-sm text-muted">
          {/* A missing VAPID key used to read as "this browser does not support
              push", which sent people looking at the wrong thing. */}
          {isPushConfigured()
            ? 'This browser does not support push notifications.'
            : 'Push notifications are not set up for Fintrack yet, so this device cannot receive them.'}
        </p>
      ) : (
        <>
          <Row
            title="Push notifications"
            description={
              push.state === 'checking'
                ? 'Checking this device…'
                : push.state === 'error'
                  ? 'Could not check this device'
                  : 'Banks that need you, new transactions, and the alerts above'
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
          <p className="text-xs mt-3" style={{ color: 'var(--dim)' }}>
            This applies to this device only.
          </p>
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
  </div>
);

export default PreferencesSection;
