import { vi } from 'vitest';
import React from 'react';
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react';
import '@testing-library/jest-dom';

/**
 * Settings behaviour, across the 6.0 → 6A boundary.
 *
 * Every assertion written in Phase 6.0 survives here unchanged. What changed is
 * that reaching a control now requires opening its section, because that is the
 * whole point of 6A — so the *navigation* is new, the expectations are not. If
 * a 6.0 expectation had to be weakened to make the refactor pass, the refactor
 * would be wrong; none were.
 *
 * The suite drives both layouts explicitly via `setViewport`, since only one is
 * rendered at a time (see `useIsDesktop`) and jsdom has no `matchMedia` of its
 * own to decide with.
 */

// --- Mocks -------------------------------------------------------------------

const mockUser = { id: 1, username: 'khaza', email: 'khaza@example.com', is_admin: false };
let mockCurrentUser: typeof mockUser & { is_admin: boolean } = { ...mockUser };
const mockLogout = vi.fn();
const mockRefresh = vi.fn();

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({ user: mockCurrentUser, logout: mockLogout, refresh: mockRefresh }),
}));

const mockConfirm = vi.fn().mockResolvedValue(true);
const mockToastSuccess = vi.fn();
const mockToastError = vi.fn();
const mockToastInfo = vi.fn();

vi.mock('../context/ToastContext', () => ({
  useToast: () => ({
    success: mockToastSuccess,
    error: mockToastError,
    info: mockToastInfo,
    confirm: mockConfirm,
  }),
}));

let mockSearchParams = new URLSearchParams();
const mockSetSearchParams = vi.fn();

vi.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/settings' }),
  useNavigate: () => vi.fn(),
  useSearchParams: () => [mockSearchParams, mockSetSearchParams],
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
}));

vi.mock('../components/Navigation', () => ({ default: () => null }));

// Plaid Link pulls a CDN script; the page lazy-mounts it for that reason, and
// it has no place in a unit test.
// Typed to receive the config so tests can drive `onSuccess`/`onExit` exactly
// as react-plaid-link would, which is the only way to exercise the connect
// versus update success branch.
// `vi.mock` factories are hoisted above every import, so anything they
// reference must be hoisted too — otherwise the mocked module is evaluated
// before these constants exist.
const mockUsePlaidLink = vi.hoisted(() => vi.fn((_config?: any) => ({ open: vi.fn(), ready: true })));
vi.mock('react-plaid-link', () => ({
  usePlaidLink: (...args: unknown[]) => mockUsePlaidLink(...(args as [])),
}));

const mockApi = vi.hoisted(() => ({
  getCategories: vi.fn(),
  createCategory: vi.fn(),
  updateCategory: vi.fn(),
  deleteCategory: vi.fn(),
  changePassword: vi.fn(),
  adminGetUsers: vi.fn(),
  adminResetPassword: vi.fn(),
  getPreferences: vi.fn(),
  updatePreferences: vi.fn(),
  plaidCreateLinkToken: vi.fn(),
  plaidCreateUpdateLinkToken: vi.fn(),
  plaidExchangeToken: vi.fn(),
  plaidGetItems: vi.fn(),
  plaidDeleteItem: vi.fn(),
  plaidRemoveItemLocally: vi.fn(),
  plaidSyncAll: vi.fn(),
  plaidReset: vi.fn(),
  plaidRebuildHistory: vi.fn(),
  plaidSyncHealth: vi.fn(),
  plaidSyncStatus: vi.fn(),
  adminGetUsage: vi.fn(),
  adminGetCron: vi.fn(),
  plaidItemReconnected: vi.fn(),
  exportAccountJson: vi.fn(),
  exportTransactionsCsv: vi.fn(),
  deleteMyAccount: vi.fn(),
  getTwoFactorStatus: vi.fn(),
  startTwoFactorSetup: vi.fn(),
  enableTwoFactor: vi.fn(),
  disableTwoFactor: vi.fn(),
  regenerateRecoveryCodes: vi.fn(),
  adminDisableTwoFactor: vi.fn(),
  getRules: vi.fn(),
  createRule: vi.fn(),
  updateRule: vi.fn(),
  deleteRule: vi.fn(),
  previewRule: vi.fn(),
  applyRule: vi.fn(),
  getDevices: vi.fn(),
  signOutDevice: vi.fn(),
  logoutEverywhere: vi.fn(),
  changeEmail: vi.fn(),
  changeUsername: vi.fn(),
  assistantListMemories: vi.fn(),
  assistantDeleteMemory: vi.fn(),
}));
// Vitest builds the mocked namespace from the factory's *own keys*, so the
// Jest-era Proxy (which answered any name lazily) exposed nothing. A plain
// object spread from the hoisted table gives every section the same mock
// instances the tests configure below.
vi.mock('../utils/api', () => ({
  __esModule: true,
  default: { post: vi.fn(), get: vi.fn() },
  ...mockApi,
}));

const mockPush = vi.hoisted(() => ({
  subscribeToPush: vi.fn(),
  unsubscribeFromPush: vi.fn(),
  isPushSupported: vi.fn(),
  hasPushSubscription: vi.fn(),
  sendTestPush: vi.fn(),
}));
vi.mock('../utils/push', () => ({
  subscribeToPush: (...a: unknown[]) => mockPush.subscribeToPush(...a),
  unsubscribeFromPush: (...a: unknown[]) => mockPush.unsubscribeFromPush(...a),
  isPushSupported: () => mockPush.isPushSupported(),
  isPushConfigured: () => true,
  hasPushSubscription: () => mockPush.hasPushSubscription(),
  sendTestPush: () => mockPush.sendTestPush(),
}));

import Settings from './Settings';
import { RESET_CONFIRMATION } from '../features/settings/hooks/usePlaidConnections';

// --- Harness -----------------------------------------------------------------

type Viewport = 'mobile' | 'desktop';

const setViewport = (mode: Viewport) => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: mode === 'desktop' && query.includes('min-width: 1024px'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  });
};

const SYSTEM_CATEGORY = {
  id: 10, user_id: null, name: 'Groceries', type: 'expense',
  color: '#e11', is_system: true, created_at: '',
};
const CUSTOM_CATEGORY = {
  id: 11, user_id: 1, name: 'Bullion', type: 'investment',
  color: '#f97', is_system: false, created_at: '',
};
const CUSTOM_EXPENSE = {
  id: 12, user_id: 1, name: 'Coffee', type: 'expense',
  color: '#abc', is_system: false, created_at: '',
};
const SALARY = {
  id: 13, user_id: 1, name: 'Salary', type: 'income',
  color: '#1e1', is_system: false, created_at: '',
};

const BANK = { id: 5, institution_name: 'Capital One', created_at: '2026-05-31T00:00:00Z' };
const BANK_TWO = { id: 6, institution_name: 'PNC', created_at: '2026-05-31T00:00:00Z' };

const PHONE = { id: 1, device: 'iPhone', created_at: '2026-12-01T00:00:00Z', last_seen_at: '2026-12-01T00:00:00Z', current: true };
const LAPTOP = { id: 2, device: 'Chrome on Windows', created_at: '2026-12-01T00:00:00Z', last_seen_at: '2026-12-01T00:00:00Z', current: false };

/** A `/plaid/sync-status` row. Local columns only — no Plaid call behind it. */
const statusRow = (over: Record<string, unknown> = {}) => ({
  id: BANK.id,
  institution_name: 'Capital One',
  last_sync_at: '2026-08-20T18:00:00Z',
  last_sync_ok: true,
  last_sync_error: null,
  last_sync_source: 'webhook',
  last_added_count: 0,
  last_modified_count: 0,
  last_removed_count: 0,
  ...over,
});

/** A healthy row for BANK. Timestamps are relative so they never go stale. */
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const healthRow = (over: Record<string, unknown> = {}) => ({
  id: BANK.id,
  institution_name: 'Capital One',
  connected_at: '2026-05-31T00:00:00Z',
  cursor_initialized: true,
  fintrack_last_webhook_at: minutesAgo(10),
  fintrack_last_webhook_code: 'SYNC_UPDATES_AVAILABLE',
  last_sync_at: minutesAgo(8),
  last_sync_source: 'webhook',
  last_sync_ok: true,
  last_sync_error: null,
  last_added_count: 3,
  last_modified_count: 0,
  last_removed_count: 0,
  reachable: true,
  item_error_code: null,
  item_error_type: null,
  login_repair_required: false,
  consent_expiration_time: null,
  plaid_last_successful_update: minutesAgo(11),
  plaid_last_failed_update: null,
  plaid_last_webhook_sent_at: minutesAgo(10),
  plaid_last_webhook_code: 'SYNC_UPDATES_AVAILABLE',
  ...over,
});
const OTHER_USER = {
  id: 2, username: 'someone', email: 'someone@example.com',
  is_admin: false, is_verified: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  mockCurrentUser = { ...mockUser };
  mockSearchParams = new URLSearchParams();
  mockConfirm.mockResolvedValue(true);
  mockUsePlaidLink.mockReturnValue({ open: vi.fn(), ready: true });
  mockApi.getCategories.mockResolvedValue({
    data: [SYSTEM_CATEGORY, CUSTOM_EXPENSE, CUSTOM_CATEGORY, SALARY],
  });
  mockApi.getPreferences.mockResolvedValue({
    data: { automatic_categorization_enabled: true, automatic_categorization_effective: true },
  });
  mockApi.updatePreferences.mockImplementation((changes: Record<string, boolean>) =>
    Promise.resolve({
      data: {
        automatic_categorization_enabled: changes.automatic_categorization_enabled,
        automatic_categorization_effective: changes.automatic_categorization_enabled,
      },
    }));
  mockApi.plaidGetItems.mockResolvedValue({ data: [BANK] });
  mockApi.getRules.mockResolvedValue({ data: [] });
  mockApi.getDevices.mockResolvedValue({ data: [PHONE, LAPTOP] });
  mockApi.assistantListMemories.mockResolvedValue({ data: [{ id: 3, content: 'Rent goes up in March' }] });
  mockApi.getTwoFactorStatus.mockResolvedValue({ data: { enabled: false, recovery_codes_remaining: 0 } });
  mockApi.adminGetUsers.mockResolvedValue({ data: [OTHER_USER] });
  mockApi.adminGetUsage.mockResolvedValue({ data: { days: 30, turn_cap: 150, cost_cap_usd: '3.00', users: [] } });
  mockApi.adminGetCron.mockResolvedValue({ data: { jobs: [] } });
  mockApi.plaidItemReconnected.mockResolvedValue({ data: {} });
  mockApi.plaidSyncAll.mockResolvedValue({ data: {} });
  mockApi.plaidReset.mockResolvedValue({ data: { message: 'cleared' } });
  mockApi.plaidRebuildHistory.mockResolvedValue({ data: { message: 'queued' } });
  mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [healthRow()] } });
  mockApi.plaidSyncStatus.mockResolvedValue({ data: { items: [statusRow()] } });
  mockApi.plaidCreateLinkToken.mockResolvedValue({ data: { link_token: 'tok-connect' } });
  mockApi.plaidCreateUpdateLinkToken.mockResolvedValue({ data: { link_token: 'tok-update' } });
  mockApi.plaidExchangeToken.mockResolvedValue({ data: {} });
  mockApi.plaidDeleteItem.mockResolvedValue({ data: { message: 'Bank disconnected.' } });
  mockApi.plaidRemoveItemLocally.mockResolvedValue({
    data: {
      message: 'Connection removed from Fintrack. Plaid removal was not confirmed.',
      remote_removal_confirmed: false,
    },
  });
  sessionStorage.clear();
  mockApi.deleteCategory.mockResolvedValue({});
  mockApi.adminResetPassword.mockResolvedValue({});
  mockPush.isPushSupported.mockReturnValue(true);
  mockPush.hasPushSubscription.mockResolvedValue(false);
  mockPush.subscribeToPush.mockResolvedValue(true);
  mockPush.unsubscribeFromPush.mockResolvedValue(undefined);
  setViewport('desktop');
});

/** Render, then open a section by name. Desktop unless told otherwise. */
const openSettings = async (section?: string, viewport: Viewport = 'desktop') => {
  setViewport(viewport);
  const view = render(<Settings />);
  await waitFor(() => expect(mockApi.getCategories).toHaveBeenCalled());
  if (section) {
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    fireEvent.click(within(nav).getByRole('button', { name: section }));
  }
  return view;
};

// --- Shell and navigation (6A) -----------------------------------------------

