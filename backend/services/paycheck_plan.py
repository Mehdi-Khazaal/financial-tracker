"""The paycheck plan: what each paycheck is for, ticked off as it happens.

The owner kept asking the assistant the same things: how many paychecks are
left this year, whether $1,500 from each one reaches Summer 2027, whether the
goal is on track. This answers them on the page, every payday.

* **Paycheck sources** are payers (merchant keys) whose deposits are pay. A
  **payday** is a date on which any of them deposited; two employers paying on
  the same Friday make one payday, the way the money actually arrives. When a
  holiday moves one of them, a different employer's paycheck within
  `JOIN_DAYS` still belongs to the same payday, so the plan is not asked twice.
* **Bills** are the declared recurring charges that fall due from this payday
  up to the next one, any already paid since this payday, and any that were due
  before it and are still unpaid. That money is spoken for before anything else.
* **Lines** put a fixed amount toward a goal every payday, kept in a chosen
  account. Ticking one off records it, and by default also sets the amount
  aside for the goal in that account, if the account has that much not set
  aside yet. Nothing moves money: ticking says the user moved it.
* **Retirement lines** put a fixed amount into a retirement account instead.
  Nobody ticks them: one is done when the deposits recorded into that account
  (added from Review, or a transfer) and sent on or after the payday reach its
  amount. Only the latest payday is worked through, so a deposit counts for
  the payday it followed and never for a later one.
* **Free** is the paycheck less bills and lines. A line comes off once,
  whether or not it is done: the money leaving the bank later does not change
  what this paycheck has left.

The next payday is the last one plus the usual gap between paydays (the
median of recent gaps, two weeks when there is not enough history yet). A
paycheck that a holiday moved does not move the ones after it.
"""

from __future__ import annotations

import statistics
from dataclasses import dataclass, field
from datetime import date, timedelta
from decimal import Decimal
from typing import Iterable, Optional

from sqlalchemy import func
from sqlalchemy.orm import Session

from models.database import (
    Account,
    PaycheckCheckoff,
    PaycheckIgnoredPayer,
    PaycheckLine,
    PaycheckPlan,
    PaycheckSource,
    RecurringTransaction,
    SavingsGoal,
    SavingsGoalAllocation,
    Transaction,
    Transfer,
)
from services.classification import classify, load_lookups
from services.merchants import display_name, merchant_key
from services.recurring_schedule import due_dates

ZERO = Decimal("0")
DEFAULT_GAP_DAYS = 14
# History read to find paydays and suggest sources.
HISTORY_DAYS = 180
# A payday is announced, and shown first, while it is this recent.
RECENT_DAYS = 6
DAYS_PER_MONTH = Decimal("30.4375")
# A regular deposit smaller than this is interest or cashback, not pay.
MIN_TYPICAL_PAYCHECK = Decimal("100")
# A typical paycheck is measured over this many recent days (or the last three
# paychecks when fewer), so a change in pay is not averaged with the old pay.
RECENT_PAY_DAYS = 90
MIN_PAYCHECKS = 3
# Two deposits are enough to ask "is this a paycheck?", since it only asks.
MIN_TO_ASK = 2
# Paychecks from different payers this close together are one payday, and a
# payday this far from its usual day was moved by a holiday or a weekend.
JOIN_DAYS = 3
# A payer silent for this long may have been left behind with an old job.
QUIET_DAYS = 45


class PlanError(Exception):
    """A request the plan cannot carry out, with a message for the user."""


class NotEnoughFree(PlanError):
    def __init__(self, account_name: str, available: Decimal, amount: Decimal):
        self.available = available
        super().__init__(
            f"{account_name} has {_money(available)} not set aside yet, so {_money(amount)} cannot be set aside there. "
            "Move the money first, or mark it done without setting it aside."
        )


def _money(value: Decimal) -> str:
    return f"${value:,.2f}"


def _key_of(tx: Transaction) -> str:
    return tx.merchant_key or merchant_key(tx.description)


