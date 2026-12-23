import React, { useState } from 'react';
import { getThemePreference, setThemePreference, type ThemePreference } from '../../../utils/theme';

const THEME_OPTIONS: { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

/** Light, dark, or whatever the device uses. Saved on this device. */
const AppearanceSection: React.FC = () => {
  const [mode, setMode] = useState<ThemePreference>(() => getThemePreference());
  const choose = (value: ThemePreference) => {
    setMode(value);
    setThemePreference(value);
  };
  return (
    <section className="card p-5" aria-labelledby="settings-appearance-heading">
      <h2 className="label mb-3" id="settings-appearance-heading">Theme</h2>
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

export default AppearanceSection;
