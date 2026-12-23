"""Account lifecycle: take your data with you, or leave entirely.

Two things a person must be able to do without asking anyone:

* **Export** all portable user-owned data Fintrack holds about them — as JSON
  (with security and operational exclusions documented below) and as a CSV of
  transactions for a spreadsheet.
* **Delete** the account. Bank connections are removed at Plaid first
  (best effort, because a live Item at Plaid after the person is gone is
  the worse failure), push subscriptions and every row cascade with the user,
  and the session cookies are cleared. The password is required so a stolen
  cookie cannot destroy an account.
"""

from __future__ import annotations

import csv
import io
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session, selectinload

from models.auth import AuthFailure, RecoveryCode, User, UserSession
from models.database import (
    Account,
    AccountBalanceSnapshot,
    Asset,
    AssistantPendingAction,
    AssistantSpendDaily,
    AssistantUsageDaily,
    Budget,
    CategorizationRule,
    Collection,
    CollectionTransaction,
    CronRun,
    AssistantConversation,
    AssistantMemory,
    AssistantMessage,
    Category,
    GoalSpend,
    GoalSpendRefund,
    GoalSpendReturn,
    GoalSpendSource,
    IdempotencyKey,
    InvestmentTrade,
    Job,
    Loan,
    MarketPrice,
    MerchantAlias,
    MerchantCanonical,
    PaycheckCheckoff,
    PaycheckIgnoredPayer,
    PaycheckLine,
    PaycheckPlan,
    PaycheckSource,
    PayrollContribution,
    RecurringDismissal,
    RecurringTransaction,
    SavingsGoal,
    SavingsGoalAllocation,
    ExpectedRefund,
    Tag,
    TaxFolderChoice,
    Transaction,
    TransactionSplit,
    TransactionTag,
    Transfer,
    UserPreferences,
    get_db,
)
from models.push import HeldPush, PushSubscription
from routers import plaid_router
from routers.plaid_router.models import PlaidItem
from utils.auth import clear_auth_cookies, get_current_user, verify_password
from utils.limiter import limiter
from utils.logging import get_logger, kv

router = APIRouter(prefix="/account", tags=["account"])
logger = get_logger(__name__)

EXPORT_VERSION = 1


# Export policy is deliberately next to the exporter rather than hidden in a
# test.  New SQLAlchemy tables and columns make the coverage test fail until a
# maintainer either exports them or records why they are operational/security
# state instead of portable user data.
EXPORTED_MODELS = {
    model.__tablename__: model
    for model in (
        User,
        Account,
        Category,
        Transaction,
        TransactionSplit,
        Tag,
        TransactionTag,
        ExpectedRefund,
        Transfer,
        InvestmentTrade,
        PayrollContribution,
        Asset,
        SavingsGoal,
        SavingsGoalAllocation,
        GoalSpend,
        GoalSpendSource,
        GoalSpendRefund,
        GoalSpendReturn,
        RecurringTransaction,
        RecurringDismissal,
        Loan,
        PlaidItem,
        AssistantMemory,
        AssistantConversation,
        AssistantMessage,
        UserPreferences,
        Budget,
        CategorizationRule,
        Collection,
        CollectionTransaction,
        PaycheckPlan,
        PaycheckSource,
        PaycheckIgnoredPayer,
        PaycheckLine,
        PaycheckCheckoff,
        AccountBalanceSnapshot,
        TaxFolderChoice,
    )
}

# Entire tables which are not portable user content.  Each reason is security
# documentation and part of the schema-drift guard in the tests.
EXCLUDED_TABLES = {
    AuthFailure.__tablename__: "login-throttle security bookkeeping, keyed by an identifier rather than a user",
    RecoveryCode.__tablename__: "hashed authentication recovery secrets",
    PushSubscription.__tablename__: "push endpoints and encryption keys are delivery credentials",
    HeldPush.__tablename__: "alerts waiting a few hours for quiet hours to end",
    UserSession.__tablename__: "sign-in state; its token identifiers are credentials",
    AssistantPendingAction.__tablename__: "short-lived confirmation tokens and pending session state",
    AssistantUsageDaily.__tablename__: "internal rate-limit and cost-accounting bookkeeping",
    AssistantSpendDaily.__tablename__: "the service's own spending per day, not owned by a user",
    IdempotencyKey.__tablename__: "short-lived request replay cache containing request hashes and response bodies",
    CronRun.__tablename__: "last run of each scheduled job, not owned by a user",
    Job.__tablename__: "internal background-worker queue and retry bookkeeping",
    MarketPrice.__tablename__: "shared market-data cache, not owned by a user",
    MerchantCanonical.__tablename__: "shared canonical merchant dictionary, not owned by a user",
    MerchantAlias.__tablename__: "shared canonical merchant dictionary, not owned by a user",
}