describe('Settings shell', () => {
  it('shows section navigation on desktop', async () => {
    await openSettings();
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    ['Account', 'Security', 'Your data', 'Notifications', 'Appearance', 'Connections', 'Categories', 'Rules', 'Fin', 'Help']
      .forEach(label => expect(within(nav).getByRole('button', { name: label })).toBeInTheDocument());
  });

  it('opens on Account by default', async () => {
    await openSettings();
    expect(await screen.findByText('khaza@example.com')).toBeInTheDocument();
  });

  it('marks the open section for assistive technology, not by colour alone', async () => {
    await openSettings();
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    expect(within(nav).getByRole('button', { name: 'Account' })).toHaveAttribute('aria-current', 'page');

    fireEvent.click(within(nav).getByRole('button', { name: 'Categories' }));
    expect(within(nav).getByRole('button', { name: 'Categories' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('button', { name: 'Account' })).not.toHaveAttribute('aria-current');
  });

  it('renders one section at a time, not everything at once', async () => {
    await openSettings();
    // Account is open, so Connections content must not also be mounted.
    expect(screen.queryByRole('button', { name: /sync all now/i })).not.toBeInTheDocument();
  });

  it('renders a single page heading, never one per layout', async () => {
    await openSettings();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });
});

describe('Settings mobile shell', () => {
  it('is a section list, not the whole page', async () => {
    await openSettings(undefined, 'mobile');
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    expect(within(nav).getByRole('button', { name: /Categories/ })).toBeInTheDocument();
    // The long category list must not be on the landing screen.
    expect(screen.queryByText('Groceries')).not.toBeInTheDocument();
  });

  it('summarises what each section holds', async () => {
    await openSettings(undefined, 'mobile');
    expect(await screen.findByText('4 categories')).toBeInTheDocument();
    expect(await screen.findByText('1 connected bank')).toBeInTheDocument();
  });

  it('opens a section when its row is tapped, and can come back', async () => {
    await openSettings(undefined, 'mobile');
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    fireEvent.click(within(nav).getByRole('button', { name: /Categories/ }));

    expect(await screen.findByText('Groceries')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    await waitFor(() => expect(screen.queryByText('Groceries')).not.toBeInTheDocument());
  });
});

// --- Deep links (6A) ---------------------------------------------------------

describe('Settings deep links', () => {
  it('opens the categories section from ?tab=categories', async () => {
    mockSearchParams = new URLSearchParams('tab=categories');
    await openSettings();
    expect(await screen.findByText('Groceries')).toBeInTheDocument();
  });

  it('opens the connections section from ?tab=connections', async () => {
    mockSearchParams = new URLSearchParams('tab=connections');
    await openSettings();
    expect(await screen.findByRole('button', { name: /sync all now/i })).toBeInTheDocument();
  });

  it('opens the admin section for an admin', async () => {
    mockCurrentUser = { ...mockUser, is_admin: true };
    mockSearchParams = new URLSearchParams('tab=admin');
    await openSettings();
    expect(await screen.findByText('someone@example.com')).toBeInTheDocument();
  });

  it('refuses ?tab=admin for a non-admin and falls back to the default', async () => {
    mockSearchParams = new URLSearchParams('tab=admin');
    await openSettings();
    expect(await screen.findByText('khaza@example.com')).toBeInTheDocument();
    expect(screen.queryByText('someone@example.com')).not.toBeInTheDocument();
    expect(mockApi.adminGetUsers).not.toHaveBeenCalled();
  });

  it('falls back safely on an unknown section', async () => {
    mockSearchParams = new URLSearchParams('tab=not-a-section');
    await openSettings();
    expect(await screen.findByText('khaza@example.com')).toBeInTheDocument();
  });

  it('strips the parameter once applied, per the app convention', async () => {
    mockSearchParams = new URLSearchParams('tab=categories');
    await openSettings();
    await waitFor(() => expect(mockSetSearchParams).toHaveBeenCalledWith({}, { replace: true }));
  });
});

// --- Account (6.0 assertions preserved) --------------------------------------

describe('Settings profile', () => {
  it('renders the signed-in identity', async () => {
    await openSettings();
    expect(screen.getByText('khaza')).toBeInTheDocument();
    expect(screen.getByText('khaza@example.com')).toBeInTheDocument();
  });

  it('signs out through the auth context', async () => {
    await openSettings();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(mockLogout).toHaveBeenCalled();
  });
});

describe('Settings password section', () => {
  it('is collapsed until opened, and is a real disclosure', async () => {
    await openSettings('Security');
    const toggle = screen.getByRole('button', { expanded: false });
    expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(screen.getByLabelText('Current password')).toBeInTheDocument();
    expect(screen.getByLabelText('New password')).toBeInTheDocument();
  });

  it('changes the password', async () => {
    mockApi.changePassword.mockResolvedValue({});
    await openSettings('Security');
    fireEvent.click(screen.getByRole('button', { expanded: false }));

    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'OldPass123' } });
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'NewPass1234' } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'NewPass1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change Password' }));

    await waitFor(() => expect(mockApi.changePassword).toHaveBeenCalledWith('OldPass123', 'NewPass1234'));
  });

  it('refuses a mismatched confirmation without calling the API', async () => {
    await openSettings('Security');
    fireEvent.click(screen.getByRole('button', { expanded: false }));

    fireEvent.change(screen.getByLabelText('Current password'), { target: { value: 'OldPass123' } });
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: 'NewPass1234' } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), { target: { value: 'Different123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change Password' }));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('New passwords do not match'));
    expect(mockApi.changePassword).not.toHaveBeenCalled();
  });
});

// --- Preferences (6.0 assertions preserved) ----------------------------------

describe('Settings push toggle', () => {
  const openPreferences = () => openSettings('Notifications');

  it('is OFF when permission was granted but no subscription exists', async () => {
    mockPush.hasPushSubscription.mockResolvedValue(false);
    await openPreferences();

    const toggle = await screen.findByRole('switch', { name: 'Push notifications' });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
    await waitFor(() => expect(toggle).not.toBeDisabled());
  });

  it('is ON when a subscription exists', async () => {
    mockPush.hasPushSubscription.mockResolvedValue(true);
    await openPreferences();

    const toggle = await screen.findByRole('switch', { name: 'Push notifications' });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
  });

  it('does not claim a state while it is still checking', async () => {
    let resolve: (value: boolean) => void = () => {};
    mockPush.hasPushSubscription.mockReturnValue(new Promise<boolean>(r => { resolve = r; }));
    await openPreferences();

    const toggle = await screen.findByRole('switch', { name: 'Push notifications' });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByText('Checking this device…')).toBeInTheDocument();

    resolve(true);
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
  });

  it('subscribes when switched on', async () => {
    await openPreferences();
    const toggle = await screen.findByRole('switch', { name: 'Push notifications' });
    await waitFor(() => expect(toggle).not.toBeDisabled());

    fireEvent.click(toggle);
    await waitFor(() => expect(mockPush.subscribeToPush).toHaveBeenCalled());
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
  });

  it('unsubscribes when switched off', async () => {
    mockPush.hasPushSubscription.mockResolvedValue(true);
    await openPreferences();
    const toggle = await screen.findByRole('switch', { name: 'Push notifications' });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));

    fireEvent.click(toggle);
    await waitFor(() => expect(mockPush.unsubscribeFromPush).toHaveBeenCalled());
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));
  });

  it('says so when the subscription cannot be read', async () => {
    mockPush.hasPushSubscription.mockRejectedValue(new Error('no service worker'));
    await openPreferences();
    expect(await screen.findByText('Could not check this device')).toBeInTheDocument();
  });
});

// --- Category Manager (6B) ---------------------------------------------------
// Every Phase 6.0 assertion is still here; what changed is the shape of the UI
// they reach through. Creating and editing happen in a sheet, and a row's
// actions live behind an overflow menu instead of two permanent buttons.

