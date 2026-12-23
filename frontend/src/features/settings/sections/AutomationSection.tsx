import React from 'react';
import { SettingRow, Switch } from '../components/Switch';
import type { UseAutomationPreference } from '../hooks/useAutomationPreference';

const AUTOMATION_DESCRIPTION =
  'Choose a category for new transactions when you have not picked one, based on how you '
  + 'have filed the same place before.';

/** Whether Fintrack may guess a category. It sits with the rules, which run first. */
const AutomationSection: React.FC<{ automation: UseAutomationPreference }> = ({ automation }) => (
    <section className="card p-5" aria-label="Automatic categorization">
      <SettingRow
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
);

export default AutomationSection;
