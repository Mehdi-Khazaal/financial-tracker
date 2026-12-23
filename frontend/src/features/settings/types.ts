/**
 * Settings sections, and the load-state vocabulary they share.
 *
 * Settings was one page holding six unrelated concerns, which on a phone meant
 * the category list pushed Connections and Admin thousands of pixels below the
 * fold. Naming the sections once — here — lets the desktop rail, the mobile
 * list and the `?tab=` deep link all describe the same thing rather than three
 * parallel ideas of what a "section" is.
 */

import type { Account, Category } from '../../types';

export const SETTINGS_SECTIONS = [
  'account',
  'security',
  'data',
  'notifications',
  'appearance',
  'connections',
  'categories',
  'rules',
  'fin',
  'help',
  'admin',
] as const;

export type SettingsSection = typeof SETTINGS_SECTIONS[number];

/** The default landing section, and the fallback for anything unrecognised. */
export const DEFAULT_SECTION: SettingsSection = 'account';

/** The headings the sections sit under, in order. */
export const SETTINGS_GROUPS = ['You', 'This app', 'Your money', 'More'] as const;
export type SettingsGroup = typeof SETTINGS_GROUPS[number];

export interface SectionDefinition {
  id: SettingsSection;
  label: string;
  group: SettingsGroup;
  /** One line under the label on the mobile list. Never a count — see `summary`. */
  description: string;
  /** Admin is the only section gated on a role. */
  adminOnly?: boolean;
}

export const SECTION_DEFINITIONS: readonly SectionDefinition[] = [
  { id: 'account', group: 'You', label: 'Account', description: 'Name, email and sign out' },
  { id: 'security', group: 'You', label: 'Security', description: 'Password, two-factor and devices' },
  { id: 'data', group: 'You', label: 'Your data', description: 'Export, import, delete account' },
  { id: 'notifications', group: 'This app', label: 'Notifications', description: 'Choose every alert, and quiet hours' },
  { id: 'appearance', group: 'This app', label: 'Appearance', description: 'Light or dark' },
  { id: 'connections', group: 'Your money', label: 'Connections', description: 'Connected banks and syncing' },
  { id: 'categories', group: 'Your money', label: 'Categories', description: 'How your spending is filed' },
  { id: 'rules', group: 'Your money', label: 'Rules', description: 'File and rename automatically' },
  { id: 'fin', group: 'More', label: 'Fin', description: 'What Fin remembers about you' },
  { id: 'help', group: 'More', label: 'Help', description: 'How things work, and what is new' },
  { id: 'admin', group: 'More', label: 'Admin', description: 'User management', adminOnly: true },
];

/**
 * Whether a section may render for this user.
 *
 * Applied to navigation *and* to the resolved section, so `?tab=admin` cannot
 * render admin content for a non-admin even though the request never reaches
 * the server. The server is still the real guard — `require_admin` rejects the
 * endpoints regardless — this only stops the shell drawing something the user
 * has no business seeing.
 */
export const canSeeSection = (section: SettingsSection, isAdmin: boolean): boolean =>
  SECTION_DEFINITIONS.find(definition => definition.id === section)?.adminOnly !== true || isAdmin;

/** Narrow an arbitrary query value to a section this user may open. */
export const resolveSection = (
  raw: string | null | undefined,
  isAdmin: boolean,
): SettingsSection | null => {
  if (!raw) return null;
  // `preferences` held alerts, appearance and automation until December 2026.
  const match = raw === 'preferences' ? 'notifications' : SETTINGS_SECTIONS.find(section => section === raw);
  if (!match) return null;
  return canSeeSection(match, isAdmin) ? match : null;
};

/**
 * Load states, shared by every section that fetches.
 *
 * Two of the three loaders used to swallow their failures — `plaidGetItems`
 * had a bare `catch {}` and `adminGetUsers` had no catch at all — so a failed
 * request rendered as an empty list. "Nothing connected" and "we could not
 * find out" are different facts and now have different states.
 */
export type LoadStatus = 'loading' | 'ready' | 'error';

export interface AsyncCollection<T> {
  status: LoadStatus;
  items: T[];
  reload: () => void;
}

/** A connected Plaid item, as `GET /plaid/items` returns it. */
export interface PlaidItemSummary {
  id: number;
  institution_name: string | null;
  created_at: string;
}

/**
 * One row of `GET /plaid/sync-health`.
 *
 * Two views merged: Fintrack's own record of what it received and did, and
 * Plaid's `/item/get` view of the Item. Almost everything is nullable, and not
 * defensively — the health columns were added long after these connections
 * existed, so a null genuinely means "not recorded", never "never happened".
 * Typing them as optional keeps that distinction visible at every call site.
 *
 * `id` is Fintrack's own `PlaidItem.id`, matching `GET /plaid/items`, and is
 * the only safe way to join the two lists: `institution_name` is nullable and
 * falls back to the literal "Bank" when Plaid's institution lookup fails.
 *
 * Fields deliberately absent from this type even though the endpoint returns
 * them: `registered_webhook` and `webhook_status`. Those describe *this
 * deployment's* configuration, not the bank, and would read identically for
 * every institution — showing them per-connection would blame the bank for an
 * operations problem. `registered_webhook` is also a URL.
 */
export interface PlaidHealthRow {
  id: number;
  institution_name: string | null;
  connected_at: string | null;
  cursor_initialized: boolean;

  /** When Fintrack recorded receiving a webhook, and which code it carried. */
  fintrack_last_webhook_at: string | null;
  fintrack_last_webhook_code: string | null;

  last_sync_at: string | null;
  last_sync_source: string | null;
  last_sync_ok: boolean | null;
  last_sync_error: string | null;
  last_added_count: number | null;
  last_modified_count: number | null;
  last_removed_count: number | null;
  last_success_at?: string | null;
  attention_reason?: string | null;
  attention_action?: 'reconnect' | 'connect' | null;
  stale_days?: number | null;
  new_accounts_at?: string | null;

  /** False when `/item/get` could not be read; absent if never attempted. */
  reachable?: boolean;
  item_error_code?: string | null;
  item_error_type?: string | null;
  login_repair_required?: boolean;
  consent_expiration_time?: string | null;
  plaid_last_successful_update?: string | null;
  plaid_last_failed_update?: string | null;
  plaid_last_webhook_sent_at?: string | null;
  plaid_last_webhook_code?: string | null;
}

/**
 * One row of `GET /plaid/sync-status`.
 *
 * Local columns only — this endpoint makes no Plaid call, which is what makes
 * it safe to poll while a manual sync runs. Everything is nullable because a
 * connection may predate the observability columns entirely.
 */
export interface PlaidSyncStatusRow {
  id: number;
  institution_name: string | null;
  last_sync_at: string | null;
  last_sync_ok: boolean | null;
  last_sync_error: string | null;
  last_sync_source: string | null;
  last_added_count: number | null;
  last_modified_count: number | null;
  last_removed_count: number | null;
  last_success_at?: string | null;
  /** Why the connection needs the user, and since when. Null while it is fine. */
  attention_reason?: string | null;
  attention_since?: string | null;
  /** What fixes it: sign in again, or connect from scratch. */
  attention_action?: 'reconnect' | 'connect' | null;
  /** Whole days without bank data, from three up. */
  stale_days?: number | null;
  /** The bank has an account the user has not shared yet. */
  new_accounts_at?: string | null;
}

/** A user row, as `GET /admin/users` returns it. */
export interface AdminUserSummary {
  id: number;
  username: string;
  email: string;
  is_admin: boolean;
  is_verified: boolean;
  two_factor_enabled?: boolean;
}

export type { Account, Category };
