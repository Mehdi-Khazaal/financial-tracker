import type { PlaidSyncStatusRow } from '../types';

/**
 * What to say about a connection that needs the user, in one place, so the
 * Dashboard strip and the card in Settings never word it differently.
 *
 * The server decides that something is wrong and what would fix it
 * (`attention_reason`, `attention_action`, `stale_days`); this only words it.
 */
export type AttentionFields = Partial<Pick<
  PlaidSyncStatusRow,
  'attention_reason' | 'attention_action' | 'stale_days' | 'new_accounts_at'
>>;

export interface Attention {
  /** Follows the bank's name: "Chase" + " needs you to sign in again." */
  problem: string;
  detail: string;
  /** The button: sign in again, start over, or just look. */
  action: 'reconnect' | 'connect' | null;
}

const PENDING = ['PENDING_DISCONNECT', 'PENDING_EXPIRATION'];

export function attentionFor(row: AttentionFields): Attention | null {
  const action = row.attention_action ?? null;
  if (action === 'connect') {
    return {
      problem: 'is disconnected.',
      detail: 'Your bank ended this connection. Connect it again: your accounts and history stay.',
      action,
    };
  }
  if (action === 'reconnect') {
    if (PENDING.includes(row.attention_reason ?? '')) {
      return {
        problem: 'will disconnect soon.',
        detail: 'Your bank will end this connection within days. Reconnect now to keep transactions coming in.',
        action,
      };
    }
    if (row.attention_reason === 'USER_ACCOUNT_REVOKED') {
      return {
        problem: 'stopped sharing an account.',
        detail: 'Reconnect and choose the account again to keep it up to date.',
        action,
      };
    }
    return {
      problem: 'needs you to sign in again.',
      detail: 'Your bank needs you to sign in again before it will share new transactions.',
      action,
    };
  }
  if (row.stale_days) {
    return {
      problem: `has not updated in ${row.stale_days} days.`,
      detail: `No new data for ${row.stale_days} days. Fintrack tries again every night.`,
      action: null,
    };
  }
  return null;
}
