from datetime import datetime, timedelta
from typing import List

from fastapi import APIRouter, Depends, HTTPException, status, Response, Cookie, Request
import jwt
from pydantic import BaseModel
from sqlalchemy.orm import Session
from sqlalchemy import func
from models.database import get_db, Category, utc_now
from models.auth import (
    ChangeEmailRequest, ChangePasswordRequest, ChangeUsernameRequest, ForgotPasswordRequest, ResetPasswordRequest,
    User, UserCreate, UserLogin, UserResponse, UserSession,
)
from utils.auth import (
    get_password_hash, verify_password,
    create_email_change_token, create_verify_token, create_reset_token,
    set_auth_cookies, clear_auth_cookies,
    get_current_user,
    SECRET_KEY, ALGORITHM, REFRESH_TOKEN_EXPIRE_DAYS,
)
from services import login_throttle, sessions, two_factor
from utils.email import send_email_change, send_email_changed_notice, send_password_reset, send_verification
from utils.limiter import limiter
from utils.security import invite_code_ok, signup_policy

router = APIRouter(prefix="/auth", tags=["auth"])


# ─── System categories seeded for every new user ──────────────────────────────
SYSTEM_CATEGORIES = [
    {"name": "Salary",             "type": "income",  "color": "#2ecc8a"},
    {"name": "Freelance",          "type": "income",  "color": "#5b8fff"},
    {"name": "Investment Returns", "type": "income",  "color": "#a78bfa"},
    {"name": "Business Income",    "type": "income",  "color": "#f5a623"},
    {"name": "Rental Income",      "type": "income",  "color": "#2ecc8a"},
    {"name": "Other Income",       "type": "income",  "color": "#7880a0"},
    {"name": "Housing & Rent",     "type": "expense", "color": "#ff5f6d"},
    {"name": "Food & Dining",      "type": "expense", "color": "#f5a623"},
    {"name": "Transportation",     "type": "expense", "color": "#7880a0"},
    {"name": "Entertainment",      "type": "expense", "color": "#a78bfa"},
    {"name": "Healthcare",         "type": "expense", "color": "#ff5f6d"},
    {"name": "Shopping",           "type": "expense", "color": "#5b8fff"},
    {"name": "Utilities",          "type": "expense", "color": "#7880a0"},
    {"name": "Travel",             "type": "expense", "color": "#2ecc8a"},
    {"name": "Education",          "type": "expense", "color": "#5b8fff"},
    {"name": "Subscriptions",      "type": "expense", "color": "#a78bfa"},
    {"name": "Groceries",          "type": "expense", "color": "#f5a623"},
    {"name": "Other",              "type": "expense", "color": "#7880a0"},
    # Card payments and moves between the user's own accounts.
    {"name": "Transfer",           "type": "transfer", "color": "#7880a0"},
]


def seed_user_categories(db: Session, user_id: int):
    db.add_all(
        Category(user_id=user_id, name=cat["name"], type=cat["type"], color=cat["color"], is_system=True, system_key=cat["name"])
        for cat in SYSTEM_CATEGORIES
    )


# ─── Signup ───────────────────────────────────────────────────────────────────
@router.post("/signup", status_code=status.HTTP_201_CREATED)
@limiter.limit("3/hour")
def signup(request: Request, user: UserCreate, response: Response, db: Session = Depends(get_db)):
    policy = signup_policy()
    if not policy["open"]:
        raise HTTPException(status_code=403, detail="Signups are closed right now.")
    if policy["invite_required"] and not invite_code_ok(user.invite_code):
        raise HTTPException(status_code=403, detail="A valid invite code is required to sign up.")

    email = str(user.email).strip().lower()
    username = user.username.strip()
    if db.query(User).filter(func.lower(User.email) == email).first():
        raise HTTPException(status_code=400, detail="Email already registered")
    if db.query(User).filter(User.username == username).first():
        raise HTTPException(status_code=400, detail="Username already taken")

    db_user = User(
        email=email,
        username=username,
        hashed_password=get_password_hash(user.password),
        is_verified=False,
    )
    try:
        db.add(db_user)
        db.flush()
        seed_user_categories(db, db_user.id)
        db.commit()
    except Exception:
        db.rollback()
        raise
    db.refresh(db_user)

    verify_token = create_verify_token(db_user.id, db_user.session_version)
    send_verification(db_user.email, verify_token)

    sessions.start(db, response, db_user, request.headers.get("user-agent"))
    return {
        "id": db_user.id,
        "email": db_user.email,
        "username": db_user.username,
        "is_verified": db_user.is_verified,
        "is_admin": db_user.is_admin,
        "created_at": db_user.created_at,
    }


@router.get("/signup-policy")
def get_signup_policy():
    """Readable without a session so the sign-up page can explain itself."""
    return signup_policy()


@router.post("/resend-verification")
@limiter.limit("3/hour")
def resend_verification(request: Request, current_user: User = Depends(get_current_user)):
    if current_user.is_verified:
        return {"message": "Email is already verified."}
    send_verification(current_user.email, create_verify_token(current_user.id, current_user.session_version))
    return {"message": "Verification email sent."}


