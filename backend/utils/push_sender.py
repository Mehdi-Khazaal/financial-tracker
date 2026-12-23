import json
import os
from typing import Optional

from sqlalchemy.orm import Session

from utils.logging import get_logger, kv

VAPID_PRIVATE_KEY = os.getenv("VAPID_PRIVATE_KEY")
VAPID_SUBJECT = os.getenv("VAPID_SUBJECT", "mailto:admin@fintrack.app")

logger = get_logger(__name__)


# A push service that does not answer must not hold up a sync or a cron run.
PUSH_TIMEOUT_SECONDS = 10
# How long the push service keeps a message for a phone that is off. The
# library's default is zero: an unreachable phone never got it.
PUSH_TTL_SECONDS = 24 * 60 * 60


def _to_review(db: Session, user_id: int) -> int:
    """The number on the app icon: transactions with no category, as in Review."""
    from models.database import Transaction

    return db.query(Transaction.id).filter(Transaction.user_id == user_id, Transaction.category_id.is_(None)).count()


def send_push_to_user(
    db: Session, user_id: int, title: str, body: str, url: str = "/", tag: str = "fintrack",
    *, even_if_quiet: bool = False,
) -> Optional[int]:
    """Send to every device of this user. Returns how many took it.

    None means there was nothing to send to (push is not set up, or no device
    is subscribed). Zero means there were devices and none got it, so a caller
    that sends something once must not record it as sent.

    During the user's quiet hours it is kept for the morning instead, which
    counts as every device having it (`services.quiet_hours`).
    """
    if not VAPID_PRIVATE_KEY:
        logger.info("push_delivery_skipped %s", kv(reason="missing_vapid_private_key", user_id=user_id, tag=tag))
        return None

    try:
        from pywebpush import WebPushException, webpush
        from models.push import PushSubscription
    except Exception:
        logger.exception("push_dependency_load_failed %s", kv(user_id=user_id, tag=tag))
        return 0

    try:
        subs = db.query(PushSubscription).filter(PushSubscription.user_id == user_id).all()
        if not subs:
            logger.info("push_delivery_skipped %s", kv(reason="no_subscriptions", user_id=user_id, tag=tag))
            return None

        from services import quiet_hours
        if not even_if_quiet and quiet_hours.is_quiet_now(db, user_id):
            quiet_hours.hold(db, user_id, title, body, url, tag)
            logger.info("push_held_for_quiet_hours %s", kv(user_id=user_id, tag=tag))
            return len(subs)

        payload = json.dumps({"title": title, "body": body, "url": url, "tag": tag, "badge": _to_review(db, user_id)})
        expired_subscriptions = []
        delivered = 0

        for sub in subs:
            try:
                webpush(
                    subscription_info={
                        "endpoint": sub.endpoint,
                        "keys": {"p256dh": sub.p256dh, "auth": sub.auth},
                    },
                    data=payload,
                    vapid_private_key=VAPID_PRIVATE_KEY,
                    vapid_claims={"sub": VAPID_SUBJECT},
                    timeout=PUSH_TIMEOUT_SECONDS,
                    ttl=PUSH_TTL_SECONDS,
                )
                delivered += 1
            except WebPushException as exc:
                # `is not None`: a Response is falsy for every 4xx and 5xx.
                status_code = exc.response.status_code if exc.response is not None else None
                if status_code in (404, 410):
                    expired_subscriptions.append(sub)
                    logger.info(
                        "push_subscription_expired %s",
                        kv(user_id=user_id, endpoint=sub.endpoint, status_code=status_code),
                    )
                else:
                    logger.warning(
                        "push_delivery_failed %s",
                        kv(user_id=user_id, endpoint=sub.endpoint, status_code=status_code),
                    )
            except Exception as exc:
                # A timeout or a bad stored key: this device only, not the rest.
                logger.warning(
                    "push_delivery_failed %s",
                    kv(user_id=user_id, endpoint=sub.endpoint, error_type=type(exc).__name__),
                )

        if expired_subscriptions:
            for sub in expired_subscriptions:
                db.delete(sub)
            db.commit()

        logger.info(
            "push_delivery_completed %s",
            kv(user_id=user_id, tag=tag, subscriptions=len(subs), delivered=delivered, expired=len(expired_subscriptions)),
        )
        return delivered
    except Exception:
        logger.exception("push_delivery_unexpected_error %s", kv(user_id=user_id, tag=tag))
        return 0