describe('Settings categories', () => {
  const openCategories = () => openSettings('Categories');

  const openRowMenu = async (name: string) => {
    fireEvent.click(await screen.findByRole('button', { name: `${name} actions` }));
    return screen.getByRole('menu', { name: `${name} actions` });
  };

  it('counts each type on its tab', async () => {
    await openCategories();
    expect(await screen.findByRole('tab', { name: /expense\s*2/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /income\s*1/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /investment\s*1/ })).toBeInTheDocument();
  });

  it('shows only the selected tab, and says which is selected', async () => {
    await openCategories();
    expect(await screen.findByText('Groceries')).toBeInTheDocument();
    expect(screen.queryByText('Bullion')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /expense/ })).toHaveAttribute('aria-selected', 'true');

    fireEvent.click(screen.getByRole('tab', { name: /investment/ }));
    expect(screen.getByText('Bullion')).toBeInTheDocument();
    expect(screen.queryByText('Groceries')).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /investment/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('lets the user change the categories Fintrack started them with', async () => {
    await openCategories();
    expect(await screen.findByText('Groceries')).toBeInTheDocument();
    const menu = await openRowMenu('Groceries');
    expect(within(menu).getByRole('menuitem', { name: 'Edit' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
  });

  it('offers Edit and Delete on a category the user owns', async () => {
    await openCategories();
    const menu = await openRowMenu('Coffee');
    expect(within(menu).getByRole('menuitem', { name: 'Edit' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
  });

  // --- Search ---------------------------------------------------------------

  it('filters the open type, case-insensitively', async () => {
    await openCategories();
    await screen.findByText('Groceries');

    fireEvent.change(screen.getByLabelText('Search categories'), { target: { value: 'cof' } });
    expect(screen.getByText('Coffee')).toBeInTheDocument();
    expect(screen.queryByText('Groceries')).not.toBeInTheDocument();
  });

  it('trims the query', async () => {
    await openCategories();
    await screen.findByText('Groceries');
    fireEvent.change(screen.getByLabelText('Search categories'), { target: { value: '  COFFEE  ' } });
    expect(screen.getByText('Coffee')).toBeInTheDocument();
  });

  it('never searches across types', async () => {
    await openCategories();
    await screen.findByText('Groceries');
    // "Bullion" exists, but under investment.
    fireEvent.change(screen.getByLabelText('Search categories'), { target: { value: 'bullion' } });
    expect(screen.queryByText('Bullion')).not.toBeInTheDocument();
  });

  it('names the type and the query when nothing matches', async () => {
    await openCategories();
    await screen.findByText('Groceries');
    fireEvent.change(screen.getByLabelText('Search categories'), { target: { value: 'travel' } });
    expect(screen.getByText(/No expense categories match/)).toHaveTextContent('travel');
  });

  it('reports how many are shown without changing the totals', async () => {
    await openCategories();
    await screen.findByText('Groceries');
    fireEvent.change(screen.getByLabelText('Search categories'), { target: { value: 'cof' } });

    expect(screen.getByText('1 of 2 shown')).toBeInTheDocument();
    // The tab badge still reports the real total.
    expect(screen.getByRole('tab', { name: /expense\s*2/ })).toBeInTheDocument();
  });

  it('does not hit the API while typing', async () => {
    await openCategories();
    await screen.findByText('Groceries');
    const before = mockApi.getCategories.mock.calls.length;

    const field = screen.getByLabelText('Search categories');
    ['c', 'co', 'cof'].forEach(value => fireEvent.change(field, { target: { value } }));

    expect(mockApi.getCategories.mock.calls.length).toBe(before);
  });

  // --- Create ---------------------------------------------------------------

  it('opens a sheet naming the type being created', async () => {
    await openCategories();
    fireEvent.click(await screen.findByRole('button', { name: '+ New' }));
    expect(await screen.findByText('New expense category')).toBeInTheDocument();
  });

  it('creates on the open tab', async () => {
    mockApi.createCategory.mockResolvedValue({});
    await openCategories();
    fireEvent.click(await screen.findByRole('button', { name: '+ New' }));

    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Coffee Beans' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create category' }));

    await waitFor(() => expect(mockApi.createCategory).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Coffee Beans', type: 'expense' }),
    ));
  });

  it('creates under the tab the user is on, not always expense', async () => {
    mockApi.createCategory.mockResolvedValue({});
    await openCategories();
    fireEvent.click(await screen.findByRole('tab', { name: /investment/ }));
    fireEvent.click(screen.getByRole('button', { name: '+ New' }));

    expect(await screen.findByText('New investment category')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Silver' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create category' }));

    await waitFor(() => expect(mockApi.createCategory).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Silver', type: 'investment' }),
    ));
  });

  it('trims the name before submitting', async () => {
    mockApi.createCategory.mockResolvedValue({});
    await openCategories();
    fireEvent.click(await screen.findByRole('button', { name: '+ New' }));

    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: '  Coffee Beans  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create category' }));

    await waitFor(() => expect(mockApi.createCategory).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Coffee Beans' }),
    ));
  });

  it('sends the chosen colour', async () => {
    mockApi.createCategory.mockResolvedValue({});
    await openCategories();
    fireEvent.click(await screen.findByRole('button', { name: '+ New' }));

    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Coffee Beans' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use #10b981 for this category' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create category' }));

    await waitFor(() => expect(mockApi.createCategory).toHaveBeenCalledWith(
      expect.objectContaining({ color: '#10b981' }),
    ));
  });

  it('marks the selected colour, not by appearance alone', async () => {
    await openCategories();
    fireEvent.click(await screen.findByRole('button', { name: '+ New' }));
    const swatch = await screen.findByRole('button', { name: 'Use #10b981 for this category' });

    fireEvent.click(swatch);
    expect(swatch).toHaveAttribute('aria-pressed', 'true');
  });

  it('cannot submit an empty name', async () => {
    await openCategories();
    fireEvent.click(await screen.findByRole('button', { name: '+ New' }));
    expect(await screen.findByRole('button', { name: 'Create category' })).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: 'Create category' })).toBeDisabled();
  });

  it('shows a duplicate-name error against the field, not as a toast', async () => {
    mockApi.createCategory.mockRejectedValue({
      response: { data: { detail: 'You already have a expense category called "Groceries".' } },
    });
    await openCategories();
    fireEvent.click(await screen.findByRole('button', { name: '+ New' }));

    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Groceries' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create category' }));

    const error = await screen.findByRole('alert');
    expect(error).toHaveTextContent('You already have a expense category called "Groceries".');
    // The sheet stays open so the name can be corrected.
    expect(screen.getByLabelText('Name')).toBeInTheDocument();
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('associates the error with the name field', async () => {
    mockApi.createCategory.mockRejectedValue({
      response: { data: { detail: 'You already have a expense category called "Groceries".' } },
    });
    await openCategories();
    fireEvent.click(await screen.findByRole('button', { name: '+ New' }));
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Groceries' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create category' }));

    await screen.findByRole('alert');
    const field = screen.getByLabelText('Name');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAttribute('aria-describedby', 'category-form-error');
  });

  it('clears the error as soon as the name is edited', async () => {
    mockApi.createCategory.mockRejectedValue({
      response: { data: { detail: 'You already have a expense category called "Groceries".' } },
    });
    await openCategories();
    fireEvent.click(await screen.findByRole('button', { name: '+ New' }));
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Groceries' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create category' }));
    await screen.findByRole('alert');

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Groceries 2' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  // --- Edit -----------------------------------------------------------------

  it('edits a category the user owns', async () => {
    mockApi.updateCategory.mockResolvedValue({});
    await openCategories();
    const menu = await openRowMenu('Coffee');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Edit' }));

    expect(await screen.findByText('Edit expense category')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Espresso' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(mockApi.updateCategory).toHaveBeenCalledWith(
      CUSTOM_EXPENSE.id, expect.objectContaining({ name: 'Espresso' }),
    ));
  });

  it('prefills the existing name and colour', async () => {
    await openCategories();
    const menu = await openRowMenu('Coffee');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Edit' }));

    expect(await screen.findByLabelText('Name')).toHaveValue('Coffee');
    // '#abc' is not a preset, so the sheet says it is keeping the current one
    // rather than silently showing an unselected palette.
    expect(screen.getByText('Keeping its current color')).toBeInTheDocument();
  });

  it('shows a duplicate error when renaming onto another category', async () => {
    mockApi.updateCategory.mockRejectedValue({
      response: { data: { detail: 'You already have a expense category called "Groceries".' } },
    });
    await openCategories();
    const menu = await openRowMenu('Coffee');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Edit' }));

    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Groceries' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('You already have');
  });

  it('never offers to change the type', async () => {
    await openCategories();
    const menu = await openRowMenu('Coffee');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Edit' }));

    await screen.findByLabelText('Name');
    // Exact match: the tablist behind the sheet is labelled "Category type",
    // which a loose /type/i would match and make this assertion meaningless.
    expect(screen.queryByLabelText('Type')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  // --- Delete ---------------------------------------------------------------

  it('confirms before deleting, and names the consequence exactly', async () => {
    await openCategories();
    const menu = await openRowMenu('Coffee');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete' }));

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    const [message, options] = mockConfirm.mock.calls[0];
    expect(message).toMatch(/become uncategorized/i);
    expect(message).toMatch(/not deleted/i);
    expect(message).toMatch(/not moved to another category/i);
    expect(message).toMatch(/cannot be undone/i);
    expect(options).toEqual(expect.objectContaining({ danger: true }));

    await waitFor(() => expect(mockApi.deleteCategory).toHaveBeenCalledWith(CUSTOM_EXPENSE.id));
  });

  it('does not delete when the confirm is declined', async () => {
    mockConfirm.mockResolvedValue(false);
    await openCategories();
    const menu = await openRowMenu('Coffee');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete' }));

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    expect(mockApi.deleteCategory).not.toHaveBeenCalled();
  });

  it('reloads the list after a delete', async () => {
    await openCategories();
    const before = mockApi.getCategories.mock.calls.length;
    const menu = await openRowMenu('Coffee');
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete' }));

    await waitFor(() => expect(mockApi.deleteCategory).toHaveBeenCalled());
    await waitFor(() =>
      expect(mockApi.getCategories.mock.calls.length).toBeGreaterThan(before));
  });

  // --- Keyboard and load states --------------------------------------------

  it('closes the row menu on Escape and returns focus to its trigger', async () => {
    await openCategories();
    const trigger = await screen.findByRole('button', { name: 'Coffee actions' });
    fireEvent.click(trigger);
    expect(screen.getByRole('menu', { name: 'Coffee actions' })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it('announces the row menu as a menu', async () => {
    await openCategories();
    const trigger = await screen.findByRole('button', { name: 'Coffee actions' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
  });

  it('surfaces a category load failure without pretending the list is empty', async () => {
    mockApi.getCategories.mockRejectedValue(new Error('boom'));
    await openSettings('Categories');
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not be loaded/i);
  });

  it('retries the load when asked', async () => {
    mockApi.getCategories.mockRejectedValueOnce(new Error('boom'));
    await openSettings('Categories');
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Groceries')).toBeInTheDocument();
  });
});

// --- Connections (6.0 assertions preserved) ----------------------------------

describe('Settings connected banks', () => {
  const openConnections = () => openSettings('Connections');

  it('lists connected institutions', async () => {
    await openConnections();
    expect(await screen.findByText('Capital One')).toBeInTheDocument();
  });

  it('offers Sync all now and requests a sync', async () => {
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /sync all now/i }));
    await waitFor(() => expect(mockApi.plaidSyncAll).toHaveBeenCalled());
  });

  it('confirms before disconnecting', async () => {
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /disconnect/i }));
    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    await waitFor(() => expect(mockApi.plaidDeleteItem).toHaveBeenCalledWith(BANK.id));
  });

  it('does not render a failed load as "no banks connected"', async () => {
    mockApi.plaidGetItems.mockRejectedValue(new Error('boom'));
    await openConnections();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/could not be loaded/i);
    expect(alert).toHaveTextContent(/does not mean they are disconnected/i);
    expect(screen.queryByText('No banks connected yet')).not.toBeInTheDocument();
  });

  it('distinguishes a genuinely empty list from a failure', async () => {
    mockApi.plaidGetItems.mockResolvedValue({ data: [] });
    await openConnections();
    expect(await screen.findByText('No banks connected yet')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('hides Sync Now when there is nothing to sync', async () => {
    mockApi.plaidGetItems.mockResolvedValue({ data: [] });
    await openConnections();
    await screen.findByText('No banks connected yet');
    expect(screen.queryByRole('button', { name: /sync all now/i })).not.toBeInTheDocument();
  });
});

// --- Disconnect, and the escape hatch when it cannot succeed (6C-5) ----------
// The server no longer deletes its record when `/item/remove` fails, so the UI
// must not behave as though it did. These tests exist to keep the failed case
// visible: the card stays, the wording says nothing changed, and the only way
// to reach the local-only removal is to have actually tried the honest one.

const REMOTE_FAILURE = {
  response: { data: { detail: 'Could not disconnect this bank with Plaid. Nothing was changed — try again.' } },
};

describe('Settings disconnect', () => {
  const openConnections = () => openSettings('Connections');
  const disconnectButton = () => screen.findByRole('button', { name: /^disconnect capital one$/i });
  const escapeHatch = () => screen.queryByRole('button', { name: /remove from fintrack anyway/i });
  /** The card for one bank, so an assertion cannot drift onto its neighbour. */
  const cardFor = (bank: string) => {
    const card = screen.getAllByRole('listitem')
      .find(entry => within(entry).queryByText(bank) !== null);
    if (!card) throw new Error(`No card rendered for ${bank}`);
    return card;
  };

  it('says what a disconnect keeps before asking', async () => {
    await openConnections();
    fireEvent.click(await disconnectButton());

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    const [message] = mockConfirm.mock.calls[0];
    expect(message).toMatch(/capital one/i);
    expect(message).toMatch(/stop receiving new transactions/i);
    // The old copy promised only that transactions survived. Categories do too,
    // and that is the difference between Disconnect and Reset.
    expect(message).toMatch(/categories/i);
  });

  it('does not disconnect when the confirm is declined', async () => {
    mockConfirm.mockResolvedValue(false);
    await openConnections();
    fireEvent.click(await disconnectButton());

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    expect(mockApi.plaidDeleteItem).not.toHaveBeenCalled();
    expect(await screen.findByText('Capital One')).toBeInTheDocument();
  });

  it('removes the card when Plaid confirms the removal', async () => {
    await openConnections();
    fireEvent.click(await disconnectButton());

    await waitFor(() => expect(mockApi.plaidDeleteItem).toHaveBeenCalledWith(BANK.id));
    await waitFor(() => expect(screen.queryByText('Capital One')).not.toBeInTheDocument());
    expect(mockToastSuccess).toHaveBeenCalledWith('Bank disconnected');
  });

  it('keeps the connection when Plaid refuses, and says nothing changed', async () => {
    mockApi.plaidDeleteItem.mockRejectedValue(REMOTE_FAILURE);
    await openConnections();
    fireEvent.click(await disconnectButton());

    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    // The server's own sentence, not a generic "Failed to disconnect".
    expect(mockToastError.mock.calls[0][0]).toMatch(/nothing was changed/i);
    expect(mockToastSuccess).not.toHaveBeenCalled();
    // The bank is still connected, so it is still listed.
    expect(await screen.findByText('Capital One')).toBeInTheDocument();
  });

  it('never falls back to a local-only removal on its own', async () => {
    mockApi.plaidDeleteItem.mockRejectedValue(REMOTE_FAILURE);
    await openConnections();
    fireEvent.click(await disconnectButton());

    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(mockApi.plaidRemoveItemLocally).not.toHaveBeenCalled();
  });

  it('does not offer the escape hatch before a disconnect has failed', async () => {
    await openConnections();
    await screen.findByText('Capital One');
    expect(escapeHatch()).not.toBeInTheDocument();
  });

  it('offers the escape hatch only on the connection that failed', async () => {
    mockApi.plaidGetItems.mockResolvedValue({ data: [BANK, BANK_TWO] });
    mockApi.plaidDeleteItem.mockRejectedValue(REMOTE_FAILURE);
    await openConnections();
    fireEvent.click(await disconnectButton());

    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    const hatches = await screen.findAllByRole('button', { name: /remove from fintrack anyway/i });
    expect(hatches).toHaveLength(1);
    // And it belongs to Capital One, not to PNC.
    expect(within(cardFor('Capital One'))
      .getByRole('button', { name: /remove from fintrack anyway/i })).toBeInTheDocument();
    expect(within(cardFor('PNC'))
      .queryByRole('button', { name: /remove from fintrack anyway/i })).not.toBeInTheDocument();
  });

  it('states the live consequence in the card, not only in the dialog', async () => {
    mockApi.plaidDeleteItem.mockRejectedValue(REMOTE_FAILURE);
    await openConnections();
    fireEvent.click(await disconnectButton());

    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    const card = cardFor('Capital One');
    expect(card).toHaveTextContent(/only removes it from Fintrack/i);
    expect(card).toHaveTextContent(/may stay active at Plaid/i);
    expect(card).toHaveTextContent(/try disconnect again first/i);
  });

  it('warns that Plaid removal is not confirmed before removing locally', async () => {
    mockApi.plaidDeleteItem.mockRejectedValue(REMOTE_FAILURE);
    await openConnections();
    fireEvent.click(await disconnectButton());
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());

    mockConfirm.mockClear();
    fireEvent.click(escapeHatch() as HTMLElement);

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    const [message, options] = mockConfirm.mock.calls[0];
    expect(message).toMatch(/could not confirm with plaid/i);
    expect(message).toMatch(/only removes it from fintrack/i);
    // Where to actually revoke the access this cannot revoke.
    expect(message).toMatch(/my\.plaid\.com/i);
    expect(message).toMatch(/cannot be undone/i);
    expect(options).toMatchObject({ danger: true });
  });

  it('does not remove locally when that confirm is declined', async () => {
    mockApi.plaidDeleteItem.mockRejectedValue(REMOTE_FAILURE);
    await openConnections();
    fireEvent.click(await disconnectButton());
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());

    mockConfirm.mockResolvedValue(false);
    fireEvent.click(escapeHatch() as HTMLElement);

    await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(2));
    expect(mockApi.plaidRemoveItemLocally).not.toHaveBeenCalled();
    expect(await screen.findByText('Capital One')).toBeInTheDocument();
  });

  it('removes locally and reports that Plaid was not confirmed', async () => {
    mockApi.plaidDeleteItem.mockRejectedValue(REMOTE_FAILURE);
    await openConnections();
    fireEvent.click(await disconnectButton());
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());

    fireEvent.click(escapeHatch() as HTMLElement);

    await waitFor(() => expect(mockApi.plaidRemoveItemLocally).toHaveBeenCalledWith(BANK.id));
    await waitFor(() => expect(screen.queryByText('Capital One')).not.toBeInTheDocument());
    // Not `success`: this outcome is not the same outcome as a disconnect.
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastInfo).toHaveBeenCalledWith(
      expect.stringMatching(/plaid removal was not confirmed/i),
    );
  });

  it('keeps the card when even the local removal fails', async () => {
    mockApi.plaidDeleteItem.mockRejectedValue(REMOTE_FAILURE);
    mockApi.plaidRemoveItemLocally.mockRejectedValue(new Error('boom'));
    await openConnections();
    fireEvent.click(await disconnectButton());
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());

    fireEvent.click(escapeHatch() as HTMLElement);

    await waitFor(() => expect(mockApi.plaidRemoveItemLocally).toHaveBeenCalled());
    expect(await screen.findByText('Capital One')).toBeInTheDocument();
  });

  it('clears the escape hatch when a retried disconnect succeeds', async () => {
    mockApi.plaidDeleteItem.mockRejectedValueOnce(REMOTE_FAILURE);
    await openConnections();
    fireEvent.click(await disconnectButton());
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(escapeHatch()).toBeInTheDocument();

    fireEvent.click(await disconnectButton());

    await waitFor(() => expect(screen.queryByText('Capital One')).not.toBeInTheDocument());
    expect(escapeHatch()).not.toBeInTheDocument();
    expect(mockApi.plaidRemoveItemLocally).not.toHaveBeenCalled();
  });
});

// --- Reset (6.0 assertions preserved) ----------------------------------------

describe('Settings reset', () => {
  const openConnections = () => openSettings('Connections');

  it('uses the app confirm, not a blocking browser dialog', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm');
    await openConnections();

    fireEvent.click(await screen.findByRole('button', { name: /reset & start fresh/i }));

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    expect(nativeConfirm).not.toHaveBeenCalled();
    nativeConfirm.mockRestore();
  });

  it('states the full cost before calling the endpoint', async () => {
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /reset & start fresh/i }));

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    const [message, options] = mockConfirm.mock.calls[0];
    expect(message).toBe(RESET_CONFIRMATION);
    expect(message).toMatch(/deletes every transaction imported/i);
    expect(message).toMatch(/disconnects all connected banks/i);
    expect(message).toMatch(/loses the categories/i);
    expect(message).toMatch(/cannot be undone/i);
    // And it must not imply manual entries are at risk.
    expect(message).toMatch(/added\s+yourself are not affected/i);
    expect(options).toEqual(expect.objectContaining({ danger: true }));

    await waitFor(() => expect(mockApi.plaidReset).toHaveBeenCalled());
  });

  it('does not reset when the confirm is declined', async () => {
    mockConfirm.mockResolvedValue(false);
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /reset & start fresh/i }));

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    expect(mockApi.plaidReset).not.toHaveBeenCalled();
  });
});