# ─── Login (rate limited per address, locked per account) ────────────────────
@router.post("/login")
@limiter.limit("5/minute")
def login(request: Request, user: UserLogin, response: Response, db: Session = Depends(get_db)):
    identifier = user.identifier.strip()

    # Second line of defence behind the per-address limit: an identifier that
    # has failed too often is refused outright, even with the right password,
    # until its lock expires. See `services.login_throttle`.
    wait = login_throttle.seconds_locked(db, identifier)
    if wait is not None:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"Too many failed attempts. Try again in {wait} seconds.",
            headers={"Retry-After": str(wait)},
        )

    if "@" in identifier:
        db_user = db.query(User).filter(func.lower(User.email) == identifier.lower()).first()
    else:
        db_user = db.query(User).filter(User.username == identifier).first()

    if not db_user or not verify_password(user.password, db_user.hashed_password):
        login_throttle.record_failure(db, identifier)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid credentials",
        )

    if db_user.totp_enabled:
        # The password was right, but it is only half of this account's key.
        # No session yet, and the failure counter is left alone until the
        # code arrives — see `routers.two_factor.login_two_factor`.
        return {"two_factor_required": True, "challenge": two_factor.issue_challenge(db_user, identifier)}

    login_throttle.clear(db, identifier)
    sessions.start(db, response, db_user, request.headers.get("user-agent"))
    return {"message": "Logged in successfully"}


