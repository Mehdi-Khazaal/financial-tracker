"""Capital accounts: a Roth IRA, 401(k) or brokerage tracked by what was put in.

The owner opened a Roth IRA and asked for one number: the money they put in.
Contributions to a Roth can be taken back out at any time, while the growth
stays put, so what was put in is the figure that matters to them. Market value
is never fetched or shown.

* **Put in** is the account's `balance`. Deposits are transfers into it (from
  the Transfer sheet, or a bank withdrawal added from Review or the account's
  screen); withdrawals are transfers out. The usual ledger moves the balance,
  so history and net worth follow without special cases.
* **Positions** are how that money is split across funds: the sum of the
  buys and sales recorded in dollars (`InvestmentTrade`). Dividends and
  growth are ignored, so the positions plus cash always add up to what was put
  in.
* **Cash** is what was put in less every position: deposited but not yet
  invested. Fidelity holds it in its core money-market fund.
* **Payroll contributions** (`PayrollContribution`, 401(k) only) are the user's
  own share taken from pay before it lands, and the employer's match. No bank
  account ever holds that money, so it raises what was put in and is never
  income, spending, a transfer or part of the IRA limit.

Where the money counts:

* **Net worth: yes**, at what was put in, so a deposit moves money between two
  accounts instead of reading as a loss.
* **Available to spend, the emergency fund, the goal plan and the paycheck
  plan: never.** The account type is outside every one of those populations.

IRA kinds share one yearly contribution limit. A deposit counts for the year
it was made, except that between January 1 and April 15 it may count for the
year before; `Transfer.contribution_year` records that choice. What matters is
the day the money was sent: a bank row can post up to a week later, so one sent
by April 15 and posted after it still has the choice.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from datetime import date, timedelta
from decimal import ROUND_DOWN, Decimal
from typing import Iterable, Optional

from sqlalchemy.orm import Session

from models.auth import User
from models.database import Account, Category, InvestmentTrade, PayrollContribution, Transaction, Transfer
from services import paycheck_plan
from services.bank_balance import is_counted
from services.balance_snapshots import invalidate_snapshots_on_or_after
from services.splits import split_parent_ids
from services.transaction_enrichment import SOURCE_USER
from utils.dates import user_today
from utils.logging import get_logger, kv

logger = get_logger(__name__)

ZERO = Decimal("0")
CENTS = Decimal("0.01")

CAPITAL_TYPE = "capital"

# Must stay in step with `models.schemas.InvestmentKind`.
KIND_LABELS = {
    "roth_ira": "Roth IRA",
    "traditional_ira": "Traditional IRA",
    "401k": "401(k)",
    "brokerage": "Brokerage",
}
IRA_KINDS = frozenset({"roth_ira", "traditional_ira"})
PAYROLL_KIND = "401k"

# The IRS limit on contributions across all of a person's IRAs, under 50.
# A year missing here uses the latest known limit, flagged as an estimate.
IRA_LIMITS = {
    2024: Decimal("7000"),
    2025: Decimal("7000"),
    2026: Decimal("7500"),
    2027: Decimal("7500"),
}
# A year's contributions can be made until the tax filing deadline, which is
# usually April 15 of the next year.
DEADLINE_MONTH, DEADLINE_DAY = 4, 15
# A bank can post a withdrawal this long after it was sent. Used only for bank
# rows that do not say when they were authorized.
POSTING_GRACE_DAYS = 7

# "Cash not invested yet": announced once cash of at least this much has sat
# for this many days. Small leftovers from buying whole dollars are not news.
IDLE_CASH_MIN = Decimal("10")
IDLE_CASH_DAYS = 7

# How far back the account's screen looks for bank withdrawals to add.
DEPOSIT_LOOKBACK_DAYS = 120

# The bank's own label for money sent to a brokerage or retirement account.
PLAID_INVESTMENT_OUT = "TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS"

# Words in an account's name that say nothing about where it is held, so they
# are not used to recognise its deposits ("Fidelity Roth IRA" → "fidelity").
_NAME_STOPWORDS = frozenset({
    "roth", "traditional", "ira", "401k", "403b", "account", "accounts", "retirement",
    "brokerage", "individual", "investment", "investments", "invest", "investing",
    "savings", "fund", "funds", "the", "and", "my", "new", "old",
})

SYMBOL = re.compile(r"^[A-Z0-9][A-Z0-9.\-]{0,11}$")


class InvestmentError(ValueError):
    """A request the caller can fix; the router answers it with a 400."""


# ─── Small helpers ──────────────────────────────────────────────────────────
def is_capital(account: Optional[Account]) -> bool:
    return account is not None and account.type == CAPITAL_TYPE


def kind_label(account: Account) -> str:
    return KIND_LABELS.get(account.investment_kind or "", "Investment account")


def _money(value) -> Decimal:
    return Decimal(str(value or 0)).quantize(CENTS)


def deadline_for(year: int) -> date:
    return date(year + 1, DEADLINE_MONTH, DEADLINE_DAY)


def years_for_deposit(
    made_on: date, *, from_bank: bool = False, authorized_on: Optional[date] = None,
) -> list[int]:
    """The tax years a deposit dated `made_on` may count for, newest first.

    A bank row is dated the day it posted. The deadline is judged on the day it
    was authorized when the bank says, and otherwise with a week's grace. A
    deposit typed by hand is dated the day it was made, so it gets no grace.
    """
    deadline = date(made_on.year, DEADLINE_MONTH, DEADLINE_DAY)
    if from_bank and authorized_on is not None:
        in_time = authorized_on <= deadline
    elif from_bank:
        in_time = made_on <= deadline + timedelta(days=POSTING_GRACE_DAYS)
    else:
        in_time = made_on <= deadline
    return [made_on.year, made_on.year - 1] if in_time else [made_on.year]


def years_for_row(row: Transaction) -> list[int]:
    """The tax years a bank withdrawal may count for."""
    return years_for_deposit(row.transaction_date, from_bank=True, authorized_on=row.authorized_date)


def open_years(today: date) -> list[int]:
    """Tax years a deposit could still be recorded for today, oldest first.

    The year before stays through the posting grace, so a deposit sent on the
    last day and posted after it lands on a meter that is still on screen.
    """
    return sorted(years_for_deposit(today, from_bank=True))


def check_year(made_on: date, year: Optional[int], allowed: Optional[list[int]] = None) -> int:
    """The tax year a deposit counts for: `year` if it is allowed, else an error."""
    if year is None:
        return made_on.year
    if allowed is None:
        allowed = years_for_deposit(made_on)
    if year not in allowed:
        choices = " or ".join(str(y) for y in sorted(allowed))
        raise InvestmentError(f"A deposit made on {made_on:%b %d, %Y} can only count for {choices}.")
    return year


def contribution_year(transfer: Transfer) -> int:
    return transfer.contribution_year or transfer.transfer_date.year


def ira_limit(year: int) -> tuple[Decimal, bool]:
    """The limit for `year`, and whether it is an estimate (not yet published here)."""
    if year in IRA_LIMITS:
        return IRA_LIMITS[year], False
    known = max((y for y in IRA_LIMITS if y <= year), default=min(IRA_LIMITS))
    return IRA_LIMITS[known], True


def name_keywords(name: str) -> list[str]:
    words = re.split(r"[^a-z0-9]+", (name or "").lower())
    return [w for w in words if len(w) >= 4 and w not in _NAME_STOPWORDS]


def _row_text(row: Transaction) -> str:
    parts = (row.description, row.original_description, row.plaid_merchant_name, row.merchant_key)
    return " ".join(p for p in parts if p).lower()


def matches_account(row: Transaction, account: Account) -> bool:
    """Does this bank row name the institution in the account's name?"""
    text = _row_text(row)
    return any(word in text for word in name_keywords(account.name))


