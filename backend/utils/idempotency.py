"""Idempotency-Key middleware.

Clients send `Idempotency-Key: <uuid>` on every write. The first request runs
normally and its response is cached; every repeat with the same key + body
replays the cached response instead of running the endpoint again. Different
body under the same key returns 409 so a client bug is loud rather than
silent.

Scoped per user so keys can never collide across tenants. TTL is 24h — long
enough to cover any realistic retry window (offline queue draining, background
sync) but short enough that the table stays bounded.

The key is claimed *before* the endpoint runs. A phone on a waking server often
sends the same write twice: the first request is still being worked on when the
app gives up on it and tries again. Looking only for a finished response let
both run and posted the entry twice. Now the repeat is told to wait
(425 + Retry-After), and gets the first one's response once there is one.

- A 2xx response is stored and replayed. An empty one (204) too, so a repeated
  delete reads as done rather than as "not found".
- Any other response releases the claim: nothing was stored, so a retry runs
  the endpoint again. A stored 5xx never exists.
- A claim older than `_CLAIM_STALE` belongs to a request that never finished,
  because the process stopped under it. Whether it saved is unknown, so the
  repeat is refused (409) with words a person can act on, not run again.

The middleware itself is async, but its database work is not: the lookup and
the store run in the threadpool. Blocking the event loop on a pooled
connection would stall every other request in flight, including the ones
whose teardown would have freed that connection.
"""

from __future__ import annotations

import hashlib
import json
from datetime import timedelta
from typing import Optional

import jwt
from fastapi import Request
from starlette.concurrency import run_in_threadpool
from sqlalchemy.exc import IntegrityError
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import Response

from models.database import IdempotencyKey, SessionLocal, utc_now
from utils.auth import ALGORITHM, SECRET_KEY, _get_request_token
from utils.logging import get_logger, kv


logger = get_logger(__name__)


_WRITE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
_MAX_BODY_BYTES = 512 * 1024  # 512 KB — writes larger than this bypass idempotency.
_TTL = timedelta(hours=24)
# `response_status` of a row whose request is still running.
_IN_PROGRESS = 0
# Longer than any write takes, the slow bank ones included.
_CLAIM_STALE = timedelta(minutes=5)
_RETRY_AFTER_SECONDS = "3"


def _hash_request(method: str, path: str, body: bytes) -> str:
    h = hashlib.sha256()
    h.update(method.encode("utf-8"))
    h.update(b"\x00")
    h.update(path.encode("utf-8"))
    h.update(b"\x00")
    h.update(body)
    return h.hexdigest()


def _user_id_from_request(request: Request) -> Optional[int]:
    token = _get_request_token(request)
    if not token:
        return None
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
        if payload.get("type") != "access":
            return None
        return int(payload["sub"])
    except (jwt.InvalidTokenError, ValueError, KeyError):
        return None