# Columns excluded from otherwise exported tables.  `user_id` is a tenant
# boundary, not portable content, and was never present in the public export.
# It is listed once and applied to every user-owned model.
COMMON_COLUMN_EXCLUSIONS = {
    "user_id": "tenant boundary; every query is already scoped to the exporting user",
}
EXCLUDED_COLUMNS = {
    "users": {
        "hashed_password": "password verifier",
        "is_verified": "internal authentication state",
        "is_admin": "internal authorization state",
        "session_version": "session-revocation bookkeeping",
        "totp_secret": "encrypted two-factor credential",
        "totp_pending_secret": "temporary encrypted two-factor credential",
        "totp_last_step": "two-factor replay-prevention state",
    },
    "accounts": {
        "low_balance_notified_on": "notification de-duplication bookkeeping",
        "idle_cash_notified_on": "notification de-duplication bookkeeping",
    },
    "budgets": {"notified_month": "notification de-duplication bookkeeping"},
    "collections": {
        "suggestions_reviewed_at": "suggestion-engine bookkeeping",
        "updated_at": "record-maintenance bookkeeping; omitted from the legacy collection shape",
    },
    "savings_goals": {"milestone_notified": "notification de-duplication bookkeeping"},
    "recurring_transactions": {
        "reminder_sent_for": "notification de-duplication bookkeeping",
        "missed_alert_sent_for": "notification de-duplication bookkeeping",
        "price_alert_sent_on": "notification de-duplication bookkeeping",
    },
    "paycheck_plans": {"last_notified_payday": "notification de-duplication bookkeeping"},
    "user_preferences": {"weekly_summary_sent_on": "notification de-duplication bookkeeping"},
    "plaid_items": {
        "access_token": "encrypted bank-connection credential",
        "item_id": "provider-side bank-connection identifier",
        "cursor": "provider sync cursor",
        "last_webhook_at": "sync-health bookkeeping",
        "last_webhook_code": "sync-health bookkeeping",
        "last_sync_source": "sync-health bookkeeping",
        "last_sync_ok": "sync-health bookkeeping",
        "last_sync_error": "sync-health bookkeeping which may contain provider diagnostics",
        "last_added_count": "sync-health bookkeeping",
        "last_modified_count": "sync-health bookkeeping",
        "last_removed_count": "sync-health bookkeeping",
    },
}


def _plain(value):
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, (date, datetime)):
        return value.isoformat()
    return value


def _rows(query, columns) -> list[dict]:
    return [{name: _plain(getattr(row, name)) for name in columns} for row in query]


def exported_columns(model) -> tuple[str, ...]:
    """Model-derived portable columns, with every omission documented above."""
    excluded = set(COMMON_COLUMN_EXCLUSIONS) | set(EXCLUDED_COLUMNS.get(model.__tablename__, {}))
    return tuple(column.name for column in model.__table__.columns if column.name not in excluded)


def _owned_rows(db: Session, model, uid: int, *order_by) -> list[dict]:
    query = db.query(model).filter(model.user_id == uid)
    if order_by:
        query = query.order_by(*order_by)
    else:
        query = query.order_by(*model.__table__.primary_key.columns)
    return _rows(query, exported_columns(model))


