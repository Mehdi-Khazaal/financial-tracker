"""Which local account a bank account belongs to, and which stored row a bank
transaction already is.

Connecting a bank again gives every account and transaction a new Plaid id.
Matching on ids alone would add each account a second time with its whole
history, leaving the categories, notes, splits and links on the old copy. So:

* removing a connection keeps each account's bank and last digits, and marks
  its imported rows as waiting (`relink_pending`): their ids are dead;
* connecting the same bank again adopts an old account when exactly one fits;
* its transactions then claim the waiting rows, one for one, by account,
  amount and date.

Whenever there is a choice to make, nothing is adopted or claimed. A duplicate
is visible and can be deleted; a wrongly merged row is neither.
"""

from __future__ import annotations

import json
from collections import defaultdict
from datetime import date
from decimal import Decimal
from typing import Iterable, Optional

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from models.database import Account, ExpectedRefund, RecurringTransaction, Transaction, Transfer, utc_now
from routers import plaid_router as facade
from routers.plaid_router import PLAID_TO_ACCOUNT_TYPE
from routers.plaid_router.models import PlaidItem
from utils.logging import get_logger, kv

logger = get_logger(__name__)

# The name used when Plaid could not say which bank it is. Two unknown banks
# would share it, so it identifies nothing.
UNKNOWN_BANK = "bank"


def _fold(value: Optional[str]) -> str:
    return " ".join((value or "").split()).casefold()


def _account_name(payload: dict, item: PlaidItem) -> str:
    return (payload.get("official_name") or payload.get("name") or item.institution_name or "Bank account")[:100]


def _account_type(payload: dict) -> str:
    return PLAID_TO_ACCOUNT_TYPE.get((payload.get("subtype") or "other").lower(), "checking")


def ignored_ids(item: PlaidItem) -> set[str]:
    try:
        return set(json.loads(item.ignored_account_ids or "[]"))
    except (TypeError, ValueError):
        return set()


def ignore_account(db: Session, account: Account) -> None:
    """The user deleted this empty account: a sync must not bring it back.

    It returns only if the bank later sends a transaction for it, because that
    transaction has to go somewhere.
    """
    if not account.plaid_account_id or account.plaid_item_id is None:
        return
    item = (
        db.query(PlaidItem)
        .filter(PlaidItem.id == account.plaid_item_id, PlaidItem.user_id == account.user_id)
        .first()
    )
    if item is not None:
        item.ignored_account_ids = json.dumps(sorted(ignored_ids(item) | {account.plaid_account_id}))


# ─── Removing a connection ───────────────────────────────────────────────────
def release_accounts(db: Session, item: PlaidItem) -> None:
    """Detach a connection's accounts before its row is deleted. No commit."""
    only_connection = (
        db.query(PlaidItem.id).filter(PlaidItem.user_id == item.user_id, PlaidItem.id != item.id).first() is None
    )
    linked = db.query(Account).filter(Account.user_id == item.user_id, Account.plaid_account_id.isnot(None)).all()
    released = []
    for account in linked:
        # Linked before accounts remembered their connection, and not synced
        # since. With no other bank connected it can only be this one's.
        unlabelled = account.plaid_item_id is None and account.institution_name is None
        if account.plaid_item_id == item.id or (unlabelled and only_connection):
            account.plaid_item_id = None
            account.institution_name = item.institution_name
            released.append(account.id)
    if released:
        db.query(Transaction).filter(
            Transaction.user_id == item.user_id,
            Transaction.account_id.in_(released),
            Transaction.plaid_tx_id.isnot(None),
        ).update({"relink_pending": True}, synchronize_session=False)
    db.flush()


# ─── Accounts ────────────────────────────────────────────────────────────────
def _fits(payload: dict, item: PlaidItem, account: Account, *, strictly: bool) -> bool:
    mask = payload.get("mask")
    same_name = _fold(_account_name(payload, item)) == _fold(account.name)
    same_type = _account_type(payload) == account.type
    if mask and account.plaid_mask:
        if mask != account.plaid_mask:
            return False
        return (same_name and same_type) if strictly else (same_name or same_type)
    return same_name and same_type


def _adoptable(db: Session, item: PlaidItem, payloads: list[dict], listed: set[str]) -> dict[str, Account]:
    """Old disconnected accounts of this bank, each paired with the one new
    account it fits. Exact fits first; a fit that is not unique both ways is
    no fit."""
    if not payloads or _fold(item.institution_name) in ("", UNKNOWN_BANK):
        return {}
    candidates = [
        account
        for account in db.query(Account).filter(
            Account.user_id == item.user_id,
            Account.plaid_account_id.isnot(None),
            Account.plaid_item_id.is_(None),
            Account.institution_name.isnot(None),
        ).order_by(Account.id)
        if account.plaid_account_id not in listed and _fold(account.institution_name) == _fold(item.institution_name)
    ]
    pairs: dict[str, Account] = {}
    for strictly in (True, False):
        waiting = [p for p in payloads if p["account_id"] not in pairs]
        taken = {account.id for account in pairs.values()}
        free = [account for account in candidates if account.id not in taken]
        fits = {p["account_id"]: [a for a in free if _fits(p, item, a, strictly=strictly)] for p in waiting}
        wanted = defaultdict(int)
        for options in fits.values():
            for account in options:
                wanted[account.id] += 1
        for plaid_id, options in fits.items():
            if len(options) == 1 and wanted[options[0].id] == 1:
                pairs[plaid_id] = options[0]
    return pairs


