"""Every change Fin can prepare, and how it is carried out once confirmed.

A change happens in two steps:

* **propose** runs inside the model loop and leaves nothing behind. It turns names into
  the user's own rows, refuses what cannot work (the error goes back to the
  model, no card is shown) and writes the preview: what, which rows, from what
  to what. What it returns as `input` is stored with the token and is all that
  `execute` gets, so the person confirms exactly what will run.
* **execute** runs from `/assistant/execute`, up to ten minutes later. It
  trusts nothing from the first step: ownership is checked again, and
    - a change *to* something (a category, a mark, a budget, a pause) is
      refused with 409 when that thing is no longer what the card showed, and
      so is one whose rows, rule matches or bank link are different now;
    - a change *by* something (a transfer, money set aside, a purchase of a
      fund) checks its limits again, such as what is still free.
  Several rows change together or not at all. A second tap finds the token
  used (`pending`).

**Adding a write**: write its two functions, add one line to `WRITES`, its schema to `schemas`, and
a label to `ACTION_LABELS` in `frontend/src/pages/Assistant.tsx`. Tests fail
until all of them are there. Money moves only through `LedgerService` or the
service that owns it, never here.
"""

import hashlib
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal
from typing import Callable, Optional

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import func
from sqlalchemy.orm import Session

from models.auth import User
from models.database import (
    Account,
    Category,
    Collection,
    CollectionTransaction,
    GoalSpend,
    Loan,
    RecurringTransaction,
    SavingsGoal,
    Transaction,
)
from routers.assistant import _user_today
from routers.assistant.helpers import _clean_text, _num, _parse_date
from routers.assistant.tools import (
    LIQUID_ACCOUNT_TYPES,
    _account_named,
    _category_names,
    _filtered_transactions,
    _save_memory,
    _unknown_category,
)
from services import goal_spending
from services.classification import classify, load_lookups
from services.ledger import LedgerResourceNotFound, LedgerService
from services.recurring_bills import is_linked

# One card changes at most this many rows; a preview lists this many of them.
MAX_ROWS = 100
SAMPLE_ROWS = 5
# As far back as a rule looks when it files past transactions.
MAX_RULE_ROWS = 5000
CENTS = Decimal("0.01")
CHANGED = "This changed after Fin prepared it, so nothing was done. Ask again to see it as it is now."


@dataclass(frozen=True)
class Proposal:
    input: dict
    summary: str
    # The preview under the summary: rows, before and after.
    details: list[str] = field(default_factory=list)
    warning: Optional[str] = None


@dataclass(frozen=True)
class Write:
    propose: Callable[[Session, User, dict], Proposal]
    execute: Callable[[Session, User, dict], str]


# ─── Words and lookups ───────────────────────────────────────────────────────
def _usd(value) -> str:
    amount = Decimal(str(value))
    return f"{'-' if amount < 0 else ''}${abs(amount):,.2f}"


def _day(value: date) -> str:
    return f"{value:%b} {value.day}, {value.year}"


def _count(n: int, noun: str) -> str:
    return f"{n} {noun}{'' if n == 1 else 's'}"


def _bad(message: str, status: int = 400) -> HTTPException:
    return HTTPException(status_code=status, detail=message)


def _amount(value, name: str = "amount") -> Decimal:
    amount = _num(value).quantize(CENTS)
    if amount <= 0:
        raise _bad(f"{name} must be greater than zero")
    return amount


def _category_named(db: Session, user: User, name, *, expense_only: bool = False) -> Category:
    cleaned = _clean_text(name, "category", 100)
    query = (
        db.query(Category)
        .filter(func.lower(Category.name) == cleaned.lower())
        .filter((Category.user_id == user.id) | (Category.user_id.is_(None)))
    )
    if expense_only:
        query = query.filter(Category.type == "expense")
    # The user's own category before a built-in one of the same name.
    category = query.order_by(Category.user_id.is_(None), Category.id).first()
    if category is None:
        if expense_only:
            raise _bad(f"No expense category called \"{cleaned}\"", 404)
        raise _bad(_unknown_category(cleaned, _category_names(db, user).values()), 404)
    return category


def _owned_account(db: Session, user: User, account_id, *, lock: bool = False) -> Account:
    query = db.query(Account).filter(Account.id == account_id, Account.user_id == user.id)
    account = (query.with_for_update() if lock else query).first()
    if account is None:
        raise _bad("Account not found", 404)
    return account


def _one_named(rows: list, name, what: str, label: Callable):
    """The one row a name means: exact first, then a part of it."""
    wanted = _clean_text(name, what, 200).lower()
    found = [r for r in rows if (label(r) or "").strip().lower() == wanted]
    found = found or [r for r in rows if wanted in (label(r) or "").lower()]
    if len(found) == 1:
        return found[0]
    known = ", ".join((label(r) or "Unnamed")[:60] for r in (found or rows)[:20]) or "none"
    problem = f"More than one {what} matches" if found else f"No {what} is called"
    raise _bad(f"{problem} \"{str(name).strip()[:100]}\". There is: {known}", 404)


# ─── Choosing transactions ───────────────────────────────────────────────────
FILTERS = ("search", "in_category", "account", "date_from", "date_to")


