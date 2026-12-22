"""Transaction ingestion: /accounts/get, /transactions/sync paging, and the
background task that runs a sync and reports it.

Every Plaid call goes through `facade._plaid_post` so a test that patches
`routers.plaid_router._plaid_post` sees every request this module makes.
"""

import re
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from typing import Optional

from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from models.auth import User
from models.database import Account, SessionLocal, Transaction, utc_now
from routers import plaid_router as facade
from routers.plaid_router import (
    MAX_PAGINATION_RESTARTS,
    SYNC_SOURCE_OTHER,
    PlaidMutationDuringPagination,
    _safe_error,
    record_sync_health,
)
from routers.plaid_router.models import PlaidItem
from services import goal_spending
from services.transaction_enrichment import (
    enrich_transaction_input,
    resolve_transaction_merchant,
    suggest_transaction_category,
)
from utils.logging import get_logger, kv
from utils.push_sender import send_push_to_user

logger = get_logger(__name__)

SYNC_OK, SYNC_ATTENTION, SYNC_FAILED, SYNC_MISSING = "ok", "attention", "failed", "missing"


def _plaid_amount(tx: dict) -> Decimal:
    return Decimal(str(tx["amount"])) * Decimal("-1")


def _plaid_description(tx: dict, fallback: Optional[str] = None) -> str:
    return tx.get("merchant_name") or tx.get("name") or fallback or "Transaction"


def _optional_date(value) -> Optional[date]:
    """Parse a Plaid ISO date, tolerating null and malformed values."""
    if not value or not isinstance(value, str):
        return None
    try:
        return date.fromisoformat(value[:10])
    except ValueError:
        return None


def _plaid_metadata(tx: dict) -> dict:
    """Extract the enrichment fields worth persisting from a Plaid transaction.

    Only what carries merchant identity or recurrence signal. Location, logo,
    website and the counterparty array are deliberately not read: none of them
    is needed to identify a merchant once `merchant_entity_id` is stored, and
    they are the bulkiest and most personal parts of the payload.
    """
    pfc = tx.get("personal_finance_category")
    if not isinstance(pfc, dict):
        pfc = {}
    return {
        "plaid_merchant_entity_id": tx.get("merchant_entity_id") or None,
        "plaid_merchant_name": tx.get("merchant_name") or None,
        # Plaid's `name` is the raw bank string. `description` collapses it
        # with `merchant_name`, so keeping it separately is the only way to
        # re-derive a merchant key later without re-fetching from Plaid.
        "original_description": tx.get("name") or None,
        "personal_finance_category_primary": pfc.get("primary") or None,
        "personal_finance_category_detailed": pfc.get("detailed") or None,
        "payment_channel": tx.get("payment_channel") or None,
        "transaction_code": tx.get("transaction_code") or None,
        "authorized_date": _optional_date(tx.get("authorized_date")),
        "iso_currency_code": tx.get("iso_currency_code")
        or tx.get("unofficial_currency_code")
        or None,
    }


def _apply_pending_replacement(db: Session, tx: dict, user_id: int, local_acct: Account) -> bool:
    """Update a categorized pending transaction when Plaid replaces it with the posted one."""
    pending_tx_id = tx.get("pending_transaction_id")
    if not pending_tx_id:
        return False

    existing = db.query(Transaction).filter(
        Transaction.user_id == user_id,
        Transaction.plaid_tx_id == pending_tx_id,
    ).first()
    if not existing:
        return False

    posted = db.query(Transaction).filter(
        Transaction.user_id == user_id,
        Transaction.plaid_tx_id == tx["transaction_id"],
    ).first()

    if posted:
        # Carry the pending row's category across so a categorization the user
        # made while the charge was pending is not lost when it settles.
        if posted.category_id is None:
            posted.category_id = existing.category_id
            posted.category_source = existing.category_source
        posted.account_id = local_acct.id
        _apply_bank_revision(db, posted, tx)
        # What goals paid of it follows the purchase to its new row.
        goal_spending.repoint(db, existing, posted)
        db.delete(existing)
        return True

    existing.account_id = local_acct.id
    existing.plaid_tx_id = tx["transaction_id"]
    _apply_bank_revision(db, existing, tx)
    # The same page usually lists the pending id as removed. Without the new id
    # stored, that lookup would find this row and delete it.
    db.flush()
    return True


