import os
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional

import bcrypt
import jwt
from fastapi import Depends, HTTPException, Request, status
from sqlalchemy import and_
from sqlalchemy.orm import Session

from models.auth import User, UserSession
from models.database import get_db
from utils.logging import get_logger, kv
from utils.security import email_verification_required

SECRET_KEY = os.getenv("SECRET_KEY")
if not SECRET_KEY:
    raise RuntimeError(
        "SECRET_KEY environment variable is required. "
        "Generate one with: python -c \"import secrets; print(secrets.token_hex(32))\""
    )
if len(SECRET_KEY.encode("utf-8")) < 32:
    raise RuntimeError("SECRET_KEY must be at least 32 bytes for HS256")

ALGORITHM = "HS256"
ACCESS_TOKEN_EXPIRE_MINUTES = 15
REFRESH_TOKEN_EXPIRE_DAYS = 30

# bcrypt work factor. 12 is the production default; the test suite sets 4 so a
# fixture that creates a user costs milliseconds rather than a quarter second.
# Clamped so a bad value can never weaken production hashing below bcrypt's
# own minimum or push it into multi-second logins.
BCRYPT_ROUNDS = max(4, min(int(os.getenv("BCRYPT_ROUNDS", "12")), 16))

IS_PROD = os.getenv("ENVIRONMENT") == "production"
logger = get_logger(__name__)


def cookie_cfg(path: str = "/") -> dict:
    return {"httponly": True, "secure": IS_PROD, "samesite": "lax", "path": path}


def verify_password(plain: str, hashed: str) -> bool:
    try:
        return bcrypt.checkpw(plain.encode("utf-8"), hashed.encode("utf-8"))
    except ValueError:
        return False


def get_password_hash(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt(rounds=BCRYPT_ROUNDS)).decode("utf-8")


def _make_token(data: dict, expires_delta: timedelta, token_type: str) -> str:
    payload = data.copy()
    payload.update({"exp": datetime.now(timezone.utc) + expires_delta, "type": token_type})
    return jwt.encode(payload, SECRET_KEY, algorithm=ALGORITHM)


def create_access_token(data: dict) -> str:
    return _make_token(data, timedelta(minutes=ACCESS_TOKEN_EXPIRE_MINUTES), "access")


def create_refresh_token(data: dict) -> str:
    # A random `jti` makes every issued refresh token distinct, so rotation on
    # `/auth/refresh` produces a genuinely new credential rather than the same
    # bytes whenever two are minted in the same second.
    return _make_token({**data, "jti": secrets.token_urlsafe(16)}, timedelta(days=REFRESH_TOKEN_EXPIRE_DAYS), "refresh")


def create_reset_token(user_id: int, session_version: int = 0) -> str:
    return _make_token({"sub": str(user_id), "sv": session_version}, timedelta(hours=1), "reset")


def create_verify_token(user_id: int, session_version: int = 0) -> str:
    return _make_token({"sub": str(user_id), "sv": session_version}, timedelta(hours=24), "verify")


def create_email_change_token(user_id: int, session_version: int, old_email: str, new_email: str) -> str:
    """Names both addresses, so a link stops working once the email has changed again."""
    return _make_token(
        {"sub": str(user_id), "sv": session_version, "old": old_email, "new": new_email},
        timedelta(hours=24), "email_change",
    )


def set_auth_cookies(response, user_id: int, session_version: int = 0, session_id: Optional[str] = None) -> None:
    """`session_id` is the device's `UserSession.token_id`; see `services.sessions`."""
    token_data = {"sub": str(user_id), "sv": session_version}
    if session_id:
        token_data["sid"] = session_id
    access = create_access_token(token_data)
    refresh = create_refresh_token(token_data)
    response.set_cookie("access_token", access, max_age=ACCESS_TOKEN_EXPIRE_MINUTES * 60, **cookie_cfg())
    response.set_cookie("refresh_token", refresh, max_age=REFRESH_TOKEN_EXPIRE_DAYS * 24 * 3600, **cookie_cfg())


def clear_auth_cookies(response):
    response.delete_cookie("access_token", **cookie_cfg())
    response.delete_cookie("refresh_token", **cookie_cfg())


def _get_request_token(request: Request) -> Optional[str]:
    cookie_token = request.cookies.get("access_token")
    if cookie_token:
        return cookie_token

    auth_header = request.headers.get("Authorization", "")
    if not auth_header:
        return None
    if not auth_header.startswith("Bearer "):
        logger.warning("unsupported_authorization_header %s", kv(path=request.url.path))
        return None

    token = auth_header[7:].strip()
    return token or None


def get_current_user(request: Request, db: Session = Depends(get_db)):
    """The signed-in user, from the access cookie.

    A plain `def` on purpose. FastAPI runs a sync dependency in its threadpool
    and an `async def` one on the event loop, and this one queries the
    database. As a coroutine, a request waiting for a pooled connection froze
    the whole server: the loop could not run the teardowns that would have
    returned the connections it was waiting for, so a burst of eleven requests
    stalled for the pool timeout and ended in 500s.
    """
    token = _get_request_token(request)
    if not token:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Not authenticated")

    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
        if payload.get("type") != "access":
            raise ValueError("wrong token type")
        user_id = int(payload["sub"])
    except (jwt.InvalidTokenError, ValueError, KeyError):
        logger.info("invalid_access_token %s", kv(path=request.url.path))
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Could not validate credentials")

    # The device's row comes with the user in one query. A cookie from before
    # devices were recorded has no `sid` and gets a row at its next refresh.
    session_id = payload.get("sid")
    found = (
        db.query(User, UserSession.id)
        .outerjoin(UserSession, and_(UserSession.user_id == User.id, UserSession.token_id == (session_id or "")))
        .filter(User.id == user_id)
        .first()
    )
    user, device = found if found else (None, None)
    if user is None:
        logger.info("user_not_found_for_token %s", kv(path=request.url.path, user_id=user_id))
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="User not found")
    if payload.get("sv", 0) != user.session_version or (device is None if session_id else user.old_cookies_ended):
        logger.info("revoked_access_token %s", kv(path=request.url.path, user_id=user_id))
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session has been revoked")
    if not user.is_verified and email_verification_required() and not _verification_exempt(request.url.path):
        # Signed in, but the address has never been confirmed. The account
        # routes stay open so the person can resend the mail, sign out, or
        # leave; everything holding financial data waits.
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "email_unverified", "message": "Verify your email address to continue."},
        )
    request.state.session_id = session_id
    return user


# Paths an unverified user may still reach when verification is enforced.
_VERIFICATION_EXEMPT_PREFIXES = ("/auth/", "/account/delete", "/healthz", "/readyz")


def _verification_exempt(path: str) -> bool:
    return any(path.startswith(prefix) for prefix in _VERIFICATION_EXEMPT_PREFIXES)