def _chosen_transactions(db: Session, user: User, inp: dict) -> list[Transaction]:
    """The rows a proposal is about: listed by id, or everything matching the filters."""
    ids = inp.get("transaction_ids")
    if ids:
        try:
            wanted = {int(i) for i in ids}
        except (TypeError, ValueError):
            raise _bad("transaction_ids must be numbers")
        if len(wanted) > MAX_ROWS:
            raise _bad(f"At most {MAX_ROWS} transactions can change at once")
        rows = db.query(Transaction).filter(Transaction.user_id == user.id, Transaction.id.in_(wanted)).all()
        if len(rows) != len(wanted):
            raise _bad("Some of those transactions were not found", 404)
    elif any(inp.get(key) for key in FILTERS):
        query = _filtered_transactions(
            db, user, search=inp.get("search"), category=inp.get("in_category"), account=inp.get("account"),
            date_from=inp.get("date_from"), date_to=inp.get("date_to"),
        )
        rows = query.limit(MAX_ROWS + 1).all()
        if len(rows) > MAX_ROWS:
            raise _bad(f"{query.count()} transactions match; at most {MAX_ROWS} can change at once. Narrow the dates.")
        if not rows:
            raise _bad("No transactions match", 404)
    else:
        raise _bad("Give transaction_ids, or a search, category, account or date range")
    return sorted(rows, key=lambda t: (t.transaction_date, t.id), reverse=True)


def _row_label(tx: Transaction) -> str:
    text = " ".join((tx.description or "No description").split())
    return f"{_day(tx.transaction_date)} · {text[:60]} · {_usd(tx.amount)}"


def _sample(rows: list[Transaction], label: Callable[[Transaction], str] = _row_label) -> list[str]:
    lines = [label(tx) for tx in rows[:SAMPLE_ROWS]]
    if len(rows) > SAMPLE_ROWS:
        lines.append(f"and {len(rows) - SAMPLE_ROWS} more")
    return lines


def _as_shown(tx: Transaction) -> str:
    """A short mark of everything a card shows or relies on about a row."""
    seen = (
        tx.transaction_date.isoformat(), str(Decimal(str(tx.amount)).quantize(CENTS)), tx.description or "",
        tx.account_id, tx.category_id, tx.one_off,
        sorted((s.category_id or 0, str(Decimal(str(s.amount)).quantize(CENTS))) for s in tx.splits),
    )
    return hashlib.sha256(repr(seen).encode("utf-8")).hexdigest()[:12]


def _stored(rows: list[Transaction]) -> list:
    return [[tx.id, _as_shown(tx)] for tx in rows]


def _still_as_shown(db: Session, user: User, rows: list) -> None:
    """409 unless every stored row is there and is what the card showed."""
    stored = {row[0]: row[1] for row in rows}
    found = {
        tx.id: tx for tx in db.query(Transaction)
        .filter(Transaction.user_id == user.id, Transaction.id.in_(stored))
        .order_by(Transaction.id).with_for_update()
    }
    if set(found) != set(stored) or any(_as_shown(tx) != stored[tx.id] for tx in found.values()):
        raise _bad(CHANGED, 409)


def _still_linked(db: Session, user: User, linked: dict) -> None:
    """409 when an account joined or left a bank since the card, which changes what it warned about."""
    for account_id, was in linked.items():
        if is_linked(_owned_account(db, user, int(account_id), lock=True)) is not was:
            raise _bad(CHANGED, 409)


def _update_rows(db: Session, user: User, changes: dict[int, dict]) -> None:
    ledger = LedgerService(db)
    try:
        for transaction_id, values in changes.items():
            ledger.stage_update(user.id, transaction_id, values)
        db.commit()
    except LedgerResourceNotFound as error:
        db.rollback()
        raise _bad(error.detail, 404) from error
    except Exception:
        db.rollback()
        raise


# ─── Recategorize ────────────────────────────────────────────────────────────
def _propose_recategorize(db: Session, user: User, inp: dict) -> Proposal:
    category = _category_named(db, user, inp.get("category"))
    chosen = _chosen_transactions(db, user, inp)
    # Filing a split purchase under one category would throw its lines away.
    split = [t for t in chosen if t.splits]
    rows = [t for t in chosen if not t.splits and t.category_id != category.id]
    if not rows:
        raise _bad(
            "Those purchases are split between categories; change the split on the Transactions page." if split
            else f"All of those are already under {category.name}."
        )
    names = _category_names(db, user)

    def was(tx: Transaction) -> str:
        return names.get(tx.category_id) or "Uncategorized"

    before: dict[str, int] = {}
    for tx in rows:
        before[was(tx)] = before.get(was(tx), 0) + 1
    came_from = ", ".join(f"{name} ({n})" for name, n in sorted(before.items(), key=lambda kv: (-kv[1], kv[0])))
    details = [f"From {came_from} to {category.name}"] if len(rows) > 1 else []
    details += _sample(rows, lambda t: f"{_row_label(t)} · {was(t)} → {category.name}")
    if split:
        details.append(f"{_count(len(split), 'split purchase')} left as {'it is' if len(split) == 1 else 'they are'}")
    return Proposal(
        input={
            "category_id": category.id, "category": category.name, "came_from": came_from,
            "rows": _stored(rows),
        },
        summary=f"File {_count(len(rows), 'transaction')} under \"{category.name}\"",
        details=details,
    )


def _execute_recategorize(db: Session, user: User, inp: dict) -> str:
    _still_as_shown(db, user, inp["rows"])
    _update_rows(db, user, {row[0]: {"category_id": inp["category_id"]} for row in inp["rows"]})
    return f"{_count(len(inp['rows']), 'transaction')} filed under {inp['category']}. Before: {inp['came_from']}."


