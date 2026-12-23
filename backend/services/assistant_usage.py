"""Per-user assistant usage: daily turn and cost caps, and the admin view.

Every chat turn costs real money. With more than one user the service needs
a ceiling per person per day, enforced *before* the model is called, and a
record an admin can read. Both come from one small table with one row per
(user, day).

Caps are environment settings so they can be tuned without a deploy:
`ASSISTANT_DAILY_TURN_CAP` (default 150) and `ASSISTANT_DAILY_COST_CAP_USD`
(default 3.00) are per person; `ASSISTANT_GLOBAL_DAILY_COST_CAP_USD` (default
10.00) is what everyone together may spend. A cap of 0 disables that limit. An
answer that failed counts too: the provider billed it. A person's "day" is
their own calendar day, so theirs resets at their midnight. The shared one is
the UTC day, kept in its own row: people in two zones would otherwise count on
two dates and pass one cap twice.
"""

from __future__ import annotations

import os
from datetime import date, timedelta
from decimal import Decimal
from typing import Optional

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

from models.auth import User
from models.database import AssistantSpendDaily, AssistantUsageDaily, utc_now
from utils.dates import user_today


def _decimal_env(name: str, default: str) -> Decimal:
    try:
        return Decimal(os.getenv(name, "") or default)
    except (ArithmeticError, ValueError):
        return Decimal(default)


def turn_cap() -> int:
    try:
        return max(0, int(os.getenv("ASSISTANT_DAILY_TURN_CAP", "") or 150))
    except ValueError:
        return 150


def cost_cap() -> Decimal:
    return max(Decimal("0"), _decimal_env("ASSISTANT_DAILY_COST_CAP_USD", "3.00"))


def global_cost_cap() -> Decimal:
    return max(Decimal("0"), _decimal_env("ASSISTANT_GLOBAL_DAILY_COST_CAP_USD", "10.00"))


def _row(db: Session, user_id: int, day: date) -> Optional[AssistantUsageDaily]:
    return (
        db.query(AssistantUsageDaily)
        .filter(AssistantUsageDaily.user_id == user_id, AssistantUsageDaily.day == day)
        .first()
    )


def usage_today(db: Session, user: User) -> dict:
    row = _row(db, user.id, user_today(user))
    return {
        "turns": row.turns if row else 0,
        "cost_usd": Decimal(str(row.cost_usd)) if row else Decimal("0"),
        "turn_cap": turn_cap(),
        "cost_cap_usd": cost_cap(),
    }


def enforce_caps(db: Session, user: User) -> None:
    """Raise 429 when today's usage is already at a cap, this person's or everyone's."""
    current = usage_today(db, user)
    if current["turn_cap"] and current["turns"] >= current["turn_cap"]:
        raise HTTPException(
            status_code=429,
            detail=f"Daily assistant limit reached ({current['turn_cap']} messages). It resets at midnight.",
        )
    if current["cost_cap_usd"] and current["cost_usd"] >= current["cost_cap_usd"]:
        raise HTTPException(
            status_code=429,
            detail="Daily assistant budget reached. It resets at midnight.",
        )
    everyone = global_cost_cap()
    if everyone:
        spent = db.query(AssistantSpendDaily.cost_usd).filter(AssistantSpendDaily.day == _utc_day()).scalar()
        if Decimal(str(spent or 0)) >= everyone:
            raise HTTPException(
                status_code=429,
                detail="The assistant has reached today's spending limit for this service. It resets at midnight UTC.",
            )


def _utc_day() -> date:
    return utc_now().date()


def _add(db: Session, model, key: dict, amounts: dict, **also) -> None:
    """Insert the row or add to it, in one statement: the first two answers of a
    day can finish together, and both have been paid for."""
    from sqlalchemy.dialects import postgresql, sqlite

    dialect = postgresql if db.get_bind().dialect.name == "postgresql" else sqlite
    row = dialect.insert(model).values(**key, **amounts, **also)
    db.execute(row.on_conflict_do_update(
        index_elements=list(key),
        set_={**{name: getattr(model, name) + row.excluded[name] for name in amounts}, **{name: row.excluded[name] for name in also}},
    ))


def stage_turn(db: Session, user: User, cost_usd) -> None:
    """Add one turn and its cost to this person's day and to the service's. Does not commit."""
    cost = Decimal(str(cost_usd or 0))
    _add(db, AssistantUsageDaily, {"user_id": user.id, "day": user_today(user)}, {"turns": 1, "cost_usd": cost}, updated_at=utc_now())
    _add(db, AssistantSpendDaily, {"day": _utc_day()}, {"cost_usd": cost})


def record_turn(db: Session, user: User, cost_usd) -> None:
    """`stage_turn`, committed."""
    stage_turn(db, user, cost_usd)
    db.commit()


def admin_summary(db: Session, *, days: int = 30, today: Optional[date] = None) -> list[dict]:
    """Per-user turns and cost over the window, most expensive first."""
    today = today or date.today()
    since = today - timedelta(days=max(0, days - 1))
    rows = (
        db.query(
            AssistantUsageDaily.user_id,
            User.username,
            User.email,
            func.coalesce(func.sum(AssistantUsageDaily.turns), 0),
            func.coalesce(func.sum(AssistantUsageDaily.cost_usd), 0),
            func.max(AssistantUsageDaily.day),
        )
        .join(User, User.id == AssistantUsageDaily.user_id)
        .filter(AssistantUsageDaily.day >= since)
        .group_by(AssistantUsageDaily.user_id, User.username, User.email)
        .all()
    )
    out = [
        {
            "user_id": user_id,
            "username": username,
            "email": email,
            "turns": int(turns),
            "cost_usd": Decimal(str(cost)).quantize(Decimal("0.000001")),
            "last_active": last_day,
        }
        for user_id, username, email, turns, cost, last_day in rows
    ]
    out.sort(key=lambda r: (-r["cost_usd"], -r["turns"]))
    return out
