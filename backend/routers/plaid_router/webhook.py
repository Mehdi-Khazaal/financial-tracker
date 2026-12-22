"""Plaid webhook: ES256 JWT verification against Plaid's published keys, then
a background sync for the Item named in the payload."""

import hashlib
import hmac
import json
import time
from collections import OrderedDict
from threading import Lock

import jwt
from fastapi import APIRouter, BackgroundTasks, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from models.database import SessionLocal, utc_now
from routers import plaid_router as facade
from routers.plaid_router import (
    MAX_WEBHOOK_BYTES,
    SYNC_SOURCE_WEBHOOK,
    WEBHOOK_KEY_CACHE_MAX_ENTRIES,
    WEBHOOK_MAX_AGE_SECONDS,
    attention,
)
from routers.plaid_router.models import PlaidItem
from utils.limiter import limiter
from utils.logging import get_logger, kv

router = APIRouter()
logger = get_logger(__name__)

_webhook_key_cache: OrderedDict[str, dict] = OrderedDict()
_webhook_key_cache_lock = Lock()


def _get_plaid_verification_key(key_id: str) -> dict:
    now = int(time.time())
    with _webhook_key_cache_lock:
        cached = _webhook_key_cache.get(key_id)
        if cached and (cached.get("expired_at") is None or int(cached["expired_at"]) > now):
            _webhook_key_cache.move_to_end(key_id)
            return cached
        _webhook_key_cache.pop(key_id, None)

    data = facade._plaid_post("/webhook_verification_key/get", {"key_id": key_id})
    key = data.get("key")
    if not isinstance(key, dict):
        raise ValueError("Plaid verification key is missing")
    if (
        key.get("kid") != key_id
        or key.get("alg") != "ES256"
        or key.get("kty") != "EC"
        or key.get("crv") != "P-256"
    ):
        raise ValueError("Plaid verification key is invalid")
    if key.get("expired_at") is not None and int(key["expired_at"]) <= now:
        raise ValueError("Plaid verification key is expired")

    with _webhook_key_cache_lock:
        _webhook_key_cache[key_id] = key
        _webhook_key_cache.move_to_end(key_id)
        while len(_webhook_key_cache) > WEBHOOK_KEY_CACHE_MAX_ENTRIES:
            _webhook_key_cache.popitem(last=False)
    return key


def _verify_plaid_webhook(body: bytes, signed_token: str) -> bool:
    if not facade.PLAID_CLIENT_ID or not facade.PLAID_SECRET or not signed_token or len(signed_token) > 4096:
        return False
    try:
        token_header = jwt.get_unverified_header(signed_token)
        if token_header.get("alg") != "ES256":
            return False
        key_id = token_header.get("kid")
        if not isinstance(key_id, str) or not key_id or len(key_id) > 128:
            return False

        jwk = facade._get_plaid_verification_key(key_id)
        verification_key = jwt.PyJWK.from_dict(jwk).key
        claims = jwt.decode(
            signed_token,
            verification_key,
            algorithms=["ES256"],
            options={"require": ["iat", "request_body_sha256"]},
        )
        issued_at = int(claims["iat"])
        now = int(time.time())
        if issued_at < now - WEBHOOK_MAX_AGE_SECONDS or issued_at > now + 30:
            return False
        claimed_hash = claims["request_body_sha256"]
        if not isinstance(claimed_hash, str):
            return False
        body_hash = hashlib.sha256(body).hexdigest()
        return hmac.compare_digest(body_hash, claimed_hash)
    except (HTTPException, jwt.InvalidTokenError, KeyError, TypeError, ValueError):
        return False