# ─── Paydays ──────────────────────────────────────────────────────────────────
@dataclass
class Deposit:
    transaction_id: int
    name: str
    amount: Decimal
    account_id: int
    payer: str
    on: date


@dataclass
class Payday:
    on: date
    deposits: list[Deposit] = field(default_factory=list)

    @property
    def amount(self) -> Decimal:
        return sum((d.amount for d in self.deposits), ZERO)

    @property
    def dates(self) -> set[date]:
        return {self.on, *(d.on for d in self.deposits)}

    def takes(self, payer: str, on: date) -> bool:
        """Whether a later deposit belongs here: near, and not this payer's next paycheck."""
        return (on - self.on).days <= JOIN_DAYS and all(d.on == on for d in self.deposits if d.payer == payer)


def paydays(db: Session, user_id: int, source_keys: Iterable[str], today: date) -> list[Payday]:
    """Paydays in the last `HISTORY_DAYS`, oldest first."""
    keys = set(source_keys)
    if not keys:
        return []
    rows = (
        db.query(Transaction)
        .filter(
            Transaction.user_id == user_id,
            Transaction.amount > 0,
            Transaction.transaction_date >= today - timedelta(days=HISTORY_DAYS),
            Transaction.transaction_date <= today,
        )
        .order_by(Transaction.transaction_date, Transaction.id)
        .all()
    )
    found: list[Payday] = []
    for tx in rows:
        key, on = _key_of(tx), tx.transaction_date
        if key not in keys:
            continue
        if not found or not found[-1].takes(key, on):
            found.append(Payday(on=on))
        found[-1].deposits.append(
            Deposit(tx.id, display_name(tx.description or ""), Decimal(str(tx.amount)), tx.account_id, key, on)
        )
    return found


def usual_gap_days(days: list[Payday]) -> int:
    """The median gap between recent paydays, or two weeks without enough history."""
    dates = [p.on for p in days[-7:]]
    gaps = [(b - a).days for a, b in zip(dates, dates[1:]) if (b - a).days > 0]
    if not gaps:
        return DEFAULT_GAP_DAYS
    return max(1, round(statistics.median(gaps)))


def next_payday_after(days: list[Payday], gap_days: int) -> date:
    """When pay is next due. One payday off its rhythm does not move the next."""
    last = days[-1].on
    if len(days) >= 3 and (days[-2].on - days[-3].on).days == gap_days:
        usual = days[-2].on + timedelta(days=gap_days)
        if abs((last - usual).days) <= min(JOIN_DAYS, gap_days - 1):
            return usual + timedelta(days=gap_days)
    return last + timedelta(days=gap_days)


def paydays_per_month(gap_days: int) -> Decimal:
    return DAYS_PER_MONTH / Decimal(gap_days)


@dataclass
class SourceSuggestion:
    merchant_key: str
    name: str
    count: int
    typical_amount: Decimal
    gap_days: int
    last_on: date


