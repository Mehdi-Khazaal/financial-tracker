"""The questions offered on an empty chat, picked from today's figures.

Plain code, no model call. The Dashboard already shows the numbers; what is
worth offering here is the question they raise. Most urgent first.
"""

from datetime import date, timedelta
from typing import Iterator, Optional

from sqlalchemy.orm import Session

from models.auth import User
from models.database import RecurringTransaction, SavingsGoal, Transaction
from routers.assistant import _user_today
from routers.assistant.readers import _bank_connections, _t_get_paycheck_plan
from routers.assistant.tools import _t_get_overview, _t_list_budgets, _t_spending_by_category
from services import goal_spending

SHOWN = 4
PAYDAY_DAYS = 3
BILL_DAYS = 7
# A category is worth asking about when it is this far past the same days last month.
JUMP_TIMES = 1.5
JUMP_DOLLARS = 50
UNFILED_ROWS = 3


def _spent(db: Session, user: User, start: date, end: date) -> dict[str, float]:
    rows = _t_spending_by_category(db, user, date_from=start.isoformat(), date_to=end.isoformat())
    return {r["category"]: r["total_spent"] for r in rows if r["category"] != "Uncategorized"}


def _biggest_jump(db: Session, user: User, today: date) -> Optional[str]:
    start = today.replace(day=1)
    last_end = start - timedelta(days=1)
    before = _spent(db, user, last_end.replace(day=1), min(last_end, last_end.replace(day=min(today.day, last_end.day))))
    if not before:
        return None  # Nothing to compare the month with.
    jumps = {
        name: spent - before.get(name, 0) for name, spent in _spent(db, user, start, today).items()
        if spent - before.get(name, 0) >= JUMP_DOLLARS and spent >= before.get(name, 0) * JUMP_TIMES
    }
    return max(jumps, key=jumps.__getitem__) if jumps else None


def _raised_by_today(db: Session, user: User, today: date) -> Iterator[tuple[str, str]]:
    stale = next((b for b in _bank_connections(db, user) if b["stale"]), None)
    if stale:
        yield "Bank", f"Which numbers are out of date while {stale['bank'][:60]} is not updating?"

    over = [b for b in _t_list_budgets(db, user)["budgets"] if b["over_budget"]]
    if over:
        worst = min(over, key=lambda b: b["remaining"])
        yield "Budget", f"Why is {worst['category'][:60]} over budget this month?"

    paid = (_t_get_paycheck_plan(db, user).get("latest_payday") or {}).get("date")
    if paid and today - timedelta(days=PAYDAY_DAYS) <= date.fromisoformat(paid) <= today:
        yield "Paycheck", "How much of my last paycheck is free after bills and goals?"

    jump = _biggest_jump(db, user, today)
    if jump and not any(jump == b["category"] for b in over):
        yield "Spending", f"Why am I spending more on {jump[:60]} this month?"

    due = db.query(RecurringTransaction.id).filter(
        RecurringTransaction.user_id == user.id, RecurringTransaction.is_active.is_(True), RecurringTransaction.amount < 0,
        RecurringTransaction.next_date >= today, RecurringTransaction.next_date <= today + timedelta(days=BILL_DAYS),
    ).first()
    if due:
        yield "Bills", "Which bills are due in the next 7 days, and is the money there?"

    unfiled = db.query(Transaction.id).filter(
        Transaction.user_id == user.id, Transaction.category_id.is_(None), ~Transaction.splits.any(),
        Transaction.transaction_date >= today - timedelta(days=30),
    ).count()
    if unfiled >= UNFILED_ROWS:
        yield "Categories", f"Help me file my {unfiled} transactions without a category"

    goals = db.query(SavingsGoal).filter(
        SavingsGoal.user_id == user.id, SavingsGoal.deadline >= today, SavingsGoal.archived_at.is_(None),
        # An emergency fund is never due, whatever date is left on it.
        SavingsGoal.is_emergency_fund.is_(False),
    ).order_by(SavingsGoal.deadline, SavingsGoal.id).all()
    figures = goal_spending.figures(db, user.id, goals)
    for goal in goals:
        if figures[goal.id].remaining > 0:
            yield "Goal", f"Am I on track for {goal.name[:60]}?"
            break


ALWAYS = (
    ("This month", "How does this month compare with a usual one?"),
    ("Cash", "How much can I spend without touching money set aside?"),
    ("Year", "What did I earn, spend and keep this year?"),
    ("Subscriptions", "Which subscriptions could I cut?"),
)
FIRST_TIME = (
    ("Start", "What can you do for me?"),
    ("Set up", "What should I add to Fintrack first?"),
    ("Budget", "How do I choose a monthly budget?"),
)


def suggested_questions(db: Session, user: User) -> list[dict]:
    if not _t_get_overview(db, user)["account_count"]:
        chosen = list(FIRST_TIME)
    else:
        chosen = [*_raised_by_today(db, user, _user_today(user)), *ALWAYS][:SHOWN]
    return [{"label": label, "prompt": prompt} for label, prompt in chosen]