_LEGACY_PREFIX = re.compile(r"^\[plaid:[^\]]+\]\s*")


def _description_is_users(row: Transaction) -> bool:
    """Whether the user wrote this description.

    Recorded on every edit since the column exists. For an older edit it is
    read off the row: a description that is neither of the bank's own names
    can only have been typed.
    """
    if row.description_edited:
        return True
    bank_names = {row.plaid_merchant_name, row.original_description} - {None}
    return bool(bank_names) and _LEGACY_PREFIX.sub("", row.description or "") not in bank_names


def _apply_bank_revision(db: Session, row: Transaction, tx: dict) -> None:
    """Bring a stored row up to date with the bank, keeping the user's edits.

    A description or date the user changed stays. An amount the user changed
    stays until the bank changes its own amount, which then wins.
    """
    revised = _plaid_amount(tx)
    bank_amount = Decimal(str(row.amount if row.bank_amount is None else row.bank_amount))
    if bank_amount != revised:
        # The bank changed the charge, so a split made for the old amount no
        # longer adds up; the main category stays.
        from services import splits as split_service
        split_service.clear_by_id(db, row.id)
        row.amount = revised
        row.bank_amount = None
        goal_spending.after_change(db, row)

    if not _description_is_users(row):
        row.description = _plaid_description(tx, row.description)

    bank_day = date.fromisoformat(tx["date"])
    if row.bank_date is None:
        row.transaction_date = bank_day
    else:
        row.bank_date = None if bank_day == row.transaction_date else bank_day
    _apply_metadata(row, _plaid_metadata(tx))


def _posted_row(db: Session, tx: dict, user_id: int, local_acct: Account) -> dict:
    """Build the enriched insert row for a *posted* Plaid transaction.

    Shared by both ingestion paths — `added`, and the `modified` fallback for a
    charge that settles under an id we never stored. Those two paths having
    their own copies is exactly how card charges went missing, so there is one
    definition and both call it.

    Stages only: the caller still owns the write, so the bulk insert's
    ON CONFLICT DO NOTHING and the per-page cursor commit are untouched.
    """
    return enrich_transaction_input(db, user_id, {
        "user_id":          user_id,
        "account_id":       local_acct.id,
        "category_id":      None,
        "amount":           _plaid_amount(tx),  # Plaid positive = debit; we store debits as negative
        "description":      _plaid_description(tx),
        "plaid_tx_id":      tx["transaction_id"],
        "transaction_date": date.fromisoformat(tx["date"]),
        **_plaid_metadata(tx),
    })


def _apply_metadata(row: Transaction, metadata: dict) -> None:
    """Write Plaid metadata onto a row and re-derive its merchant key.

    Leaves `category_id` alone — replacement and modification must never
    disturb a category the user is looking at.
    """
    for field, value in metadata.items():
        setattr(row, field, value)
    identity = resolve_transaction_merchant(
        row.description,
        plaid_merchant_entity_id=row.plaid_merchant_entity_id,
    )
    row.merchant_key = identity.key or None