def suggest_sources(
    db: Session, user_id: int, today: date, min_paychecks: int = MIN_PAYCHECKS,
) -> list[SourceSuggestion]:
    """Payers that deposit income on a regular rhythm: probably paychecks.

    `min_paychecks` (three) or more paydays in the window, at a usual gap of one to five weeks,
    typically at least `MIN_TYPICAL_PAYCHECK`. A one-off (a scholarship, a
    refund) is not suggested, and neither is a small regular credit such as
    savings interest: the setup sheet ticks every suggestion the first time,
    and $0.11 of interest a month is not a payday. A payer silent for more
    than two gaps and a week has stopped paying and is not suggested.

    Deposits from one payer on one day are one paycheck. The typical paycheck
    is the median of the last `RECENT_PAY_DAYS` (at least the last three), so
    pay that changed (the owner went part time at one job in August) is quoted
    at its new size. The Dashboard's month-end outlook projects paychecks the
    same way (`features/analytics/calculations/paychecks.ts`).
    """
    lookups = load_lookups(db, user_id)
    rows = (
        db.query(Transaction)
        .filter(
            Transaction.user_id == user_id,
            Transaction.amount > 0,
            Transaction.transaction_date >= today - timedelta(days=HISTORY_DAYS),
            Transaction.transaction_date <= today,
        )
        .all()
    )
    groups: dict[str, list[Transaction]] = {}
    for tx in rows:
        key = _key_of(tx)
        if key and classify(tx, lookups) == "income":
            groups.setdefault(key, []).append(tx)
    found = []
    for key, txs in groups.items():
        by_day: dict[date, Decimal] = {}
        for t in txs:
            by_day[t.transaction_date] = by_day.get(t.transaction_date, ZERO) + Decimal(str(t.amount))
        dates = sorted(by_day)
        if len(dates) < min_paychecks:
            continue
        gaps = [(b - a).days for a, b in zip(dates, dates[1:])]
        gap = round(statistics.median(gaps))
        if not 6 <= gap <= 35:
            continue
        if (today - dates[-1]).days > gap * 2 + 7:
            continue
        recent = [d for d in dates if d >= today - timedelta(days=RECENT_PAY_DAYS)]
        sample = recent if len(recent) >= MIN_PAYCHECKS else dates[-MIN_PAYCHECKS:]
        typical = Decimal(str(statistics.median([by_day[d] for d in sample]))).quantize(Decimal("0.01"))
        if typical < MIN_TYPICAL_PAYCHECK:
            continue
        latest = max(txs, key=lambda t: t.transaction_date)
        found.append(SourceSuggestion(
            merchant_key=key,
            name=display_name(latest.description or key),
            count=len(dates),
            typical_amount=typical,
            gap_days=gap,
            last_on=dates[-1],
        ))
    found.sort(key=lambda s: (-s.count, s.name))
    return found


def new_payers(db: Session, plan: PaycheckPlan, regular: Iterable[SourceSuggestion]) -> list[SourceSuggestion]:
    """Regular payers the plan has not heard about: perhaps a new job."""
    known = {s.merchant_key for s in plan.sources} | {
        key for (key,) in db.query(PaycheckIgnoredPayer.merchant_key).filter(PaycheckIgnoredPayer.user_id == plan.user_id)
    }
    return [s for s in regular if s.merchant_key not in known]


@dataclass
class QuietPayer:
    source: PaycheckSource
    # None when nothing arrived in the history read.
    last_on: Optional[date]


def quiet_payers(plan: PaycheckPlan, days: list[Payday], today: date) -> list[QuietPayer]:
    """Paycheck sources that have not paid for `QUIET_DAYS`, unless kept since then."""
    last = {d.payer: d.on for day in days for d in day.deposits}
    out = []
    for source in plan.sources:
        since = max((on for on in (last.get(source.merchant_key), source.kept_on) if on), default=None)
        if since is None or (today - since).days >= QUIET_DAYS:
            out.append(QuietPayer(source, last.get(source.merchant_key)))
    return out


# ─── Bills before the next payday ─────────────────────────────────────────────
@dataclass
class BillDue:
    name: str
    amount: Decimal
    on: date
    paid: bool
    # Due before today and still unpaid.
    overdue: bool = False


def bills_between(db: Session, user_id: int, start: date, end: date, today: date) -> list[BillDue]:
    """Declared bills paid since `start`, unpaid ones due up to (not including) `end`.

    A bill due before `start` that has not been paid is still owed, and this
    paycheck is what will pay it. It counts once however many cycles were
    missed, like the cash calendar. A bill paid before `start` has already moved
    its `next_date` on, so it is never counted here.
    """
    bills = (
        db.query(RecurringTransaction)
        .filter(
            RecurringTransaction.user_id == user_id,
            RecurringTransaction.is_active.is_(True),
            RecurringTransaction.amount < 0,
        )
        .all()
    )
    out: list[BillDue] = []
    for bill in bills:
        amount = abs(Decimal(str(bill.amount)))
        name = bill.description or "Bill"
        if bill.last_paid_date and start <= bill.last_paid_date <= today:
            out.append(BillDue(name, amount, bill.last_paid_date, True))
        due = due_dates(bill.next_date, bill.period, bill.anchor_day, end - timedelta(days=1))
        missed = [on for on in due if on < start]
        for on in missed[-1:] + [on for on in due if on >= start]:
            out.append(BillDue(name, amount, on, False, overdue=on < today))
    out.sort(key=lambda b: (b.on, b.name))
    return out


