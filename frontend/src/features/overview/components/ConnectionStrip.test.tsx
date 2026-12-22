import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockStatus = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/api', () => ({ plaidSyncStatus: () => mockStatus() }));

import ConnectionStrip from './ConnectionStrip';

const bank = (over: Record<string, unknown> = {}) => ({
  id: 1, institution_name: 'Chase', attention_reason: null, attention_action: null, stale_days: null, ...over,
});
const show = async (...items: unknown[]) => {
  mockStatus.mockResolvedValue({ data: { items } });
  const view = render(<MemoryRouter><ConnectionStrip /></MemoryRouter>);
  await waitFor(() => expect(mockStatus).toHaveBeenCalled());
  return view;
};

describe('ConnectionStrip', () => {
  beforeEach(() => { mockStatus.mockReset(); });

  it.each([
    [{ attention_reason: 'ITEM_LOGIN_REQUIRED', attention_action: 'reconnect' }, 'Chase needs you to sign in again.', 'Reconnect'],
    [{ attention_reason: 'PENDING_DISCONNECT', attention_action: 'reconnect' }, 'Chase will disconnect soon.', 'Reconnect'],
    [{ attention_reason: 'USER_PERMISSION_REVOKED', attention_action: 'connect' }, 'Chase is disconnected.', 'Connect again'],
    [{ attention_reason: 'NOT_UPDATING', stale_days: 4 }, 'Chase has not updated in 4 days.', 'Check'],
  ])('names the bank, the problem and the way out', async (over, text, action) => {
    await show(bank(over), bank({ id: 2, institution_name: 'PNC' }));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: action })).toHaveAttribute('href', '/settings?tab=connections');
  });

  it('stays one line for several banks', async () => {
    await show(
      bank({ attention_reason: 'ITEM_LOGIN_REQUIRED', attention_action: 'reconnect' }),
      bank({ id: 2, institution_name: 'PNC', stale_days: 5 }),
    );
    expect(await screen.findByText('Chase, PNC need attention.')).toBeInTheDocument();
  });

  it('shows nothing when all is well, when an account could be added, or when the check fails', async () => {
    const { container, unmount } = await show(bank({ new_accounts_at: '2026-12-01T00:00:00' }));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
    unmount();
    mockStatus.mockRejectedValue(new Error('offline'));
    const failed = render(<MemoryRouter><ConnectionStrip /></MemoryRouter>);
    await waitFor(() => expect(failed.container).toBeEmptyDOMElement());
  });
});