# ─── One-offs ────────────────────────────────────────────────────────────────
def _propose_mark_one_off(db: Session, user: User, inp: dict) -> Proposal:
    from services.one_offs import one_offs

    if not inp.get("transaction_ids"):
        raise _bad("transaction_ids is required")
    mark = bool(inp.get("one_off", True))
    lookups = load_lookups(db, user.id)
    chosen = _chosen_transactions(db, user, inp)
    if any(classify(t, lookups) != "expense" for t in chosen):
        raise _bad("Only spending can be a one-off; refunds, income and transfers cannot.")
    rows = [t for t in chosen if t.one_off is not mark]
    if not rows:
        raise _bad(f"Already marked as {'a one-off' if mark else 'usual spending'}.")
    everything = db.query(Transaction).filter(Transaction.user_id == user.id).all()
    left_out = one_offs(everything, lookups)
    # What a goal paid for in full is left out whatever its mark says.
    parts = goal_spending.usual_month_parts(db, user.id)
    by_goal = {t.id for t in rows if parts.get(t.id, 0) >= abs(t.amount)}
    after = "left out of a usual month" if mark else "part of a usual month"

    def label(tx: Transaction) -> str:
        if tx.id in by_goal:
            return f"{_row_label(tx)} · stays left out of a usual month, because a goal paid for it"
        before = "left out of a usual month" if tx.id in left_out else "part of a usual month"
        return f"{_row_label(tx)} · {'stays ' if before == after else f'{before} → '}{after}"

    return Proposal(
        input={"one_off": mark, "rows": _stored(rows)},
        summary=f"Mark {_count(len(rows), 'purchase')} as {'a one-off' if len(rows) == 1 else 'one-offs'}" if mark
        else f"Count {_count(len(rows), 'purchase')} as usual spending",
        details=_sample(rows, label),
    )


def _execute_mark_one_off(db: Session, user: User, inp: dict) -> str:
    _still_as_shown(db, user, inp["rows"])
    _update_rows(db, user, {row[0]: {"one_off": inp["one_off"]} for row in inp["rows"]})
    n = _count(len(inp["rows"]), "purchase")
    return f"{n} left out of a usual month." if inp["one_off"] else f"{n} counted as usual spending."


# ─── Transfers ───────────────────────────────────────────────────────────────
def _propose_transfer(db: Session, user: User, inp: dict) -> Proposal:
    from services import investment_accounts

    source = _account_named(db, user, inp.get("from_account"))
    target = _account_named(db, user, inp.get("to_account"))
    if source.id == target.id:
        raise _bad("A transfer needs two different accounts")
    amount = _amount(inp.get("amount"))
    on = _parse_date(inp.get("transfer_date")) or _user_today(user)
    resolved = {
        "from_account_id": source.id, "to_account_id": target.id, "amount": str(amount), "transfer_date": on.isoformat(),
        "note": _clean_text(inp.get("note"), "note", 500, required=False),
        "linked": {str(a.id): is_linked(a) for a in (source, target)},
    }
    details = [
        f"{account.name}: {_usd(account.balance)} → {_usd(Decimal(str(account.balance)) + change)}"
        for account, change in ((source, -amount), (target, amount))
    ]
    if investment_accounts.is_capital(target):
        year = inp.get("contribution_year")
        try:
            year = investment_accounts.check_year(on, int(year) if year is not None else None)
        except (investment_accounts.InvestmentError, TypeError, ValueError) as exc:
            raise _bad(str(exc))
        resolved["contribution_year"] = year
        if target.investment_kind in investment_accounts.IRA_KINDS:
            details.append(f"Counts toward the {year} contribution limit")
    warnings = []
    linked = [a.name for a in (source, target) if is_linked(a)]
    if linked:
        warnings.append(
            f"{' and '.join(linked)} {'is' if len(linked) == 1 else 'are'} connected to a bank, which will import its own side. "
            "Only confirm if you do not want to wait for it."
        )
    if source.type in LIQUID_ACCOUNT_TYPES and amount > Decimal(str(source.balance)):
        warnings.append(f"That is more than {source.name} holds.")
    return Proposal(
        input=resolved,
        summary=f"Record a transfer of {_usd(amount)} from {source.name} to {target.name} on {_day(on)}",
        details=details,
        warning=" ".join(warnings) or None,
    )


def _execute_transfer(db: Session, user: User, inp: dict) -> str:
    from models.schemas import TransferCreate
    from routers.transfers import create_transfer

    values = dict(inp)
    _still_linked(db, user, values.pop("linked", {}))
    made = create_transfer(TransferCreate(**values), db, user)
    return f"Transfer of {_usd(made.amount)} recorded."


# ─── Money for a goal ────────────────────────────────────────────────────────
@contextmanager
def _goal_rules(db: Session):
    """What `goal_spending` refuses, as an answer. Nothing it did stays."""
    try:
        yield
    except goal_spending.GoalSpendError as error:
        db.rollback()
        raise _bad(str(error), error.status) from error


def _active_goal(db: Session, user: User, name) -> SavingsGoal:
    goals = db.query(SavingsGoal).filter(SavingsGoal.user_id == user.id).order_by(SavingsGoal.id).all()
    active = [g for g in goals if g.archived_at is None]
    try:
        return _one_named(active, name, "goal", lambda g: g.name)
    except HTTPException:
        wanted = str(name or "").strip().lower()
        for goal in goals:
            if goal.archived_at is not None and goal.name.strip().lower() == wanted:
                raise _bad(f"{goal.name} is archived. It can be restored on the Savings page.", 409)
        raise


def _allocated(goal: SavingsGoal) -> dict[int, Decimal]:
    return {a.account_id: Decimal(str(a.amount)) for a in goal.allocations}


