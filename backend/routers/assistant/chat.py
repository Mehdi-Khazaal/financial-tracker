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
    Account,
    AssistantConversation,
    AssistantMessage,
    Category,
    Loan,
    SavingsGoal,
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
    _user_today,
)
from routers.assistant.helpers import _clean_text, _num, _parse_date
from routers.assistant.model_specs import model_for
from routers.assistant.pending import _consume_pending_action, _register_pending_action
from routers.assistant.prompt import _assemble_messages, _build_system_blocks, _live_context_text
from routers.assistant.routing import QUICK_TOOL_NAMES, _route_request, _server_tools
from routers.assistant.schemas import ChatRequest, ExecuteRequest, _action_summary, _tool_schemas
from routers.assistant.tools import WRITE_TOOLS, _save_memory
from routers.assistant.turn import Turn
from routers.assistant.conversations import _get_conversation, _prune_conversation_messages
from routers.assistant.usage import _price_usage
from services import assistant_usage
from services.ledger import LedgerResourceNotFound, LedgerService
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

    # Remember the browser's zone so the assistant, and the briefing endpoint,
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
    # Count the turn against today's caps whatever the reply looked like: the
    # tokens were spent either way.
    assistant_usage.record_turn(db, current_user, turn.cost)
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

    # Persist this turn (user message + assistant reply text only).
    try:
        if conv is None:
            conv = AssistantConversation(user_id=user_id, title=message[:60])
            db.add(conv)
            db.flush()
        db.add(AssistantMessage(conversation_id=conv.id, user_id=user_id, role="user", content=message))
        db.add(AssistantMessage(conversation_id=conv.id, user_id=user_id, role="assistant", content=reply))
        conv.updated_at = utc_now()
        db.flush()
        _prune_conversation_messages(db, conv.id)
        db.commit()
    except Exception:
        db.rollback()
        raise

    for action in pending_actions:
        action["action_token"] = _register_pending_action(
            db,
            user_id,
            conv.id,
            action["tool"],
            action["input"],
        )

    return {
        "conversation_id": conv.id,
        "title": conv.title,
        "reply": reply,
        "pending_actions": pending_actions,
        "visual_blocks": turn.visual_blocks[-4:],
        "sources": turn.sources[:8],
        "tier": tier_name,
        "usage": usage_summary,
    }


def _category_named(db: Session, user: User, name, *, expense_only: bool = False) -> Category:
    cleaned = _clean_text(name, "category", 100)
    query = (
        db.query(Category)
        .filter(func.lower(Category.name) == cleaned.lower())
        .filter((Category.user_id == user.id) | (Category.user_id.is_(None)))
    )
    if expense_only:
        query = query.filter(Category.type == "expense")
    category = query.first()
    if category is None:
        kind = "expense category" if expense_only else "category"
        raise HTTPException(status_code=404, detail=f"No {kind} called \"{cleaned}\"")
    return category


def _execute_set_budget(db: Session, user: User, inp: dict) -> str:
    """Create the category's budget, or change the one it has. Money stays Decimal."""
    from models.database import Budget
    from services.budgets import CENTS

    amount = _num(inp.get("amount")).quantize(CENTS)
    if amount <= 0:
        raise HTTPException(status_code=400, detail="amount must be greater than zero")
    category = _category_named(db, user, inp.get("category"), expense_only=True)
    budget = db.query(Budget).filter(Budget.user_id == user.id, Budget.category_id == category.id).first()
    if budget is None:
        budget = Budget(
            user_id=user.id, category_id=category.id, amount=amount,
            rollover=bool(inp.get("rollover", False)), starts_on=_user_today(user).replace(day=1), is_active=True,
        )
        db.add(budget)
        verb = "set"
    else:
        budget.amount = amount
        budget.is_active = True
        if "rollover" in inp:
            budget.rollover = bool(inp.get("rollover"))
        verb = "updated"
    db.commit()
    return f"Budget {verb}: ${amount:,.2f} a month for {category.name}."


def _execute_add_rule(db: Session, user: User, inp: dict) -> str:
    from models.database import CategorizationRule
    from services import categorization_rules as rules_service

    pattern = _clean_text(inp.get("pattern"), "pattern", rules_service.MAX_PATTERN_LENGTH)
    field = inp.get("field") or "description"
    try:
        rules_service.validate(field, "contains", pattern)
    except rules_service.InvalidRule as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    category = _category_named(db, user, inp.get("category"))
    rule = CategorizationRule(
        user_id=user.id, category_id=category.id, field=field, match_type="contains",
        pattern=pattern, priority=100, is_active=True, applied_count=0,
    )
    db.add(rule)
    db.flush()
    changed = rules_service.apply_to_past(db, user.id, rule) if inp.get("apply_to_past") else 0
    db.commit()
    tail = f" {changed} past transaction{'s' if changed != 1 else ''} filed." if inp.get("apply_to_past") else ""
    return f"Rule added: \"{pattern}\" → {category.name}.{tail}"


