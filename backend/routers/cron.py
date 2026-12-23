import os
import hmac
from datetime import date, timedelta
from decimal import Decimal
from time import monotonic
from typing import Callable
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse
from sqlalchemy.orm import Session
from models.auth import User
from models.database import get_db, RecurringTransaction, Account, Category
from routers import plaid_router
from routers.plaid_router import attention
from routers.plaid_router.models import PlaidItem
from services import alerts as alert_service
from services import cron_runs, investment_accounts, merchants, quiet_hours, recurring_bills, user_preferences
from services import weekly_summary as weekly_summary_service
from services.balance_snapshots import prune_snapshots_older_than, refresh_snapshots_for_user
from services.ledger import LedgerResourceNotFound, LedgerService
from services.recurring_schedule import UnsupportedPeriodError, advance, ensure_supported
from utils.dates import user_today
from utils.logging import get_logger, kv
from utils.push_sender import send_push_to_user

router = APIRouter(prefix="/cron", tags=["cron"])
logger = get_logger(__name__)


def _require_cron_secret(request: Request) -> None:
    secret = request.headers.get("X-Cron-Secret", "")
    expected = os.getenv("CRON_SECRET")
    if not expected or not hmac.compare_digest(secret.encode("utf-8"), expected.encode("utf-8")):
        raise HTTPException(status_code=403, detail="Forbidden")


def _run(job: str, db: Session, work: Callable[[], dict]):
    """Run one job and record it. Every route below goes through here.

    A job handles its users one by one and counts the ones that failed, so the
    rest still get theirs; any failure then answers 500, which is what makes
    the scheduler notice. The recorded error is a count or an exception type.
    """
    cron_runs.started(db, job)
    # First, so a job that fails cannot keep last night's alerts waiting.
    quiet_hours.release_due(db, send_push_to_user)
    try:
        result = work()
    except Exception as exc:
        db.rollback()
        logger.exception("cron_job_failed %s", kv(job=job))
        cron_runs.failed(db, job, type(exc).__name__)
        raise HTTPException(status_code=500, detail="Job failed")
    failed = int(result.get("failed") or 0)
    if failed:
        cron_runs.failed(db, job, f"{failed} failed")
        return JSONResponse(status_code=500, content=jsonable_encoder(result))
    cron_runs.succeeded(db, job)
    return result


# The widest offset any IANA zone is ahead of UTC. Candidate rows are selected
# with this margin and then filtered against each user's own calendar day, so a
# user east of UTC is not skipped for a day.
_MAX_UTC_OFFSET_DAYS = 1

# Render's proxy gives a request 30 s. The nightly snapshot refresh stops
# handing out work before that and reports what is left, rather than being
# killed mid-user. Overridable for a bigger plan or a local run.
SNAPSHOT_TIME_BUDGET_SECONDS = float(os.getenv("CRON_TIME_BUDGET_SECONDS", "20"))


@router.post("/process-recurring")
def cron_process_recurring(request: Request, db: Session = Depends(get_db)):
    """Process all users' due fixed recurring transactions. Secured by CRON_SECRET.

    Properties this must hold, both learned the hard way:

    1. **Due-ness is per user.** Whether a bill is due today depends on the
       user's calendar day, not the server's. Rows are over-selected by a day
       and then filtered with `user_today`.
    2. **A row that cannot advance is never materialized.** `ensure_supported`
       raises on an unschedulable period rather than returning the date
       unchanged. Skipping such a row is essential: creating its transaction
       and then failing to move `next_date` would leave it permanently due, so
       this nightly job would re-create it and re-apply its amount to the
       balance on *every* run, unattended, forever.
    3. **Bank-linked bills are never posted.** The bank imports those charges;
       posting them here as well counted them twice. They are reconciled
       against the imported charge instead, for every user with bills, and
       due-soon, missed and price-rise alerts go out once per cycle.
    """
    _require_cron_secret(request)
    return _run("process-recurring", db, lambda: _process_recurring(db))