// --- Plaid Link lazy mount ---------------------------------------------------

describe('Plaid Link launcher', () => {
  it('is not mounted until the user starts connecting', async () => {
    // Mounting `usePlaidLink` eagerly pulls Plaid's CDN script and a persistent
    // preload iframe, which breaks PWA rendering on iOS/Android. The cost is in
    // the hook, so gating `open()` is not a substitute for gating the mount.
    await openSettings('Connections');
    await screen.findByText('Capital One');
    expect(mockUsePlaidLink).not.toHaveBeenCalled();
    expect(mockApi.plaidCreateLinkToken).not.toHaveBeenCalled();
  });

  it('mounts only once Connect Bank is pressed', async () => {
    await openSettings('Connections');
    fireEvent.click(await screen.findByRole('button', { name: /connect bank/i }));
    await waitFor(() => expect(mockUsePlaidLink).toHaveBeenCalled());
  });
});

// --- Admin (6.0 assertions preserved) ----------------------------------------

describe('Settings admin section', () => {
  it('is absent for a normal user, and does not request the user list', async () => {
    await openSettings();
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    expect(within(nav).queryByRole('button', { name: 'Admin' })).not.toBeInTheDocument();
    expect(mockApi.adminGetUsers).not.toHaveBeenCalled();
  });

  it('is present for an admin', async () => {
    mockCurrentUser = { ...mockUser, is_admin: true };
    await openSettings('Admin');
    expect(await screen.findByText('someone@example.com')).toBeInTheDocument();
  });

  it('confirms, then requests a reset email for the chosen user', async () => {
    mockCurrentUser = { ...mockUser, is_admin: true };
    await openSettings('Admin');

    fireEvent.click(await screen.findByRole('button', { name: /reset pw/i }));

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    // The copy must keep saying "email" — an admin never sets a password here.
    expect(mockConfirm.mock.calls[0][0]).toMatch(/reset email/i);
    await waitFor(() => expect(mockApi.adminResetPassword).toHaveBeenCalledWith(OTHER_USER.id));
  });

  it('does not render a failed user load as "no users"', async () => {
    mockCurrentUser = { ...mockUser, is_admin: true };
    mockApi.adminGetUsers.mockRejectedValue(new Error('boom'));
    await openSettings('Admin');

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not be loaded/i);
    expect(screen.queryByText('No users found')).not.toBeInTheDocument();
  });
});

// --- Accessibility -----------------------------------------------------------

describe('Settings accessibility', () => {
  it('announces the category loading state', async () => {
    mockApi.getCategories.mockReturnValue(new Promise(() => {}));
    setViewport('desktop');
    render(<Settings />);
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    fireEvent.click(within(nav).getByRole('button', { name: 'Categories' }));

    const status = await screen.findByRole('status');
    expect(within(status).getByText('Loading categories')).toBeInTheDocument();
  });

  it('announces the connections loading state', async () => {
    mockApi.plaidGetItems.mockReturnValue(new Promise(() => {}));
    await openSettings('Connections');
    const status = await screen.findByRole('status');
    expect(within(status).getByText('Loading connected banks')).toBeInTheDocument();
  });

  it('gives every section nav entry a real button', async () => {
    await openSettings();
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    within(nav).getAllByRole('button').forEach(button => {
      expect(button.tagName).toBe('BUTTON');
    });
  });
});


// --- Connection health (6C-2) ------------------------------------------------
// Read-only diagnostics layered over the bank list. The list itself comes from
// `/plaid/items`, a plain database read; health comes from `/plaid/sync-health`,
// which makes one live Plaid `/item/get` per Item and therefore must never run
// on a Settings page load.

describe('Settings connection health', () => {
  const openConnections = () => openSettings('Connections');

  it('does not request health when Settings opens', async () => {
    await openSettings();
    // Account is the default section; the diagnostics belong to Connections.
    await screen.findByText('khaza@example.com');
    expect(mockApi.plaidSyncHealth).not.toHaveBeenCalled();
  });

  it('requests health only once Connections is opened', async () => {
    await openConnections();
    await waitFor(() => expect(mockApi.plaidSyncHealth).toHaveBeenCalled());
  });

  it('does not request health again when another section is opened', async () => {
    await openSettings('Categories');
    await screen.findByText('Groceries');
    expect(mockApi.plaidSyncHealth).not.toHaveBeenCalled();
  });

  it('shows a healthy connection', async () => {
    await openConnections();
    expect(await screen.findByText('Healthy')).toBeInTheDocument();
    expect(screen.getByText(/Last synced 8 minutes ago/)).toBeInTheDocument();
  });

  it('shows a connection that needs re-authentication, and says what to do', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({
      data: { items: [healthRow({ login_repair_required: true })] },
    });
    await openConnections();

    expect(await screen.findByText('Needs attention')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/sign in again/i);
  });

  it('shows a sync issue without dumping the raw error into the card', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({
      data: { items: [healthRow({ last_sync_ok: false, last_sync_error: 'RuntimeError: boom at 0xdeadbeef' })] },
    });
    await openConnections();

    expect(await screen.findByText('Sync issue')).toBeInTheDocument();
    expect(screen.queryByText(/0xdeadbeef/)).not.toBeInTheDocument();
  });

  it('shows an unreachable item as unavailable rather than broken', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({
      data: { items: [{ id: BANK.id, institution_name: 'Capital One', connected_at: null, cursor_initialized: true, fintrack_last_webhook_at: null, fintrack_last_webhook_code: null, last_sync_at: null, last_sync_source: null, last_sync_ok: null, last_sync_error: null, last_added_count: null, last_modified_count: null, last_removed_count: null, reachable: false, detail: 'RuntimeError: unreachable' }] },
    });
    await openConnections();

    expect(await screen.findByText('Status unavailable')).toBeInTheDocument();
  });

  it('renders null observability fields as not recorded, never as "never"', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({
      data: { items: [healthRow({ last_sync_at: null, last_sync_ok: null, fintrack_last_webhook_at: null })] },
    });
    await openConnections();

    expect(await screen.findByText('Last sync not recorded yet')).toBeInTheDocument();
    expect(screen.queryByText(/never synced/i)).not.toBeInTheDocument();
    // A legacy connection with an established cursor is still healthy.
    expect(screen.getByText('Healthy')).toBeInTheDocument();
  });

  it('joins health to banks by id, not by institution name', async () => {
    // Both banks are called "Bank" — the real fallback when Plaid's institution
    // lookup fails — so only the ids can tell them apart.
    mockApi.plaidGetItems.mockResolvedValue({
      data: [{ ...BANK, institution_name: 'Bank' }, { ...BANK_TWO, institution_name: 'Bank' }],
    });
    mockApi.plaidSyncHealth.mockResolvedValue({
      data: {
        items: [
          healthRow({ id: BANK.id, institution_name: 'Bank', login_repair_required: true }),
          healthRow({ id: BANK_TWO.id, institution_name: 'Bank' }),
        ],
      },
    });
    await openConnections();

    expect(await screen.findByText('Needs attention')).toBeInTheDocument();
    expect(screen.getByText('Healthy')).toBeInTheDocument();
  });

  it('still lists every bank when health fails entirely', async () => {
    mockApi.plaidSyncHealth.mockRejectedValue(new Error('boom'));
    await openConnections();

    expect(await screen.findByText('Capital One')).toBeInTheDocument();
    expect(screen.getByText(/status could not be checked/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
  });

  it('retries health without reloading the bank list', async () => {
    mockApi.plaidSyncHealth.mockRejectedValueOnce(new Error('boom'));
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('Healthy')).toBeInTheDocument();
  });

  it('does not let one missing health row hide the other bank', async () => {
    mockApi.plaidGetItems.mockResolvedValue({ data: [BANK, BANK_TWO] });
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [healthRow({ id: BANK.id })] } });
    await openConnections();

    expect(await screen.findByText('Capital One')).toBeInTheDocument();
    expect(screen.getByText('PNC')).toBeInTheDocument();
    expect(screen.getByText('Healthy')).toBeInTheDocument();
    expect(screen.getByText('Status unknown')).toBeInTheDocument();
  });

  it('mentions a delivery delay without calling the connection broken', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({
      data: { items: [healthRow({
        plaid_last_webhook_sent_at: minutesAgo(180),
        fintrack_last_webhook_at: null,
        last_sync_at: minutesAgo(400),
      })] },
    });
    await openConnections();

    expect(await screen.findByText(/updates may be delayed/i)).toBeInTheDocument();
    expect(screen.getByText('Healthy')).toBeInTheDocument();
  });
});

describe('Settings connection details', () => {
  const openConnections = () => openSettings('Connections');

  it('is collapsed until opened, and is a real disclosure', async () => {
    await openConnections();
    const toggle = await screen.findByRole('button', { name: /details/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Last update from your bank')).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Last update from your bank')).toBeInTheDocument();
  });

  it('translates the sync source rather than showing the raw value', async () => {
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /details/i }));
    expect(screen.getByText('Your bank')).toBeInTheDocument();
    expect(screen.queryByText('webhook')).not.toBeInTheDocument();
  });

  it('shows the sanitized error only when the sync actually failed', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({
      data: { items: [healthRow({ last_sync_ok: false, last_sync_error: 'HTTPException: Plaid returned an error' })] },
    });
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /details/i }));

    expect(screen.getByText('HTTPException: Plaid returned an error')).toBeInTheDocument();
  });

  it('never renders deployment diagnostics or identifiers', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({
      data: { items: [healthRow({
        registered_webhook: 'https://api.example.com/plaid/webhook',
        webhook_status: 'mismatched',
      })] },
    });
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /details/i }));

    const body = document.body.textContent ?? '';
    expect(body).not.toContain('https://api.example.com/plaid/webhook');
    expect(body).not.toContain('mismatched');
    expect(body).not.toMatch(/access[-_ ]?token/i);
    expect(body).not.toMatch(/cursor:/i);
  });
});

describe('Settings connections guidance', () => {
  it('explains that syncing is automatic and that pending purchases lag', async () => {
    await openSettings('Connections');
    const note = await screen.findByText(/checks again every night/i);
    expect(note).toHaveTextContent(/finish pending at your bank/i);
  });

  it('keeps the existing actions working', async () => {
    await openSettings('Connections');

    fireEvent.click(await screen.findByRole('button', { name: /sync all now/i }));
    await waitFor(() => expect(mockApi.plaidSyncAll).toHaveBeenCalled());

    expect(screen.getByRole('button', { name: /connect bank/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /disconnect/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /reset & start fresh/i })).toBeInTheDocument();
  });
});


// --- Honest Sync Now (6C-3) --------------------------------------------------
// `POST /plaid/sync` queues background work and returns before Plaid is
// contacted, so its 200 means "requested". Completion is established by
// watching `/plaid/sync-status` — local columns, no Plaid call — until each
// connection's `last_sync_at` advances past a baseline taken beforehand.