# ─── Logout ───────────────────────────────────────────────────────────────────
@router.post("/logout")
def logout(
    request: Request,
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Sign out this device only."""
    device = sessions.find(db, current_user.id, request.state.session_id or "")
    if device is not None:
        sessions.end(db, current_user, device)
    else:
        # A cookie from before devices were recorded cannot be ended by itself.
        sessions.revoke_all(db, current_user)
    db.commit()
    clear_auth_cookies(response)
    return {"message": "Logged out successfully"}


@router.post("/logout-everywhere")
def logout_everywhere(response: Response, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """Sign out every device, this one too."""
    sessions.revoke_all(db, current_user)
    db.commit()
    clear_auth_cookies(response)
    return {"message": "Signed out on every device"}


# ─── Signed-in devices ────────────────────────────────────────────────────────
class DeviceOut(BaseModel):
    id: int
    device: str
    created_at: datetime
    # Moves when the app renews its sign-in, about every 15 minutes of use.
    last_seen_at: datetime
    current: bool


@router.get("/sessions", response_model=List[DeviceOut])
def list_sessions(request: Request, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = (
        db.query(UserSession)
        .filter(
            UserSession.user_id == current_user.id,
            UserSession.last_seen_at >= utc_now() - timedelta(days=REFRESH_TOKEN_EXPIRE_DAYS),
        )
        .order_by(UserSession.last_seen_at.desc(), UserSession.id.desc())
        .all()
    )
    return [
        DeviceOut(
            id=row.id, device=row.device, created_at=row.created_at, last_seen_at=row.last_seen_at,
            current=row.token_id == request.state.session_id,
        )
        for row in rows
    ]


@router.delete("/sessions/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
def sign_out_device(session_id: int, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    row = db.query(UserSession).filter(UserSession.id == session_id, UserSession.user_id == current_user.id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="That device is already signed out.")
    sessions.end(db, current_user, row)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ─── Refresh access token ─────────────────────────────────────────────────────
@router.post("/refresh")
@limiter.limit("30/minute")
def refresh(request: Request, response: Response, db: Session = Depends(get_db), refresh_token: str = Cookie(None)):
    if not refresh_token:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Not authenticated")
    try:
        payload = jwt.decode(refresh_token, SECRET_KEY, algorithms=[ALGORITHM])
        if payload.get("type") != "refresh":
            raise ValueError("wrong token type")
        user_id = int(payload["sub"])
    except (jwt.InvalidTokenError, ValueError, KeyError):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid or expired refresh token")

    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="User not found")
    if payload.get("sv", 0) != user.session_version:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session has been revoked")

    # Rotate both cookies. A refresh token that is replaced on every use has a
    # lifetime of one round-trip in the wild rather than thirty days; an old
    # copy still decodes but the `sv` check and the fresh expiry bound what it
    # can do, and logout / password change revoke every copy at once.
    session_id = payload.get("sid")
    if session_id is None:
        if user.old_cookies_ended:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session has been revoked")
        sessions.start(db, response, user, request.headers.get("user-agent"))
        return {"message": "Token refreshed"}
    device = sessions.find(db, user.id, session_id)
    if device is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Session has been revoked")
    device.last_seen_at = utc_now()
    db.commit()
    set_auth_cookies(response, user.id, user.session_version, session_id)
    return {"message": "Token refreshed"}


# ─── Get current user ─────────────────────────────────────────────────────────
@router.get("/me", response_model=UserResponse)
def get_me(current_user: User = Depends(get_current_user)):
    return current_user


# ─── Change password (authenticated) ─────────────────────────────────────────
@router.post("/change-password")
def change_password(
    request: Request,
    body: ChangePasswordRequest,
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    if not verify_password(body.current_password, current_user.hashed_password):
        raise HTTPException(status_code=400, detail="Current password is incorrect")
    current_user.hashed_password = get_password_hash(body.new_password)
    sessions.revoke_all(db, current_user)
    sessions.start(db, response, current_user, request.headers.get("user-agent"))
    return {"message": "Password changed successfully"}


# ─── Change email and username (authenticated) ───────────────────────────────
@router.post("/change-email")
@limiter.limit("5/hour")
def change_email(request: Request, body: ChangeEmailRequest, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """Send a link to the new address. The email changes when it is confirmed there, not before."""
    if not verify_password(body.password, current_user.hashed_password):
        raise HTTPException(status_code=400, detail="That password is incorrect.")
    new_email = str(body.new_email).strip().lower()
    if new_email == current_user.email.lower():
        raise HTTPException(status_code=400, detail="That is already your email.")
    if db.query(User.id).filter(func.lower(User.email) == new_email).first():
        raise HTTPException(status_code=400, detail="Another account uses that email.")
    token = create_email_change_token(current_user.id, current_user.session_version, current_user.email, new_email)
    if not send_email_change(new_email, token):
        raise HTTPException(status_code=503, detail="The confirmation email could not be sent, so nothing changed.")
    return {"message": "Check the new address for a link to confirm it."}


@router.patch("/username", response_model=UserResponse)
@limiter.limit("10/hour")
def change_username(request: Request, body: ChangeUsernameRequest, current_user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    taken = db.query(User.id).filter(User.username == body.username, User.id != current_user.id).first()
    if taken:
        raise HTTPException(status_code=400, detail="That username is taken.")
    current_user.username = body.username
    db.commit()
    db.refresh(current_user)
    return current_user


# ─── Forgot password ──────────────────────────────────────────────────────────
@router.post("/forgot-password")
@limiter.limit("3/minute")
def forgot_password(request: Request, body: ForgotPasswordRequest, db: Session = Depends(get_db)):
    # Signup stores emails lower-cased; match the same way so a capitalised
    # address does not silently receive nothing.
    user = db.query(User).filter(func.lower(User.email) == str(body.email).strip().lower()).first()
    if user:
        token = create_reset_token(user.id, user.session_version)
        send_password_reset(user.email, token)
    # Always return same response to prevent email enumeration
    return {"message": "If that email is registered, a reset link has been sent"}


# ─── Reset password ───────────────────────────────────────────────────────────
@router.post("/reset-password")
@limiter.limit("5/minute")
def reset_password(request: Request, body: ResetPasswordRequest, db: Session = Depends(get_db)):
    try:
        payload = jwt.decode(body.token, SECRET_KEY, algorithms=[ALGORITHM])
        if payload.get("type") != "reset":
            raise ValueError("wrong token type")
        user_id = int(payload["sub"])
    except (jwt.InvalidTokenError, ValueError, KeyError):
        raise HTTPException(status_code=400, detail="Invalid or expired reset token")

    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    if payload.get("sv", 0) != user.session_version:
        raise HTTPException(status_code=400, detail="Invalid or expired reset token")

    user.hashed_password = get_password_hash(body.new_password)
    sessions.revoke_all(db, user)
    db.commit()
    return {"message": "Password reset successfully. You can now log in."}


# ─── Verify email ─────────────────────────────────────────────────────────────
def _user_from_link(db: Session, token: str, kind: str) -> tuple[User, dict]:
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
        if payload.get("type") != kind:
            raise ValueError("wrong token type")
        user_id = int(payload["sub"])
    except (jwt.InvalidTokenError, ValueError, KeyError):
        raise HTTPException(status_code=400, detail="Invalid or expired verification token")

    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    if payload.get("sv", 0) != user.session_version:
        raise HTTPException(status_code=400, detail="Invalid or expired verification token")
    return user, payload


class ConfirmEmailRequest(BaseModel):
    token: str


# A POST, sent by a button: mail scanners open links, and opening one must not
# change where an account's password resets go.
@router.post("/confirm-email")
@limiter.limit("10/minute")
def confirm_email_change(request: Request, body: ConfirmEmailRequest, db: Session = Depends(get_db)):
    user, payload = _user_from_link(db, body.token, "email_change")
    old_email, new_email = user.email, str(payload.get("new") or "")
    if old_email == new_email:
        return {"message": "Your email has been changed"}
    if not new_email or payload.get("old") != old_email:
        raise HTTPException(status_code=400, detail="Invalid or expired verification token")
    if db.query(User.id).filter(func.lower(User.email) == new_email).first():
        raise HTTPException(status_code=400, detail="Another account uses that email.")
    user.email = new_email
    user.is_verified = True
    db.commit()
    send_email_changed_notice(old_email, new_email)
    return {"message": "Your email has been changed"}


@router.get("/verify-email")
def verify_email(token: str, db: Session = Depends(get_db)):
    user, _ = _user_from_link(db, token, "verify")
    user.is_verified = True
    db.commit()
    return {"message": "Email verified successfully"}