# ─── The plan for one payday ──────────────────────────────────────────────────
@dataclass
class LineState:
    line: PaycheckLine
    done: bool
    set_aside: bool
    # What was ticked off: the line may have been edited since.
    ticked_amount: Optional[Decimal] = None
    ticked_on: Optional[date] = None
    # Retirement lines: recorded into the account since this payday.
    deposited: Decimal = ZERO

    @property
    def amount(self) -> Decimal:
        return Decimal(str(self.line.amount if self.ticked_amount is None else self.ticked_amount))


def line_name(line: PaycheckLine) -> str:
    if line.investment_account_id is not None:
        return line.investment_account.name if line.investment_account else "Retirement account"
    return line.goal.name if line.goal else "Goal"


@dataclass
class PaydayPlan:
    payday: Payday
    next_payday: date
    bills: list[BillDue]
    lines: list[LineState]

    @property
    def bills_total(self) -> Decimal:
        return sum((b.amount for b in self.bills), ZERO)

    @property
    def planned_total(self) -> Decimal:
        return sum((s.amount for s in self.lines), ZERO)

    @property
    def free(self) -> Decimal:
        return self.payday.amount - self.bills_total - self.planned_total


def get_plan(db: Session, user_id: int) -> Optional[PaycheckPlan]:
    return db.query(PaycheckPlan).filter(PaycheckPlan.user_id == user_id).first()


def deposits_since(db: Session, user_id: int, account_ids: Iterable[int], since: date) -> dict[int, Decimal]:
    """Money recorded into these accounts and sent on or after `since`, by account.

    A bank row counts from the day it was sent when the bank says, as for the
    yearly limit. A move from another retirement account is not a deposit, and
    a payroll contribution never came out of this paycheck's deposit.
    """
    ids = list(account_ids)
    totals = {account_id: ZERO for account_id in ids}
    if not ids:
        return totals
    rows = (
        db.query(Transfer.to_account_id, Transfer.amount, Transfer.transfer_date, Transaction.authorized_date)
        .join(Account, Account.id == Transfer.from_account_id)
        .outerjoin(Transaction, Transaction.id == Transfer.source_transaction_id)
        .filter(
            Transfer.user_id == user_id, Transfer.to_account_id.in_(ids),
            Transfer.transfer_date >= since, Account.type != "capital",
        )
        .all()
    )
    for account_id, amount, posted_on, sent_on in rows:
        if (sent_on or posted_on) >= since:
            totals[account_id] += Decimal(str(amount))
    return totals


def plan_for_payday(
    db: Session, plan: PaycheckPlan, payday: Payday, next_payday: date, today: date,
) -> PaydayPlan:
    ticks = {
        c.line_id: c
        for c in db.query(PaycheckCheckoff).filter(
            PaycheckCheckoff.user_id == plan.user_id, PaycheckCheckoff.payday.in_(payday.dates)
        )
    }
    deposited = deposits_since(
        db, plan.user_id, [l.investment_account_id for l in plan.lines if l.investment_account_id is not None], payday.on,
    )

    def state(line: PaycheckLine) -> LineState:
        if line.investment_account_id is not None:
            put_in = deposited[line.investment_account_id]
            return LineState(line, put_in >= Decimal(str(line.amount)), False, deposited=put_in)
        tick = ticks.get(line.id)
        if tick is None:
            return LineState(line, False, False)
        return LineState(line, True, bool(tick.set_aside), Decimal(str(tick.amount)), tick.payday)

    return PaydayPlan(
        payday=payday,
        next_payday=next_payday,
        bills=bills_between(db, plan.user_id, payday.on, next_payday, today),
        lines=[state(line) for line in plan.lines],
    )