def _local_balance(plaid_balances: dict, is_credit: bool) -> Optional[Decimal]:
    """Plaid's balance, in Fintrack's sign convention.

    Plaid and Fintrack describe a credit card from opposite sides. Plaid states
    it as a liability — *"For `credit`-type accounts, a positive balance
    indicates the amount owed; a negative amount indicates the lender owing the
    account holder"* — while Fintrack stores every account from the holder's
    side, where money you owe is negative and money owed to you is positive.
    One negation converts between them.

    This used to be `-abs(current)`, which is the same thing for the ordinary
    case and silently wrong for the interesting one: overpay a card and Plaid
    reports a *negative* current balance, which `-abs` mapped straight back to
    negative — indistinguishable from owing that amount. A card the issuer owed
    money on displayed as debt, and the overpayment was invisible in net worth.

    Depository accounts are already stated from the holder's side and pass
    through untouched.

    None when the bank did not give a balance. That is "unknown", never zero:
    the caller keeps the figure it has.
    """
    if plaid_balances.get("current") is None:
        return None
    current = Decimal(str(plaid_balances["current"]))
    return -current if is_credit else current


def _match_local_account(
    db: Session, user_id: int, plaid_acct_id: str, acct_name: str
) -> Optional[Account]:
    """The local account a Plaid account belongs to, if one already exists.

    Two rules, in order:

    1. **Plaid's account id**, which is authoritative and unambiguous.
    2. **The name — but only for an account no bank has claimed.** Matching on
       a name is how a "Savings" someone typed in by hand gets adopted the
       first time their bank is connected, instead of appearing twice.

    The `plaid_account_id IS NULL` half of that second rule is the load-bearing
    part. Without it, connecting a bank whose account happens to share a name
    with one *another* bank already owns would take that account over:
    overwrite its balance and repoint its `plaid_account_id`, which is unique,
    so it either steals the link or fails the write outright. Generic names —
    "Savings", "Checking", "Credit Card" — make that collision ordinary rather
    than exotic.

    `account_links.attach_accounts` calls this for the first connect and for
    every sync, after looking for an account of a removed connection.
    """
    by_plaid_id = (
        db.query(Account)
        .filter(Account.user_id == user_id, Account.plaid_account_id == plaid_acct_id)
        .first()
    )
    if by_plaid_id:
        return by_plaid_id

    return (
        db.query(Account)
        .filter(
            Account.user_id == user_id,
            Account.name == acct_name,
            Account.plaid_account_id.is_(None),
        )
        .first()
    )


def _uniform_rows(rows: list[dict]) -> list[dict]:
    """Give every row the same keys, filling the gaps with None.

    A multi-row INSERT is compiled from the *first* row's key set, and a column
    missing from a later row needs a Python-side default that these nullable
    columns do not have. One row carrying an extra key therefore raises
    CompileError and **no** row on the page is written — the statement never
    reaches the database. Enrichment is the source of that asymmetry, since it
    fills the category fields only when it has an answer, so the rows are
    squared up here rather than trusting every producer to stay in step.

    Order is first-seen, not set order, so the generated SQL is stable.
    """
    keys = {key: None for row in rows for key in row}
    return [{key: row.get(key) for key in keys} for row in rows]


# ─── Sync logic ───────────────────────────────────────────────────────────────
@dataclass
class SyncReport:
    """What a sync did besides adding rows."""

    modified: int = 0
    removed: int = 0
    # The Item's own error as `/accounts/get` reports it. Plaid may keep
    # answering with old data while a bank needs a new sign-in, so a sync that
    # raised nothing is not proof that the connection works.
    item_error: Optional[str] = None