def _check_free(db: Session, user: User, account: Account, amount: Decimal) -> Decimal:
    free = goal_spending.free_capacity(db, user.id, account.id)
    if amount > free:
        held = goal_spending.held_by_account(db, user.id).get(account.id)
        kept = f" ({_usd(held)} is kept for card payments)" if held else ""
        raise _bad(
            f"Only {_usd(max(Decimal('0'), free))} in {account.name} is not set aside yet{kept}, so {_usd(amount)} does not fit."
        )
    return free


def _propose_set_aside(db: Session, user: User, inp: dict) -> Proposal:
    goal = _active_goal(db, user, inp.get("goal"))
    account = _account_named(db, user, inp.get("account"))
    if account.type not in LIQUID_ACCOUNT_TYPES:
        raise _bad("Goal money is kept in a checking, savings or cash account")
    amount = _amount(inp.get("amount"))
    free = _check_free(db, user, account, amount)
    figures = goal_spending.figures(db, user.id, [goal])[goal.id]
    used = f", {_usd(figures.used)} already used" if figures.used else ""
    return Proposal(
        input={"goal_id": goal.id, "goal": goal.name, "account_id": account.id, "amount": str(amount)},
        summary=f"Set aside {_usd(amount)} for {goal.name} in {account.name}",
        details=[
            f"{goal.name}: {_usd(figures.set_aside)} → {_usd(figures.set_aside + amount)} of {_usd(goal.target_amount)}{used}",
            f"Free in {account.name}: {_usd(free)} → {_usd(free - amount)}",
            "No money moves; it stays in the account.",
        ],
    )


def _execute_set_aside(db: Session, user: User, inp: dict) -> str:
    goal_spending.lock(db, user.id)
    account = _owned_account(db, user, inp["account_id"])
    goal = db.query(SavingsGoal).filter(SavingsGoal.id == inp["goal_id"], SavingsGoal.user_id == user.id).first()
    if goal is None:
        raise _bad("Goal not found", 404)
    amount = _amount(inp["amount"])
    _check_free(db, user, account, amount)
    # The goal's other accounts keep what they hold for it.
    wanted = _allocated(goal)
    wanted[account.id] = wanted.get(account.id, Decimal("0")) + amount
    with _goal_rules(db):
        goal_spending.set_allocations(db, user.id, goal.id, list(wanted.items()))
    db.commit()
    return f"{_usd(amount)} set aside for {goal.name}."


def _goal_state(db: Session, user: User, goal: SavingsGoal, tx_id: int) -> dict:
    """What a pay card shows and rests on, besides the purchase itself."""
    figures = goal_spending.figures(db, user.id, [goal])[goal.id]
    others = db.query(GoalSpend.goal_id, GoalSpend.amount).filter(
        GoalSpend.user_id == user.id, GoalSpend.transaction_id == tx_id,
    ).order_by(GoalSpend.goal_id)
    return {
        "name": goal.name,
        "set_aside": str(figures.set_aside),
        "used": str(figures.used),
        "kept_in": [[account_id, str(amount.quantize(CENTS))] for account_id, amount in sorted(_allocated(goal).items())],
        "paid_by_goals": [[goal_id, str(Decimal(str(amount)).quantize(CENTS))] for goal_id, amount in others],
    }


def _propose_pay_from_goal(db: Session, user: User, inp: dict) -> Proposal:
    goal = _active_goal(db, user, inp.get("goal"))
    try:
        wanted = int(inp.get("transaction_id"))
    except (TypeError, ValueError):
        raise _bad("transaction_id is required: find the purchase with list_transactions first")
    tx = db.query(Transaction).filter(Transaction.id == wanted, Transaction.user_id == user.id).first()
    if tx is None:
        raise _bad("Transaction not found", 404)
    amount = None if inp.get("amount") is None else _amount(inp["amount"])
    goal_id, rows, state = goal.id, _stored([tx]), _goal_state(db, user, goal, wanted)
    row = f"{_row_label(tx)} · {tx.account.name}"

    # Really paid, looked at, and taken back: the card shows what the app's own
    # rule does with this purchase, not a second version of it.
    trial = db.begin_nested()
    try:
        spend, is_new = goal_spending.pay(db, user.id, goal_id, wanted, amount)
        if not is_new:
            raise _bad(f"This purchase is already paid from {state['name']}.", 409)
        paid = Decimal(str(spend.amount))
        sources = [(s.account_id, s.account.name, Decimal(str(s.amount))) for s in spend.sources]
        db.expire(goal, ["allocations"])
        after = goal_spending.figures(db, user.id, [goal])[goal_id]
        held = sum((h.amount for h in goal_spending.card_holds(db, user.id) if h.spend_id == spend.id), Decimal("0"))
    except goal_spending.GoalSpendError as error:
        raise _bad(str(error), error.status) from error
    finally:
        trial.rollback()
        db.expire_all()

    covered = sum((part for *_, part in sources), Decimal("0"))
    details = [
        row,
        f"{state['name']} set aside: {_usd(state['set_aside'])} → {_usd(after.set_aside)}",
        f"{state['name']} used: {_usd(state['used'])} → {_usd(after.used)}",
        *(f"From {name}: {_usd(part)}" for _, name, part in sources),
    ]
    if held:
        details.append(f"{_usd(held)} stays kept for the card payment")
    details.append("No money moves. The purchase stays in its month and category, but a usual month leaves this amount out.")
    warning = None
    if covered < paid:
        has = f"has only {_usd(covered)} set aside" if covered else "has nothing set aside"
        warning = f"{state['name']} {has}, so {_usd(paid - covered)} of this comes from your other money."
    return Proposal(
        input={
            "goal_id": goal_id, "transaction_id": wanted, "amount": str(paid.quantize(CENTS)),
            "sources": [[account_id, str(part.quantize(CENTS))] for account_id, _, part in sources],
            "rows": rows, "state": state,
        },
        summary=f"Pay {_usd(paid)} from {state['name']}",
        details=details,
        warning=warning,
    )