def attach_accounts(
    db: Session, item: PlaidItem, payloads: Iterable[dict], *, complete: bool = True,
) -> dict[str, Optional[Account]]:
    """Find or create the local account for each bank account and set its balance.

    Used by the first connect and by every sync, so an account that appears
    later gets the same treatment. `complete` means the list is everything the
    connection shares; an account missing from it is no longer fed by it.
    An account the user deleted maps to None. Flushes, does not commit.
    """
    # One at a time per connection: the first connect and the bank's first
    # webhook can arrive together, and both would create every account.
    db.query(PlaidItem.id).filter(PlaidItem.id == item.id).with_for_update().first()

    payloads = [p for p in payloads if p.get("account_id")]
    listed = {p["account_id"] for p in payloads}
    if complete and payloads:
        for account in db.query(Account).filter(Account.user_id == item.user_id, Account.plaid_item_id == item.id):
            if account.plaid_account_id not in listed:
                account.plaid_item_id = None
        db.flush()

    known = {
        account.plaid_account_id: account
        for account in db.query(Account).filter(
            Account.user_id == item.user_id, Account.plaid_account_id.in_(listed),
        )
    } if listed else {}
    ignored = ignored_ids(item) if complete else set()
    fresh = [p for p in payloads if p["account_id"] not in known and p["account_id"] not in ignored]
    adopted = _adoptable(db, item, fresh, listed)

    result: dict[str, Optional[Account]] = {}
    for payload in payloads:
        plaid_id = payload["account_id"]
        if plaid_id in ignored and plaid_id not in known:
            result[plaid_id] = None
            continue
        account = known.get(plaid_id) or adopted.get(plaid_id)
        if account is None:
            account = facade._match_local_account(db, item.user_id, plaid_id, _account_name(payload, item))
        if account is None:
            account = Account(
                user_id=item.user_id,
                name=_account_name(payload, item),
                type=_account_type(payload),
                balance=Decimal("0"),
                currency="USD",
                bank_balance_at=utc_now(),
            )
            db.add(account)
            logger.info("plaid_account_added %s", kv(item_id=item.id, user_id=item.user_id))
        elif plaid_id in adopted:
            logger.info("plaid_account_readopted %s", kv(item_id=item.id, user_id=item.user_id, account_id=account.id))
        account.plaid_account_id = plaid_id
        account.plaid_item_id = item.id
        account.institution_name = item.institution_name
        account.plaid_mask = (payload.get("mask") or account.plaid_mask or None)
        balance = facade._local_balance(
            payload.get("balances") or {}, (payload.get("subtype") or "").lower() in ("credit card", "credit"),
        )
        if balance is not None:
            account.balance = balance
            account.bank_balance_at = utc_now()
        # Flushed one by one, so the next lookup sees this account as taken.
        db.flush()
        result[plaid_id] = account
    return result


def account_for_transaction(
    db: Session, item: PlaidItem, plaid_id: str, page_accounts: Iterable[dict],
) -> Account:
    """The account for a transaction whose account the bank did not list.

    Never None: the cursor moves past this transaction, so dropping it would
    lose it for good. With nothing known about the account, a plain one is
    created and the next account list fills in its balance.
    """
    account = (
        db.query(Account)
        .filter(Account.user_id == item.user_id, Account.plaid_account_id == plaid_id)
        .first()
    )
    if account is None:
        payload = next((a for a in page_accounts if a.get("account_id") == plaid_id), {"account_id": plaid_id})
        account = attach_accounts(db, item, [payload], complete=False)[plaid_id]
    if plaid_id in ignored_ids(item):
        item.ignored_account_ids = json.dumps(sorted(ignored_ids(item) - {plaid_id}))
    return account


# ─── Transactions ────────────────────────────────────────────────────────────
def _bank_key(row: Transaction) -> tuple[int, Decimal, date]:
    """The row as the bank knows it, whatever the user changed since."""
    amount = row.amount if row.bank_amount is None else row.bank_amount
    return row.account_id, Decimal(str(amount)).quantize(Decimal("0.01")), row.bank_date or row.transaction_date


def _same_name(tx: dict, row: Transaction) -> bool:
    if tx.get("name") and row.original_description:
        return _fold(tx["name"]) == _fold(row.original_description)
    names = {_fold(tx.get("name")), _fold(tx.get("merchant_name"))} - {""}
    return _fold(row.description) in names or _fold(row.plaid_merchant_name) in names