def capital_accounts(db: Session, user_id: int) -> list[Account]:
    return (
        db.query(Account)
        .filter(Account.user_id == user_id, Account.type == CAPITAL_TYPE)
        .order_by(Account.created_at, Account.id)
        .all()
    )


def get_capital_account(db: Session, user_id: int, account_id: int) -> Optional[Account]:
    account = db.query(Account).filter(Account.id == account_id, Account.user_id == user_id).first()
    return account if is_capital(account) else None


class TypedTransfers:
    """Deposits typed into the Transfer sheet that a bank row may duplicate.

    A move recorded by hand from a bank-linked account is also imported by the
    bank. Adding that row too would count the deposit twice, so a bank row
    matching a typed transfer (same account, amount, within
    `TRANSFER_MATCH_DAYS`) is treated as already counted. Each typed transfer
    claims one row, so two equal deposits in a week still both count.
    """

    def __init__(self, db: Session, user_id: int, capital_ids: Iterable[int]):
        ids = list(capital_ids)
        self._open = db.query(Transfer).filter(
            Transfer.user_id == user_id,
            Transfer.to_account_id.in_(ids),
            Transfer.source_transaction_id.is_(None),
        ).all() if ids else []

    def claims(self, row: Transaction) -> bool:
        from services.balance_snapshots import TRANSFER_MATCH_DAYS

        amount = -_money(row.amount)
        for index, transfer in enumerate(self._open):
            if (
                transfer.from_account_id == row.account_id
                and _money(transfer.amount) == amount
                and abs((transfer.transfer_date - row.transaction_date).days) <= TRANSFER_MATCH_DAYS
            ):
                del self._open[index]
                return True
        return False