def _execute_pay_from_goal(db: Session, user: User, inp: dict) -> str:
    goal_spending.lock(db, user.id)
    _still_as_shown(db, user, inp["rows"])
    goal = db.query(SavingsGoal).filter(SavingsGoal.id == inp["goal_id"], SavingsGoal.user_id == user.id).first()
    if goal is None:
        raise _bad("Goal not found", 404)
    if _goal_state(db, user, goal, inp["transaction_id"]) != inp["state"]:
        raise _bad(CHANGED, 409)
    amount = _amount(inp["amount"])
    with _goal_rules(db):
        goal_spending.pay(
            db, user.id, goal.id, inp["transaction_id"], amount,
            [(account_id, Decimal(part)) for account_id, part in inp["sources"]],
        )
    db.commit()
    return f"{_usd(amount)} paid from {goal.name}."


# ─── Recurring bills ─────────────────────────────────────────────────────────
def _propose_recurring(db: Session, user: User, inp: dict) -> Proposal:
    from models.schemas import RecurringTransactionCreate
    from services.merchants import merchant_key

    account = _account_named(db, user, inp.get("account"))
    amount = _amount(inp.get("amount"))
    income = inp.get("direction") == "income"
    name = _clean_text(inp.get("description"), "description", 200)
    first = _parse_date(inp.get("next_date"))
    if first is None:
        raise _bad("next_date is required")
    category = _category_named(db, user, inp["category"]) if inp.get("category") else None
    resolved = {
        "account_id": account.id, "category_id": category.id if category else None,
        "amount": str(amount if income else -amount), "description": name, "period": inp.get("period"),
        "next_date": first.isoformat(), "is_variable": bool(inp.get("is_variable", False)),
    }
    try:
        RecurringTransactionCreate(**resolved)
    except ValidationError:
        raise _bad("period must be weekly, biweekly, monthly, quarterly or yearly")
    key = merchant_key(name)
    twin = next((
        r for r in db.query(RecurringTransaction).filter(RecurringTransaction.user_id == user.id, RecurringTransaction.is_active.is_(True))
        if (r.description or "").strip().lower() == name.lower() or (key and r.merchant_key == key)
    ), None)
    details = [f"Next on {_day(first)}, {account.name}{f', {category.name}' if category else ''}"]
    details.append(
        "Matched to the bank's own charge when it arrives" if is_linked(account)
        else "The amount is asked for each time it falls due" if resolved["is_variable"]
        else "Fintrack records it on each due date"
    )
    return Proposal(
        input={**resolved, "linked": {str(account.id): is_linked(account)}},
        summary=f"Add recurring {'income' if income else 'bill'} \"{name}\": {_usd(amount)} {inp['period']}",
        details=details,
        warning=f"\"{twin.description}\" ({_usd(abs(twin.amount))} {twin.period}) is already on the list." if twin else None,
    )


def _execute_recurring(db: Session, user: User, inp: dict) -> str:
    from models.schemas import RecurringTransactionCreate
    from routers.recurring_transactions import create_recurring

    values = dict(inp)
    _still_linked(db, user, values.pop("linked", {}))
    made = create_recurring(RecurringTransactionCreate(**values), db, user)
    return f"\"{made.description}\" added to recurring."


def _propose_pause(db: Session, user: User, inp: dict) -> Proposal:
    active = (
        db.query(RecurringTransaction)
        .filter(RecurringTransaction.user_id == user.id, RecurringTransaction.is_active.is_(True))
        .order_by(RecurringTransaction.id).all()
    )
    bill = _one_named(active, inp.get("bill"), "recurring bill", lambda r: r.description)
    return Proposal(
        input={"id": bill.id, "bill": bill.description, "amount": str(bill.amount), "period": bill.period},
        summary=f"Pause \"{bill.description}\" ({_usd(abs(bill.amount))} {bill.period})",
        details=[
            "Active → paused: no more reminders, and it leaves your plans",
            "This does not cancel it with the company. You can turn it on again on the Recurring page.",
        ],
    )


def _execute_pause(db: Session, user: User, inp: dict) -> str:
    from models.schemas import RecurringTransactionUpdate
    from routers.recurring_transactions import update_recurring

    bill = db.query(RecurringTransaction).filter(
        RecurringTransaction.id == inp["id"], RecurringTransaction.user_id == user.id,
    ).with_for_update().first()
    if bill is None:
        raise _bad("Recurring bill not found", 404)
    if not bill.is_active or Decimal(str(bill.amount)) != Decimal(inp["amount"]) or bill.period != inp["period"]:
        raise _bad(CHANGED, 409)
    update_recurring(bill.id, RecurringTransactionUpdate(is_active=False), db, user)
    return f"\"{inp['bill']}\" paused."


