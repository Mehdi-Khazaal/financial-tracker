"""When a bank connection needs the user: the state, the push, the strip.

One episode is one `attention_reason` on the item, from the moment something
breaks until it is repaired. It is announced once. A warning ("will disconnect
soon") or "hasn't updated in days" that turns into a real sign-in problem is a
new episode, because it asks for something new.

Sign-in errors arrive two ways, by webhook and by a sync failing with the same
code, and both land here.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy import or_
from sqlalchemy.orm import Session

from models.database import utc_now
from routers.plaid_router.models import PlaidItem
from utils.logging import get_logger, kv
from services import user_preferences
from utils.push_sender import send_push_to_user

logger = get_logger(__name__)

PENDING_DISCONNECT = "PENDING_DISCONNECT"
PENDING_EXPIRATION = "PENDING_EXPIRATION"
USER_PERMISSION_REVOKED = "USER_PERMISSION_REVOKED"
USER_ACCOUNT_REVOKED = "USER_ACCOUNT_REVOKED"
ITEM_NOT_FOUND = "ITEM_NOT_FOUND"
# Fintrack's own: syncs keep failing without a reason the user can fix.
NOT_UPDATING = "NOT_UPDATING"

# A sync that fails with one of these cannot succeed until the user acts.
SIGN_IN_ERRORS = frozenset({
    "ITEM_LOGIN_REQUIRED",
    "INVALID_CREDENTIALS",
    "INVALID_MFA",
    "INVALID_UPDATED_USERNAME",
    "INSUFFICIENT_CREDENTIALS",
    "ITEM_LOCKED",
    "USER_SETUP_REQUIRED",
    "ACCESS_NOT_GRANTED",
    "NO_ACCOUNTS",
})
# The connection is gone at Plaid: only a new one brings the bank back.
GONE = frozenset({ITEM_NOT_FOUND, USER_PERMISSION_REVOKED})
WARNINGS = frozenset({PENDING_DISCONNECT, PENDING_EXPIRATION, NOT_UPDATING})
# A sync still works while these hold, so its success proves nothing.
SURVIVES_A_SYNC = frozenset({PENDING_DISCONNECT, PENDING_EXPIRATION, USER_ACCOUNT_REVOKED, USER_PERMISSION_REVOKED})

# Days without a successful sync before the user hears about it. Nightly syncs
# retry in between, so three days is three failures and not a slow night.
STALE_DAYS = 3

CONNECTIONS_URL = "/settings?tab=connections"


def needs_user(code: Optional[str]) -> bool:
    return code in SIGN_IN_ERRORS or code in GONE


def flag(db: Session, item: PlaidItem, reason: str) -> None:
    """Record that this connection needs the user. Commits; does not notify."""
    reason = reason[:60]
    current = item.attention_reason
    # The more serious reason wins; NOT_UPDATING is only "something is wrong".
    if current == reason or (current in GONE and reason not in GONE):
        return
    if current is not None and current != NOT_UPDATING and reason in WARNINGS:
        return
    if current is None or current in WARNINGS:
        item.attention_since = utc_now()
        item.attention_notified_at = None
    item.attention_reason = reason
    db.commit()
    logger.warning("plaid_item_needs_attention %s", kv(item_id=item.id, user_id=item.user_id, reason=reason))


def clear(db: Session, item: PlaidItem) -> None:
    if item.attention_reason is None:
        return
    logger.info("plaid_item_repaired %s", kv(item_id=item.id, user_id=item.user_id, reason=item.attention_reason))
    item.attention_reason = item.attention_since = item.attention_notified_at = None
    db.commit()


def clear_after_sync(db: Session, item: PlaidItem, started_at: datetime) -> None:
    """A sync worked, so the sign-in works, unless the bank said otherwise
    after that sync had started."""
    db.refresh(item)
    if item.attention_reason in SURVIVES_A_SYNC:
        return
    if item.attention_since is not None and item.attention_since > started_at:
        return
    clear(db, item)


def last_good(item: PlaidItem) -> Optional[datetime]:
    return item.last_success_at or item.created_at


def stale_days(item: PlaidItem, now: Optional[datetime] = None) -> Optional[int]:
    """Whole days without bank data, once it is long enough to mention."""
    good = last_good(item)
    if good is None:
        return None
    days = ((now or utc_now()) - good).days
    return days if days >= STALE_DAYS else None


def action(item: PlaidItem) -> Optional[str]:
    """What fixes it: `reconnect` (sign in again), `connect` (start over), or nothing."""
    if item.attention_reason is None or item.attention_reason == NOT_UPDATING:
        return None
    return "connect" if item.attention_reason in GONE else "reconnect"


def public_state(item: PlaidItem) -> dict:
    """The fields the client needs, shared by sync-status and sync-health."""
    def iso(value: Optional[datetime]) -> Optional[str]:
        return value.isoformat() if value else None

    return {
        "last_success_at": iso(item.last_success_at),
        "attention_reason": item.attention_reason,
        "attention_since": iso(item.attention_since),
        "attention_action": action(item),
        "stale_days": stale_days(item),
        "new_accounts_at": iso(item.new_accounts_at),
    }


def _message(item: PlaidItem) -> tuple[str, str]:
    bank = item.institution_name or "Your bank"
    reason = item.attention_reason
    if reason in (PENDING_DISCONNECT, PENDING_EXPIRATION):
        return f"{bank} will disconnect soon", "Reconnect now so transactions keep coming in."
    if reason == USER_ACCOUNT_REVOKED:
        return f"{bank} stopped sharing an account", "Reconnect to share it again."
    if reason in GONE:
        return f"{bank} is disconnected", "Connect it again to get new transactions. Your history stays."
    if reason == NOT_UPDATING:
        return f"{bank} has not updated in {stale_days(item) or STALE_DAYS} days", "Open Connections to check it."
    return f"{bank} needs you to sign in again", "New transactions won't arrive until you reconnect."


def notify(db: Session, item_id: int) -> bool:
    """Push this episode's message if it has not gone out. True when it did.

    The claim is one UPDATE, so a webhook and a sync that notice the same
    problem at once send one push between them. When no device took it, the
    claim is given back and the nightly job tries again.
    """
    owner_id = db.query(PlaidItem.user_id).filter(PlaidItem.id == item_id).scalar()
    if owner_id is None or not user_preferences.alerts_enabled(db, owner_id, "connection"):
        return False
    claimed = (
        db.query(PlaidItem)
        .filter(
            PlaidItem.id == item_id,
            PlaidItem.attention_reason.isnot(None),
            PlaidItem.attention_notified_at.is_(None),
        )
        .update({"attention_notified_at": utc_now()}, synchronize_session=False)
    )
    db.commit()
    if not claimed:
        return False
    item = db.query(PlaidItem).filter(PlaidItem.id == item_id).first()
    if item is None or item.attention_reason is None:
        return False
    title, body = _message(item)
    if send_push_to_user(db, item.user_id, title, body, url=CONNECTIONS_URL, tag=f"bank-{item_id}") == 0:
        db.query(PlaidItem).filter(PlaidItem.id == item_id).update(
            {"attention_notified_at": None}, synchronize_session=False,
        )
        db.commit()
        return False
    return True


def flag_new_accounts(db: Session, item: PlaidItem) -> bool:
    """The bank has an account to add. True the first time, until it is handled."""
    first = (
        db.query(PlaidItem)
        .filter(PlaidItem.id == item.id, PlaidItem.new_accounts_at.is_(None))
        .update({"new_accounts_at": utc_now()}, synchronize_session=False)
    )
    db.commit()
    return bool(first)


def notify_new_accounts(db: Session, item: PlaidItem) -> None:
    if not user_preferences.alerts_enabled(db, item.user_id, "connection"):
        return
    sent = send_push_to_user(
        db, item.user_id,
        f"{item.institution_name or 'Your bank'} has another account",
        "Choose in Connections whether to add it.",
        url=CONNECTIONS_URL, tag=f"bank-accounts-{item.id}",
    )
    if sent == 0:
        # Nothing got through; the next webhook for it may.
        item.new_accounts_at = None
        db.commit()


def flag_if_stale(db: Session, item: PlaidItem) -> None:
    if stale_days(item) is not None:
        flag(db, item, NOT_UPDATING)


def due_for_sync(db: Session, older_than: timedelta) -> list[int]:
    """Items with no successful sync since then, least recently tried first,
    so one that keeps failing cannot hold up the others."""
    cutoff = utc_now() - older_than
    return [
        row[0]
        for row in db.query(PlaidItem.id)
        .filter(or_(PlaidItem.last_success_at.is_(None), PlaidItem.last_success_at < cutoff))
        .order_by(PlaidItem.last_sync_at.isnot(None), PlaidItem.last_sync_at, PlaidItem.id)
        .all()
    ]