def build_export(db: Session, user: User) -> dict:
    """Everything, as plain JSON. Money as decimal strings, dates as ISO."""
    uid = user.id
    user_data = {name: _plain(getattr(user, name)) for name in exported_columns(User)}
    # Preserve the original public name instead of exposing the implementation
    # column name.  The coverage test treats this as an exported alias.
    user_data["two_factor_enabled"] = bool(user_data.pop("totp_enabled"))

    goals = _owned_rows(db, SavingsGoal, uid, SavingsGoal.id)
    for goal in goals:
        goal["allocations"] = _rows(
            db.query(SavingsGoalAllocation)
            .filter(SavingsGoalAllocation.user_id == uid, SavingsGoalAllocation.goal_id == goal["id"])
            .order_by(SavingsGoalAllocation.id),
            exported_columns(SavingsGoalAllocation),
        )

    conversations = _owned_rows(db, AssistantConversation, uid, AssistantConversation.id)
    for conversation in conversations:
        conversation["messages"] = _rows(
            db.query(AssistantMessage)
            .filter(AssistantMessage.user_id == uid, AssistantMessage.conversation_id == conversation["id"])
            .order_by(AssistantMessage.id),
            exported_columns(AssistantMessage),
        )

    collections = _owned_rows(db, Collection, uid, Collection.id)
    for collection in collections:
        collection["transaction_ids"] = [
            transaction_id
            for (transaction_id,) in db.query(CollectionTransaction.transaction_id)
            .filter(
                CollectionTransaction.user_id == uid,
                CollectionTransaction.collection_id == collection["id"],
            )
            .order_by(CollectionTransaction.transaction_id)
        ]

    return {
        "export_version": EXPORT_VERSION,
        "exported_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "user": user_data,
        "accounts": _owned_rows(db, Account, uid, Account.id),
        "categories": _owned_rows(db, Category, uid, Category.id),
        "transactions": _owned_rows(db, Transaction, uid, Transaction.transaction_date, Transaction.id),
        "transaction_splits": _owned_rows(db, TransactionSplit, uid, TransactionSplit.transaction_id, TransactionSplit.id),
        "tags": _owned_rows(db, Tag, uid, Tag.id),
        "transaction_tags": _owned_rows(db, TransactionTag, uid, TransactionTag.transaction_id, TransactionTag.tag_id),
        "expected_refunds": _owned_rows(db, ExpectedRefund, uid, ExpectedRefund.id),
        "transfers": _owned_rows(db, Transfer, uid, Transfer.id),
        "investment_trades": _owned_rows(db, InvestmentTrade, uid, InvestmentTrade.id),
        "payroll_contributions": _owned_rows(db, PayrollContribution, uid, PayrollContribution.id),
        "assets": _owned_rows(db, Asset, uid, Asset.id),
        "savings_goals": goals,
        "goal_spends": _owned_rows(db, GoalSpend, uid, GoalSpend.id),
        "goal_spend_sources": _owned_rows(db, GoalSpendSource, uid, GoalSpendSource.id),
        "goal_spend_refunds": _owned_rows(db, GoalSpendRefund, uid, GoalSpendRefund.id),
        "goal_spend_returns": _owned_rows(db, GoalSpendReturn, uid, GoalSpendReturn.id),
        "recurring": _owned_rows(db, RecurringTransaction, uid, RecurringTransaction.id),
        "recurring_dismissals": _owned_rows(db, RecurringDismissal, uid, RecurringDismissal.id),
        "loans": _owned_rows(db, Loan, uid, Loan.id),
        "bank_connections": _owned_rows(db, PlaidItem, uid, PlaidItem.id),
        "assistant": {
            "memories": _owned_rows(db, AssistantMemory, uid, AssistantMemory.id),
            "conversations": conversations,
        },
        "preferences": _owned_rows(db, UserPreferences, uid, UserPreferences.id),
        "budgets": _owned_rows(db, Budget, uid, Budget.id),
        "categorization_rules": _owned_rows(db, CategorizationRule, uid, CategorizationRule.priority, CategorizationRule.id),
        "collections": collections,
        # Keep `transaction_ids` above for existing consumers while exporting
        # every join-row field here as well.
        "collection_transactions": _owned_rows(
            db, CollectionTransaction, uid, CollectionTransaction.collection_id, CollectionTransaction.transaction_id
        ),
        "paycheck_plans": _owned_rows(db, PaycheckPlan, uid, PaycheckPlan.id),
        "paycheck_sources": _owned_rows(db, PaycheckSource, uid, PaycheckSource.id),
        "paycheck_ignored_payers": _owned_rows(db, PaycheckIgnoredPayer, uid, PaycheckIgnoredPayer.id),
        "paycheck_lines": _owned_rows(db, PaycheckLine, uid, PaycheckLine.position, PaycheckLine.id),
        "paycheck_checkoffs": _owned_rows(db, PaycheckCheckoff, uid, PaycheckCheckoff.payday, PaycheckCheckoff.id),
        "balance_snapshots": _owned_rows(
            db, AccountBalanceSnapshot, uid, AccountBalanceSnapshot.snapshot_date, AccountBalanceSnapshot.id
        ),
        "tax_folder": _owned_rows(db, TaxFolderChoice, uid, TaxFolderChoice.year, TaxFolderChoice.key),
    }