def target_for_row(row: Transaction, accounts: list[Account]) -> Optional[Account]:
    """The capital account a bank withdrawal was most likely sent to, if any.

    A row naming an account's institution goes to that account. Failing that,
    a row the bank labels as a move to investments goes to the only capital
    account there is; with several, there is no telling which.
    """
    named = [a for a in accounts if matches_account(row, a)]
    if len(named) == 1:
        return named[0]
    if named:
        return None
    detailed = (row.personal_finance_category_detailed or "").upper()
    if detailed == PLAID_INVESTMENT_OUT and len(accounts) == 1:
        return accounts[0]
    return None


# ─── Summary ────────────────────────────────────────────────────────────────
@dataclass
class Position:
    symbol: str
    amount: Decimal


@dataclass
class Pace:
    per: str  # "paycheck" | "month"
    amount: Decimal
    count: int


@dataclass
class LimitYear:
    year: int
    limit: Decimal
    limit_estimated: bool
    contributed: Decimal
    deadline: date
    days_left: int
    pace: Optional[Pace]

    @property
    def remaining(self) -> Decimal:
        return max(ZERO, self.limit - self.contributed)

    @property
    def over(self) -> Decimal:
        return max(ZERO, self.contributed - self.limit)


@dataclass
class Movement:
    """A deposit (positive) or withdrawal (negative) of this account."""

    transfer_id: int
    on: date
    amount: Decimal
    other_account_id: int
    other_account_name: str
    year: Optional[int]
    years: list[int]
    from_bank_row: bool
    note: Optional[str]


@dataclass
class DepositCandidate:
    transaction_id: int
    on: date
    amount: Decimal
    account_id: int
    account_name: str
    description: str
    years: list[int]


@dataclass
class Summary:
    account: Account
    put_in: Decimal
    before_tracking: Decimal
    positions: list[Position]
    invested: Decimal
    cash: Decimal
    idle_cash_since: Optional[date]
    limit_years: list[LimitYear]
    movements: list[Movement] = field(default_factory=list)
    trades: list[InvestmentTrade] = field(default_factory=list)
    deposits_to_add: list[DepositCandidate] = field(default_factory=list)
    payroll: list[PayrollContribution] = field(default_factory=list)


def positions_of(trades: Iterable[InvestmentTrade]) -> list[Position]:
    totals: dict[str, Decimal] = {}
    for trade in trades:
        totals[trade.symbol] = totals.get(trade.symbol, ZERO) + _money(trade.amount)
    held = [Position(symbol, amount) for symbol, amount in totals.items() if amount != ZERO]
    return sorted(held, key=lambda p: (-p.amount, p.symbol))


def idle_cash_since(
    put_in_before_tracking: Decimal,
    opened_on: date,
    transfers_in: Iterable[Transfer],
    transfers_out: Iterable[Transfer],
    trades: Iterable[InvestmentTrade],
    payroll: Iterable[PayrollContribution] = (),
) -> Optional[date]:
    """The day cash last rose to `IDLE_CASH_MIN` or more and has stayed there.

    None when cash is below it now. Each day's movements are netted first, so
    a deposit invested the same day never counts as idle.
    """
    by_day: dict[date, Decimal] = {}

    def add(on: date, amount: Decimal) -> None:
        by_day[on] = by_day.get(on, ZERO) + amount

    if put_in_before_tracking:
        add(opened_on, put_in_before_tracking)
    for t in transfers_in:
        add(t.transfer_date, _money(t.amount))
    for t in transfers_out:
        add(t.transfer_date, -_money(t.amount))
    for contribution in payroll:
        add(contribution.contributed_on, _money(contribution.amount))
    for trade in trades:
        add(trade.traded_on, -_money(trade.amount))

    cash = ZERO
    since: Optional[date] = None
    for on in sorted(by_day):
        was_idle = cash >= IDLE_CASH_MIN
        cash += by_day[on]
        if cash >= IDLE_CASH_MIN and not was_idle:
            since = on
        elif cash < IDLE_CASH_MIN:
            since = None
    return since