describe('Settings sync now', () => {
  const BASE = '2026-08-20T18:00:00Z';
  const LATER = '2026-08-20T18:09:00Z';

  const openConnections = () => openSettings('Connections');

  /** Flush the microtasks an async chain needs, without advancing the clock. */
  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const pressSync = async () => {
    const button = await screen.findByRole('button', { name: /sync all now/i });
    fireEvent.click(button);
    // `start()` reads the baseline and POSTs before scheduling the first poll;
    // ticking the clock before those settle would find no timer at all.
    await flush();
    return button;
  };

  /** Advance past one poll interval and let that poll's promises resolve. */
  const tick = async () => {
    await act(async () => {
      vi.advanceTimersByTime(4_000);
    });
    await flush();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    mockApi.plaidSyncStatus.mockResolvedValue({ data: { items: [statusRow({ last_sync_at: BASE })] } });
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('starts idle', async () => {
    await openConnections();
    expect(await screen.findByRole('button', { name: 'Sync all now' })).toBeEnabled();
    expect(screen.queryByText(/sync complete/i)).not.toBeInTheDocument();
  });

  it('takes a baseline before requesting the sync', async () => {
    await openConnections();
    await pressSync();

    await waitFor(() => expect(mockApi.plaidSyncAll).toHaveBeenCalled());
    const statusCallOrder = mockApi.plaidSyncStatus.mock.invocationCallOrder[0];
    const syncCallOrder = mockApi.plaidSyncAll.mock.invocationCallOrder[0];
    expect(statusCallOrder).toBeLessThan(syncCallOrder);
  });

  it('does not claim completion just because the POST returned', async () => {
    await openConnections();
    await pressSync();

    await waitFor(() => expect(mockApi.plaidSyncAll).toHaveBeenCalled());
    // The timestamp has not moved, so nothing has finished.
    expect(screen.queryByText(/sync complete/i)).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /checking for updates/i })).toBeDisabled();
  });

  it('never polls sync-health to detect completion', async () => {
    await openConnections();
    const healthCallsBefore = mockApi.plaidSyncHealth.mock.calls.length;
    await pressSync();
    await tick();
    await tick();

    // Health costs a live Plaid /item/get per Item; polling it would be the bug.
    expect(mockApi.plaidSyncHealth.mock.calls.length).toBe(healthCallsBefore);
    expect(mockApi.plaidSyncStatus.mock.calls.length).toBeGreaterThan(1);
  });

  it('completes once the timestamp advances, and reports what arrived', async () => {
    await openConnections();
    await pressSync();

    mockApi.plaidSyncStatus.mockResolvedValue({
      data: { items: [statusRow({ last_sync_at: LATER, last_added_count: 3 })] },
    });
    await tick();

    expect(await screen.findByText('Sync complete · 3 new')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sync all now' })).toBeEnabled();
  });

  it('says "no new posted transactions" rather than implying everything matches', async () => {
    await openConnections();
    await pressSync();
    mockApi.plaidSyncStatus.mockResolvedValue({
      data: { items: [statusRow({ last_sync_at: LATER, last_added_count: 0 })] },
    });
    await tick();

    expect(await screen.findByText(/no new posted transactions/i)).toBeInTheDocument();
  });

  it('does not finish while one bank is still pending', async () => {
    mockApi.plaidGetItems.mockResolvedValue({ data: [BANK, BANK_TWO] });
    mockApi.plaidSyncStatus.mockResolvedValue({
      data: { items: [statusRow({ last_sync_at: BASE }), statusRow({ id: BANK_TWO.id, institution_name: 'PNC', last_sync_at: BASE })] },
    });
    await openConnections();
    await pressSync();

    // Only Capital One reports.
    mockApi.plaidSyncStatus.mockResolvedValue({
      data: { items: [statusRow({ last_sync_at: LATER }), statusRow({ id: BANK_TWO.id, institution_name: 'PNC', last_sync_at: BASE })] },
    });
    await tick();

    expect(screen.queryByText(/sync complete/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /checking for updates/i })).toBeDisabled();
  });

  it('aggregates across banks once both report', async () => {
    mockApi.plaidGetItems.mockResolvedValue({ data: [BANK, BANK_TWO] });
    mockApi.plaidSyncStatus.mockResolvedValue({
      data: { items: [statusRow({ last_sync_at: BASE }), statusRow({ id: BANK_TWO.id, institution_name: 'PNC', last_sync_at: BASE })] },
    });
    await openConnections();
    await pressSync();

    mockApi.plaidSyncStatus.mockResolvedValue({
      data: {
        items: [
          statusRow({ last_sync_at: LATER, last_added_count: 2, last_modified_count: 1 }),
          statusRow({ id: BANK_TWO.id, institution_name: 'PNC', last_sync_at: LATER, last_added_count: 1 }),
        ],
      },
    });
    await tick();

    expect(await screen.findByText('Sync complete · 3 new · 1 updated')).toBeInTheDocument();
    expect(screen.getByText(/Capital One · 2 new · 1 updated/)).toBeInTheDocument();
    expect(screen.getByText(/PNC · 1 new/)).toBeInTheDocument();
  });

  it('reports a partial failure by name without hiding the success', async () => {
    mockApi.plaidGetItems.mockResolvedValue({ data: [BANK, BANK_TWO] });
    mockApi.plaidSyncStatus.mockResolvedValue({
      data: { items: [statusRow({ last_sync_at: BASE }), statusRow({ id: BANK_TWO.id, institution_name: 'PNC', last_sync_at: BASE })] },
    });
    await openConnections();
    await pressSync();

    mockApi.plaidSyncStatus.mockResolvedValue({
      data: {
        items: [
          statusRow({ last_sync_at: LATER, last_added_count: 4 }),
          statusRow({ id: BANK_TWO.id, institution_name: 'PNC', last_sync_at: LATER, last_sync_ok: false }),
        ],
      },
    });
    await tick();

    expect(await screen.findByText('Sync finished with an issue on PNC.')).toBeInTheDocument();
    expect(screen.getByText(/Capital One · 4 new/)).toBeInTheDocument();
  });

  it('times out without calling it a failure', async () => {
    await openConnections();
    await pressSync();

    // Nothing ever advances. `record_sync_health` swallows its own write
    // errors, so a real sync can finish without the timestamp moving.
    for (let i = 0; i < 12; i += 1) await tick();

    const message = await screen.findByText(/taking longer than expected/i);
    expect(message).toBeInTheDocument();
    expect(message).toHaveTextContent(/still be updating in the background/i);
    expect(screen.queryByText(/sync failed/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check status' })).toBeInTheDocument();
  });

  it('stops polling once it times out', async () => {
    await openConnections();
    await pressSync();
    for (let i = 0; i < 12; i += 1) await tick();
    await screen.findByText(/taking longer than expected/i);

    const callsAtTimeout = mockApi.plaidSyncStatus.mock.calls.length;
    await tick();
    await tick();
    expect(mockApi.plaidSyncStatus.mock.calls.length).toBe(callsAtTimeout);
  });

  it('stops polling once it completes', async () => {
    await openConnections();
    await pressSync();
    mockApi.plaidSyncStatus.mockResolvedValue({ data: { items: [statusRow({ last_sync_at: LATER })] } });
    await tick();
    await screen.findByText(/sync complete/i);

    const callsAtCompletion = mockApi.plaidSyncStatus.mock.calls.length;
    await tick();
    await tick();
    expect(mockApi.plaidSyncStatus.mock.calls.length).toBe(callsAtCompletion);
  });

  it('refreshes health exactly once after completion', async () => {
    await openConnections();
    await waitFor(() => expect(mockApi.plaidSyncHealth).toHaveBeenCalledTimes(1));
    await pressSync();

    mockApi.plaidSyncStatus.mockResolvedValue({ data: { items: [statusRow({ last_sync_at: LATER })] } });
    await tick();
    await screen.findByText(/sync complete/i);

    await waitFor(() => expect(mockApi.plaidSyncHealth).toHaveBeenCalledTimes(2));
    await tick();
    expect(mockApi.plaidSyncHealth).toHaveBeenCalledTimes(2);
  });

  it('refuses a second sync while one is running', async () => {
    await openConnections();
    const button = await pressSync();
    await waitFor(() => expect(mockApi.plaidSyncAll).toHaveBeenCalledTimes(1));

    fireEvent.click(button);
    fireEvent.click(button);
    expect(mockApi.plaidSyncAll).toHaveBeenCalledTimes(1);
  });

  it('reports a failed request as a request failure, not a sync failure', async () => {
    mockApi.plaidSyncAll.mockRejectedValue(new Error('offline'));
    await openConnections();
    await pressSync();

    expect(await screen.findByText(/could not request a sync/i)).toBeInTheDocument();
    // Never started, so nothing should be polled.
    const callsAfter = mockApi.plaidSyncStatus.mock.calls.length;
    await tick();
    expect(mockApi.plaidSyncStatus.mock.calls.length).toBe(callsAfter);
  });

  it('handles a connection that had never synced before', async () => {
    mockApi.plaidSyncStatus.mockResolvedValue({ data: { items: [statusRow({ last_sync_at: null })] } });
    await openConnections();
    await pressSync();

    mockApi.plaidSyncStatus.mockResolvedValue({
      data: { items: [statusRow({ last_sync_at: LATER, last_added_count: 5 })] },
    });
    await tick();

    expect(await screen.findByText('Sync complete · 5 new')).toBeInTheDocument();
  });

  it('does not hang when a bank is disconnected mid-sync', async () => {
    mockApi.plaidGetItems.mockResolvedValue({ data: [BANK, BANK_TWO] });
    mockApi.plaidSyncStatus.mockResolvedValue({
      data: { items: [statusRow({ last_sync_at: BASE }), statusRow({ id: BANK_TWO.id, institution_name: 'PNC', last_sync_at: BASE })] },
    });
    await openConnections();
    await pressSync();

    // PNC vanishes; it can never report, so waiting for it would be pointless.
    mockApi.plaidSyncStatus.mockResolvedValue({
      data: { items: [statusRow({ last_sync_at: LATER, last_added_count: 1 })] },
    });
    await tick();

    expect(await screen.findByText('Sync complete · 1 new')).toBeInTheDocument();
  });

  it('survives a failed poll and keeps waiting', async () => {
    await openConnections();
    await pressSync();

    mockApi.plaidSyncStatus.mockRejectedValueOnce(new Error('flaky'));
    await tick();
    expect(screen.queryByText(/could not request/i)).not.toBeInTheDocument();

    mockApi.plaidSyncStatus.mockResolvedValue({ data: { items: [statusRow({ last_sync_at: LATER })] } });
    await tick();
    expect(await screen.findByText(/sync complete/i)).toBeInTheDocument();
  });

  it('stops polling when the section is left', async () => {
    await openConnections();
    await pressSync();
    await tick();

    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    fireEvent.click(within(nav).getByRole('button', { name: 'Account' }));

    const callsAfterUnmount = mockApi.plaidSyncStatus.mock.calls.length;
    await tick();
    await tick();
    expect(mockApi.plaidSyncStatus.mock.calls.length).toBe(callsAfterUnmount);
  });

  it('keeps only one global sync control, not one per bank', async () => {
    mockApi.plaidGetItems.mockResolvedValue({ data: [BANK, BANK_TWO] });
    await openConnections();
    await screen.findByText('Capital One');

    expect(screen.getAllByRole('button', { name: /sync all now/i })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /^sync$/i })).not.toBeInTheDocument();
  });

  it('exposes busy state on the button rather than animation alone', async () => {
    await openConnections();
    const button = await pressSync();
    await waitFor(() => expect(button).toHaveAttribute('aria-busy', 'true'));
  });

  it('announces the outcome politely', async () => {
    await openConnections();
    await pressSync();
    mockApi.plaidSyncStatus.mockResolvedValue({ data: { items: [statusRow({ last_sync_at: LATER })] } });
    await tick();

    const status = await screen.findByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
  });

  it('keeps the pending-transaction explanation visible', async () => {
    await openConnections();
    expect(await screen.findByText(/finish pending at your bank/i)).toBeInTheDocument();
  });
});


// --- Reconnect / Link update mode (6C-4) -------------------------------------
// Repairing an Item is not connecting a new one. Plaid's update mode reuses the
// existing Item and leaves its access token unchanged, so the public token must
// NOT be exchanged — and `exchange_token` would reject it anyway, since it
// refuses a second Item for an already-connected institution. Getting that
// branch wrong breaks the one flow whose job is to rescue a broken connection.