def _process_recurring(db: Session) -> dict:
    utc_today = date.today()
    candidates = (
        db.query(RecurringTransaction)
        .filter(
            RecurringTransaction.is_active == True,
            RecurringTransaction.is_variable == False,
            RecurringTransaction.next_date <= utc_today + timedelta(days=_MAX_UTC_OFFSET_DAYS),
        )
        .all()
    )

    by_user: dict[int, list[RecurringTransaction]] = {}
    for rec in candidates:
        by_user.setdefault(rec.user_id, []).append(rec)

    users: dict[int, User] = {}
    created = 0
    skipped_unsupported = 0
    failed_users: set[int] = set()
    for user_id, bills in by_user.items():
        # One commit per user: a bill that fails takes back its own user's
        # bills, which the next run posts, and nobody else's.
        try:
            owner = db.query(User).filter(User.id == user_id).first()
            if owner is None:
                continue
            users[user_id] = owner
            posted, unsupported = _post_due_bills(db, owner, bills)
            db.commit()
        except Exception:
            db.rollback()
            failed_users.add(user_id)
            logger.exception("cron_recurring_post_failed %s", kv(user_id=user_id))
            continue
        created += posted
        skipped_unsupported += unsupported

    # Reconcile and alert every user who tracks a bill.
    reconciled = 0
    alerts_sent = 0
    user_ids = [
        row[0] for row in db.query(RecurringTransaction.user_id)
        .filter(RecurringTransaction.is_active == True)  # noqa: E712
        .distinct()
        .all()
    ]
    for user_id in user_ids:
        owner = users.get(user_id) or db.query(User).filter(User.id == user_id).first()
        if owner is None:
            continue
        try:
            today = user_today(owner)
            reconciled += recurring_bills.reconcile_user(db, owner, today=today)
            # A user who turned reminders off gets none — and nothing is marked
            # as sent, so turning them back on resumes from the next cycle.
            alerts = recurring_bills.collect_alerts(db, owner, today) if user_preferences.alerts_enabled(db, owner.id, "bill") else []
            db.commit()
        except Exception:
            db.rollback()
            failed_users.add(user_id)
            logger.exception("cron_recurring_reconcile_failed %s", kv(user_id=user_id))
            continue
        for alert in alerts:
            if send_push_to_user(db, owner.id, alert.title, alert.body, url="/recurring", tag=alert.tag) == 0:
                # There are devices and none got it: not sent, so try again.
                alert.unmark()
                db.commit()
                continue
            alerts_sent += 1

    return {
        "processed": created,
        "skipped_unsupported_period": skipped_unsupported,
        "reconciled": reconciled,
        "alerts": alerts_sent,
        "failed": len(failed_users),
        "date": str(utc_today),
    }


def _post_due_bills(db: Session, owner: User, bills: list[RecurringTransaction]) -> tuple[int, int]:
    """Stage one user's due manual bills. Returns (posted, unschedulable). No commit."""
    created = 0
    skipped_unsupported = 0
    today = user_today(owner)
    for rec in bills:
        if rec.next_date > today:
            continue

        account = db.query(Account).filter(Account.id == rec.account_id, Account.user_id == rec.user_id).first()
        if not account or recurring_bills.is_linked(account):
            continue
        if rec.category_id is not None:
            category = (
                db.query(Category)
                .filter(Category.id == rec.category_id)
                .filter((Category.user_id == rec.user_id) | (Category.user_id.is_(None)))
                .first()
            )
            if not category:
                continue

        # Make sure the date can move on before writing anything.
        try:
            ensure_supported(rec.period)
        except UnsupportedPeriodError:
            skipped_unsupported += 1
            logger.warning(
                "cron_recurring_skipped_unsupported_period %s",
                kv(recurring_id=rec.id, user_id=rec.user_id, period=rec.period),
            )
            continue

        try:
            tx = LedgerService(db).stage_transaction(
                rec.user_id,
                {
                    "account_id": rec.account_id,
                    "category_id": rec.category_id,
                    "amount": rec.amount,
                    "description": rec.description,
                    "merchant_key": rec.merchant_key or merchants.merchant_key(rec.description) or None,
                    "transaction_date": rec.next_date,
                },
            )
        except LedgerResourceNotFound:
            # Ownership is checked before anything is staged, so nothing for
            # this row is pending and the rows already staged are kept.
            continue
        rec.last_paid_date = rec.next_date
        rec.last_paid_amount = abs(Decimal(str(rec.amount)))
        rec.last_transaction_id = tx.id
        advance(rec)
        created += 1

    return created, skipped_unsupported