def _paycheck_dates(db: Session, user_id: int, today: date) -> tuple[Optional[date], int]:
    """The last payday and the usual gap, from the paycheck plan's sources."""
    plan = paycheck_plan.get_plan(db, user_id)
    if plan is None or not plan.sources:
        return None, 0
    days = paycheck_plan.paydays(db, user_id, [s.merchant_key for s in plan.sources], today)
    if not days:
        return None, 0
    return days[-1].on, paycheck_plan.usual_gap_days(days)


def pace_until(
    remaining: Decimal,
    deadline: date,
    today: date,
    last_payday: Optional[date],
    gap_days: int,
) -> Optional[Pace]:
    """How much to put in each paycheck (or month) to use the room by the deadline."""
    if remaining <= 0 or deadline < today:
        return None
    if last_payday is not None and gap_days > 0:
        next_payday = last_payday + timedelta(days=gap_days)
        while next_payday <= today:
            next_payday += timedelta(days=gap_days)
        count = 0
        while next_payday <= deadline:
            count += 1
            next_payday += timedelta(days=gap_days)
        if count:
            return Pace("paycheck", (remaining / count).quantize(CENTS), count)
    months = max(1, math.ceil((deadline - today).days / 30.4375))
    return Pace("month", (remaining / months).quantize(CENTS), months)


def limit_years(db: Session, user: User, account: Account, today: date) -> list[LimitYear]:
    """The yearly-limit meters for an IRA, one per tax year still open."""
    if account.investment_kind not in IRA_KINDS:
        return []
    ira_ids = [
        a.id for a in capital_accounts(db, user.id) if a.investment_kind in IRA_KINDS
    ]
    deposits = db.query(Transfer).filter(
        Transfer.user_id == user.id, Transfer.to_account_id.in_(ira_ids),
    ).all()
    # Moves between two of the user's own IRAs are not new contributions.
    deposits = [t for t in deposits if t.from_account_id not in ira_ids]
    last_payday, gap = _paycheck_dates(db, user.id, today)
    meters = []
    for year in open_years(today):
        limit, estimated = ira_limit(year)
        contributed = sum((_money(t.amount) for t in deposits if contribution_year(t) == year), ZERO)
        deadline = deadline_for(year)
        meters.append(LimitYear(
            year=year,
            limit=limit,
            limit_estimated=estimated,
            contributed=contributed,
            deadline=deadline,
            days_left=max(0, (deadline - today).days),
            pace=pace_until(max(ZERO, limit - contributed), deadline, today, last_payday, gap),
        ))
    return meters


@dataclass
class TargetYear:
    year: int
    limit_estimated: bool
    remaining: Decimal
    over: Decimal
    deadline: date
    # A whole-dollar amount per payday that uses the room by the deadline.
    # None when no payday is left before it, or no room.
    suggested: Optional[Decimal]
    paydays_left: Optional[int]


@dataclass
class PlanTarget:
    """A retirement account a paycheck line can put money into."""

    account: Account
    years: list[TargetYear]