def plan_paydays(db: Session, plan: PaycheckPlan, today: date) -> list[Payday]:
    return paydays(db, plan.user_id, [s.merchant_key for s in plan.sources], today)


def latest_payday_plan(
    db: Session, plan: PaycheckPlan, today: date, days: Optional[list[Payday]] = None,
) -> tuple[Optional[PaydayPlan], int]:
    """The most recent payday's plan, and the usual gap between paydays."""
    if days is None:
        days = plan_paydays(db, plan, today)
    gap = usual_gap_days(days)
    if not days:
        return None, gap
    return plan_for_payday(db, plan, days[-1], next_payday_after(days, gap), today), gap


# ─── Saving the plan ──────────────────────────────────────────────────────────
@dataclass
class LineInput:
    amount: Decimal
    goal_id: Optional[int] = None
    account_id: Optional[int] = None
    investment_account_id: Optional[int] = None


def save_plan(
    db: Session,
    user_id: int,
    *,
    sources: list[tuple[str, str]],
    lines: list[LineInput],
    notify: bool,
    not_paychecks: Iterable[tuple[str, str]] = (),
) -> PaycheckPlan:
    """Replace the user's plan with these sources and lines.

    `not_paychecks` are payers the user unticked, so they are not asked about.
    """
    goal_ids = {g for (g,) in db.query(SavingsGoal.id).filter(SavingsGoal.user_id == user_id)}
    accounts = {a.id: a for a in db.query(Account).filter(Account.user_id == user_id)}
    account_ids = set(accounts)
    seen_goals: set[int] = set()
    seen_investments: set[int] = set()
    for line in lines:
        if (line.goal_id is None) == (line.investment_account_id is None):
            raise PlanError("Each line goes to one goal or one retirement account.")
        if line.investment_account_id is not None:
            target = accounts.get(line.investment_account_id)
            if target is None or target.type != "capital":
                raise PlanError("A line points at a retirement account that does not exist.")
            if target.investment_kind == "401k":
                raise PlanError("401(k) money comes out before your pay arrives. Record it on the account instead.")
            if target.id in seen_investments:
                raise PlanError("Each retirement account can appear once in the plan.")
            if line.amount <= 0:
                raise PlanError("Each line needs an amount above zero.")
            seen_investments.add(target.id)
            continue
        if line.goal_id not in goal_ids:
            raise PlanError("A line points at a goal that does not exist.")
        if line.account_id is not None and line.account_id not in account_ids:
            raise PlanError("A line points at an account that does not exist.")
        if line.goal_id in seen_goals:
            raise PlanError("Each goal can appear once in the plan.")
        if line.amount <= 0:
            raise PlanError("Each line needs an amount above zero.")
        seen_goals.add(line.goal_id)

    plan = get_plan(db, user_id)
    if plan is None:
        plan = PaycheckPlan(user_id=user_id)
        db.add(plan)
        db.flush()
    plan.notify = notify

    existing_lines = {(line.goal_id, line.investment_account_id): line for line in plan.lines}
    keep: list[PaycheckLine] = []
    for position, item in enumerate(lines):
        line = existing_lines.get((item.goal_id, item.investment_account_id))
        if line is None:
            line = PaycheckLine(
                user_id=user_id, plan_id=plan.id,
                goal_id=item.goal_id, investment_account_id=item.investment_account_id,
            )
        line.amount = item.amount
        line.account_id = item.account_id if item.goal_id is not None else None
        line.position = position
        keep.append(line)
    plan.lines = keep

    unique_sources: dict[str, str] = {}
    for key, name in sources:
        key = (key or "").strip()
        if key and key not in unique_sources:
            unique_sources[key] = (name or key).strip()[:120]
    existing_sources = {s.merchant_key: s for s in plan.sources}
    plan.sources = [
        existing_sources.get(key) or PaycheckSource(user_id=user_id, plan_id=plan.id, merchant_key=key, name=name)
        for key, name in unique_sources.items()
    ]
    for key, name in not_paychecks:
        if key not in unique_sources:
            _ignore(db, user_id, key, name)
    if unique_sources:
        _stop_ignoring(db, user_id, unique_sources)
    db.commit()
    db.refresh(plan)
    return plan