# A nightly job a little early must not skip a night, hence under 24 hours.
BANK_SYNC_AFTER = timedelta(hours=20)


@router.post("/sync-banks")
def cron_sync_banks(request: Request, db: Session = Depends(get_db)):
    """Sync every bank that has not synced for about a day. Nightly.

    The backstop for a webhook that never came. A bank that needs the user to
    sign in again is not a failure of this job: it is counted apart, and the
    user has been told once. Any other error counts as failed.
    """
    _require_cron_secret(request)
    return _run("sync-banks", db, lambda: _sync_banks(db))


def _sync_banks(db: Session) -> dict:
    due = attention.due_for_sync(db, BANK_SYNC_AFTER)
    counts = {"synced": 0, "needs_attention": 0, "failed": 0}
    deadline = monotonic() + SNAPSHOT_TIME_BUDGET_SECONDS
    tried = 0
    for item_id in due:
        if monotonic() > deadline:
            break
        tried += 1
        item = db.query(PlaidItem).filter(PlaidItem.id == item_id).first()
        if item is None:
            continue
        user_id = item.user_id
        db.commit()  # give the connection back while the bank is asked
        outcome = plaid_router._do_sync_and_notify(item_id, user_id, plaid_router.SYNC_SOURCE_NIGHTLY)
        if outcome == "failed":
            counts["failed"] += 1
        elif outcome == "attention":
            counts["needs_attention"] += 1
        else:
            counts["synced"] += 1

    # Every bank, not only those tried: a stale one is flagged even when the
    # time ran out, and an alert no device took is sent again.
    stale = 0
    for (item_id,) in db.query(PlaidItem.id).order_by(PlaidItem.id).all():
        try:
            item = db.query(PlaidItem).filter(PlaidItem.id == item_id).populate_existing().first()
            if item is None:
                continue
            attention.flag_if_stale(db, item)
            stale += attention.stale_days(item) is not None
            attention.notify(db, item_id)
        except Exception:
            db.rollback()
            counts["failed"] += 1
            logger.exception("cron_bank_alert_failed %s", kv(item_id=item_id))
    return {"due": len(due), **counts, "remaining": len(due) - tried, "stale": stale}


@router.post("/refresh-balance-snapshots")
def cron_refresh_balance_snapshots(request: Request, db: Session = Depends(get_db)):
    """Materialize month-end balance snapshots for every user.

    Nightly job. Also prunes snapshots older than 3 years so the table stays
    bounded. `/history/net-worth` reads these snapshots so the endpoint stays
    fast even as transaction history grows.
    """
    _require_cron_secret(request)
    return _run("refresh-balance-snapshots", db, lambda: _refresh_balance_snapshots(db))


def _refresh_balance_snapshots(db: Session) -> dict:
    users = db.query(User).order_by(User.id).all()
    total_rows = 0
    refreshed = 0
    failed = 0
    deadline = monotonic() + SNAPSHOT_TIME_BUDGET_SECONDS
    for owner in users:
        if monotonic() > deadline:
            # Stop cleanly before the platform's request timeout would. Every
            # user processed so far is committed; the rest are picked up on
            # the next run, and the response says so.
            break
        try:
            # Month-ends in the user's own zone, so their chart's "this month"
            # is the month they are in. `refresh_snapshots_for_user` commits,
            # so one user's failure cannot take another's rows with it.
            total_rows += refresh_snapshots_for_user(
                db, owner.id, months_back=24, include_today=True, today=user_today(owner)
            )
            refreshed += 1
        except Exception:
            db.rollback()
            failed += 1
            logger.exception("cron_snapshot_refresh_failed %s", kv(user_id=owner.id))

    cutoff = date.today().replace(year=date.today().year - 3)
    pruned = prune_snapshots_older_than(db, cutoff)

    return {
        "users": len(users),
        "refreshed": refreshed,
        "failed": failed,
        "remaining": len(users) - refreshed - failed,
        "snapshots_written": total_rows,
        "pruned": pruned,
    }


@router.post("/refresh-merchant-categories")
def cron_refresh_merchant_categories(request: Request, db: Session = Depends(get_db)):
    """Recompute default_category_id for every canonical merchant using the
    majority category across all user transactions. Runs nightly.
    """
    _require_cron_secret(request)
    return _run("refresh-merchant-categories", db, lambda: _refresh_merchant_categories(db))


