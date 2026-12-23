"""Quiet hours: hold a notification at night and send it in the morning.

Several jobs run while people sleep (bills at 2, budgets at 3, balances at 4),
so dropping what comes up at night would drop most alerts. Each one waits in
`held_pushes` instead, and `release_due` sends it once the user's quiet hours
are over. That runs after every scheduled job, the hourly clean-up included, so
a held message arrives within about an hour of the end.

To whoever sent it, a held message counts as delivered: it is kept, and must
not be sent a second time.
"""

from __future__ import annotations

from datetime import timedelta

from sqlalchemy.orm import Session

from models.auth import User
from models.database import utc_now
from models.push import HeldPush
from services import user_preferences
from utils.dates import clean_timezone, user_now
from utils.logging import get_logger, kv

logger = get_logger(__name__)

# News this old is no longer worth waking a phone for.
MAX_AGE = timedelta(hours=36)


def hour_is_quiet(hour: int, start: int, end: int) -> bool:
    if start == end:
        return True
    return start <= hour < end if start < end else hour >= start or hour < end


def is_quiet_now(db: Session, user_id: int) -> bool:
    user = db.get(User, user_id)
    # Without a time zone "night" is a guess, and a wrong guess hides alerts all day.
    if user is None or clean_timezone(user.timezone) is None:
        return False
    values = user_preferences.stored_values(db, user_id)
    return values["quiet_hours_enabled"] and hour_is_quiet(
        user_now(user).hour, values["quiet_start_hour"], values["quiet_end_hour"],
    )


def hold(db: Session, user_id: int, title: str, body: str, url: str, tag: str) -> None:
    """Keep it for later, in place of an older one about the same thing. Commits."""
    db.query(HeldPush).filter(HeldPush.user_id == user_id, HeldPush.tag == tag[:120]).delete(synchronize_session=False)
    db.add(HeldPush(user_id=user_id, tag=tag[:120], title=title[:300], body=body[:1000], url=url[:300]))
    db.commit()


def _sent(send, db: Session, kept: dict) -> bool:
    try:
        return send(db, kept["user_id"], kept["title"], kept["body"], url=kept["url"], tag=kept["tag"]) != 0
    except Exception:
        db.rollback()
        logger.exception("held_push_send_failed %s", kv(user_id=kept["user_id"]))
        return False


def release_due(db: Session, send) -> int:
    """Send what waited for users whose quiet hours are over. Returns how many went.

    `send(db, user_id, title, body, url=, tag=)` answers 0 when there are
    devices and none took it; that one stays for the next run.
    """
    db.query(HeldPush).filter(HeldPush.created_at < utc_now() - MAX_AGE).delete(synchronize_session=False)
    db.commit()
    sent = 0
    for (user_id,) in db.query(HeldPush.user_id).distinct().all():
        try:
            if is_quiet_now(db, user_id):
                continue
            for row in db.query(HeldPush).filter(HeldPush.user_id == user_id).order_by(HeldPush.id).all():
                kept = {"user_id": user_id, "tag": row.tag, "title": row.title, "body": row.body,
                        "url": row.url, "created_at": row.created_at}
                # Taken before it is sent, so two jobs running at once cannot both send it.
                taken = db.query(HeldPush).filter(HeldPush.id == row.id).delete(synchronize_session=False)
                db.commit()
                if not taken:
                    continue
                if _sent(send, db, kept):
                    sent += 1
                elif not db.query(HeldPush.id).filter(HeldPush.user_id == user_id, HeldPush.tag == kept["tag"]).first():
                    db.add(HeldPush(**kept))
                    db.commit()
        except Exception:
            db.rollback()
            logger.exception("held_push_release_failed %s", kv(user_id=user_id))
    return sent