def _stamp_webhook(item_id: str, webhook_code: str) -> tuple[int, int] | None:
    """Record that a webhook arrived; return the Item's (id, user_id) to sync, or None.

    Sync, and called through the threadpool: the route is async (it awaits the
    raw body), and a database call on the event loop would stall every other
    request while it waited for a connection.
    """
    db = SessionLocal()
    try:
        item = db.query(PlaidItem).filter(PlaidItem.item_id == item_id).first()
        if not item:
            return None
        # Stamp receipt before scheduling the sync. This is the field
        # that distinguishes "Plaid never sent it" from "Plaid sent it
        # and we never got it" — comparing this against `/item/get`'s
        # `status.last_webhook.sent_at` answers that directly.
        try:
            item.last_webhook_at = utc_now()
            item.last_webhook_code = webhook_code[:60]
            db.commit()
        except Exception:
            db.rollback()
            logger.warning("plaid_webhook_stamp_failed %s", kv(item_id=item.id))
        return item.id, item.user_id
    finally:
        db.close()


def _handle_item_webhook(plaid_item_db_id: int, user_id: int, code: str, error_code: str | None) -> None:
    """Record what the bank said about the connection and tell the user once."""
    db = SessionLocal()
    try:
        item = db.query(PlaidItem).filter(PlaidItem.id == plaid_item_db_id).first()
        if item is None:
            return
        if code == "LOGIN_REPAIRED":
            if item.attention_reason not in attention.GONE:
                attention.clear(db, item)
        elif code == "NEW_ACCOUNTS_AVAILABLE":
            if attention.flag_new_accounts(db, item):
                attention.notify_new_accounts(db, item)
            return
        elif code == "ERROR":
            attention.flag(db, item, error_code or "ITEM_LOGIN_REQUIRED")
            attention.notify(db, item.id)
            return
        elif code in attention.SURVIVES_A_SYNC:
            attention.flag(db, item, code)
            attention.notify(db, item.id)
            return
        else:
            return
    except Exception:
        db.rollback()
        logger.exception("plaid_item_webhook_failed %s", kv(item_id=plaid_item_db_id, code=code))
        return
    finally:
        db.close()
    # Repaired somewhere else: fetch what was missed.
    facade._do_sync_and_notify(plaid_item_db_id, user_id, SYNC_SOURCE_WEBHOOK)


@router.post("/webhook")
@limiter.limit("300/minute")
async def plaid_webhook(request: Request, background: BackgroundTasks):
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            if int(content_length) > MAX_WEBHOOK_BYTES:
                raise HTTPException(status_code=413, detail="Webhook payload is too large")
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid Content-Length header")
    body = await request.body()
    if len(body) > MAX_WEBHOOK_BYTES:
        raise HTTPException(status_code=413, detail="Webhook payload is too large")
    signed_token = request.headers.get("Plaid-Verification", "")
    if not await run_in_threadpool(facade._verify_plaid_webhook, body, signed_token):
        raise HTTPException(status_code=401, detail="Invalid webhook signature")

    try:
        payload = json.loads(body)
    except json.JSONDecodeError:
        raise HTTPException(status_code=400, detail="Webhook payload is not valid JSON")
    if not isinstance(payload, dict):
        raise HTTPException(status_code=400, detail="Webhook payload must be a JSON object")
    webhook_type = payload.get("webhook_type", "")
    webhook_code = payload.get("webhook_code", "")
    item_id      = payload.get("item_id", "")

    if webhook_type == "TRANSACTIONS" and webhook_code in (
        "SYNC_UPDATES_AVAILABLE", "DEFAULT_UPDATE", "INITIAL_UPDATE", "HISTORICAL_UPDATE"
    ):
        found = await run_in_threadpool(_stamp_webhook, item_id, webhook_code)
        if found is not None:
            background.add_task(facade._do_sync_and_notify, found[0], found[1], SYNC_SOURCE_WEBHOOK)
    elif webhook_type == "ITEM" and isinstance(item_id, str) and isinstance(webhook_code, str):
        found = await run_in_threadpool(_stamp_webhook, item_id, webhook_code)
        if found is not None:
            error = payload.get("error")
            error_code = facade._error_code(error.get("error_code")) if isinstance(error, dict) else None
            background.add_task(_handle_item_webhook, found[0], found[1], webhook_code, error_code)

    return {"status": "ok"}