def plan_targets(
    db: Session, user: User, today: date, gap_days: int, *, has_paydays: bool = False,
) -> list[PlanTarget]:
    """Accounts the paycheck plan can fund, with the room each open tax year has.

    From January 1 to April 15 two years are open and both are listed, oldest
    first: which one a deposit counts for is the user's choice when it is
    added, so nothing here picks one. IRAs share their room. A 401(k) is left
    out, because its money never reaches the bank.
    """
    accounts = [a for a in capital_accounts(db, user.id) if a.investment_kind != PAYROLL_KIND]
    first_ira = next((a for a in accounts if a.investment_kind in IRA_KINDS), None)
    years = []
    for meter in limit_years(db, user, first_ira, today) if first_ira is not None else []:
        if meter.deadline < today:
            continue
        suggested, left = None, None
        if meter.pace is not None and meter.pace.per == "paycheck":
            suggested, left = meter.pace.amount, meter.pace.count
        elif has_paydays:
            left = 0
        elif meter.pace is not None:
            suggested = meter.pace.amount / paycheck_plan.paydays_per_month(gap_days)
        if suggested is not None:
            # Rounded down, so following it can never go over the limit.
            suggested = min(suggested, meter.remaining).quantize(Decimal("1"), rounding=ROUND_DOWN) or None
        years.append(TargetYear(
            year=meter.year, limit_estimated=meter.limit_estimated, remaining=meter.remaining, over=meter.over,
            deadline=meter.deadline, suggested=suggested, paydays_left=left,
        ))
    return [PlanTarget(a, years if a.investment_kind in IRA_KINDS else []) for a in accounts]


def deposits_to_add(db: Session, user: User, account: Account, today: date) -> list[DepositCandidate]:
    """Recent bank withdrawals that look like deposits into this account.

    Only rows from bank-linked accounts: the bank row already moved its own
    account, so adding it moves only this one, and history counts it once.
    A row qualifies while it is uncategorized or filed as a transfer, and
    stops showing once added here or filed under anything else.
    """
    accounts = capital_accounts(db, user.id)
    banks = {
        a.id: a for a in db.query(Account).filter(
            Account.user_id == user.id,
            Account.plaid_account_id.isnot(None),
            Account.type != CAPITAL_TYPE,
        ).all()
    }
    if not banks:
        return []
    transfer_categories = {
        row.id for row in db.query(Category.id).filter(
            (Category.user_id == user.id) | (Category.user_id.is_(None)),
            Category.type == "transfer",
        ).all()
    }
    linked = {
        row[0] for row in db.query(Transfer.source_transaction_id).filter(
            Transfer.user_id == user.id, Transfer.source_transaction_id.isnot(None),
        ).all()
    }
    rows = (
        db.query(Transaction)
        .filter(
            Transaction.user_id == user.id,
            Transaction.account_id.in_(list(banks)),
            Transaction.amount < 0,
            Transaction.transaction_date >= today - timedelta(days=DEPOSIT_LOOKBACK_DAYS),
            ~Transaction.id.in_(split_parent_ids(user.id)),
        )
        .order_by(Transaction.transaction_date.desc(), Transaction.id.desc())
        .all()
    )
    typed = TypedTransfers(db, user.id, [a.id for a in accounts])
    found = []
    for row in rows:
        if row.id in linked:
            continue
        if row.category_id is not None and row.category_id not in transfer_categories:
            continue
        if typed.claims(row):
            continue
        target = target_for_row(row, accounts)
        if target is None or target.id != account.id:
            continue
        # Filed as a transfer, only a row that names the institution counts:
        # the bank's investment label alone also covers other brokerages.
        if row.category_id is not None and not matches_account(row, account):
            continue
        found.append(DepositCandidate(
            transaction_id=row.id,
            on=row.transaction_date,
            amount=-_money(row.amount),
            account_id=row.account_id,
            account_name=banks[row.account_id].name,
            description=row.description or "",
            years=years_for_row(row),
        ))
    return found


