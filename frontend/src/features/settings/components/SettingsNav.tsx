import React from 'react';
import { SETTINGS_GROUPS, SECTION_DEFINITIONS, type SettingsSection } from '../types';

/**
 * Section navigation, in the two shapes Settings needs.
 *
 * Desktop gets a rail beside the content; mobile gets a list that *is* the
 * page until a section is chosen. Both read the same `SECTION_DEFINITIONS` and
 * drive the same state, so there is one idea of what a section is rather than
 * two that can drift.
 *
 * Rendered as a `<nav>` with a real list. The desktop rail marks the open
 * section with `aria-current="page"` rather than colour alone, which is the
 * only cue a screen reader or a monochrome display would otherwise get.
 */

interface Props {
  sections: readonly typeof SECTION_DEFINITIONS[number][];
  active: SettingsSection | null;
  onSelect: (section: SettingsSection) => void;
  /** Optional right-hand summary per section, e.g. "22 categories". */
  summaries?: Partial<Record<SettingsSection, string>>;
}

/** The sections under their headings; a heading with nothing under it is left out. */
const grouped = (sections: Props['sections']) =>
  SETTINGS_GROUPS
    .map(group => ({ group, items: sections.filter(section => section.group === group) }))
    .filter(entry => entry.items.length > 0);

export const SettingsRail: React.FC<Props> = ({ sections, active, onSelect }) => (
  <nav aria-label="Settings sections" className="settings-rail space-y-5">
    {grouped(sections).map(({ group, items }) => (
      <div key={group}>
        <p className="label px-3 mb-1" id={`settings-group-${group}`}>{group}</p>
        <ul className="flex flex-col gap-0.5" aria-labelledby={`settings-group-${group}`}>
          {items.map(section => {
            const isActive = section.id === active;
            return (
              <li key={section.id}>
                <button
                  type="button"
                  onClick={() => onSelect(section.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className="w-full text-left min-h-[40px] px-3 py-2 rounded-md text-sm font-medium transition-colors"
                  style={isActive
                    ? { backgroundColor: 'var(--elev-2)', color: 'var(--fg)' }
                    : { color: 'var(--muted)' }}
                >
                  {section.label}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
    ))}
  </nav>
);

export const SettingsSectionList: React.FC<Props> = ({ sections, onSelect, summaries }) => (
  <nav aria-label="Settings sections" className="space-y-6">
    {grouped(sections).map(({ group, items }) => (
      <div key={group}>
        <p className="label mb-1.5" id={`settings-group-${group}`}>{group}</p>
        <ul className="row-list" aria-labelledby={`settings-group-${group}`}>
          {items.map(section => (
            <li key={section.id}>
              <button
                type="button"
                onClick={() => onSelect(section.id)}
                className="row-link w-full text-left py-3 min-h-[44px] flex items-center gap-3"
              >
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-semibold text-text">{section.label}</span>
                  <span className="block text-xs mt-0.5" style={{ color: 'var(--muted)' }}>
                    {summaries?.[section.id] ?? section.description}
                  </span>
                </span>
                {/* Decorative: the button's own text is the accessible name. */}
                <svg
                  viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                  className="w-4 h-4 shrink-0" style={{ color: 'var(--dim)' }} aria-hidden="true"
                >
                  <polyline points="9 18 15 12 9 6" />
                </svg>
              </button>
            </li>
          ))}
        </ul>
      </div>
    ))}
  </nav>
);

/** Mobile-only return path out of a section, back to the list. */
export const SettingsBackButton: React.FC<{ onBack: () => void }> = ({ onBack }) => (
  <button
    type="button"
    onClick={onBack}
    className="min-h-[44px] -ml-1 px-1 inline-flex items-center gap-1.5 text-sm font-semibold"
    style={{ color: 'var(--muted)' }}
  >
    <svg
      viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
      className="w-4 h-4" aria-hidden="true"
    >
      <polyline points="15 18 9 12 15 6" />
    </svg>
    Settings
  </button>
);
