"""The chat loop and the confirmed-write executor."""

import os
import time

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import func
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from models.auth import User
from models.database import (
    AssistantConversation,
    AssistantMessage,
    AssistantPendingAction,
    get_db,
    utc_now,
)
from routers.assistant import (
    MAX_CONVERSATIONS,
    MAX_HISTORY_MESSAGES,
    MAX_REPLY_CHARS,
    TIERS,
    TURN_DEADLINE_SECONDS,
    _clean_timezone,
)
from routers.assistant.model_specs import model_for
from routers.assistant.pending import _consume_pending_action, _stage_pending_action
from routers.assistant.prompt import _assemble_messages, _build_system_blocks, _live_context_text
from routers.assistant.routing import QUICK_TOOL_NAMES, _route_request, _server_tools
from routers.assistant.schemas import ChatRequest, ExecuteRequest, _action_summary, _tool_schemas
from routers.assistant.turn import Turn
from routers.assistant.conversations import _get_conversation, _prune_conversation_messages
from routers.assistant.usage import _price_usage
from routers.assistant.writes import WRITE_TOOLS, execute as execute_write
from services import assistant_usage
from utils.auth import get_current_user
from utils.limiter import limiter
from utils.logging import get_logger, kv

router = APIRouter()
logger = get_logger(__name__)