def summarize(db: Session, user: User, account: Account, *, today: Optional[date] = None) -> Summary:
    today = today or user_today(user)
    names = {a.id: a.name for a in db.query(Account).filter(Account.user_id == user.id).all()}
    transfers_in = (
        db.query(Transfer)
        .filter(Transfer.user_id == user.id, Transfer.to_account_id == account.id)
        .all()
    )
    transfers_out = (
        db.query(Transfer)
        .filter(Transfer.user_id == user.id, Transfer.from_account_id == account.id)
        .all()
    )
    trades = (
        db.query(InvestmentTrade)
        .filter(InvestmentTrade.user_id == user.id, InvestmentTrade.account_id == account.id)
        .order_by(InvestmentTrade.traded_on.desc(), InvestmentTrade.id.desc())
        .all()
    )
    own_rows = sum(
        (_money(amount) for (amount,) in db.query(Transaction.amount).filter(
            Transaction.user_id == user.id, Transaction.account_id == account.id,
        ).all()),
        ZERO,
    )

    # The bank rows behind deposits, for the date the money was sent.
    source_ids = [t.source_transaction_id for t in transfers_in if t.source_transaction_id is not None]
    source_rows = {
        row.id: row for row in db.query(Transaction).filter(
            Transaction.user_id == user.id, Transaction.id.in_(source_ids),
        ).all()
    } if source_ids else {}

    def years_of(transfer: Transfer) -> list[int]:
        row = source_rows.get(transfer.source_transaction_id)
        return years_for_row(row) if row is not None else years_for_deposit(transfer.transfer_date)

    put_in = _money(account.balance)
    moved = sum((_money(t.amount) for t in transfers_in), ZERO) - sum((_money(t.amount) for t in transfers_out), ZERO)
    payroll = (
        db.query(PayrollContribution)
        .filter(PayrollContribution.user_id == user.id, PayrollContribution.account_id == account.id)
        .order_by(PayrollContribution.contributed_on.desc(), PayrollContribution.id.desc())
        .all()
    )
    from_payroll = sum((_money(c.amount) for c in payroll), ZERO)
    # Whatever the balance holds beyond recorded movements: the amount typed in
    # when the account was added, for money put in before Fintrack knew.
    before_tracking = put_in - moved - own_rows - from_payroll

    positions = positions_of(trades)
    invested = sum((p.amount for p in positions), ZERO)
    opened_on = account.created_at.date() if account.created_at else today

    movements = [
        Movement(
            transfer_id=t.id, on=t.transfer_date, amount=_money(t.amount),
            other_account_id=t.from_account_id, other_account_name=names.get(t.from_account_id, "Another account"),
            year=contribution_year(t), years=years_of(t),
            from_bank_row=t.source_transaction_id is not None, note=t.note,
        )
        for t in transfers_in
    ] + [
        Movement(
            transfer_id=t.id, on=t.transfer_date, amount=-_money(t.amount),
            other_account_id=t.to_account_id, other_account_name=names.get(t.to_account_id, "Another account"),
            year=None, years=[], from_bank_row=t.source_transaction_id is not None, note=t.note,
        )
        for t in transfers_out
    ]
    movements.sort(key=lambda m: (m.on, m.transfer_id), reverse=True)

    return Summary(
        account=account,
        put_in=put_in,
        before_tracking=before_tracking,
        positions=positions,
        invested=invested,
        cash=put_in - invested,
        idle_cash_since=idle_cash_since(before_tracking, opened_on, transfers_in, transfers_out, trades, payroll),
        limit_years=limit_years(db, user, account, today),
        movements=movements,
        trades=trades,
        deposits_to_add=deposits_to_add(db, user, account, today),
        payroll=payroll,
    )


# ─── Writes ─────────────────────────────────────────────────────────────────
def _transfer_category(db: Session, user_id: int) -> Category:
    from services.transfer_suggestions import transfer_category

    return transfer_category(db, user_id)


def add_bank_deposit(
    db: Session, user: User, account: Account, transaction_id: int, year: Optional[int] = None,
) -> Transfer:
    """Add a bank withdrawal to this account as a deposit.

    Records a transfer from the bank account, moving only this account's
    balance (the bank row already moved the bank's), and files the bank row as
    a transfer when it has no category yet, so it never counts as spending.
    """
    row = (
        db.query(Transaction)
        .filter(Transaction.id == transaction_id, Transaction.user_id == user.id)
        .first()
    )
    if row is None:
        raise LookupError("Transaction not found")
    bank = db.query(Account).filter(Account.id == row.account_id, Account.user_id == user.id).first()
    if bank is None or not bank.plaid_account_id or is_capital(bank):
        raise InvestmentError("Only a withdrawal from a bank-linked account can be added. Use Transfer for anything else.")
    if row.amount >= 0:
        raise InvestmentError("Only money leaving the bank can be added as a deposit.")
    split = db.query(Transaction.id).filter(
        Transaction.id == row.id, Transaction.id.in_(split_parent_ids(user.id)),
    ).first()
    if split is not None:
        raise InvestmentError("A split transaction cannot be added as a deposit. Remove the split first.")
    if db.query(Transfer.id).filter(Transfer.source_transaction_id == row.id).first() is not None:
        raise InvestmentError("This withdrawal has already been added to an account.")
    chosen = check_year(row.transaction_date, year, years_for_row(row))

    amount = -_money(row.amount)
    transfer = Transfer(
        user_id=user.id,
        from_account_id=bank.id,
        to_account_id=account.id,
        amount=amount,
        transfer_date=row.transaction_date,
        note=(row.description or None),
        contribution_year=chosen if chosen != row.transaction_date.year else None,
        source_transaction_id=row.id,
    )
    db.add(transfer)
    account.balance = Account.balance + amount
    if row.category_id is None:
        # Set directly rather than through the ledger: a category change moves
        # no balance, and this way the row and the transfer commit together.
        row.category_id = _transfer_category(db, user.id).id
        row.category_source = SOURCE_USER
    db.commit()
    db.refresh(transfer)
    logger.info("capital_deposit_added %s", kv(user_id=user.id, account_id=account.id, transfer_id=transfer.id))
    return transfer


