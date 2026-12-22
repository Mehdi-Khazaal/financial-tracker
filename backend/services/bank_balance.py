"""Which entries are part of an account's balance.

A bank-linked account's balance is the bank's own figure, written whole on
every sync. So an entry may only move the balance back if it moved it in the
first place and the bank has not replaced the figure since:

* **Imported rows never move it.** The bank's figure already counts them, so
  deleting one, editing its amount or moving it elsewhere changes nothing here.
* **Typed rows and transfers** move it until the bank's next figure arrives,
  which overwrites the change. Undoing one that is older than that figure must
  leave the balance alone.
* **Rows from a file** dated up to the bank's figure are history it already
  counts; only later ones move it.

An account no bank has ever set (`bank_balance_at` null) counts everything.
After a disconnect the last bank figure stays the starting point, so the same
rule holds and what is typed from then on counts.
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Optional

from models.database import Account


def is_counted(
    account: Account,
    *,
    created_at: Optional[datetime],
    plaid_tx_id: Optional[str] = None,
    import_batch_id: Optional[str] = None,
    on: Optional[date] = None,
) -> bool:
    if plaid_tx_id and (account.plaid_account_id or account.bank_balance_at):
        return False
    if account.bank_balance_at is None:
        return True
    if created_at is None or created_at <= account.bank_balance_at:
        return False
    return not (import_batch_id and on is not None and on <= account.bank_balance_at.date())