describe('Settings reconnect', () => {
  const openConnections = () => openSettings('Connections');

  const needsRepair = (over: Record<string, unknown> = {}) => healthRow({
    login_repair_required: true,
    item_error_code: 'ITEM_LOGIN_REQUIRED',
    ...over,
  });

  /** Drive Link to a successful close, as react-plaid-link would. */
  const completeLink = async () => {
    const config = mockUsePlaidLink.mock.calls[mockUsePlaidLink.mock.calls.length - 1][0] as any;
    await act(async () => {
      config.onSuccess('public-token-xyz', { institution: { name: 'PNC' } });
    });
  };

  const cancelLink = async () => {
    const config = mockUsePlaidLink.mock.calls[mockUsePlaidLink.mock.calls.length - 1][0] as any;
    await act(async () => {
      config.onExit(null, {});
    });
  };

  // --- When it appears ------------------------------------------------------

  it('is absent on a healthy connection', async () => {
    await openConnections();
    await screen.findByText('Healthy');
    expect(screen.queryByRole('button', { name: /reconnect/i })).not.toBeInTheDocument();
  });

  it('appears when Plaid says a sign-in is required', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();
    expect(await screen.findByRole('button', { name: /reconnect capital one/i })).toBeInTheDocument();
  });

  it('appears from the error code alone, without the flag', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({
      data: { items: [healthRow({ login_repair_required: false, item_error_code: 'ITEM_LOGIN_REQUIRED' })] },
    });
    await openConnections();
    expect(await screen.findByRole('button', { name: /reconnect/i })).toBeInTheDocument();
  });

  it('is absent for problems a bank login cannot fix', async () => {
    // Unreachable, a failed sync and a generic institution error are all real
    // problems — none is an authentication problem, so update mode would send
    // the user through a login that changes nothing.
    for (const health of [
      { reachable: false },
      { last_sync_ok: false },
      { item_error_code: 'INSTITUTION_DOWN' },
    ]) {
      mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [healthRow(health)] } });
      const view = await openConnections();
      await screen.findByText('Capital One');
      expect(screen.queryByRole('button', { name: /reconnect/i })).not.toBeInTheDocument();
      view.unmount();
    }
  });

  it('is absent when health could not be read at all', async () => {
    mockApi.plaidSyncHealth.mockRejectedValue(new Error('boom'));
    await openConnections();
    await screen.findByText('Capital One');
    expect(screen.queryByRole('button', { name: /reconnect/i })).not.toBeInTheDocument();
  });

  // --- The token it asks for ------------------------------------------------

  it('requests an update token for that specific connection', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /reconnect/i }));

    await waitFor(() => expect(mockApi.plaidCreateUpdateLinkToken).toHaveBeenCalledWith(BANK.id));
  });

  it('never requests a new-connection token when repairing', async () => {
    // Using the ordinary endpoint would mint a *second* Item for the same
    // institution, which is exactly what update mode exists to avoid.
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /reconnect/i }));

    await waitFor(() => expect(mockApi.plaidCreateUpdateLinkToken).toHaveBeenCalled());
    expect(mockApi.plaidCreateLinkToken).not.toHaveBeenCalled();
  });

  it('asks for the right bank when two need repair', async () => {
    mockApi.plaidGetItems.mockResolvedValue({ data: [BANK, BANK_TWO] });
    mockApi.plaidSyncHealth.mockResolvedValue({
      data: { items: [needsRepair(), needsRepair({ id: BANK_TWO.id, institution_name: 'PNC' })] },
    });
    await openConnections();

    fireEvent.click(await screen.findByRole('button', { name: /reconnect pnc/i }));
    await waitFor(() => expect(mockApi.plaidCreateUpdateLinkToken).toHaveBeenCalledWith(BANK_TWO.id));
    expect(mockApi.plaidCreateUpdateLinkToken).not.toHaveBeenCalledWith(BANK.id);
  });

  // --- THE critical branch --------------------------------------------------

  it('MUST NOT exchange the public token after a successful repair', async () => {
    // Plaid's update-mode contract reuses the existing Item and leaves its
    // access token unchanged, so there is nothing to exchange. Calling
    // `exchange_token` here would also be rejected as "already connected",
    // breaking the repair. If this test ever fails, the connect and update
    // success branches have been merged — do not "fix" it by relaxing it.
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /reconnect/i }));
    await waitFor(() => expect(mockUsePlaidLink).toHaveBeenCalled());

    await completeLink();

    expect(mockApi.plaidExchangeToken).not.toHaveBeenCalled();
  });

  it('still exchanges the public token after a normal connect', async () => {
    // The other half of the fork, asserted so neither branch can drift.
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /connect bank/i }));
    await waitFor(() => expect(mockUsePlaidLink).toHaveBeenCalled());

    await completeLink();

    await waitFor(() => expect(mockApi.plaidExchangeToken).toHaveBeenCalledWith('public-token-xyz', 'PNC'));
    expect(mockApi.plaidCreateUpdateLinkToken).not.toHaveBeenCalled();
  });

  // --- After a repair -------------------------------------------------------

  it('re-reads the connection list and health after repairing', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();
    await waitFor(() => expect(mockApi.plaidSyncHealth).toHaveBeenCalledTimes(1));
    const itemCallsBefore = mockApi.plaidGetItems.mock.calls.length;

    fireEvent.click(await screen.findByRole('button', { name: /reconnect/i }));
    await waitFor(() => expect(mockUsePlaidLink).toHaveBeenCalled());
    await completeLink();

    await waitFor(() =>
      expect(mockApi.plaidGetItems.mock.calls.length).toBeGreaterThan(itemCallsBefore));
    await waitFor(() => expect(mockApi.plaidSyncHealth.mock.calls.length).toBeGreaterThan(1));
  });

  it('runs an ordinary sync after repairing, not a bespoke one', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /reconnect/i }));
    await waitFor(() => expect(mockUsePlaidLink).toHaveBeenCalled());
    await completeLink();

    // The same endpoint Sync Now uses, through the same honest completion path.
    await waitFor(() => expect(mockApi.plaidSyncAll).toHaveBeenCalled());
  });

  // --- Cancel and failure ---------------------------------------------------

  it('changes nothing when the user closes Link', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /reconnect/i }));
    await waitFor(() => expect(mockUsePlaidLink).toHaveBeenCalled());

    await cancelLink();

    expect(mockApi.plaidExchangeToken).not.toHaveBeenCalled();
    expect(mockApi.plaidSyncAll).not.toHaveBeenCalled();
    expect(mockApi.plaidDeleteItem).not.toHaveBeenCalled();
    // Still broken, still offering the same way out.
    expect(await screen.findByRole('button', { name: /reconnect/i })).toBeEnabled();
  });

  it('leaves everything alone when the token request fails', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    mockApi.plaidCreateUpdateLinkToken.mockRejectedValue(new Error('offline'));
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /reconnect/i }));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(
      expect.stringMatching(/could not start reconnection/i),
    ));
    expect(mockApi.plaidExchangeToken).not.toHaveBeenCalled();
    expect(mockApi.plaidDeleteItem).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: /reconnect/i })).toBeEnabled();
  });

  it('refuses a second reconnect while one is open', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();
    const button = await screen.findByRole('button', { name: /reconnect/i });

    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => expect(mockApi.plaidCreateUpdateLinkToken).toHaveBeenCalledTimes(1));
  });

  // --- Lazy mount, both modes ----------------------------------------------

  it('does not mount Plaid Link until a repair is started', async () => {
    // The CDN script and its preload iframe break PWA rendering on
    // iOS/Android, which is why the mount is conditional in both modes.
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();
    await screen.findByRole('button', { name: /reconnect/i });

    expect(mockUsePlaidLink).not.toHaveBeenCalled();
    expect(mockApi.plaidCreateUpdateLinkToken).not.toHaveBeenCalled();
  });

  // --- Session storage separation -------------------------------------------

  it('parks the update token under a key scoped to its bank', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /reconnect/i }));

    await waitFor(() =>
      expect(sessionStorage.getItem(`plaid_link_token_update_${BANK.id}`)).toBe('tok-update'));
    // A stale token for one bank must never be reachable as another's.
    expect(sessionStorage.getItem('plaid_link_token_connect')).toBeNull();
    expect(sessionStorage.getItem(`plaid_link_token_update_${BANK_TWO.id}`)).toBeNull();
  });

  it('parks a connect token under its own key', async () => {
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /connect bank/i }));

    await waitFor(() =>
      expect(sessionStorage.getItem('plaid_link_token_connect')).toBe('tok-connect'));
    expect(sessionStorage.getItem(`plaid_link_token_update_${BANK.id}`)).toBeNull();
  });

  it('clears the update token when the repair is cancelled', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /reconnect/i }));
    await waitFor(() =>
      expect(sessionStorage.getItem(`plaid_link_token_update_${BANK.id}`)).toBe('tok-update'));

    await cancelLink();

    expect(sessionStorage.getItem(`plaid_link_token_update_${BANK.id}`)).toBeNull();
  });

  it('never puts anything but a Link token in browser storage', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /reconnect/i }));
    await waitFor(() => expect(mockApi.plaidCreateUpdateLinkToken).toHaveBeenCalled());

    const stored = Object.keys(sessionStorage).map(key => `${key}=${sessionStorage.getItem(key)}`).join(' ');
    expect(stored).not.toMatch(/access[-_]?token/i);
    expect(stored).not.toContain('public-token');
  });

  // --- Accessibility --------------------------------------------------------

  it('exposes busy state while the token is being fetched', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();
    const button = await screen.findByRole('button', { name: /reconnect/i });

    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-busy', 'true'));
  });

  it('explains the problem in plain language, not a Plaid error code', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [needsRepair()] } });
    await openConnections();

    expect(await screen.findByRole('alert')).toHaveTextContent(/sign in again/i);
    // The code may live in Details, but never in the primary message.
    expect(screen.getByRole('alert')).not.toHaveTextContent(/ITEM_LOGIN_REQUIRED/);
  });
});

// --- Rebuild & Danger Zone (6C-6) --------------------------------------------
// Rebuild is the safe rung of the recovery ladder and Reset is the last one.
// Most of what these tests protect is the difference between them: what each
// keeps, how each reports completion, and the fact that a Reset which stopped
// early deleted nothing at all.

describe('Settings rebuild bank history', () => {
  const BASE = '2026-08-20T18:00:00Z';
  const LATER = '2026-08-20T18:09:00Z';

  const openConnections = () => openSettings('Connections');

  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const pressRebuild = async () => {
    fireEvent.click(await screen.findByRole('button', { name: /rebuild bank history/i }));
    await flush();
  };

  const tick = async () => {
    await act(async () => { vi.advanceTimersByTime(4_000); });
    await flush();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    mockApi.plaidSyncStatus.mockResolvedValue({ data: { items: [statusRow({ last_sync_at: BASE })] } });
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('is offered when there are banks to rebuild from', async () => {
    await openConnections();
    expect(await screen.findByRole('button', { name: 'Rebuild bank history' })).toBeEnabled();
  });

  it('is absent when no bank is connected', async () => {
    mockApi.plaidGetItems.mockResolvedValue({ data: [] });
    await openConnections();
    await screen.findByText('No banks connected yet');
    expect(screen.queryByRole('button', { name: /rebuild bank history/i })).not.toBeInTheDocument();
  });

  it('explains what it keeps before asking', async () => {
    await openConnections();
    await pressRebuild();

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    const [message] = mockConfirm.mock.calls[0];
    expect(message).toMatch(/matched rather than duplicated/i);
    expect(message).toMatch(/categories you filed are kept/i);
    expect(message).toMatch(/nothing is deleted/i);
    // It is not the destructive one, so it must not borrow its language.
    expect(message).not.toMatch(/cannot be undone/i);
  });

  it('does not rebuild when the confirm is declined', async () => {
    mockConfirm.mockResolvedValue(false);
    await openConnections();
    await pressRebuild();

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    expect(mockApi.plaidRebuildHistory).not.toHaveBeenCalled();
  });

  it('requests the rebuild once confirmed', async () => {
    await openConnections();
    await pressRebuild();
    await waitFor(() => expect(mockApi.plaidRebuildHistory).toHaveBeenCalled());
    expect(mockApi.plaidReset).not.toHaveBeenCalled();
  });

  it('takes a baseline before requesting, like every other long job', async () => {
    await openConnections();
    await pressRebuild();

    await waitFor(() => expect(mockApi.plaidRebuildHistory).toHaveBeenCalled());
    expect(mockApi.plaidSyncStatus.mock.invocationCallOrder[0])
      .toBeLessThan(mockApi.plaidRebuildHistory.mock.invocationCallOrder[0]);
  });

  it('does not claim completion just because the POST returned', async () => {
    await openConnections();
    await pressRebuild();

    await waitFor(() => expect(mockApi.plaidRebuildHistory).toHaveBeenCalled());
    expect(screen.queryByText(/rebuild complete/i)).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /rebuilding/i })).toBeDisabled();
  });

  it('never polls sync-health to detect completion', async () => {
    await openConnections();
    const before = mockApi.plaidSyncHealth.mock.calls.length;
    await pressRebuild();
    await tick();
    await tick();

    expect(mockApi.plaidSyncHealth.mock.calls.length).toBe(before);
    expect(mockApi.plaidSyncStatus.mock.calls.length).toBeGreaterThan(1);
  });

  it('reports what the rebuild actually imported', async () => {
    await openConnections();
    await pressRebuild();

    mockApi.plaidSyncStatus.mockResolvedValue({
      data: { items: [statusRow({ last_sync_at: LATER, last_added_count: 2 })] },
    });
    await tick();

    expect(await screen.findByText('Rebuild complete · 2 new')).toBeInTheDocument();
  });

  it('treats finding nothing as the expected result, not a disappointment', async () => {
    await openConnections();
    await pressRebuild();

    mockApi.plaidSyncStatus.mockResolvedValue({
      data: { items: [statusRow({ last_sync_at: LATER, last_added_count: 0 })] },
    });
    await tick();

    expect(await screen.findByText(/rebuild complete · nothing was missing/i)).toBeInTheDocument();
  });

  it('waits longer than a sync before giving up, and still does not call it a failure', async () => {
    await openConnections();
    await pressRebuild();

    // Past a sync's 36s deadline: a rebuild is still legitimately running.
    await act(async () => { vi.advanceTimersByTime(40_000); });
    await flush();
    expect(screen.queryByText(/taking longer than expected/i)).not.toBeInTheDocument();

    await act(async () => { vi.advanceTimersByTime(150_000); });
    await flush();
    const message = await screen.findByText(/taking longer than expected/i);
    expect(message).toHaveTextContent(/still be sending history/i);
    expect(message).not.toHaveTextContent(/failed/i);
  });

  it('reports a refused request as a request failure, not a failed rebuild', async () => {
    mockApi.plaidRebuildHistory.mockRejectedValue(new Error('offline'));
    await openConnections();
    await pressRebuild();

    expect(await screen.findByText(/could not start the rebuild/i)).toBeInTheDocument();
  });

  it('keeps Sync all now working alongside it', async () => {
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /sync all now/i }));
    await flush();
    await waitFor(() => expect(mockApi.plaidSyncAll).toHaveBeenCalled());
    expect(mockApi.plaidRebuildHistory).not.toHaveBeenCalled();
  });
});