def set_contribution_year(db: Session, user: User, account: Account, transfer_id: int, year: int) -> Transfer:
    transfer = (
        db.query(Transfer)
        .filter(Transfer.id == transfer_id, Transfer.user_id == user.id, Transfer.to_account_id == account.id)
        .first()
    )
    if transfer is None:
        raise LookupError("Deposit not found")
    row = (
        db.query(Transaction)
        .filter(Transaction.id == transfer.source_transaction_id, Transaction.user_id == user.id)
        .first()
        if transfer.source_transaction_id is not None else None
    )
    chosen = check_year(transfer.transfer_date, year, years_for_row(row) if row is not None else None)
    transfer.contribution_year = chosen if chosen != transfer.transfer_date.year else None
    db.commit()
    db.refresh(transfer)
    return transfer


def remove_movement(db: Session, user: User, account: Account, transfer_id: int) -> None:
    """Undo a deposit or withdrawal of this account.

    The other side's balance moves back only when it has no bank row for the
    move: a bank-linked account's balance is the bank's, and its row stays.
    """
    transfer = (
        db.query(Transfer)
        .filter(Transfer.id == transfer_id, Transfer.user_id == user.id)
        .filter((Transfer.to_account_id == account.id) | (Transfer.from_account_id == account.id))
        .first()
    )
    if transfer is None:
        raise LookupError("Deposit not found")
    reverse_transfer_balances(db, transfer)
    db.delete(transfer)
    db.commit()


def add_payroll_contribution(
    db: Session, user: User, account: Account, amount: Decimal, contributed_on: date, kind: str,
) -> PayrollContribution:
    """Record money that went into a 401(k) without passing through a bank account."""
    if account.investment_kind != PAYROLL_KIND:
        raise InvestmentError("Only a 401(k) takes contributions straight from your pay.")
    amount = _money(amount)
    if amount <= 0:
        raise InvestmentError("Enter an amount above zero.")
    if contributed_on > user_today(user):
        raise InvestmentError("Record it once it has been made: the date is in the future.")
    if kind not in ("own", "employer"):
        raise InvestmentError("A contribution is yours or your employer's.")
    contribution = PayrollContribution(
        user_id=user.id, account_id=account.id, amount=amount, contributed_on=contributed_on, kind=kind,
    )
    db.add(contribution)
    account.balance = Account.balance + amount
    invalidate_snapshots_on_or_after(db, user.id, account.id, contributed_on)
    db.commit()
    db.refresh(contribution)
    return contribution


def remove_payroll_contribution(db: Session, user: User, account: Account, contribution_id: int) -> None:
    contribution = (
        db.query(PayrollContribution)
        .filter(
            PayrollContribution.id == contribution_id, PayrollContribution.user_id == user.id,
            PayrollContribution.account_id == account.id,
        )
        .first()
    )
    if contribution is None:
        raise LookupError("Contribution not found")
    if is_counted(account, created_at=contribution.created_at):
        account.balance = Account.balance - _money(contribution.amount)
    invalidate_snapshots_on_or_after(db, user.id, account.id, contribution.contributed_on)
    db.delete(contribution)
    db.commit()


