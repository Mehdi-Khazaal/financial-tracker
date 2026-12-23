from sqlalchemy import BigInteger, Boolean, Column, DateTime, ForeignKey, Integer, String, Text
from sqlalchemy.orm import relationship
from datetime import datetime
from typing import Optional
from models.database import Base, utc_now
from pydantic import BaseModel, ConfigDict, EmailStr, Field, field_validator


MAX_PASSWORD_BYTES = 72


def _validate_password(value: str, *, require_strength: bool) -> str:
    if require_strength and len(value) < 8:
        raise ValueError("Password must be at least 8 characters")
    if len(value.encode("utf-8")) > MAX_PASSWORD_BYTES:
        raise ValueError(f"Password must be at most {MAX_PASSWORD_BYTES} UTF-8 bytes")
    return value

# ============ DATABASE MODEL ============
def lock_user(db, user_id: int) -> None:
    """One writer at a time for this user, until the commit. For a rule that is
    checked and then written; SQLite has one writer anyway."""
    db.query(User.id).filter(User.id == user_id).with_for_update().first()


class User(Base):
    __tablename__ = "users"

    id = Column(Integer, primary_key=True, index=True)
    email = Column(String, unique=True, index=True, nullable=False)
    username = Column(String, unique=True, index=True, nullable=False)
    hashed_password = Column(String, nullable=False)
    is_verified = Column(Boolean, default=False, nullable=False, server_default="false")
    is_admin = Column(Boolean, default=False, nullable=False, server_default="false")
    session_version = Column(Integer, default=0, nullable=False, server_default="0")
    # Cookies from before devices were recorded name none, so signing one device
    # out cannot end its old copy. The first such sign-out ends all of those.
    old_cookies_ended = Column(Boolean, default=False, nullable=False, server_default="false")
    # IANA zone reported by the browser. The server runs in UTC, so without this
    # the assistant's idea of "today" is wrong for anyone east or west of it.
    timezone = Column(String(64), nullable=True)
    # Two-factor authentication. Secrets are `secret_box` ciphertext; the
    # pending one exists only between "show me the QR code" and the first
    # correct code. See `services.two_factor`.
    totp_secret = Column(Text, nullable=True)
    totp_pending_secret = Column(Text, nullable=True)
    totp_enabled = Column(Boolean, default=False, nullable=False, server_default="false")
    # Time step of the last accepted code; a code is never accepted twice.
    totp_last_step = Column(BigInteger, nullable=True)
    created_at = Column(DateTime, default=utc_now)

    @property
    def two_factor_enabled(self) -> bool:
        return bool(self.totp_enabled)


class UserSession(Base):
    """One signed-in device.

    Its `token_id` is inside both cookies, so deleting the row signs that
    device out and no other. `users.session_version` still signs out every
    device at once. See `services.sessions`.
    """

    __tablename__ = "user_sessions"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    token_id = Column(String(64), unique=True, index=True, nullable=False)
    # "Safari on iPhone", read from the browser's own description of itself.
    device = Column(String(80), nullable=False)
    created_at = Column(DateTime, default=utc_now)
    last_seen_at = Column(DateTime, default=utc_now)


class RecoveryCode(Base):
    """A single-use way in when the authenticator is lost. Stored hashed."""

    __tablename__ = "recovery_codes"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    code_hash = Column(String(64), nullable=False)
    used_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=utc_now)


class AuthFailure(Base):
    """Consecutive failed logins per identifier, for per-account lockout.

    The IP rate limit on `/auth/login` is the first line; this is the second.
    An attacker rotating addresses is still slowed to a crawl against any one
    account, and a stolen-password guess from a botnet meets the same wall.
    Stored in the database rather than process memory so a restart or a
    second worker does not reset the counter. See `services.login_throttle`.
    """

    __tablename__ = "auth_failures"

    id = Column(Integer, primary_key=True, index=True)
    # Lower-cased email or username as typed, capped at the schema's max.
    identifier = Column(String(320), unique=True, index=True, nullable=False)
    failures = Column(Integer, nullable=False, default=0, server_default="0")
    last_failure_at = Column(DateTime, nullable=True)
    locked_until = Column(DateTime, nullable=True)

# ============ PYDANTIC SCHEMAS ============
class UserCreate(BaseModel):
    email: EmailStr
    username: str = Field(min_length=1, max_length=100)
    password: str
    # Required only when the deployment sets SIGNUP_INVITE_CODE.
    invite_code: Optional[str] = Field(default=None, max_length=128)

    @field_validator("username")
    @classmethod
    def username_not_blank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Username is required")
        return value

    @field_validator("password")
    @classmethod
    def password_strength(cls, value: str) -> str:
        return _validate_password(value, require_strength=True)

class UserLogin(BaseModel):
    identifier: str = Field(min_length=1, max_length=320)
    password: str

    @field_validator("password")
    @classmethod
    def password_size(cls, value: str) -> str:
        return _validate_password(value, require_strength=False)

class UserResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    email: str
    username: str
    is_verified: bool
    is_admin: bool
    created_at: datetime
    two_factor_enabled: bool = False

class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str

    @field_validator("current_password")
    @classmethod
    def current_password_size(cls, value: str) -> str:
        return _validate_password(value, require_strength=False)

    @field_validator("new_password")
    @classmethod
    def password_strength(cls, value: str) -> str:
        return _validate_password(value, require_strength=True)

class ChangeEmailRequest(BaseModel):
    new_email: EmailStr
    password: str

    @field_validator("password")
    @classmethod
    def password_size(cls, value: str) -> str:
        return _validate_password(value, require_strength=False)

class ChangeUsernameRequest(BaseModel):
    username: str = Field(min_length=1, max_length=100)

    @field_validator("username")
    @classmethod
    def username_not_blank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Username is required")
        # Signing in treats anything with an @ as an email address.
        if "@" in value:
            raise ValueError("A username can't contain @")
        return value

class ForgotPasswordRequest(BaseModel):
    email: EmailStr

class ResetPasswordRequest(BaseModel):
    token: str = Field(min_length=1, max_length=4096)
    new_password: str

    @field_validator("new_password")
    @classmethod
    def password_strength(cls, value: str) -> str:
        return _validate_password(value, require_strength=True)