def _sync_item(db: Session, item: PlaidItem, user_id: int, report: Optional[SyncReport] = None) -> int:
    """Sync one Plaid item. Returns number of new transactions added."""
    from routers.plaid_router import account_links

    report = report if report is not None else SyncReport()
    added_count = 0
    cursor = item.cursor or ""

    access_token = facade._item_access_token(db, item)
    accounts_data = facade._plaid_post("/accounts/get", {"access_token": access_token})
    error = (accounts_data.get("item") or {}).get("error") or {}
    report.item_error = facade._error_code(error.get("error_code"))

    local_acct_cache = account_links.attach_accounts(db, item, accounts_data.get("accounts", []))
    # Committed before paging: the lock is not held across bank calls, and a
    # pagination restart (which rolls back) cannot lose the new balances.
    db.commit()

    def local_account(tx: dict, page: dict) -> Account:
        account = local_acct_cache.get(tx["account_id"])
        if account is None:
            account = account_links.account_for_transaction(db, item, tx["account_id"], page.get("accounts") or [])
            local_acct_cache[tx["account_id"]] = account
        return account

    # Page through /transactions/sync, committing after each page.
    #
    # The cursor the cycle *starts* from is remembered, because a
    # mutation-during-pagination error invalidates every intermediate cursor
    # this cycle produced. On that error the loop restarts from here rather
    # than resuming from wherever it got to. Re-fetching already-stored
    # transactions is harmless: the insert is ON CONFLICT DO NOTHING keyed on
    # `plaid_tx_id`, so a restart cannot duplicate anything.
    cycle_start_cursor = cursor
    restarts = 0
    while True:
        body: dict = {"access_token": access_token, "count": 500}
        if cursor:
            body["cursor"] = cursor
        try:
            data = facade._plaid_post("/transactions/sync", body)
        except PlaidMutationDuringPagination:
            restarts += 1
            if restarts > MAX_PAGINATION_RESTARTS:
                logger.warning(
                    "plaid_sync_mutation_restart_limit %s",
                    kv(item_id=item.id, user_id=user_id, restarts=restarts - 1),
                )
                raise
            # Discard anything staged and rewind the stored cursor to where
            # the cycle began, so no intermediate cursor survives.
            #
            # `added_count` is deliberately *not* reset. The error surfaces on
            # the request at the top of an iteration, by which point every
            # counted row was already committed by the previous iteration —
            # those rows are genuinely in the database. On the retry they are
            # re-offered and absorbed by ON CONFLICT DO NOTHING, contributing
            # a rowcount of zero, so they are counted exactly once.
            db.rollback()
            cursor = cycle_start_cursor
            report.modified = report.removed = 0
            item.cursor = cycle_start_cursor or None
            db.commit()
            logger.info(
                "plaid_sync_mutation_restart %s",
                kv(item_id=item.id, user_id=user_id, attempt=restarts),
            )
            continue

        # One writer per connection while a page is stored, so two syncs at once
        # cannot both match the same waiting row.
        db.query(PlaidItem.id).filter(PlaidItem.id == item.id).with_for_update().first()
        # And one change to goal money at a time: a revised or removed purchase
        # gives back what a goal paid for it.
        goal_spending.lock(db, user_id)

        # Added — bulk insert; ON CONFLICT DO NOTHING is atomic, no race condition possible.
        # Skip pending charges entirely — they get replaced by a posted transaction with a
        # different transaction_id, forcing the user to re-categorize each time. We only
        # import posted (settled) transactions so each purchase is categorized once.
        incoming = []
        for tx in data.get("added", []):
            if tx.get("pending"):
                continue
            local_acct = local_account(tx, data)
            if _apply_pending_replacement(db, tx, user_id, local_acct):
                continue
            incoming.append((tx, local_acct))
        # After a reconnect the bank sends the whole history under new ids.
        relinked = account_links.claim_waiting_rows(db, user_id, incoming)
        rows_to_add = []
        for tx, local_acct in incoming:
            if tx["transaction_id"] in relinked:
                continue
            # Same enrichment step manual entry uses, so a bank-imported row
            # gets a merchant key and a category suggestion instead of landing
            # permanently uncategorized.
            rows_to_add.append(_posted_row(db, tx, user_id, local_acct))
        if rows_to_add:
            result = db.execute(
                pg_insert(Transaction).values(_uniform_rows(rows_to_add)).on_conflict_do_nothing()
            )
            added_count += result.rowcount

        # Modified — update amount/description/date if Plaid revised a transaction.
        #
        # A modified transaction may have *no row to modify*, and that case is
        # not an anomaly: card issuers settle a charge under the **same**
        # transaction_id, flipping `pending` false and delivering the settle
        # here rather than in `added`. The pending form was skipped on the way
        # in (see above), so there is nothing to update — and without the
        # fallback insert below, such a charge has no path into the ledger at
        # all. The cursor still advances at the end of the page, so the loss is
        # permanent rather than retried. This is why card accounts appeared to
        # stop syncing while checking accounts kept working: checking activity
        # changes id on settle and so arrives via `added` + `pending_transaction_id`.
        settled = []
        for tx in data.get("modified", []):
            existing = db.query(Transaction).filter(
                Transaction.user_id == user_id,
                Transaction.plaid_tx_id == tx["transaction_id"],
            ).first()
            if not existing:
                # Still unsettled — Plaid will deliver it again when it posts.
                if tx.get("pending"):
                    continue
                local_acct = local_account(tx, data)
                # A legacy pending row (stored before pending charges were
                # skipped) is replaced rather than duplicated.
                if _apply_pending_replacement(db, tx, user_id, local_acct):
                    continue
                settled.append((tx, local_acct))
                continue

            _apply_bank_revision(db, existing, tx)
            report.modified += 1
            # Only fill a category that is still empty. A category the
            # user set — or one we inferred and they left in place — is
            # never overwritten by a later sync.
            if existing.category_id is None:
                identity = resolve_transaction_merchant(
                    existing.description,
                    plaid_merchant_entity_id=existing.plaid_merchant_entity_id,
                )
                category_id, source = suggest_transaction_category(
                    db,
                    user_id,
                    identity,
                    pfc_primary=existing.personal_finance_category_primary,
                )
                if category_id is not None:
                    existing.category_id = category_id
                    existing.category_source = source

        relinked = account_links.claim_waiting_rows(db, user_id, settled)
        recovered_rows = [
            _posted_row(db, tx, user_id, local_acct)
            for tx, local_acct in settled
            if tx["transaction_id"] not in relinked
        ]
        if recovered_rows:
            result = db.execute(
                pg_insert(Transaction).values(_uniform_rows(recovered_rows)).on_conflict_do_nothing()
            )
            added_count += result.rowcount

        # Removed — Plaid pulled the transaction back (e.g. a declined pending charge)
        for tx in data.get("removed", []):
            existing = db.query(Transaction).filter(
                Transaction.user_id == user_id,
                Transaction.plaid_tx_id == tx["transaction_id"],
            ).first()
            if existing:
                goal_spending.before_delete(db, existing)
                db.delete(existing)
                report.removed += 1

        cursor = data.get("next_cursor", cursor)
        item.cursor = cursor
        db.commit()  # Commit per page — cursor is saved even if a later page fails

        if not data.get("has_more", False):
            break

    return added_count