describe('Settings danger zone', () => {
  const openConnections = () => openSettings('Connections');
  const RESET_FAILURE = {
    response: { data: { detail: 'Reset could not continue because PNC could not be disconnected. Nothing in your imported transaction history was deleted — try again.' } },
  };

  const dangerZone = () => screen.getByRole('group', { name: /danger zone/i });
  const pressReset = async () => {
    fireEvent.click(await screen.findByRole('button', { name: /^reset & start fresh$/i }));
  };

  it('separates Reset from the everyday actions', async () => {
    await openConnections();
    const zone = dangerZone();
    expect(within(zone).getByRole('button', { name: /reset & start fresh/i })).toBeInTheDocument();
    // The safe rungs live outside it.
    expect(within(zone).queryByRole('button', { name: /sync all now/i })).not.toBeInTheDocument();
    expect(within(zone).queryByRole('button', { name: /connect bank/i })).not.toBeInTheDocument();
    expect(within(zone).queryByRole('button', { name: /rebuild bank history/i })).not.toBeInTheDocument();
  });

  it('says in text what it destroys, not only in colour', async () => {
    await openConnections();
    const zone = dangerZone();
    expect(zone).toHaveTextContent(/deletes every transaction imported from your banks/i);
    expect(zone).toHaveTextContent(/does not keep your imported history/i);
    expect(zone).toHaveTextContent(/added yourself are not affected/i);
  });

  it('is absent when there is nothing to reset', async () => {
    mockApi.plaidGetItems.mockResolvedValue({ data: [] });
    await openConnections();
    await screen.findByText('No banks connected yet');
    expect(screen.queryByRole('button', { name: /reset & start fresh/i })).not.toBeInTheDocument();
    // Connect Bank is the one thing that still makes sense.
    expect(screen.getByRole('button', { name: /connect bank/i })).toBeInTheDocument();
  });

  it('keeps the whole truth in the confirmation, and points at the safe option', async () => {
    await openConnections();
    await pressReset();

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    const [message, options] = mockConfirm.mock.calls[0];
    expect(message).toMatch(/deletes every transaction imported from your banks/i);
    expect(message).toMatch(/disconnects all connected banks/i);
    expect(message).toMatch(/loses the categories you filed/i);
    expect(message).toMatch(/added yourself are not affected/i);
    expect(message).toMatch(/cannot be undone/i);
    expect(message).toMatch(/rebuild your bank history instead/i);
    expect(options).toMatchObject({ danger: true });
  });

  it('does not reset when the confirm is declined', async () => {
    mockConfirm.mockResolvedValue(false);
    await openConnections();
    await pressReset();

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    expect(mockApi.plaidReset).not.toHaveBeenCalled();
  });

  it('clears the connections on success', async () => {
    await openConnections();
    await pressReset();

    await waitFor(() => expect(mockApi.plaidReset).toHaveBeenCalled());
    expect(await screen.findByText('No banks connected yet')).toBeInTheDocument();
    expect(mockToastSuccess).toHaveBeenCalled();
  });

  it('keeps the failure on screen instead of a toast that disappears', async () => {
    mockApi.plaidReset.mockRejectedValue(RESET_FAILURE);
    await openConnections();
    await pressReset();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/PNC could not be disconnected/i);
  });

  it('repeats the server\'s claim that nothing was deleted', async () => {
    mockApi.plaidReset.mockRejectedValue(RESET_FAILURE);
    await openConnections();
    await pressReset();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/nothing in your imported transaction history was deleted/i);
    // And the banks are still listed, because they still exist.
    expect(screen.getByText('Capital One')).toBeInTheDocument();
    expect(screen.queryByText('No banks connected yet')).not.toBeInTheDocument();
  });

  it('never claims success when the reset stopped', async () => {
    mockApi.plaidReset.mockRejectedValue(RESET_FAILURE);
    await openConnections();
    await pressReset();

    await screen.findByRole('alert');
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });

  it('points at the per-bank escape hatch rather than a global bypass', async () => {
    mockApi.plaidReset.mockRejectedValue(RESET_FAILURE);
    await openConnections();
    await pressReset();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/remove from fintrack anyway/i);
    // There is no one-click "reset anyway".
    expect(screen.queryByRole('button', { name: /reset anyway/i })).not.toBeInTheDocument();
  });

  it('can be retried, and succeeds once the bank is dealt with', async () => {
    mockApi.plaidReset.mockRejectedValueOnce(RESET_FAILURE);
    await openConnections();
    await pressReset();
    await screen.findByRole('alert');

    fireEvent.click(screen.getByRole('button', { name: /try again/i }));

    await waitFor(() => expect(mockApi.plaidReset).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('No banks connected yet')).toBeInTheDocument();
  });

  it('lets the failure be dismissed without resetting anything', async () => {
    mockApi.plaidReset.mockRejectedValue(RESET_FAILURE);
    await openConnections();
    await pressReset();
    await screen.findByRole('alert');

    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(mockApi.plaidReset).toHaveBeenCalledTimes(1);
  });

  it('uses the app confirm, not a blocking browser dialog', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm');
    await openConnections();
    await pressReset();

    await waitFor(() => expect(mockConfirm).toHaveBeenCalled());
    expect(nativeConfirm).not.toHaveBeenCalled();
    nativeConfirm.mockRestore();
  });

  it('stacks the recovery ladder cleanly on a phone', async () => {
    // The mobile rows carry a summary in their label ("Connections · 1
    // connected bank"), so the exact-name helper cannot open them.
    await openSettings(undefined, 'mobile');
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    fireEvent.click(within(nav).getByRole('button', { name: /^Connections/ }));

    expect(await screen.findByRole('button', { name: /rebuild bank history/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /reset & start fresh/i })).toBeInTheDocument();
    // Every action is a real button with a touch-sized target.
    [/sync all now/i, /rebuild bank history/i, /reset & start fresh/i].forEach(name => {
      const button = screen.getByRole('button', { name });
      expect(button.tagName).toBe('BUTTON');
      expect(button.className).toMatch(/min-h-\[44px\]/);
    });
  });
});

// --- Cross-flow state (6C stabilization) -------------------------------------
// Each action was tested on its own in 6C-1..6C-6. These test the seams: what
// happens when one flow lands on top of another, and what one action leaves
// behind for the next.

describe('Settings connections cross-flow', () => {
  const BASE = '2026-08-20T18:00:00Z';
  const LATER = '2026-08-20T18:09:00Z';

  const openConnections = () => openSettings('Connections');

  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const tick = async () => {
    await act(async () => { vi.advanceTimersByTime(4_000); });
    await flush();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    mockApi.plaidSyncStatus.mockResolvedValue({ data: { items: [statusRow({ last_sync_at: BASE })] } });
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('refuses to rebuild while a sync is running', async () => {
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /sync all now/i }));
    await flush();

    // Both machines read the same `last_sync_at` evidence, so running them
    // together would let each claim the other's advance as its own.
    const rebuild = screen.getByRole('button', { name: /rebuild bank history/i });
    expect(rebuild).toBeDisabled();
    fireEvent.click(rebuild);
    await flush();
    expect(mockApi.plaidRebuildHistory).not.toHaveBeenCalled();
  });

  it('refuses to sync while a rebuild is running', async () => {
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /rebuild bank history/i }));
    await flush();

    const syncButton = screen.getByRole('button', { name: /sync all now/i });
    expect(syncButton).toBeDisabled();
    fireEvent.click(syncButton);
    await flush();
    expect(mockApi.plaidSyncAll).not.toHaveBeenCalled();
  });

  it('frees both controls again once the run settles', async () => {
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /rebuild bank history/i }));
    await flush();

    mockApi.plaidSyncStatus.mockResolvedValue({
      data: { items: [statusRow({ last_sync_at: LATER, last_added_count: 1 })] },
    });
    await tick();

    expect(await screen.findByRole('button', { name: 'Sync all now' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Rebuild bank history' })).toBeEnabled();
  });

  it('stops a rebuild\'s polling when the section is left', async () => {
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /rebuild bank history/i }));
    await flush();
    await tick();

    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    fireEvent.click(within(nav).getByRole('button', { name: 'Account' }));
    const callsAfterLeaving = mockApi.plaidSyncStatus.mock.calls.length;

    await act(async () => { vi.advanceTimersByTime(20_000); });
    await flush();

    expect(mockApi.plaidSyncStatus.mock.calls.length).toBe(callsAfterLeaving);
  });

  it('re-reads health after a reset, so no diagnostics outlive their bank', async () => {
    await openConnections();
    await waitFor(() => expect(mockApi.plaidSyncHealth).toHaveBeenCalled());
    const healthCallsBefore = mockApi.plaidSyncHealth.mock.calls.length;

    // With no Items left, this call makes no Plaid request at all.
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [] } });
    fireEvent.click(screen.getByRole('button', { name: /^reset & start fresh$/i }));

    await waitFor(() => expect(mockApi.plaidReset).toHaveBeenCalled());
    await waitFor(() =>
      expect(mockApi.plaidSyncHealth.mock.calls.length).toBeGreaterThan(healthCallsBefore));
  });

  it('leaves a usable page after a reset: no cards, no maintenance actions, Connect Bank', async () => {
    await openConnections();
    fireEvent.click(await screen.findByRole('button', { name: /^reset & start fresh$/i }));

    await waitFor(() => expect(mockApi.plaidReset).toHaveBeenCalled());
    expect(await screen.findByText('No banks connected yet')).toBeInTheDocument();
    expect(screen.queryByText('Capital One')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /sync all now/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /rebuild bank history/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /reset & start fresh/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /connect bank/i })).toBeInTheDocument();
  });

  it('keeps the healthy bank fully usable when another one fails to disconnect', async () => {
    mockApi.plaidGetItems.mockResolvedValue({ data: [BANK, BANK_TWO] });
    mockApi.plaidSyncHealth.mockResolvedValue({
      data: { items: [healthRow(), healthRow({ id: BANK_TWO.id, institution_name: 'PNC' })] },
    });
    mockApi.plaidDeleteItem.mockRejectedValue({
      response: { data: { detail: 'Could not disconnect this bank with Plaid. Nothing was changed — try again.' } },
    });
    await openConnections();

    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect Capital One' }));
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());

    // The failure belongs to one card. The other is untouched, and the global
    // maintenance actions still work.
    expect(screen.getByText('PNC')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disconnect PNC' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Sync all now' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Rebuild bank history' })).toBeEnabled();
  });

  it('leaves the connection exactly as it was when a repair is cancelled', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({
      data: { items: [healthRow({ login_repair_required: true, item_error_code: 'ITEM_LOGIN_REQUIRED' })] },
    });
    await openConnections();

    fireEvent.click(await screen.findByRole('button', { name: /reconnect capital one/i }));
    await waitFor(() => expect(mockApi.plaidCreateUpdateLinkToken).toHaveBeenCalled());
    const config = mockUsePlaidLink.mock.calls[mockUsePlaidLink.mock.calls.length - 1][0] as any;
    await act(async () => { config.onExit(null, {}); });

    // No exchange, no reload, no disconnect — and the card is still there,
    // still offering the repair.
    expect(mockApi.plaidExchangeToken).not.toHaveBeenCalled();
    expect(mockApi.plaidDeleteItem).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: /reconnect capital one/i })).toBeEnabled();
  });
});

// --- Preferences: automation vs device (6D) ----------------------------------
// Two switches that look identical and mean different things. Automatic
// categorization is an account setting stored on the server; push is a
// subscription held by one browser. Most of what follows exists to keep them
// from being conflated, and to keep the switch from ever claiming a state it
// does not know.

