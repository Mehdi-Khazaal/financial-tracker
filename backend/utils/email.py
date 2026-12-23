import os
from html import escape

import requests

from utils.logging import get_logger, kv

RESEND_API_KEY = os.getenv("RESEND_API_KEY")
FROM_EMAIL = os.getenv("FROM_EMAIL", "noreply@fintrack.app")
FRONTEND_URL = os.getenv("FRONTEND_URL", "http://localhost:3000")

# The app's one strong colour (`--accent` in the frontend).
ACCENT = "#2347D9"

logger = get_logger(__name__)


def _send(to: str, subject: str, html: str) -> bool:
    if not RESEND_API_KEY:
        logger.warning("email_delivery_skipped %s", kv(reason="missing_resend_api_key", to=to, subject=subject))
        return False

    try:
        resp = requests.post(
            "https://api.resend.com/emails",
            headers={"Authorization": f"Bearer {RESEND_API_KEY}", "Content-Type": "application/json"},
            json={"from": FROM_EMAIL, "to": [to], "subject": subject, "html": html},
            timeout=10,
        )
    except requests.RequestException:
        logger.exception("email_delivery_request_failed %s", kv(to=to, subject=subject))
        return False

    if not resp.ok:
        logger.error(
            "email_delivery_failed %s",
            kv(to=to, subject=subject, status_code=resp.status_code, body=resp.text[:500]),
        )
        return False

    logger.info("email_delivery_sent %s", kv(to=to, subject=subject))
    return True


def send_password_reset(email: str, token: str):
    url = f"{FRONTEND_URL}/reset-password?token={token}"
    _send(
        to=email,
        subject="Reset your Fintrack password",
        html=f"""
        <div style="font-family:sans-serif;max-width:480px;margin:auto">
          <h2>Password Reset</h2>
          <p>Click the button below to reset your password. This link expires in <strong>1 hour</strong>.</p>
          <a href="{url}" style="display:inline-block;padding:12px 24px;background:{ACCENT};color:#fff;border-radius:8px;text-decoration:none;font-weight:600">Reset Password</a>
          <p style="color:#888;font-size:12px;margin-top:24px">If you didn't request this, you can safely ignore this email.</p>
        </div>
        """,
    )


def send_verification(email: str, token: str):
    url = f"{FRONTEND_URL}/verify-email?token={token}"
    _send(
        to=email,
        subject="Verify your Fintrack email",
        html=f"""
        <div style="font-family:sans-serif;max-width:480px;margin:auto">
          <h2>Verify your email</h2>
          <p>Welcome to Fintrack! Click the button below to verify your email address.</p>
          <a href="{url}" style="display:inline-block;padding:12px 24px;background:{ACCENT};color:#fff;border-radius:8px;text-decoration:none;font-weight:600">Verify Email</a>
          <p style="color:#888;font-size:12px;margin-top:24px">This link expires in 24 hours.</p>
        </div>
        """,
    )


def send_email_change(email: str, token: str) -> bool:
    """To the new address. False when it could not be sent."""
    url = f"{FRONTEND_URL}/verify-email?change=1&token={token}"
    return _send(
        to=email,
        subject="Confirm your new Fintrack email",
        html=f"""
        <div style="font-family:sans-serif;max-width:480px;margin:auto">
          <h2>Confirm your new email</h2>
          <p>Click the button below to use this address for your Fintrack account.</p>
          <a href="{url}" style="display:inline-block;padding:12px 24px;background:{ACCENT};color:#fff;border-radius:8px;text-decoration:none;font-weight:600">Use this email</a>
          <p style="color:#888;font-size:12px;margin-top:24px">This link expires in 24 hours. If you didn't ask for this, ignore it and nothing changes.</p>
        </div>
        """,
    )


def send_email_changed_notice(old_email: str, new_email: str) -> None:
    """To the old address, so a change nobody asked for does not go unseen."""
    _send(
        to=old_email,
        subject="Your Fintrack email was changed",
        html=f"""
        <div style="font-family:sans-serif;max-width:480px;margin:auto">
          <h2>Your email was changed</h2>
          <p>Your Fintrack account now uses <strong>{escape(new_email)}</strong>.</p>
          <p>If this wasn't you, someone knows your password.</p>
        </div>
        """,
    )