# ─── New, quiet and dismissed ─────────────────────────────────────────────────
def _ignore(db: Session, user_id: int, key: str, name: str) -> None:
    known = db.query(PaycheckIgnoredPayer.id).filter(
        PaycheckIgnoredPayer.user_id == user_id, PaycheckIgnoredPayer.merchant_key == key,
    ).first()
    if known is None:
        db.add(PaycheckIgnoredPayer(user_id=user_id, merchant_key=key, name=name[:120]))
        db.flush()


def _stop_ignoring(db: Session, user_id: int, keys: Iterable[str]) -> None:
    db.query(PaycheckIgnoredPayer).filter(
        PaycheckIgnoredPayer.user_id == user_id, PaycheckIgnoredPayer.merchant_key.in_(list(keys)),
    ).delete(synchronize_session=False)


def _require_plan(db: Session, user_id: int) -> PaycheckPlan:
    plan = get_plan(db, user_id)
    if plan is None:
        raise LookupError("Paycheck plan not found")
    return plan


def answer_payer(db: Session, user_id: int, key: str, name: str, answer: str, today: date) -> None:
    """The user's answer about one payer.

    `paycheck` adds a new payer to the plan and `not_paycheck` remembers that
    it is not one. `retire` takes a quiet payer out, and `keep` leaves it in
    without asking again for a while. Paydays already ticked stay ticked.
    """
    plan = _require_plan(db, user_id)
    key = key.strip()
    if not key:
        raise LookupError("That payer is not in the plan")
    source = next((s for s in plan.sources if s.merchant_key == key), None)
    if answer == "paycheck":
        if source is None:
            plan.sources.append(PaycheckSource(user_id=user_id, plan_id=plan.id, merchant_key=key, name=name.strip()[:120]))
        _stop_ignoring(db, user_id, [key])
    elif answer == "keep":
        if source is None:
            raise LookupError("That payer is not in the plan")
        source.kept_on = today
    else:
        if source is not None:
            plan.sources.remove(source)
        _ignore(db, user_id, key, name.strip())
    db.commit()


def dismiss_payday(db: Session, user_id: int, payday: date) -> None:
    """Put this payday's Dashboard card away."""
    plan = _require_plan(db, user_id)
    if plan.dismissed_payday is None or plan.dismissed_payday < payday:
        plan.dismissed_payday = payday
        db.commit()


# ─── Ticking a line off ───────────────────────────────────────────────────────
def _free_in_account(db: Session, user_id: int, account: Account) -> Decimal:
    promised = (
        db.query(func.coalesce(func.sum(SavingsGoalAllocation.amount), 0))
        .filter(SavingsGoalAllocation.user_id == user_id, SavingsGoalAllocation.account_id == account.id)
        .scalar()
    )
    return Decimal(str(account.balance or 0)) - Decimal(str(promised))