def _reconcile_recurring(db: Session, user_id: int) -> None:
    """Mark tracked bills paid from the charges this sync just imported.

    Isolated so a problem here can never fail or roll back the sync itself —
    the transactions are already committed, and the nightly job reconciles
    again anyway.
    """
    try:
        from services import recurring_bills
        owner = db.query(User).filter(User.id == user_id).first()
        if owner and recurring_bills.reconcile_user(db, owner):
            db.commit()
    except Exception:
        db.rollback()
        logger.exception("plaid_recurring_reconcile_failed %s", kv(user_id=user_id))


def _notify_budgets(db: Session, user_id: int) -> None:
    """Over-budget pushes for anything this import tipped over. Same isolation
    as reconciliation: the sync has already succeeded and committed."""
    try:
        from services import budgets
        owner = db.query(User).filter(User.id == user_id).first()
        if owner:
            budgets.notify_over_budget(db, owner, send_push_to_user)
    except Exception:
        db.rollback()
        logger.exception("plaid_budget_notify_failed %s", kv(user_id=user_id))


def _notify_balances(db: Session, user_id: int) -> None:
    """Low-balance pushes after an import moved balances. Isolated like the rest."""
    try:
        from services import alerts
        owner = db.query(User).filter(User.id == user_id).first()
        if owner:
            alerts.check_low_balances(db, owner, send_push_to_user)
    except Exception:
        db.rollback()
        logger.exception("plaid_balance_notify_failed %s", kv(user_id=user_id))