# ─── Buying and selling a fund ───────────────────────────────────────────────
def _propose_fund_trade(db: Session, user: User, inp: dict) -> Proposal:
    from services import investment_accounts

    accounts = investment_accounts.capital_accounts(db, user.id)
    if not accounts:
        raise _bad("There is no retirement or investment account to record this in", 404)
    if inp.get("account"):
        account = _one_named(accounts, inp["account"], "retirement account", lambda a: a.name)
    elif len(accounts) == 1:
        account = accounts[0]
    else:
        raise _bad(f"Which account? There is: {', '.join(a.name for a in accounts)}")
    side = inp.get("side", "buy")
    if side not in ("buy", "sell"):
        raise _bad("side must be buy or sell")
    symbol = _clean_text(inp.get("symbol"), "symbol", 12).upper()
    if not investment_accounts.SYMBOL.fullmatch(symbol):
        raise _bad("symbol must be the fund's ticker, like SPY or FXAIX")
    amount = _amount(inp.get("amount"))
    on = _parse_date(inp.get("traded_on")) or _user_today(user)
    now = investment_accounts.summarize(db, user, account)
    held = next((p.amount for p in now.positions if p.symbol == symbol), Decimal("0"))
    if side == "sell" and amount > held:
        raise _bad(f"Only {_usd(held)} of the user's money is in {symbol}")
    change = amount if side == "buy" else -amount
    return Proposal(
        input={"account_id": account.id, "symbol": symbol, "amount": str(amount), "side": side, "traded_on": on.isoformat()},
        summary=f"Record {'buying' if side == 'buy' else 'selling'} {_usd(amount)} of {symbol} in {account.name} on {_day(on)}",
        details=[
            f"Your money in {symbol}: {_usd(held)} → {_usd(held + change)}",
            f"Cash not invested: {_usd(now.cash)} → {_usd(now.cash - change)}",
        ],
        warning=f"That is more than the {_usd(now.cash)} of cash recorded there." if side == "buy" and amount > now.cash else None,
    )


def _execute_fund_trade(db: Session, user: User, inp: dict) -> str:
    from services import investment_accounts

    account = investment_accounts.get_capital_account(db, user.id, inp["account_id"])
    if account is None:
        raise _bad("Account not found", 404)
    try:
        investment_accounts.add_trade(
            db, user, account, inp["symbol"], Decimal(inp["amount"]), _parse_date(inp["traded_on"]), inp["side"],
        )
    except investment_accounts.InvestmentError as exc:
        raise _bad(str(exc))
    return f"{inp['symbol']} {'purchase' if inp['side'] == 'buy' else 'sale'} recorded."


# ─── Collections ─────────────────────────────────────────────────────────────
def _propose_add_to_collection(db: Session, user: User, inp: dict) -> Proposal:
    collections = db.query(Collection).filter(Collection.user_id == user.id).order_by(Collection.id).all()
    collection = _one_named(collections, inp.get("collection"), "collection", lambda c: c.name)
    chosen = _chosen_transactions(db, user, inp)
    inside = {
        tid for (tid,) in db.query(CollectionTransaction.transaction_id).filter(CollectionTransaction.collection_id == collection.id)
    }
    lookups = load_lookups(db, user.id)
    payments = [t for t in chosen if classify(t, lookups) == "card-payment"]
    rows = [t for t in chosen if t.id not in inside and t not in payments]
    if not rows:
        raise _bad(f"There is nothing to add: they are already in {collection.name}, or are card payments.")
    details = [f"{_count(len(rows), 'transaction')}, {_usd(sum((Decimal(str(t.amount)) for t in rows), Decimal('0')))} in all", *_sample(rows)]
    already = len(chosen) - len(rows) - len([t for t in payments if t.id not in inside])
    if already:
        details.append(f"{already} already in it")
    return Proposal(
        input={"collection_id": collection.id, "collection": collection.name, "rows": _stored(rows)},
        summary=f"Add {_count(len(rows), 'transaction')} to {collection.name}",
        details=details,
    )


def _execute_add_to_collection(db: Session, user: User, inp: dict) -> str:
    from services import collections as service

    _still_as_shown(db, user, inp["rows"])
    try:
        collection = service.owned_collection(db, user.id, inp["collection_id"])
        result = service.add_transactions(db, user.id, collection, [row[0] for row in inp["rows"]])
    except (service.CollectionNotFound, service.TransactionNotFound):
        db.rollback()
        raise _bad(CHANGED, 409)
    # One of them was added elsewhere, or counts as a card payment now.
    if result.added != len(inp["rows"]):
        db.rollback()
        raise _bad(CHANGED, 409)
    db.commit()
    return f"{_count(result.added, 'transaction')} added to {inp['collection']}."


# ─── Adding a transaction, an account, a goal, a loan ────────────────────────
def _transaction_values(db: Session, user: User, inp: dict) -> tuple[Account, Optional[Category], dict]:
    account = _owned_account(db, user, inp.get("account_id"))
    amount = _amount(abs(_num(inp.get("amount"))))
    direction = inp.get("direction")
    if direction not in {"income", "expense"}:
        raise _bad("direction must be income or expense")
    on = _parse_date(inp.get("transaction_date"))
    if on is None:
        raise _bad("transaction_date is required")
    # An unknown name is an error. It used to be dropped, and the row was
    # saved without the category the person had just confirmed.
    category = _category_named(db, user, inp["category"]) if inp.get("category") else None
    return account, category, {
        "account_id": account.id,
        "category_id": category.id if category else None,
        "amount": amount if direction == "income" else -amount,
        "description": _clean_text(inp.get("description"), "description", 500, required=False),
        "transaction_date": on,
    }


def _propose_transaction(db: Session, user: User, inp: dict) -> Proposal:
    account, category, values = _transaction_values(db, user, inp)
    details = [f"{account.name}{f', filed under {category.name}' if category else ''}"]
    if category is None:
        details.append("No category given: Fintrack files it if it knows the merchant")
    return Proposal(
        input={
            **{key: inp[key] for key in ("account_id", "amount", "direction", "description", "transaction_date", "category") if inp.get(key) is not None},
            "linked": {str(account.id): is_linked(account)},
        },
        summary=f"Record {inp['direction']} of {_usd(abs(values['amount']))}: \"{values['description'] or 'No note'}\" on {_day(values['transaction_date'])}",
        details=details,
        warning=(
            f"{account.name} is connected to a bank, which will import this too. You would have it twice."
            if is_linked(account) else None
        ),
    )