describe('Settings automation preference', () => {
  const openRules = () => openSettings('Rules');
  const openNotifications = () => openSettings('Notifications');
  const automationSwitch = () => screen.findByRole('switch', { name: 'Automatic categorization' });

  it('reads the saved setting when Rules opens', async () => {
    await openRules();
    await waitFor(() => expect(mockApi.getPreferences).toHaveBeenCalled());
    expect(await automationSwitch()).toHaveAttribute('aria-checked', 'true');
  });

  it('asks for the preferences once', async () => {
    // It is one cheap read, but the section owns it — the same rule the
    // connection diagnostics follow.
    await openSettings('Connections');
    expect(await screen.findByText('Capital One')).toBeInTheDocument();
    expect(mockApi.getPreferences).toHaveBeenCalledTimes(1);
  });

  it('shows a saved "off" as off', async () => {
    mockApi.getPreferences.mockResolvedValue({
      data: { automatic_categorization_enabled: false, automatic_categorization_effective: false },
    });
    await openRules();
    expect(await automationSwitch()).toHaveAttribute('aria-checked', 'false');
  });

  it('saves a change and reports it', async () => {
    await openRules();
    fireEvent.click(await automationSwitch());

    await waitFor(() => expect(mockApi.updatePreferences).toHaveBeenCalledWith({
      automatic_categorization_enabled: false,
    }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Automatic categorization' }))
      .toHaveAttribute('aria-checked', 'false'));
    expect(mockToastSuccess).toHaveBeenCalledWith('Automatic categorization off');
  });

  it('turns it back on', async () => {
    mockApi.getPreferences.mockResolvedValue({
      data: { automatic_categorization_enabled: false, automatic_categorization_effective: false },
    });
    await openRules();
    fireEvent.click(await automationSwitch());

    await waitFor(() => expect(mockApi.updatePreferences).toHaveBeenCalledWith({
      automatic_categorization_enabled: true,
    }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Automatic categorization' }))
      .toHaveAttribute('aria-checked', 'true'));
  });

  it('takes the state from the server response, not from what it sent', async () => {
    // The client cannot know whether the kill-switch is in the way; only the
    // server's answer does.
    mockApi.updatePreferences.mockResolvedValue({
      data: { automatic_categorization_enabled: true, automatic_categorization_effective: false },
    });
    mockApi.getPreferences.mockResolvedValue({
      data: { automatic_categorization_enabled: false, automatic_categorization_effective: false },
    });
    await openRules();
    fireEvent.click(await automationSwitch());

    expect(await screen.findByText(/temporarily turned off by Fintrack/i)).toBeInTheDocument();
  });

  it('puts the switch back when the save fails', async () => {
    mockApi.updatePreferences.mockRejectedValue(new Error('offline'));
    await openRules();
    fireEvent.click(await automationSwitch());

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('Could not save that setting'));
    // Still on, because nothing was saved.
    expect(screen.getByRole('switch', { name: 'Automatic categorization' }))
      .toHaveAttribute('aria-checked', 'true');
  });

  it('does not render an unreadable setting as off', async () => {
    mockApi.getPreferences.mockRejectedValue(new Error('boom'));
    await openRules();

    expect(await screen.findByText(/could not load this setting/i)).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Automatic categorization' })).toBeDisabled();
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });

  it('retries a failed read without touching anything else', async () => {
    mockApi.getPreferences.mockRejectedValueOnce(new Error('boom'));
    await openRules();
    await screen.findByText(/could not load this setting/i);

    fireEvent.click(screen.getByRole('button', { name: /try again/i }));

    await waitFor(() => expect(screen.getByRole('switch', { name: 'Automatic categorization' }))
      .toHaveAttribute('aria-checked', 'true'));
    expect(mockApi.updatePreferences).not.toHaveBeenCalled();
  });

  // --- The globally disabled case ------------------------------------------
  it('says unavailable rather than showing the user a false "off"', async () => {
    mockApi.getPreferences.mockResolvedValue({
      data: { automatic_categorization_enabled: true, automatic_categorization_effective: false },
    });
    await openRules();

    expect(await screen.findByText(/temporarily turned off by Fintrack/i)).toBeInTheDocument();
    const control = screen.getByRole('switch', { name: 'Automatic categorization' });
    // Their choice is still on — the switch is not lying about that.
    expect(control).toHaveAttribute('aria-checked', 'true');
    expect(control).toBeDisabled();
  });

  it('refuses to write while the feature is globally unavailable', async () => {
    mockApi.getPreferences.mockResolvedValue({
      data: { automatic_categorization_enabled: true, automatic_categorization_effective: false },
    });
    await openRules();
    await screen.findByText(/temporarily turned off by Fintrack/i);

    fireEvent.click(screen.getByRole('switch', { name: 'Automatic categorization' }));

    expect(mockApi.updatePreferences).not.toHaveBeenCalled();
  });

  it('explains the consequence in words, not only through the switch', async () => {
    await openRules();
    await automationSwitch();
    expect(screen.getByText(/leaves new transactions uncategorized/i)).toBeInTheDocument();
    expect(screen.getByText(/still categorize anything yourself/i)).toBeInTheDocument();
  });

  it('shows the alert switches with the saved values and the server defaults when absent', async () => {
    mockApi.getPreferences.mockResolvedValue({
      data: { automatic_categorization_enabled: true, automatic_categorization_effective: true, budget_alerts_enabled: false },
    });
    await openNotifications();
    expect(await screen.findByRole('switch', { name: 'Bills' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('switch', { name: 'Budgets' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('switch', { name: 'Low balance' })).toHaveAttribute('aria-checked', 'false');
    // New on the server: absent means its default, which is on.
    expect(screen.getByRole('switch', { name: 'Weekly summary' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByLabelText('Warn me below')).not.toBeInTheDocument();
  });

  it('turns the weekly summary off', async () => {
    mockApi.updatePreferences.mockImplementation((changes: Record<string, unknown>) => Promise.resolve({
      data: { automatic_categorization_enabled: true, automatic_categorization_effective: true, ...changes },
    }));
    await openNotifications();
    fireEvent.click(await screen.findByRole('switch', { name: 'Weekly summary' }));
    await waitFor(() => expect(mockApi.updatePreferences).toHaveBeenCalledWith({ weekly_summary_enabled: false }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Weekly summary' })).toHaveAttribute('aria-checked', 'false'));
    expect(mockToastSuccess).toHaveBeenCalledWith('Weekly summary off');
  });

  it('saves an alert switch and reports it', async () => {
    mockApi.updatePreferences.mockImplementation((changes: Record<string, unknown>) => Promise.resolve({
      data: { automatic_categorization_enabled: true, automatic_categorization_effective: true, ...changes },
    }));
    await openNotifications();
    fireEvent.click(await screen.findByRole('switch', { name: 'Low balance' }));
    await waitFor(() => expect(mockApi.updatePreferences).toHaveBeenCalledWith({ low_balance_alerts_enabled: true }));
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Low balance' })).toHaveAttribute('aria-checked', 'true'));
    expect(mockToastSuccess).toHaveBeenCalledWith('Low balance alerts on');
    expect(screen.getByLabelText('Warn me below')).toHaveValue('100.00');
  });

  it('saves the threshold as the typed decimal string, and rejects a non-amount', async () => {
    mockApi.getPreferences.mockResolvedValue({
      data: { automatic_categorization_enabled: true, automatic_categorization_effective: true, low_balance_alerts_enabled: true, low_balance_threshold: '100.00' },
    });
    mockApi.updatePreferences.mockImplementation((changes: Record<string, unknown>) => Promise.resolve({
      data: { automatic_categorization_enabled: true, automatic_categorization_effective: true, low_balance_alerts_enabled: true, ...changes },
    }));
    await openNotifications();
    const field = await screen.findByLabelText('Warn me below');
    fireEvent.change(field, { target: { value: '250.5' } });
    fireEvent.blur(field);
    await waitFor(() => expect(mockApi.updatePreferences).toHaveBeenCalledWith({ low_balance_threshold: '250.5' }));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('Threshold saved'));
    await waitFor(() => expect(field).toHaveValue('250.5'));

    fireEvent.change(field, { target: { value: 'lots' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter an amount like 150 or 150.00');
    expect(mockApi.updatePreferences).toHaveBeenCalledTimes(1);
  });

  it('keeps implementation vocabulary out of the UI', async () => {
    await openRules();
    await automationSwitch();

    const body = document.body.textContent ?? '';
    for (const term of ['merchant_key', 'PFC', 'personal_finance_category', 'Plaid-first', 'confidence']) {
      expect(body).not.toContain(term);
    }
  });

  // --- Independence from the device switch ---------------------------------
  it('keeps this device apart from the account-wide alerts', async () => {
    await openNotifications();
    expect(await screen.findByRole('heading', { name: 'This device' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Alerts' })).toBeInTheDocument();
    expect(screen.getByText('These apply to all your devices.')).toBeInTheDocument();
  });

  it('does not send the device subscription to the server', async () => {
    await openNotifications();
    fireEvent.click(await screen.findByRole('switch', { name: 'Push notifications' }));

    await waitFor(() => expect(mockPush.subscribeToPush).toHaveBeenCalled());
    expect(mockApi.updatePreferences).not.toHaveBeenCalled();
  });

  it('has a switch for every kind of alert, and payday only with a plan', async () => {
    await openNotifications();
    for (const name of ['Bills', 'Budgets', 'Low balance', 'Savings goals', 'Weekly summary', 'New transactions', 'Bank problems', 'Money not invested yet', 'Quiet hours']) {
      expect(await screen.findByRole('switch', { name })).toBeInTheDocument();
    }
    expect(screen.queryByRole('switch', { name: 'Payday' })).not.toBeInTheDocument();
  });

  it('saves when quiet hours start', async () => {
    mockApi.updatePreferences.mockImplementation((changes: Record<string, unknown>) => Promise.resolve({ data: changes }));
    await openNotifications();
    fireEvent.change(await screen.findByLabelText('From'), { target: { value: '23' } });
    await waitFor(() => expect(mockApi.updatePreferences).toHaveBeenCalledWith({ quiet_start_hour: 23 }));
    await waitFor(() => expect(screen.getByLabelText('From')).toHaveValue('23'));
  });

  it('does not touch the device subscription when saving an account setting', async () => {
    await openRules();
    fireEvent.click(await automationSwitch());

    await waitFor(() => expect(mockApi.updatePreferences).toHaveBeenCalled());
    expect(mockPush.subscribeToPush).not.toHaveBeenCalled();
    expect(mockPush.unsubscribeFromPush).not.toHaveBeenCalled();
  });

  // --- Accessibility and layout --------------------------------------------
  it.each([['Rules', 'Automatic categorization'], ['Notifications', 'Push notifications']])('gives %s a real switch with a touch-sized target', async (section, name) => {
    await openSettings(section);
    {
      const control = await screen.findByRole('switch', { name });
      expect(control.tagName).toBe('BUTTON');
      expect(control).toHaveAttribute('aria-checked');
      expect(control.className).toMatch(/h-11/);
    }
  });

  it('announces the setting state politely', async () => {
    await openRules();
    await automationSwitch();

    const status = screen.getAllByRole('status').find(
      node => /automatic categorization/i.test(node.textContent ?? ''),
    );
    expect(status).toBeDefined();
    expect(status).toHaveAttribute('aria-live', 'polite');
  });

  it('marks the switch busy while it loads', async () => {
    mockApi.getPreferences.mockReturnValue(new Promise(() => {}));
    await openRules();

    const control = await automationSwitch();
    expect(control).toHaveAttribute('aria-busy', 'true');
    expect(control).toBeDisabled();
  });

  it('is under Rules on a phone too', async () => {
    await openSettings(undefined, 'mobile');
    const nav = await screen.findByRole('navigation', { name: 'Settings sections' });
    fireEvent.click(within(nav).getByRole('button', { name: /^Rules/ }));
    expect(await automationSwitch()).toBeInTheDocument();
  });
});

describe('Settings: account, devices, Fin and help', () => {
  it('lists devices and signs one out after asking', async () => {
    await openSettings('Security');
    expect(await screen.findByText('This device')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign out iPhone' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out Chrome on Windows' }));
    await waitFor(() => expect(mockApi.signOutDevice).toHaveBeenCalledWith(2));
    expect(mockLogout).not.toHaveBeenCalled();
  });

  it('signs out everywhere, this device included', async () => {
    await openSettings('Security');
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out everywhere' }));
    await waitFor(() => expect(mockLogout).toHaveBeenCalled());
    expect(mockApi.logoutEverywhere).toHaveBeenCalledTimes(1);
  });

  it('does not sign this device out when the server did not end the others', async () => {
    mockApi.logoutEverywhere.mockRejectedValue(new Error('offline'));
    await openSettings('Security');
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out everywhere' }));
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(mockLogout).not.toHaveBeenCalled();
  });

  it('sends a link to a new email and says it is not changed yet', async () => {
    mockApi.changeEmail.mockResolvedValue({ data: {} });
    await openSettings();
    fireEvent.click(screen.getByRole('button', { name: 'Change email' }));
    fireEvent.change(screen.getByLabelText('New email'), { target: { value: 'new@example.com' } });
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'OldPass123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send the link' }));
    expect(await screen.findByText(/Open it and confirm there/)).toHaveTextContent('new@example.com');
    expect(mockApi.changeEmail).toHaveBeenCalledWith('new@example.com', 'OldPass123');
  });

  it('shows why a username was refused, beside the field', async () => {
    mockApi.changeUsername.mockRejectedValue({ response: { data: { detail: 'That username is taken' } } });
    await openSettings();
    fireEvent.click(screen.getByRole('button', { name: 'Change username' }));
    fireEvent.change(screen.getByLabelText('New username'), { target: { value: 'someone' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That username is taken');
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('shows what Fin remembers and forgets one on request', async () => {
    mockApi.assistantDeleteMemory.mockResolvedValue({});
    await openSettings('Fin');
    fireEvent.click(await screen.findByRole('button', { name: 'Forget: Rent goes up in March' }));
    await waitFor(() => expect(mockApi.assistantDeleteMemory).toHaveBeenCalledWith(3));
    await waitFor(() => expect(screen.queryByText('Rent goes up in March')).not.toBeInTheDocument());
  });

  it('answers questions and links the legal pages under Help', async () => {
    await openSettings('Help');
    expect(await screen.findByText('Why is a purchase missing?')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/privacy');
    expect(screen.getByRole('link', { name: 'Terms' })).toHaveAttribute('href', '/terms');
  });
});

// --- Alerts: attention, test push, scheduled jobs ----------------------------

describe('Settings attention', () => {
  it('starts a new connection when the old one is gone', async () => {
    const open = vi.fn();
    mockUsePlaidLink.mockReturnValue({ open, ready: true });
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [healthRow({
      attention_reason: 'USER_PERMISSION_REVOKED', attention_action: 'connect', reachable: false,
    })] } });
    await openSettings('Connections');
    fireEvent.click(await screen.findByRole('button', { name: 'Connect Capital One again' }));
    await waitFor(() => expect(mockApi.plaidCreateLinkToken).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Reconnect Capital One' })).not.toBeInTheDocument();
  });

  it('offers an account the bank newly has', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [healthRow({ new_accounts_at: minutesAgo(5) })] } });
    await openSettings('Connections');
    fireEvent.click(await screen.findByRole('button', { name: 'Choose accounts' }));
    await waitFor(() => expect(mockApi.plaidCreateUpdateLinkToken).toHaveBeenCalledWith(BANK.id));
  });

  it('tells the server when a repair is finished', async () => {
    mockApi.plaidSyncHealth.mockResolvedValue({ data: { items: [healthRow({
      attention_reason: 'PENDING_DISCONNECT', attention_action: 'reconnect',
    })] } });
    await openSettings('Connections');
    fireEvent.click(await screen.findByRole('button', { name: 'Reconnect Capital One' }));
    await waitFor(() => expect(mockUsePlaidLink.mock.calls.some(call => call[0].token === 'tok-update')).toBe(true));
    const { onSuccess } = mockUsePlaidLink.mock.calls.filter(call => call[0].token === 'tok-update').slice(-1)[0][0];
    await act(async () => { await onSuccess('public', { institution: null }); });
    expect(mockApi.plaidItemReconnected).toHaveBeenCalledWith(BANK.id);
  });
});

describe('Settings test notification', () => {
  it.each([[1, true], [0, false], [null, false]])('reports whether %s devices took it', async (delivered, arrived) => {
    mockPush.hasPushSubscription.mockResolvedValue(true);
    mockPush.sendTestPush.mockResolvedValue(delivered);
    await openSettings('Notifications');
    fireEvent.click(await screen.findByRole('button', { name: 'Send test notification' }));
    await waitFor(() => expect(arrived ? mockToastSuccess : mockToastError).toHaveBeenCalledTimes(1));
  });

  it('is not offered while notifications are off', async () => {
    await openSettings('Notifications');
    await screen.findAllByRole('switch');
    expect(screen.queryByRole('button', { name: 'Send test notification' })).not.toBeInTheDocument();
  });
});

describe('Settings scheduled jobs', () => {
  const job = (over: Record<string, unknown>) => ({
    job: 'a', label: 'Nightly bank sync', schedule: 'Every night', status: 'ok',
    last_started_at: minutesAgo(30), last_ok_at: null, last_error_at: null, last_error: null, ...over,
  });

  it('warns admins about an overdue job by name', async () => {
    mockCurrentUser = { ...mockUser, is_admin: true };
    mockApi.adminGetCron.mockResolvedValue({ data: { jobs: [
      job({ status: 'overdue' }), job({ job: 'b', label: 'Budgets', status: 'failed', last_error: '1 failed' }),
    ] } });
    await openSettings('Admin');
    expect(await screen.findByText(/Nightly bank sync did not run when expected/)).toHaveAttribute('role', 'alert');
    expect(screen.getByText('Failed · 1 failed')).toBeInTheDocument();
  });

  it('is never requested for anyone else', async () => {
    await openSettings();
    expect(mockApi.adminGetCron).not.toHaveBeenCalled();
  });
});