def _different_merchant(tx: dict, row: Transaction) -> bool:
    new, old = tx.get("merchant_entity_id"), row.plaid_merchant_entity_id
    return bool(new and old and new != old)


def _user_state(db: Session, rows: list[Transaction]) -> dict[int, tuple]:
    """Only state a reconnect must never attach to the wrong purchase."""
    ids = [row.id for row in rows]
    transfers = {
        row_id: transfer_id
        for transfer_id, row_id in db.query(Transfer.id, Transfer.source_transaction_id).filter(
            Transfer.source_transaction_id.in_(ids),
        )
    }
    recurring: dict[int, list[int]] = defaultdict(list)
    for recurring_id, row_id in db.query(
        RecurringTransaction.id, RecurringTransaction.last_transaction_id,
    ).filter(RecurringTransaction.last_transaction_id.in_(ids)):
        recurring[row_id].append(recurring_id)

    refunds = {
        row_id for pair in db.query(ExpectedRefund.transaction_id, ExpectedRefund.refund_transaction_id).filter(
            or_(ExpectedRefund.transaction_id.in_(ids), ExpectedRefund.refund_transaction_id.in_(ids)),
        ) for row_id in pair
    }

    signatures = {}
    for row in rows:
        bank_names = {_fold(row.original_description), _fold(row.plaid_merchant_name)} - {''}
        # A name from one of the user's rules is given again by the rule.
        user_description = row.description if row.description_source is None and (
            row.description_edited or (bank_names and _fold(row.description) not in bank_names)
        ) else None
        signatures[row.id] = (
            # Null sources predate category provenance, so a category there
            # may also be a user choice and must be treated conservatively.
            row.category_id if row.category_source in (None, 'user') else None,
            user_description,
            str(row.amount) if row.bank_amount is not None else None,
            row.transaction_date if row.bank_date is not None else None,
            row.one_off,
            tuple((split.category_id, str(split.amount), split.note) for split in row.splits),
            tuple(row.collection_ids),
            row.note,
            tuple(row.tags),
            row.id in refunds,
            transfers.get(row.id),
            tuple(sorted(recurring.get(row.id, []))),
        )
    return signatures


def claim_waiting_rows(db: Session, user_id: int, incoming: list[tuple[dict, Account]]) -> set[str]:
    """Give waiting rows their new ids. Returns the transaction ids handled.

    One transaction claims one row, so two real purchases of the same amount on
    the same day stay two. Rows with the same bank text go first; what is left
    is claimed only when one row and one transaction remain for that account,
    amount and day, and they are not known to be different merchants.
    """
    if not incoming:
        return set()
    days = [date.fromisoformat(tx["date"]) for tx, _ in incoming]
    bank_day = func.coalesce(Transaction.bank_date, Transaction.transaction_date)
    waiting = (
        db.query(Transaction)
        .filter(
            Transaction.user_id == user_id,
            Transaction.relink_pending.is_(True),
            Transaction.account_id.in_({account.id for _, account in incoming}),
            bank_day >= min(days),
            bank_day <= max(days),
        )
        .order_by(Transaction.id)
        .all()
    )
    if not waiting:
        return set()
    stored = {
        row[0] for row in db.query(Transaction.plaid_tx_id).filter(
            Transaction.plaid_tx_id.in_([tx["transaction_id"] for tx, _ in incoming]),
        )
    }
    rows_by_key: dict[tuple, list[Transaction]] = defaultdict(list)
    for row in waiting:
        rows_by_key[_bank_key(row)].append(row)
    txs_by_key: dict[tuple, list[dict]] = defaultdict(list)
    for tx, account in incoming:
        if tx["transaction_id"] not in stored:
            stored.add(tx["transaction_id"])
            amount = facade._plaid_amount(tx).quantize(Decimal("0.01"))
            txs_by_key[(account.id, amount, date.fromisoformat(tx["date"]))].append(tx)

    claimed: set[str] = set()
    state = _user_state(db, waiting)

    def claim(tx: dict, row: Transaction) -> None:
        row.plaid_tx_id = tx["transaction_id"]
        row.relink_pending = None
        facade._apply_bank_revision(db, row, tx)
        claimed.add(tx["transaction_id"])

    for key, txs in txs_by_key.items():
        rows = rows_by_key.get(key, [])
        left = []
        for tx in txs:
            named = [row for row in rows if _same_name(tx, row) and not _different_merchant(tx, row)]
            merchant_id = tx.get('merchant_entity_id')
            exact = [row for row in named if merchant_id and row.plaid_merchant_entity_id == merchant_id]
            candidates = exact or named
            if not candidates or len({state[row.id] for row in candidates}) > 1:
                left.append(tx)
            else:
                rows.remove(candidates[0])
                claim(tx, candidates[0])
        if len(left) == 1 and len(rows) == 1 and not _different_merchant(left[0], rows[0]):
            claim(left[0], rows[0])
    db.flush()
    if claimed:
        logger.info("plaid_rows_relinked %s", kv(user_id=user_id, count=len(claimed)))
    return claimed