def _notify_payday(db, user_id: int) -> bool:
    """Push the paycheck plan when a paycheck has just landed. True when sent."""
    from models.auth import User
    from services import paycheck_plan
    from utils.dates import user_today

    try:
        user = db.get(User, user_id)
        if user is None:
            return False
        current = paycheck_plan.payday_to_announce(db, user_id, user_today(user))
        if current is None:
            return False
        title, body = paycheck_plan.payday_message(current)
        if send_push_to_user(db, user_id, title, body, url="/portfolio?tab=savings", tag="payday") == 0:
            # No device took it. Not marked, so the next import within the
            # payday window tries again.
            return False
        paycheck_plan.mark_announced(db, user_id, current.payday.on)
        return True
    except Exception:
        logger.exception("payday_notify_failed %s", kv(user_id=user_id))
        db.rollback()
        return False


def _do_sync_and_notify(plaid_item_db_id: int, user_id: int, source: str = SYNC_SOURCE_OTHER) -> str:
    """Background task — owns its own DB session so it outlives the request.

    `source` records what triggered this run so the health record can tell a
    webhook-driven sync from a button press. That distinction is the whole
    point of the observability: if every recent sync is `manual`, webhooks are
    not arriving, whatever Plaid believes it sent.

    Returns `ok`, `attention` (it cannot work until the user acts), `failed`,
    or `missing`. Only the nightly job reads it.
    """
    from routers.plaid_router import attention

    db = SessionLocal()
    started_at = utc_now()
    try:
        item = db.query(PlaidItem).filter(PlaidItem.id == plaid_item_db_id).first()
        if not item:
            return SYNC_MISSING
        report = SyncReport()
        try:
            count = _sync_item(db, item, user_id, report)
        except Exception as exc:
            # The session may be mid-failure; without this the health write
            # would fail too and the error would never be seen.
            db.rollback()
            record_sync_health(db, item, source=source, ok=False, error=_safe_error(exc))
            code = getattr(exc, "error_code", None)
            if not attention.needs_user(code):
                raise
            attention.flag(db, item, code)
            attention.notify(db, item.id)
            return SYNC_ATTENTION
        if report.item_error:
            record_sync_health(
                db, item, source=source, ok=False, error=f"PlaidAPIError: {report.item_error}",
                added=count, modified=report.modified, removed=report.removed,
            )
            attention.flag(db, item, report.item_error)
            attention.notify(db, item.id)
        else:
            record_sync_health(
                db, item, source=source, ok=True,
                added=count, modified=report.modified, removed=report.removed,
            )
            attention.clear_after_sync(db, item, started_at)
        if count > 0:
            _reconcile_recurring(db, user_id)
            _notify_budgets(db, user_id)
            _notify_balances(db, user_id)
            # A paycheck landing is the one sync worth its own message: what
            # arrived, what is spoken for, what is free. It replaces the
            # generic "sync complete" push rather than adding a second one.
            if not _notify_payday(db, user_id):
                send_push_to_user(
                    db, user_id,
                    "Bank sync complete",
                    f"{count} new transaction{'s' if count != 1 else ''} imported from {item.institution_name or 'your bank'}.",
                    url="/transactions",
                    tag="plaid-sync",
                )
        return SYNC_ATTENTION if report.item_error else SYNC_OK
    except Exception:
        logger.exception("plaid_sync_failed %s", kv(item_id=plaid_item_db_id, user_id=user_id))
        return SYNC_FAILED
    finally:
        db.close()
