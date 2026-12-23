"""Pending-action tokens: a proposed write waits here until the user confirms.

Rows live in `assistant_pending_actions` (revision 20260917_000017). The
client receives a random token; the row stores its SHA-256, the owner, the
conversation, the tool and its input, and an expiry. Confirmation consumes
the row exactly once: the `consumed_at IS NULL` guard on the update is what
makes a double-tap or two workers racing execute the write only one time. The
row is consumed, the change made and its `result` stored in one transaction, so
a change that failed leaves the card usable and one that ran can say so again.

`400` means the token is unknown or expired; `404` means it
exists but belongs to someone else or to another conversation — the same
distinction the process-memory version drew, and what the tests pin.
"""

from __future__ import annotations

import hashlib
import json
import secrets
from datetime import timedelta
from typing import Optional

from fastapi import HTTPException
from sqlalchemy.orm import Session

from models.database import AssistantPendingAction, utc_now
from routers.assistant import PENDING_ACTION_TTL_SECONDS


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _stage_pending_action(
    db: Session, user_id: int, conversation_id: Optional[int], tool: str, tool_input: dict
) -> str:
    """Add the row and return its token. Does not commit."""
    token = secrets.token_urlsafe(32)
    db.add(
        AssistantPendingAction(
            token_hash=_token_hash(token),
            user_id=user_id,
            conversation_id=conversation_id,
            tool=tool,
            input=json.dumps(tool_input, default=str),
            expires_at=utc_now() + timedelta(seconds=PENDING_ACTION_TTL_SECONDS),
        )
    )
    return token


def _register_pending_action(
    db: Session, user_id: int, conversation_id: Optional[int], tool: str, tool_input: dict
) -> str:
    token = _stage_pending_action(db, user_id, conversation_id, tool, tool_input)
    db.commit()
    return token


def _consume_pending_action(db: Session, token: str, user_id: int, conversation_id: Optional[int]) -> dict:
    """Mark the action used and return it. Does not commit.

    The caller commits it together with the change and `result`, so the two can
    never disagree. When the action already ran, `result` says what it did.
    """
    now = utc_now()
    mine = db.query(AssistantPendingAction).filter(AssistantPendingAction.token_hash == _token_hash(token))
    row = mine.populate_existing().first()
    if row is None:
        raise HTTPException(status_code=400, detail="Pending action is invalid or expired")
    if row.user_id != user_id or row.conversation_id != conversation_id:
        raise HTTPException(status_code=404, detail="Pending action not found")
    if row.consumed_at is None:
        if row.expires_at <= now:
            raise HTTPException(status_code=400, detail="Pending action is invalid or expired")
        # A second confirm waits here for the first one to commit or give up.
        if not mine.filter(AssistantPendingAction.consumed_at.is_(None)).update({"consumed_at": now}, synchronize_session=False):
            row = mine.populate_existing().first()
    if row is None or (row.consumed_at is not None and row.result is None):
        raise HTTPException(status_code=400, detail="Pending action is invalid or expired")
    return {
        "id": row.id,
        "user_id": row.user_id,
        "conversation_id": row.conversation_id,
        "tool": row.tool,
        "input": json.loads(row.input or "{}"),
        "result": row.result,
    }


def prune_expired_pending_actions(db: Session, *, now=None) -> int:
    """Delete expired rows. Returns how many went.

    One that ran stays until then, to answer a repeated confirm.
    """
    now = now or utc_now()
    deleted = (
        db.query(AssistantPendingAction)
        .filter(AssistantPendingAction.expires_at <= now)
        .delete(synchronize_session=False)
    )
    db.commit()
    return deleted
