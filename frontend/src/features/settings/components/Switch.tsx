import React from 'react';

/** An on/off switch. The track is small; the tap area around it is 44px. */
export const Switch: React.FC<{
  label: string;
  checked: boolean;
  disabled: boolean;
  busy: boolean;
  onToggle: () => void;
}> = ({ label, checked, disabled, busy, onToggle }) => (
  <button
    type="button"
    onClick={onToggle}
    disabled={disabled}
    className="shrink-0 h-11 w-12 -mr-1 flex items-center justify-center disabled:opacity-50"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    aria-busy={busy}
  >
    <span
      className="relative block w-10 h-6 rounded-full transition-colors duration-200"
      style={{ backgroundColor: checked ? 'var(--accent)' : 'var(--line-strong)' }}
    >
      <span
        className="absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transition-transform duration-200"
        style={{ transform: checked ? 'translateX(16px)' : 'none', boxShadow: '0 1px 2px rgb(0 0 0 / .25)' }}
      />
    </span>
  </button>
);

/** A setting: its name and what it does on the left, its control on the right. */
export const SettingRow: React.FC<{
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