@router.post("/execute")
@limiter.limit("30/minute")
def execute_action(
    req: ExecuteRequest,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Run a write action the user has confirmed."""
    del request
    action = _consume_pending_action(db, req.action_token, current_user.id, req.conversation_id)
    if req.tool != action["tool"] or req.input != action["input"]:
        raise HTTPException(status_code=400, detail="Pending action payload does not match")
    tool, inp = action["tool"], action["input"]
    if tool not in WRITE_TOOLS:
        raise HTTPException(status_code=400, detail=f"'{tool}' is not an executable action")

    if tool == "add_transaction":
        account = db.query(Account).filter(Account.id == inp.get("account_id"), Account.user_id == current_user.id).first()
        if not account:
            raise HTTPException(status_code=404, detail="Account not found")
        amount = abs(_num(inp.get("amount")))
        if amount == 0:
            raise HTTPException(status_code=400, detail="amount must be greater than zero")
        direction = inp.get("direction")
        if direction not in {"income", "expense"}:
            raise HTTPException(status_code=400, detail="direction must be income or expense")
        signed = amount if direction == "income" else -amount
        category_id = None
        if inp.get("category"):
            category_name = _clean_text(inp["category"], "category", 100)
            cat = (
                db.query(Category)
                .filter(func.lower(Category.name) == category_name.lower())
                .filter((Category.user_id == current_user.id) | (Category.user_id.is_(None)))
                .first()
            )
            category_id = cat.id if cat else None
        tx_date = _parse_date(inp.get("transaction_date"))
        if tx_date is None:
            raise HTTPException(status_code=400, detail="transaction_date is required")
        # Same path as a hand-entered transaction: ownership, enrichment and
        # an atomic balance update all come from the ledger service.
        try:
            LedgerService(db).stage_transaction(
                current_user.id,
                {
                    "account_id": account.id,
                    "category_id": category_id,
                    "amount": signed,
                    "description": _clean_text(inp.get("description"), "description", 500, required=False),
                    "transaction_date": tx_date,
                },
            )
            db.commit()
        except LedgerResourceNotFound as error:
            db.rollback()
            raise HTTPException(status_code=404, detail=error.detail) from error
        except Exception:
            db.rollback()
            raise
        message = "Transaction recorded."

    elif tool == "add_account":
        account_type = inp.get("type")
        if account_type not in {"checking", "savings", "credit_card", "cash", "investment"}:
            raise HTTPException(status_code=400, detail="Invalid account type")
        acc = Account(
            user_id=current_user.id,
            name=_clean_text(inp.get("name"), "name", 100),
            type=account_type,
            balance=_num(inp.get("balance", 0)),
        )
        db.add(acc)
        db.commit()
        message = "Account created."

    elif tool == "add_savings_goal":
        target_amount = _num(inp.get("target_amount"))
        if target_amount <= 0:
            raise HTTPException(status_code=400, detail="target_amount must be greater than zero")
        goal = SavingsGoal(
            user_id=current_user.id,
            name=_clean_text(inp.get("name"), "name", 100),
            target_amount=target_amount,
            deadline=_parse_date(inp.get("deadline")),
        )
        db.add(goal)
        db.commit()
        message = "Savings goal created."

    elif tool == "add_loan":
        loan_amount = _num(inp.get("amount"))
        if loan_amount <= 0:
            raise HTTPException(status_code=400, detail="amount must be greater than zero")
        loan = Loan(
            user_id=current_user.id,
            borrower_name=_clean_text(inp.get("borrower_name"), "borrower_name", 100),
            amount=loan_amount,
            note=_clean_text(inp.get("note"), "note", 1000, required=False),
            loan_date=_parse_date(inp.get("loan_date")) or _user_today(current_user),
            due_date=_parse_date(inp.get("due_date")),
        )
        db.add(loan)
        db.commit()
        message = "Loan recorded."

    elif tool == "set_budget":
        message = _execute_set_budget(db, current_user, inp)

    elif tool == "add_rule":
        message = _execute_add_rule(db, current_user, inp)

    elif tool == "save_memory":
        message = _save_memory(db, current_user, inp.get("content"))

    else:  # pragma: no cover
        raise HTTPException(status_code=400, detail="Unsupported action")

    # Leave a breadcrumb in the conversation so follow-up turns have context.
    if req.conversation_id:
        conv = _get_conversation(db, current_user, req.conversation_id)
        db.add(
            AssistantMessage(
                conversation_id=conv.id,
                user_id=current_user.id,
                role="user",
                content=f"[Confirmed] {_action_summary(tool, inp)}",
            )
        )
        conv.updated_at = utc_now()
        db.commit()

    return {"success": True, "message": message}