@router.post("/chat")
@limiter.limit("20/minute")
def chat(
    req: ChatRequest,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    del request
    deadline = time.monotonic() + TURN_DEADLINE_SECONDS
    message = (req.message or "").strip()
    if not message:
        raise HTTPException(status_code=400, detail="Message is empty")

    # Per-user daily caps, checked before anything is spent.
    assistant_usage.enforce_caps(db, current_user)

    api_key = os.getenv("ANTHROPIC_API_KEY")
    if not api_key:
        raise HTTPException(
            status_code=503,
            detail="The AI assistant is not configured yet. Add an ANTHROPIC_API_KEY environment variable to enable it.",
        )

    try:
        import anthropic
    except ImportError:
        raise HTTPException(status_code=503, detail="The anthropic package is not installed on the server.")

    user_id = current_user.id

    # Remember the browser's zone so the assistant, and the suggestions,
    # resolve "today" the way the user experiences it rather than in UTC.
    reported_zone = _clean_timezone(req.timezone)
    if reported_zone and reported_zone != current_user.timezone:
        current_user.timezone = reported_zone
        db.commit()

    # Resolve the conversation. New conversations are persisted only after a
    # successful model response so retries cannot leave empty history rows.
    if req.conversation_id:
        conv = _get_conversation(db, current_user, req.conversation_id)
    else:
        conversation_count = (
            db.query(func.count(AssistantConversation.id))
            .filter(AssistantConversation.user_id == current_user.id)
            .scalar()
        )
        if conversation_count >= MAX_CONVERSATIONS:
            raise HTTPException(status_code=409, detail="Conversation limit reached; delete an older chat first")
        conv = None

    # Build the message history for the API from stored turns
    history = []
    if conv is not None:
        history = (
            db.query(AssistantMessage)
            .filter(AssistantMessage.conversation_id == conv.id, AssistantMessage.user_id == user_id)
            .order_by(AssistantMessage.id.desc())
            .limit(MAX_HISTORY_MESSAGES)
            .all()
        )
    history = list(reversed(history))
    api_messages = _assemble_messages(history, _live_context_text(db, current_user), message)

    # Depth is chosen per question: a balance lookup does not need Sonnet with
    # deep thinking, and an investment question must not be answered without it.
    tier_name = _route_request(message)
    tier = TIERS[tier_name]
    model = model_for(tier_name, tier["model"])

    system_blocks = _build_system_blocks(db, current_user)
    if tier_name == "quick":
        # A plain ledger lookup has no reason to reach the web or change anything.
        tools = _tool_schemas(QUICK_TOOL_NAMES)
    else:
        # Server tools last so the schema list stays byte-stable for the cache.
        tools = _tool_schemas() + _server_tools(current_user, model)

    turn = Turn(db, current_user, model=model, effort=tier["effort"], deadline=deadline)
    try:
        turn.run(anthropic, api_key, system=system_blocks, tools=tools, messages=api_messages)
    except Exception as exc:
        db.rollback()
        # The provider bills what it had already read and written, so an answer
        # that failed counts against today's caps like one that arrived.
        assistant_usage.record_turn(db, current_user, turn.cost)
        if not isinstance(exc, (anthropic.APIError, httpx.HTTPError)):
            raise
        logger.warning("assistant_api_error %s", kv(error=str(exc), user_id=user_id, cost_usd=turn.cost))
        raise HTTPException(status_code=502, detail="The AI service returned an error. Please try again.")

    reply = turn.reply()[:MAX_REPLY_CHARS]
    pending_actions = turn.pending_actions

    usage_summary = _price_usage(turn.usage, model)
    # A cache_hit_rate near zero on a long conversation means the prefix is being
    # invalidated — the cheapest possible signal that the layout has regressed.
    logger.info(
        "assistant_turn %s",
        kv(
            user_id=user_id,
            tier=tier_name,
            model=model,
            cache_hit_pct=usage_summary["cache_hit_rate_pct"],
            cost_usd=usage_summary["estimated_cost_usd"],
            searches=usage_summary["web_searches"],
            out_of_time=turn.out_of_time,
        ),
    )

    # The answer, its cards and its cost, together or not at all. Saved apart, a
    # failure in between left an answer in the history that a retry paid for and
    # wrote a second time.
    try:
        assistant_usage.stage_turn(db, current_user, turn.cost)
        if conv is None:
            conv = AssistantConversation(user_id=user_id, title=message[:60])
            db.add(conv)
            db.flush()
        db.add(AssistantMessage(conversation_id=conv.id, user_id=user_id, role="user", content=message))
        db.add(AssistantMessage(conversation_id=conv.id, user_id=user_id, role="assistant", content=reply))
        conv.updated_at = utc_now()
        db.flush()
        _prune_conversation_messages(db, conv.id)
        for action in pending_actions:
            action["action_token"] = _stage_pending_action(db, user_id, conv.id, action["tool"], action["input"])
        # Read before the commit: nothing may touch the database after it.
        conversation_id, title = conv.id, conv.title
        db.commit()
    except Exception:
        db.rollback()
        # Nothing was saved, but the tokens were spent.
        assistant_usage.record_turn(db, current_user, turn.cost)
        raise

    return {
        "conversation_id": conversation_id,
        "title": title,
        "reply": reply,
        "pending_actions": pending_actions,
        "visual_blocks": turn.visual_blocks[-4:],
        "sources": turn.sources[:8],
        "tier": tier_name,
        "usage": usage_summary,
    }


@router.post("/execute")
@limiter.limit("30/minute")
def execute_action(
    req: ExecuteRequest,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Run a write action the user has confirmed.

    Using up the token, the change, its note in the conversation and the answer
    are one transaction. An error therefore means nothing changed and the card
    still works; a repeated confirm gets the recorded answer.
    """
    del request
    user_id = current_user.id
    try:
        action = _consume_pending_action(db, req.action_token, user_id, req.conversation_id)
        tool, inp = action["tool"], action["input"]
        if req.tool != tool or req.input != inp:
            raise HTTPException(status_code=400, detail="Pending action payload does not match")
        if tool not in WRITE_TOOLS:
            raise HTTPException(status_code=400, detail=f"'{tool}' is not an executable action")
        if action["result"] is not None:
            return {"success": True, "message": action["result"]}

        # The services a change goes through commit when they are done. In this
        # session that ends a savepoint; the transaction stays open around it.
        with Session(bind=db.connection(), join_transaction_mode="create_savepoint", autoflush=False) as inner:
            message = execute_write(inner, inner.get(User, user_id), tool, inp)

        db.query(AssistantPendingAction).filter(AssistantPendingAction.id == action["id"]).update(
            {"result": message}, synchronize_session=False,
        )
        # Leave a breadcrumb in the conversation so follow-up turns have context.
        if req.conversation_id:
            conv = _get_conversation(db, current_user, req.conversation_id)
            db.add(
                AssistantMessage(
                    conversation_id=conv.id,
                    user_id=user_id,
                    role="user",
                    content=f"[Confirmed] {_action_summary(tool, inp)}",
                )
            )
            conv.updated_at = utc_now()
        db.commit()
    except Exception:
        db.rollback()
        raise

    return {"success": True, "message": message}