@router.get("/export")
@limiter.limit("10/hour")
def export_json(request: Request, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    payload = build_export(db, current_user)
    logger.info("account_export %s", kv(user_id=current_user.id, format="json"))
    stamp = date.today().isoformat()
    return Response(
        content=__import__("json").dumps(payload, ensure_ascii=False, indent=2),
        media_type="application/json",
        headers={"Content-Disposition": f'attachment; filename="fintrack-export-{stamp}.json"'},
    )


@router.get("/export/transactions.csv")
@limiter.limit("10/hour")
def export_transactions_csv(
    request: Request,
    account_id: Optional[int] = Query(None),
    category_id: Optional[int] = Query(None),
    date_from: Optional[date] = Query(None),
    date_to: Optional[date] = Query(None),
    search: Optional[str] = Query(None, max_length=100),
    uncategorized: bool = Query(False),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Every transaction, or the subset the same filters as `GET /transactions` select."""
    from routers.transactions import search_clause

    accounts = {a.id: a.name for a in db.query(Account).filter(Account.user_id == current_user.id)}
    categories = {c.id: c.name for c in db.query(Category).filter(Category.user_id == current_user.id)}
    query = db.query(Transaction).filter(Transaction.user_id == current_user.id)
    if account_id:
        query = query.filter(Transaction.account_id == account_id)
    if category_id:
        query = query.filter(Transaction.category_id == category_id)
    if date_from:
        query = query.filter(Transaction.transaction_date >= date_from)
    if date_to:
        query = query.filter(Transaction.transaction_date <= date_to)
    if search:
        query = query.filter(search_clause(search))
    if uncategorized:
        query = query.filter(Transaction.category_id.is_(None))
    rows = query.options(selectinload(Transaction.tag_links)).order_by(Transaction.transaction_date, Transaction.id).all()
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(["date", "account", "category", "amount", "description", "merchant", "source", "note", "tags"])
    for row in rows:
        writer.writerow([
            row.transaction_date.isoformat(),
            accounts.get(row.account_id, ""),
            categories.get(row.category_id, "") if row.category_id else "",
            str(row.amount),
            _csv_safe(row.description or ""),
            _csv_safe(row.plaid_merchant_name or ""),
            "bank" if row.plaid_tx_id else "manual",
            _csv_safe(row.note or ""),
            _csv_safe(", ".join(row.tags)),
        ])
    logger.info("account_export %s", kv(user_id=current_user.id, format="csv", rows=len(rows)))
    stamp = date.today().isoformat()
    return StreamingResponse(
        iter(["﻿" + buffer.getvalue()]),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="fintrack-transactions-{stamp}.csv"'},
    )


def _csv_safe(value: str) -> str:
    """Neutralise spreadsheet formula injection (`=`, `+`, `-`, `@`, tab, CR)."""
    if value and value[0] in "=+-@\t\r":
        return "'" + value
    return value


class DeleteAccountRequest(BaseModel):
    password: str = Field(min_length=1, max_length=256)
    # The client asks the person to type this; the server checks it too so a
    # replayed request body cannot delete an account by accident.
    confirmation: str = Field(min_length=1, max_length=64)


@router.post("/delete", status_code=200)
@limiter.limit("3/hour")
def delete_account(
    request: Request,
    body: DeleteAccountRequest,
    response: Response,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if body.confirmation.strip().upper() != "DELETE":
        raise HTTPException(status_code=400, detail='Type DELETE to confirm.')
    if not verify_password(body.password, current_user.hashed_password):
        raise HTTPException(status_code=403, detail="Password is incorrect.")

    # 1. Bank connections at Plaid, best effort. A failure is logged, counted
    #    and reported, but does not keep the person's data hostage.
    items = db.query(PlaidItem).filter(PlaidItem.user_id == current_user.id).all()
    unremoved = 0
    for item in items:
        try:
            plaid_router._plaid_post("/item/remove", {"access_token": plaid_router._item_access_token(db, item)})
        except plaid_router.PlaidItemNotFound:
            pass
        except Exception as exc:
            unremoved += 1
            logger.error(
                "account_delete_plaid_remove_failed %s",
                kv(user_id=current_user.id, item_id=item.id, error_type=type(exc).__name__),
            )

    # 2. Everything else cascades from the user row. Lockout counters are
    #    keyed by identifier, not by user, so they are cleared explicitly.
    user_id, email, username = current_user.id, current_user.email, current_user.username
    push_count = db.query(PushSubscription).filter(PushSubscription.user_id == user_id).count()
    db.query(AuthFailure).filter(AuthFailure.identifier.in_([email.lower(), username.lower()])).delete(synchronize_session=False)
    db.delete(current_user)
    db.commit()

    clear_auth_cookies(response)
    logger.info(
        "account_deleted %s",
        kv(user_id=user_id, plaid_items=len(items), plaid_unremoved=unremoved, push_subscriptions=push_count),
    )
    return {
        "deleted": True,
        "bank_connections_removed": len(items) - unremoved,
        "bank_connections_unremoved": unremoved,
    }