def _refresh_merchant_categories(db: Session) -> dict:
    from services import merchants as _merchants
    updated = _merchants.refresh_canonical_defaults(db)
    return {"canonical_updated": updated}


@router.post("/check-budgets")
def cron_check_budgets(request: Request, db: Session = Depends(get_db)):
    """Send over-budget pushes for every user with a budget. Nightly.

    Manual entries change spending without a sync, so the nightly pass is the
    backstop for the check that also runs after each bank import. Each budget
    is announced once per month (`Budget.notified_month`), so running this any
    number of times is safe.
    """
    _require_cron_secret(request)
    return _run("check-budgets", db, lambda: _check_budgets(db))


def _check_budgets(db: Session) -> dict:
    from models.database import Budget
    from services import budgets as budget_service

    user_ids = [row[0] for row in db.query(Budget.user_id).filter(Budget.is_active.is_(True)).distinct().all()]
    sent = failed = 0
    for user_id in user_ids:
        owner = db.query(User).filter(User.id == user_id).first()
        if owner is None:
            continue
        try:
            sent += budget_service.notify_over_budget(db, owner, send_push_to_user)
        except Exception:
            db.rollback()
            failed += 1
            logger.exception("cron_budget_check_failed %s", kv(user_id=user_id))
    return {"users": len(user_ids), "alerts": sent, "failed": failed}


@router.post("/weekly-summary")
def cron_weekly_summary(request: Request, db: Session = Depends(get_db)):
    """The Sunday summary push for everyone who can receive one. Weekly.

    At most one per user per six days (`weekly_summary_sent_on`), so a second
    run in the same week sends nothing; a quiet week sends nothing either.
    """
    _require_cron_secret(request)
    return _run("weekly-summary", db, lambda: weekly_summary_service.send_weekly_summaries(db, send_push_to_user))


@router.post("/check-balances")
def cron_check_balances(request: Request, db: Session = Depends(get_db)):
    """Low-balance pushes for every user who asked for them. Nightly backstop
    for the check that also runs after each bank import; manual entries move
    balances without a sync. Once per dip per account, so re-running is safe.

    Also the "cash not invested yet" push for investment accounts (Roth IRA,
    401(k)), which is once per deposit that sits, by the same rule."""
    _require_cron_secret(request)
    return _run("check-balances", db, lambda: _check_balances(db))


def _check_balances(db: Session) -> dict:
    result = alert_service.check_all_low_balances(db, send_push_to_user)
    idle = investment_accounts.check_all_idle_cash(db, send_push_to_user)
    return {**result, "idle_cash_alerts": idle["alerts"], "failed": result["failed"] + idle["failed"]}


@router.post("/prune-idempotency-keys")
def cron_prune_idempotency_keys(request: Request, db: Session = Depends(get_db)):
    """Drop short-lived bookkeeping past its TTL. Runs hourly.

    Idempotency records (24 h) and the assistant's pending-action rows (10
    min, or already confirmed) share this job: both are small, both expire on
    their own, and one scheduled call is easier to keep configured than two.
    """
    _require_cron_secret(request)
    return _run("prune-idempotency-keys", db, lambda: _prune_idempotency_keys(db))


def _prune_idempotency_keys(db: Session) -> dict:
    from models.database import IdempotencyKey, utc_now
    from routers.assistant.pending import prune_expired_pending_actions
    now = utc_now()
    deleted = db.query(IdempotencyKey).filter(IdempotencyKey.expires_at <= now).delete()
    db.commit()
    pending = prune_expired_pending_actions(db, now=now)
    return {"deleted": deleted, "pending_actions_deleted": pending}


@router.post("/run-jobs")
def cron_run_jobs(request: Request, db: Session = Depends(get_db)):
    """Dispatch up to 25 due background jobs.

    Called every minute by the external scheduler. Keeps hosting serverless-
    friendly — no long-lived worker process needed. Handler registration is
    done at boot via `services.job_handlers`.
    """
    _require_cron_secret(request)
    from services import jobs as jobs_service
    return _run("run-jobs", db, lambda: jobs_service.dispatch(db, limit=25))
