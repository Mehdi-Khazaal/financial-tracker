"""Signed-in devices.

Every sign-in makes one `UserSession`, and its `token_id` travels as `sid` in
both cookies. Signing out deletes that row, which signs out that device and no
other. `users.session_version` is still the switch for all of them at once: a
new password, two-factor being turned on, "sign out everywhere".

A cookie from before this existed has no `sid`. It keeps working, and the next
refresh (within minutes of the app being open) gives that device a row, so
nobody is signed out by the change. A copy of that old cookie could make
another row after its device signed out, so the first sign-out of any device
also ends every cookie that still names none.
"""

from __future__ import annotations

import secrets
from datetime import timedelta
from typing import Optional

from sqlalchemy.orm import Session

from models.auth import User, UserSession
from models.database import utc_now
from utils.auth import REFRESH_TOKEN_EXPIRE_DAYS, set_auth_cookies


def describe_device(user_agent: Optional[str]) -> str:
    """"Safari on iPhone", good enough to recognise your own phone in a list."""
    ua = user_agent or ""
    system = next((name for mark, name in (
        ("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android"),
        ("Windows", "Windows"), ("Mac OS X", "Mac"), ("CrOS", "Chromebook"), ("Linux", "Linux"),
    ) if mark in ua), None)
    browser = next((name for mark, name in (
        ("Edg", "Edge"), ("OPR/", "Opera"), ("CriOS", "Chrome"), ("FxiOS", "Firefox"),
        ("Firefox/", "Firefox"), ("Chrome/", "Chrome"), ("Safari/", "Safari"),
        # The app opened from an iPhone's home screen names no browser at all.
        ("AppleWebKit", "Fintrack app"),
    ) if mark in ua), None)
    if browser and system:
        return f"{browser} on {system}"
    return browser or system or "Unknown device"


def start(db: Session, response, user: User, user_agent: Optional[str]) -> UserSession:
    """Sign this device in: a new row and both cookies. Commits."""
    now = utc_now()
    # A refresh cookie lives this long, so an older row can never come back.
    db.query(UserSession).filter(
        UserSession.user_id == user.id,
        UserSession.last_seen_at < now - timedelta(days=REFRESH_TOKEN_EXPIRE_DAYS),
    ).delete(synchronize_session=False)
    row = UserSession(
        user_id=user.id, token_id=secrets.token_urlsafe(24),
        device=describe_device(user_agent), created_at=now, last_seen_at=now,
    )
    db.add(row)
    db.commit()
    set_auth_cookies(response, user.id, user.session_version, row.token_id)
    return row


def find(db: Session, user_id: int, token_id: str) -> Optional[UserSession]:
    return db.query(UserSession).filter(UserSession.token_id == token_id, UserSession.user_id == user_id).first()


def end(db: Session, user: User, row: UserSession) -> None:
    """Sign out one device. Stages only; the caller commits."""
    db.delete(row)
    user.old_cookies_ended = True


def revoke_all(db: Session, user: User) -> None:
    """Sign out every device. Stages only; the caller commits."""
    user.session_version = (user.session_version or 0) + 1
    db.query(UserSession).filter(UserSession.user_id == user.id).delete(synchronize_session=False)
