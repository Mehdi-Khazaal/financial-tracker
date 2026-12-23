import React, { useId, useState } from 'react';
import type { Account, SavingsGoal } from '../../../types';
import { ALLOCATABLE_TYPES } from '../../accounts/calculations/totals';
import { dollars } from '../../analytics/format';

/**
 * One line for the money no goal has, opening into where every dollar sits:
 * per account, what is set aside, held for a card, and free.
 */

interface Props { accounts: Account[]; goals: SavingsGoal[]; }

export function splitByAccount(accounts: Account[], goals: SavingsGoal[]) {
  return accounts
    .filter(a => ALLOCATABLE_TYPES.includes(a.type))
    .map(account => {
      const balance = Number(account.balance) || 0;
      const setAside = goals.flatMap(g => g.allocations).filter(a => a.account_id === account.id).reduce((s, a) => s + (Number(a.amount) || 0), 0);
      const held = Number(account.held_for_cards) || 0;
      return { account, balance, setAside, held, free: Math.max(0, Math.round((balance - setAside - held) * 100) / 100) };
    });
}

const Unallocated: React.FC<Props> = ({ accounts, goals }) => {
  const [open, setOpen] = useState(false);
  const id = useId();
  const rows = splitByAccount(accounts, goals);
  if (rows.length === 0) return null;
  const free = rows.reduce((s, r) => s + r.free, 0);

  return (
    <section aria-label="Unallocated money">
      <button type="button" className="detail-row" aria-expanded={open} aria-controls={id} onClick={() => setOpen(v => !v)}>
        <span className="text-sm font-medium" style={{ color: 'var(--fg)' }}>Unallocated</span>
        <span className="flex items-center gap-2 text-sm font-semibold tabular-nums" style={{ color: 'var(--fg)' }}>
          {dollars(free)}
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" className="w-4 h-4 transition-transform motion-reduce:transition-none"
            style={{ color: 'var(--muted)', transform: open ? 'rotate(180deg)' : undefined }} aria-hidden="true"><path d="M5 8l5 5 5-5" /></svg>
        </span>
      </button>
      {open && (
        <ul id={id} className="row-list">
          {rows.map(({ account, balance, setAside, held, free: left }) => (
            <li key={account.id} className="flex items-start justify-between gap-3 py-2.5 text-sm">
              <span className="min-w-0">
                <span className="block truncate" style={{ color: 'var(--fg)' }}>{account.name}</span>
                <span className="block text-xs tabular-nums" style={{ color: 'var(--muted)' }}>
                  {[
                    `${dollars(balance)} balance`,
                    setAside > 0 ? `${dollars(setAside)} set aside` : null,
                    held > 0 ? `${dollars(held)} held for a card payment` : null,
                  ].filter(Boolean).join(' · ')}
                </span>
              </span>
              <span className="tabular-nums font-medium shrink-0" style={{ color: 'var(--fg)' }}>{dollars(left)} free</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};

export default Unallocated;