def _execute_transaction(db: Session, user: User, inp: dict) -> str:
    _still_linked(db, user, inp.get("linked", {}))
    _, _, values = _transaction_values(db, user, inp)
    # Same path as a hand-entered transaction: ownership, enrichment and
    # an atomic balance update all come from the ledger service.
    try:
        LedgerService(db).stage_transaction(user.id, values)
        db.commit()
    except LedgerResourceNotFound as error:
        db.rollback()
        raise _bad(error.detail, 404) from error
    except Exception:
        db.rollback()
        raise
    return "Transaction recorded."


def _account_values(inp: dict) -> dict:
    if inp.get("type") not in {"checking", "savings", "credit_card", "cash", "investment"}:
        raise _bad("Invalid account type")
    return {"name": _clean_text(inp.get("name"), "name", 100), "type": inp["type"], "balance": _num(inp.get("balance", 0))}


def _propose_account(db: Session, user: User, inp: dict) -> Proposal:
    values = _account_values(inp)
    kind = values["type"].replace("_", " ")
    return Proposal(inp, f"Create {kind} account \"{values['name']}\" with {_usd(values['balance'])}")


def _execute_account(db: Session, user: User, inp: dict) -> str:
    db.add(Account(user_id=user.id, **_account_values(inp)))
    db.commit()
    return "Account created."


def _goal_values(inp: dict) -> dict:
    return {
        "name": _clean_text(inp.get("name"), "name", 100),
        "target_amount": _amount(inp.get("target_amount"), "target_amount"),
        "deadline": _parse_date(inp.get("deadline")),
    }


def _propose_goal(db: Session, user: User, inp: dict) -> Proposal:
    values = _goal_values(inp)
    by = f" by {_day(values['deadline'])}" if values["deadline"] else ""
    return Proposal(inp, f"Create savings goal \"{values['name']}\": {_usd(values['target_amount'])}{by}")


def _execute_goal(db: Session, user: User, inp: dict) -> str:
    # A new goal joins the end of the plan, as one added on the Savings page does.
    goal_spending.lock(db, user.id)
    db.add(SavingsGoal(user_id=user.id, priority=goal_spending.next_priority(db, user.id), **_goal_values(inp)))
    db.commit()
    return "Savings goal created."


def _loan_values(user: User, inp: dict) -> dict:
    return {
        "borrower_name": _clean_text(inp.get("borrower_name"), "borrower_name", 100),
        "amount": _amount(inp.get("amount")),
        "note": _clean_text(inp.get("note"), "note", 1000, required=False),
        "loan_date": _parse_date(inp.get("loan_date")) or _user_today(user),
        "due_date": _parse_date(inp.get("due_date")),
    }


def _propose_loan(db: Session, user: User, inp: dict) -> Proposal:
    values = _loan_values(user, inp)
    details = [f"Due back {_day(values['due_date'])}"] if values["due_date"] else []
    return Proposal(
        inp, f"Record {_usd(values['amount'])} lent to {values['borrower_name']} on {_day(values['loan_date'])}", details,
        "This only records the loan. It does not change any account's balance.",
    )


def _execute_loan(db: Session, user: User, inp: dict) -> str:
    db.add(Loan(user_id=user.id, **_loan_values(user, inp)))
    db.commit()
    return "Loan recorded."


# ─── Budgets, rules, memory ──────────────────────────────────────────────────
def _budget_for(db: Session, user: User, category: Category):
    from models.database import Budget

    return db.query(Budget).filter(Budget.user_id == user.id, Budget.category_id == category.id).first()


def _budget_words(budget) -> Optional[str]:
    if budget is None or not budget.is_active:
        return None
    return f"{_usd(budget.amount)}{' with rollover' if budget.rollover else ''}"


def _propose_budget(db: Session, user: User, inp: dict) -> Proposal:
    amount = _amount(inp.get("amount"))
    category = _category_named(db, user, inp.get("category"), expense_only=True)
    budget = _budget_for(db, user, category)
    was = _budget_words(budget)
    rollover = bool(inp["rollover"]) if inp.get("rollover") is not None else bool(budget is not None and budget.rollover)
    return Proposal(
        input={"category": category.name, "amount": str(amount), "rollover": rollover, "was": was},
        summary=f"Budget {_usd(amount)} a month for \"{category.name}\"{' with rollover' if rollover else ''}",
        details=[f"{was or 'No budget'} → {_usd(amount)}{' with rollover' if rollover else ''}"],
    )


def _execute_budget(db: Session, user: User, inp: dict) -> str:
    """Create the category's budget, or change the one it has. Money stays Decimal."""
    from models.database import Budget

    amount = _amount(inp.get("amount"))
    category = _category_named(db, user, inp.get("category"), expense_only=True)
    budget = _budget_for(db, user, category)
    if "was" in inp and inp["was"] != _budget_words(budget):
        raise _bad(CHANGED, 409)
    if budget is None:
        db.add(Budget(
            user_id=user.id, category_id=category.id, amount=amount,
            rollover=bool(inp.get("rollover", False)), starts_on=_user_today(user).replace(day=1), is_active=True,
        ))
        verb = "set"
    else:
        budget.amount = amount
        budget.is_active = True
        if "rollover" in inp:
            budget.rollover = bool(inp.get("rollover"))
        verb = "updated"
    db.commit()
    return f"Budget {verb}: {_usd(amount)} a month for {category.name}."