class IdempotencyMiddleware(BaseHTTPMiddleware):
    def __init__(self, app, session_factory=None):
        super().__init__(app)
        self._session_factory = session_factory or SessionLocal

    async def dispatch(self, request: Request, call_next):
        if request.method not in _WRITE_METHODS:
            return await call_next(request)

        key = request.headers.get("Idempotency-Key")
        if not key:
            return await call_next(request)
        key = key.strip()
        if not key or len(key) > 80:
            return await call_next(request)

        user_id = _user_id_from_request(request)
        if user_id is None:
            # Auth failure will be handled by the endpoint. Skip caching so we
            # don't associate a key with a null user.
            return await call_next(request)

        body_bytes = await request.body()
        if len(body_bytes) > _MAX_BODY_BYTES:
            return await call_next(request)
        # Starlette consumed the body — reinject it so the endpoint can read it.
        async def _receive() -> dict:
            return {"type": "http.request", "body": body_bytes, "more_body": False}
        request._receive = _receive  # type: ignore[attr-defined]

        req_hash = _hash_request(request.method, request.url.path, body_bytes)

        answer = await run_in_threadpool(
            self._claim, user_id, key, request.method, req_hash, request.url.path,
        )
        if answer is not None:
            return answer

        try:
            response = await call_next(request)
        except Exception:
            # The endpoint failed and rolled back. A cancelled request is not an
            # `Exception`: its outcome is unknown, so its claim is left standing.
            await run_in_threadpool(self._release, user_id, key)
            raise

        # Only successful responses are kept. Errors stay retryable.
        if not (200 <= response.status_code < 300):
            await run_in_threadpool(self._release, user_id, key)
            return response

        response_body_chunks: list[bytes] = []
        async for chunk in response.body_iterator:
            response_body_chunks.append(chunk)
        response_body = b"".join(response_body_chunks)

        media_type = response.media_type or response.headers.get("content-type", "")
        if not response_body or "json" in media_type:
            await run_in_threadpool(self._finish, user_id, key, response.status_code, response_body)
        else:
            await run_in_threadpool(self._release, user_id, key)

        return Response(
            content=response_body,
            status_code=response.status_code,
            headers=dict(response.headers),
            media_type=response.media_type,
        )

    def _claim(self, user_id: int, key: str, method: str, req_hash: str, path: str) -> Optional[Response]:
        """Reserve the key, or return the response to send instead of running the endpoint."""
        # Two passes: losing the race to insert means a row now exists to read.
        for _ in range(2):
            answer = self._lookup(user_id, key, req_hash, path)
            if answer is not None:
                return answer
            db = self._session_factory()
            try:
                db.add(IdempotencyKey(
                    user_id=user_id,
                    key=key,
                    method=method,
                    path=path,
                    request_hash=req_hash,
                    response_status=_IN_PROGRESS,
                    response_body="",
                    created_at=utc_now(),
                    expires_at=utc_now() + _TTL,
                ))
                db.commit()
                return None
            except IntegrityError:
                db.rollback()
            except Exception as exc:
                # Without its bookkeeping the write still runs, as it always did.
                logger.warning("idempotency_claim_failed %s", kv(error=str(exc)))
                db.rollback()
                return None
            finally:
                db.close()
        return self._lookup(user_id, key, req_hash, path)

    def _lookup(self, user_id: int, key: str, req_hash: str, path: str) -> Optional[Response]:
        """The response to send instead of running the endpoint, or None to run it."""
        db = self._session_factory()
        try:
            existing = (
                db.query(IdempotencyKey)
                .filter(IdempotencyKey.user_id == user_id, IdempotencyKey.key == key)
                .one_or_none()
            )
            if existing is None:
                return None
            if existing.expires_at <= utc_now():
                db.delete(existing)
                db.commit()
                return None
            if existing.request_hash != req_hash:
                return self._json(409, "Idempotency-Key reused with a different payload")
            if existing.response_status == _IN_PROGRESS:
                if existing.created_at is not None and existing.created_at <= utc_now() - _CLAIM_STALE:
                    return self._json(409, "An earlier try was interrupted, so this may already be saved. Check before adding it again.")
                waiting = self._json(425, "This is still being saved.")
                waiting.headers["Retry-After"] = _RETRY_AFTER_SECONDS
                return waiting
            logger.info("idempotency_replay %s", kv(user_id=user_id, path=path))
            if not existing.response_body:
                return Response(status_code=existing.response_status)
            return Response(
                content=existing.response_body,
                status_code=existing.response_status,
                media_type="application/json",
            )
        finally:
            db.close()

    @staticmethod
    def _json(status_code: int, detail: str) -> Response:
        return Response(content=json.dumps({"detail": detail}), status_code=status_code, media_type="application/json")

    def _finish(self, user_id: int, key: str, status_code: int, response_body: bytes) -> None:
        self._settle(user_id, key, {
            "response_status": status_code,
            "response_body": response_body.decode("utf-8", errors="replace"),
        })

    def _release(self, user_id: int, key: str) -> None:
        self._settle(user_id, key, None)

    def _settle(self, user_id: int, key: str, values: Optional[dict]) -> None:
        """Turn the claim into a stored response, or drop it when `values` is None."""
        db = self._session_factory()
        try:
            claim = db.query(IdempotencyKey).filter(
                IdempotencyKey.user_id == user_id,
                IdempotencyKey.key == key,
                IdempotencyKey.response_status == _IN_PROGRESS,
            )
            if values is None:
                claim.delete(synchronize_session=False)
            else:
                claim.update(values, synchronize_session=False)
            db.commit()
        except Exception as exc:
            logger.warning("idempotency_settle_failed %s", kv(error=str(exc)))
            db.rollback()
        finally:
            db.close()