def tick(db: Session, user_id: int, line_id: int, payday: date, set_aside: bool) -> PaycheckCheckoff:
    """Mark a line done for a payday, setting its amount aside if asked."""
    line = (
        db.query(PaycheckLine)
        .filter(PaycheckLine.id == line_id, PaycheckLine.user_id == user_id)
        .first()
    )
    if line is None:
        raise LookupError("Line not found")
    if line.goal_id is None:
        raise PlanError("This line completes by itself once the deposit is recorded.")
    existing = (
        db.query(PaycheckCheckoff)
        .filter(PaycheckCheckoff.line_id == line.id, PaycheckCheckoff.payday == payday)
        .first()
    )
    if existing is not None:
        return existing

    amount = Decimal(str(line.amount))
    account = db.get(Account, line.account_id) if line.account_id else None
    if set_aside:
        if account is None or account.user_id != user_id:
            raise PlanError("Choose an account for this line before setting money aside.")
        available = _free_in_account(db, user_id, account)
        if amount > available:
            raise NotEnoughFree(account.name, max(ZERO, available), amount)
        allocation = (
            db.query(SavingsGoalAllocation)
            .filter(
                SavingsGoalAllocation.user_id == user_id,
                SavingsGoalAllocation.goal_id == line.goal_id,
                SavingsGoalAllocation.account_id == account.id,
            )
            .first()
        )
        if allocation is None:
            db.add(SavingsGoalAllocation(user_id=user_id, goal_id=line.goal_id, account_id=account.id, amount=amount))
        else:
            allocation.amount = Decimal(str(allocation.amount)) + amount

    checkoff = PaycheckCheckoff(
        user_id=user_id,
        line_id=line.id,
        payday=payday,
        amount=amount,
        set_aside=set_aside,
        account_id=account.id if (set_aside and account) else None,
    )
    db.add(checkoff)
    db.commit()
    db.refresh(checkoff)
    return checkoff


def untick(db: Session, user_id: int, line_id: int, payday: date) -> None:
    """Undo a tick. Money it set aside is taken back off the goal."""
    checkoff = (
        db.query(PaycheckCheckoff)
        .filter(
            PaycheckCheckoff.user_id == user_id,
            PaycheckCheckoff.line_id == line_id,
            PaycheckCheckoff.payday == payday,
        )
        .first()
    )
    if checkoff is None:
        return
    if checkoff.set_aside and checkoff.account_id is not None:
        line = db.get(PaycheckLine, checkoff.line_id)
        allocation = (
            db.query(SavingsGoalAllocation)
            .filter(
                SavingsGoalAllocation.user_id == user_id,
                SavingsGoalAllocation.goal_id == line.goal_id,
                SavingsGoalAllocation.account_id == checkoff.account_id,
            )
            .first()
        ) if line else None
        if allocation is not None:
            remaining = Decimal(str(allocation.amount)) - Decimal(str(checkoff.amount))
            if remaining > ZERO:
                allocation.amount = remaining
            else:
                db.delete(allocation)
    db.delete(checkoff)
    db.commit()


# ─── Payday push ──────────────────────────────────────────────────────────────
def payday_message(plan: PaydayPlan) -> tuple[str, str]:
    """The push for a payday: what arrived, what is spoken for, what is free."""
    title = f"Payday: {_money(plan.payday.amount)} arrived"
    parts = []
    if plan.bills:
        parts.append(f"Bills before {plan.next_payday.strftime('%b')} {plan.next_payday.day}: {_money(plan.bills_total)}")
    for state in plan.lines[:3]:
        parts.append(f"{line_name(state.line)} {_money(state.amount)}")
    parts.append(f"Free: {_money(plan.free)}")
    return title, " · ".join(parts)


def payday_to_announce(db: Session, user_id: int, today: date) -> Optional[PaydayPlan]:
    """The payday to push about now, or None: recent, not yet announced, notifications on."""
    plan = get_plan(db, user_id)
    if plan is None or not plan.notify or not plan.sources:
        return None
    current, _ = latest_payday_plan(db, plan, today)
    if current is None or (today - current.payday.on).days > RECENT_DAYS:
        return None
    if plan.last_notified_payday is not None and plan.last_notified_payday >= current.payday.on:
        return None
    return current


def mark_announced(db: Session, user_id: int, payday: date) -> None:
    plan = get_plan(db, user_id)
    if plan is not None:
        plan.last_notified_payday = payday
        db.commit()