def reverse_transfer_balances(db: Session, transfer: Transfer) -> None:
    """Move both balances back for a transfer about to be deleted.

    A side whose bank has sent a balance since is left alone: that figure
    replaced the transfer's effect (`services.bank_balance`).
    """
    amount = _money(transfer.amount)
    source = db.query(Account).filter(Account.id == transfer.from_account_id).first()
    target = db.query(Account).filter(Account.id == transfer.to_account_id).first()
    if source is not None and transfer.source_transaction_id is None and is_counted(source, created_at=transfer.created_at):
        source.balance = Account.balance + amount
    if target is not None and is_counted(target, created_at=transfer.created_at):
        target.balance = Account.balance - amount


def add_trade(
    db: Session, user: User, account: Account, symbol: str, amount: Decimal, traded_on: date, side: str,
) -> InvestmentTrade:
    symbol = (symbol or "").strip().upper()
    if not SYMBOL.fullmatch(symbol):
        raise InvestmentError("Enter the fund's ticker, like SPY or FXAIX.")
    amount = _money(amount)
    if amount <= 0:
        raise InvestmentError("Enter an amount above zero.")
    if side not in ("buy", "sell"):
        raise InvestmentError("A trade is a buy or a sale.")
    if side == "sell":
        held = sum(
            (_money(t.amount) for t in db.query(InvestmentTrade).filter(
                InvestmentTrade.account_id == account.id, InvestmentTrade.symbol == symbol,
            ).all()),
            ZERO,
        )
        if amount > held:
            raise InvestmentError(f"You have ${held:,.2f} of your money in {symbol}, so at most that can move back to cash.")
    trade = InvestmentTrade(
        user_id=user.id,
        account_id=account.id,
        symbol=symbol,
        amount=amount if side == "buy" else -amount,
        traded_on=traded_on,
    )
    db.add(trade)
    db.commit()
    db.refresh(trade)
    return trade


def delete_trade(db: Session, user: User, account: Account, trade_id: int) -> None:
    trade = (
        db.query(InvestmentTrade)
        .filter(InvestmentTrade.id == trade_id, InvestmentTrade.user_id == user.id, InvestmentTrade.account_id == account.id)
        .first()
    )
    if trade is None:
        raise LookupError("Trade not found")
    db.delete(trade)
    db.commit()


# ─── "Cash not invested yet" ────────────────────────────────────────────────
def check_idle_cash(db: Session, user: User, send) -> int:
    """Push once when a capital account's cash has sat uninvested for a week.

    Same rule as low-balance alerts: once per episode. The date is cleared when
    the cash is invested, so the next deposit that sits is announced again.
    """
    from services import user_preferences

    if not user_preferences.alerts_enabled(db, user.id, "idle_cash"):
        # Nothing is marked, so switching it on announces what is still idle.
        return 0
    today = user_today(user)
    sent = 0
    for account in capital_accounts(db, user.id):
        summary = summarize(db, user, account, today=today)
        since = summary.idle_cash_since
        if since is None:
            if account.idle_cash_notified_on is not None:
                account.idle_cash_notified_on = None
                db.commit()
            continue
        if account.idle_cash_notified_on is not None and account.idle_cash_notified_on >= since:
            continue
        if (today - since).days < IDLE_CASH_DAYS:
            continue
        previous = account.idle_cash_notified_on
        account.idle_cash_notified_on = today
        db.commit()
        delivered = send(
            db,
            user.id,
            f"${summary.cash:,.2f} in {account.name} isn't invested yet",
            f"It has been cash since {since:%b} {since.day}. Record the buy in Fintrack once you invest it.",
            url=f"/investments/{account.id}",
            tag=f"idle-cash-{account.id}",
        )
        if delivered == 0:
            # There are devices and none got it: not sent, so try again later.
            account.idle_cash_notified_on = previous
            db.commit()
            continue
        sent += 1
    return sent


def check_all_idle_cash(db: Session, send) -> dict:
    """Every user with a capital account. Used by the nightly balance check."""
    user_ids = sorted({
        row[0] for row in db.query(Account.user_id).filter(Account.type == CAPITAL_TYPE).all()
    })
    sent = failed = 0
    for user_id in user_ids:
        owner = db.query(User).filter(User.id == user_id).first()
        if owner is None:
            continue
        try:
            sent += check_idle_cash(db, owner, send)
        except Exception:
            db.rollback()
            failed += 1
            logger.exception("idle_cash_check_failed %s", kv(user_id=user_id))
    return {"users": len(user_ids), "alerts": sent, "failed": failed}