def _rule_parts(db: Session, user: User, inp: dict) -> tuple[str, str, Category]:
    from services import categorization_rules as rules_service

    pattern = _clean_text(inp.get("pattern"), "pattern", rules_service.MAX_PATTERN_LENGTH)
    rule_field = inp.get("field") or "description"
    try:
        rules_service.validate(rule_field, "contains", pattern)
    except rules_service.InvalidRule as exc:
        raise _bad(str(exc))
    return pattern, rule_field, _category_named(db, user, inp.get("category"))


def _new_rule(user: User, pattern: str, rule_field: str, category: Category):
    from models.database import CategorizationRule

    return CategorizationRule(
        user_id=user.id, category_id=category.id, field=rule_field, match_type="contains",
        pattern=pattern, priority=100, is_active=True, applied_count=0,
    )


def _rule_matches(db: Session, user: User, rule) -> tuple[object, str]:
    """What the rule hits now, and a mark of exactly which rows and what happens to each."""
    from services import categorization_rules as rules_service

    seen = rules_service.preview(db, user.id, rules_service.compile_row(rule), sample_size=MAX_RULE_ROWS)
    rows = sorted((r.id, str(r.amount), str(r.transaction_date), r.description or "", r.category_id or 0, r.would_change) for r in seen.sample)
    return seen, hashlib.sha256(repr(rows).encode("utf-8")).hexdigest()


def _propose_rule(db: Session, user: User, inp: dict) -> Proposal:
    from routers.assistant.schemas import _action_summary

    pattern, rule_field, category = _rule_parts(db, user, inp)
    past = bool(inp.get("apply_to_past"))
    resolved = {"pattern": pattern, "field": rule_field, "category": category.name, "apply_to_past": past}
    details = []
    if past:
        seen, resolved["matches"] = _rule_matches(db, user, _new_rule(user, pattern, rule_field, category))
        details.append(f"{_count(seen.would_change, 'past transaction')} would move to {category.name}")
        details += [
            f"{_day(r.transaction_date)} · {(r.description or 'No description')[:60]} · {_usd(r.amount)}"
            for r in seen.sample if r.would_change
        ][:SAMPLE_ROWS]
        if seen.protected:
            details.append(f"{seen.protected} you filed by hand stay as they are")
    return Proposal(resolved, _action_summary("add_rule", resolved), details)


def _execute_rule(db: Session, user: User, inp: dict) -> str:
    from services import categorization_rules as rules_service

    pattern, rule_field, category = _rule_parts(db, user, inp)
    rule = _new_rule(user, pattern, rule_field, category)
    if "matches" in inp and _rule_matches(db, user, rule)[1] != inp["matches"]:
        raise _bad(CHANGED, 409)
    db.add(rule)
    db.flush()
    changed = rules_service.apply_to_past(db, user.id, rule) if inp.get("apply_to_past") else 0
    db.commit()
    tail = f" {_count(changed, 'past transaction')} filed." if inp.get("apply_to_past") else ""
    return f"Rule added: \"{pattern}\" → {category.name}.{tail}"


def _propose_memory(db: Session, user: User, inp: dict) -> Proposal:
    from routers.assistant.schemas import _action_summary
    from routers.assistant.tools import MAX_MEMORY_CHARS

    content = _clean_text(inp.get("content"), "content", MAX_MEMORY_CHARS)
    return Proposal({"content": content}, _action_summary("save_memory", {"content": content}))


# ─── The registry ────────────────────────────────────────────────────────────
WRITES: dict[str, Write] = {
    "add_transaction": Write(_propose_transaction, _execute_transaction),
    "recategorize_transactions": Write(_propose_recategorize, _execute_recategorize),
    "mark_one_off": Write(_propose_mark_one_off, _execute_mark_one_off),
    "record_transfer": Write(_propose_transfer, _execute_transfer),
    "set_aside_for_goal": Write(_propose_set_aside, _execute_set_aside),
    "pay_from_goal": Write(_propose_pay_from_goal, _execute_pay_from_goal),
    "add_recurring_bill": Write(_propose_recurring, _execute_recurring),
    "pause_recurring_bill": Write(_propose_pause, _execute_pause),
    "record_fund_trade": Write(_propose_fund_trade, _execute_fund_trade),
    "add_to_collection": Write(_propose_add_to_collection, _execute_add_to_collection),
    "add_account": Write(_propose_account, _execute_account),
    "add_savings_goal": Write(_propose_goal, _execute_goal),
    "add_loan": Write(_propose_loan, _execute_loan),
    "set_budget": Write(_propose_budget, _execute_budget),
    "add_rule": Write(_propose_rule, _execute_rule),
    "save_memory": Write(_propose_memory, lambda db, user, inp: _save_memory(db, user, inp.get("content"))),
}

# None of these run inside the model loop; they surface as confirmation cards
# and execute only through `/execute` with a server-issued action token.
WRITE_TOOLS = frozenset(WRITES)


def propose(db: Session, user: User, tool: str, inp: dict) -> Proposal:
    """The card for a change, or an HTTPException saying why there is none."""
    made = WRITES[tool].propose(db, user, inp)
    # The summary travels with the action, so the note left in the
    # conversation after it ran says what the card said.
    return Proposal({**made.input, "summary": made.summary}, made.summary, made.details, made.warning)


def execute(db: Session, user: User, tool: str, inp: dict) -> str:
    stored = {key: value for key, value in inp.items() if key != "summary"}
    return WRITES[tool].execute(db, user, stored)
