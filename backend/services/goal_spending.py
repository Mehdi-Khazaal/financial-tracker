"""Paying for purchases from a goal.

The only writer of `goal_spends` and the tables under it, and the place every
other change to set-aside money takes its lock and its idea of "free" from.

**Two separate facts are kept.** What a purchase was *for* (`GoalSpend.amount`,
counted as used) and which set-aside money it used up (`GoalSpendSource`). A
$2,500 flight on a goal holding $2,000 is $2,500 of the trip, covered by $2,000.
Nothing here creates money or moves a balance: the purchase is already in the
ledger, and it still counts in its month and its budget.

**Money that comes back** (undo, a matched refund, a purchase that got smaller)
goes back to being set aside, in the accounts it came from, but never more than
an account has free. What does not fit is reported, not invented.

**Cash owed to a card is not free.** A purchase on a credit card uses the goal's
money, but the cash is still in the bank until the card is paid. `card_holds`
works out how much, from the payments that reached the card since.

Every operation locks in the same order: the user's row (one goal change at a
time per user), then transactions, accounts, goals, allocations, each by id.
SQLite has no row locks, so amounts are also written with compare-and-set and
pairs are held by unique constraints.
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal
from typing import Callable, Iterable, Mapping, Optional, Sequence

from sqlalchemy import and_, func
from sqlalchemy.orm import Session, aliased, joinedload, selectinload
from sqlalchemy.orm.attributes import set_committed_value

from models.auth import User
from models.database import (
    Account,
    CollectionTransaction,
    GoalSpend,
    GoalSpendRefund,
    GoalSpendReturn,
    GoalSpendSource,
    PaycheckLine,
    SavingsGoal,
    SavingsGoalAllocation,
    Transaction,
    Transfer,
    utc_now,
)
from services.balance_snapshots import TRANSFER_MATCH_DAYS
from services.classification import Lookups, classify, load_lookups
from services.merchants import merchant_key

ZERO = Decimal("0")
CENT = Decimal("0.01")
MILESTONES = (100, 75, 50)
# A refund is offered for this long after it lands, for purchases this old.
SUGGEST_REFUND_DAYS = 60
REFUND_WINDOW_DAYS = 180


class GoalSpendError(Exception):
    """A request that cannot be carried out, worded for the user."""

    status = 400


class GoalNotFound(GoalSpendError):
    status = 404


class GoalConflict(GoalSpendError):
    status = 409


def money(value) -> Decimal:
    return Decimal(str(value or 0)).quantize(CENT, rounding=ROUND_HALF_UP)


def dollars(value: Decimal) -> str:
    return f"${value:,.2f}"


# ─── Locks and lookups ────────────────────────────────────────────────────────
def lock(db: Session, user_id: int) -> None:
    """One change to a user's goal money at a time, taken before any other lock.

    `FOR NO KEY UPDATE`, so ordinary inserts that refer to the user carry on.
    """
    db.query(User.id).filter(User.id == user_id).with_for_update(key_share=True).first()


def _transactions(db: Session, user_id: int, ids: Iterable[int]) -> dict[int, Transaction]:
    wanted = sorted(set(ids))
    rows = (
        db.query(Transaction)
        .filter(Transaction.user_id == user_id, Transaction.id.in_(wanted))
        .order_by(Transaction.id)
        .populate_existing()
        .with_for_update()
        .all()
    )
    if len(rows) != len(wanted):
        raise GoalNotFound("Transaction not found")
    return {row.id: row for row in rows}


def _accounts(db: Session, user_id: int, ids: Iterable[int]) -> dict[int, Account]:
    wanted = sorted(set(ids))
    rows = (
        db.query(Account)
        .filter(Account.user_id == user_id, Account.id.in_(wanted))
        .order_by(Account.id)
        .populate_existing()
        .with_for_update()
        .all()
    )
    found = {row.id: row for row in rows}
    for account_id in wanted:
        if account_id not in found:
            raise GoalNotFound(f"Account {account_id} not found")
    return found


def _goal(db: Session, user_id: int, goal_id: int, *, active: bool = False) -> SavingsGoal:
    goal = (
        db.query(SavingsGoal)
        .filter(SavingsGoal.id == goal_id, SavingsGoal.user_id == user_id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if goal is None:
        raise GoalNotFound("Goal not found")
    if active and goal.archived_at is not None:
        raise GoalConflict(f"{goal.name} is archived. Restore it first.")
    return goal


def _spend(db: Session, user_id: int, goal_id: int, spend_id: int) -> GoalSpend:
    spend = (
        db.query(GoalSpend)
        .filter(GoalSpend.id == spend_id, GoalSpend.goal_id == goal_id, GoalSpend.user_id == user_id)
        .populate_existing()
        .first()
    )
    if spend is None:
        raise GoalNotFound("This purchase is not paid from the goal any more")
    return spend


# ─── Set-aside money ──────────────────────────────────────────────────────────
def _allocations(db: Session, user_id: int, goal_id: int) -> dict[int, Decimal]:
    rows = (
        db.query(SavingsGoalAllocation.account_id, SavingsGoalAllocation.amount)
        .filter(SavingsGoalAllocation.user_id == user_id, SavingsGoalAllocation.goal_id == goal_id)
        .order_by(SavingsGoalAllocation.account_id)
        .with_for_update()
        .all()
    )
    return {account_id: money(amount) for account_id, amount in rows}


def _change_allocation(db: Session, user_id: int, goal_id: int, account_id: int, delta: Decimal) -> None:
    """Move one allocation by `delta`, refusing if it changed since it was read."""
    if not delta:
        return
    db.flush()
    row = (
        db.query(SavingsGoalAllocation.id, SavingsGoalAllocation.amount)
        .filter(
            SavingsGoalAllocation.user_id == user_id,
            SavingsGoalAllocation.goal_id == goal_id,
            SavingsGoalAllocation.account_id == account_id,
        )
        .first()
    )
    if row is None:
        if delta < ZERO:
            raise GoalConflict("The money set aside changed at the same moment. Try again.")
        db.add(SavingsGoalAllocation(user_id=user_id, goal_id=goal_id, account_id=account_id, amount=delta))
        db.flush()
        return
    new = money(row.amount) + delta
    unchanged = db.query(SavingsGoalAllocation).filter(
        SavingsGoalAllocation.id == row.id, SavingsGoalAllocation.amount == row.amount,
    )
    if new < ZERO:
        done = 0
    elif new == ZERO:
        done = unchanged.delete(synchronize_session=False)
    else:
        done = unchanged.update({"amount": new}, synchronize_session=False)
    if done != 1:
        raise GoalConflict("The money set aside changed at the same moment. Try again.")
    _forget_allocations(db, goal_id)


def _forget_allocations(db: Session, goal_id: int) -> None:
    """Drop loaded copies that a direct UPDATE has made stale."""
    for loaded in list(db.identity_map.values()):
        if isinstance(loaded, SavingsGoalAllocation) and "goal_id" in loaded.__dict__ and loaded.goal_id == goal_id:
            db.expire(loaded)
        elif isinstance(loaded, SavingsGoal) and "id" in loaded.__dict__ and loaded.id == goal_id:
            db.expire(loaded, ["allocations"])


# ─── Cash held for card payments ──────────────────────────────────────────────
@dataclass(frozen=True)
class CardHold:
    spend_id: int
    goal_id: int
    account_id: int
    card_account_id: int
    amount: Decimal


def _card_payments(db: Session, user_id: int, cards: dict[int, Account], since: date) -> dict[int, list[tuple[date, Decimal]]]:
    """Money that reached each card after `since`, oldest first.

    Imported or typed payments, and transfers recorded into the card. When the
    bank has its own row for a recorded transfer, only the bank's counts. A
    refund is not a payment: it belongs to the purchase it came from.
    """
    lookups = load_lookups(db, user_id)
    matched = {
        row[0] for row in db.query(GoalSpendRefund.transaction_id).filter(GoalSpendRefund.user_id == user_id)
    }
    margin = since - timedelta(days=TRANSFER_MATCH_DAYS)
    payments: dict[int, list[tuple[date, Decimal]]] = {card_id: [] for card_id in cards}
    rows = (
        db.query(Transaction)
        .filter(
            Transaction.user_id == user_id, Transaction.account_id.in_(cards), Transaction.amount > 0,
            Transaction.transaction_date >= margin,
        )
        .all()
    )
    for tx in rows:
        if tx.id not in matched and classify(tx, lookups) in ("card-payment", "transfer"):
            payments[tx.account_id].append((tx.transaction_date, money(tx.amount)))
    transfers = (
        db.query(Transfer.to_account_id, Transfer.transfer_date, Transfer.amount)
        .filter(Transfer.user_id == user_id, Transfer.to_account_id.in_(cards), Transfer.transfer_date >= margin)
        .order_by(Transfer.transfer_date, Transfer.id)
        .all()
    )
    bank_rows = {card_id: list(found) for card_id, found in payments.items()}
    for card_id, on, amount in transfers:
        amount = money(amount)
        twin = next(
            (
                row for row in bank_rows[card_id]
                if row[1] == amount and abs((row[0] - on).days) <= TRANSFER_MATCH_DAYS
            ),
            None,
        ) if cards[card_id].plaid_account_id else None
        if twin is None:
            payments[card_id].append((on, amount))
        else:
            bank_rows[card_id].remove(twin)
    return {card_id: sorted(found) for card_id, found in payments.items()}


def card_holds(db: Session, user_id: int) -> list[CardHold]:
    """Cash used from goals that a card is still owed, by the account it sits in.

    Payments dated after a purchase bring its hold down, the oldest purchase
    first, each dollar once. All the holds on a card together never exceed what
    the card owes now, and the user can end one.
    """
    rows = (
        db.query(GoalSpendSource, GoalSpend, Transaction, Account)
        .join(GoalSpend, GoalSpend.id == GoalSpendSource.spend_id)
        .join(Transaction, Transaction.id == GoalSpend.transaction_id)
        .join(Account, Account.id == Transaction.account_id)
        .filter(
            GoalSpendSource.user_id == user_id,
            GoalSpendSource.account_id.isnot(None),
            Account.type == "credit_card",
            Transaction.amount < 0,
        )
        .order_by(Transaction.transaction_date, Transaction.id, GoalSpendSource.id)
        .all()
    )
    if not rows:
        return []
    released = _released_by_source(db, user_id)
    cards = {card.id: card for *_, card in rows}
    payments = _card_payments(db, user_id, cards, min(tx.transaction_date for _, _, tx, _ in rows))
    holds: list[CardHold] = []
    for card_id, card in cards.items():
        entries = [
            [source, spend, tx.transaction_date, money(source.amount) - released.get(source.id, ZERO)]
            for source, spend, tx, _ in rows
            if tx.account_id == card_id
        ]
        for on, amount in payments[card_id]:
            for entry in entries:
                if amount <= ZERO:
                    break
                if entry[2] < on:
                    paid = min(amount, entry[3])
                    entry[3] -= paid
                    amount -= paid
        live = [entry for entry in entries if entry[1].card_paid_at is None and entry[3] > ZERO]
        over = sum((entry[3] for entry in live), ZERO) - max(ZERO, -money(card.balance))
        for entry in live:
            if over <= ZERO:
                break
            cut = min(over, entry[3])
            entry[3] -= cut
            over -= cut
        holds.extend(
            CardHold(spend.id, spend.goal_id, source.account_id, card_id, amount)
            for source, spend, _, amount in live
            if amount > ZERO
        )
    return holds


def held_by_account(db: Session, user_id: int) -> dict[int, Decimal]:
    held: dict[int, Decimal] = defaultdict(lambda: ZERO)
    for hold in card_holds(db, user_id):
        held[hold.account_id] += hold.amount
    return dict(held)


def mark_held(db: Session, user_id: int, accounts: Iterable[Account]) -> None:
    """Put the held cash on each account, for the response."""
    held = held_by_account(db, user_id)
    for account in accounts:
        account.held_for_cards = held.get(account.id, ZERO)


def free_capacity(db: Session, user_id: int, account_id: Optional[int]) -> Decimal:
    """What an account holds that is neither set aside for a goal nor owed to a card."""
    if account_id is None:
        return ZERO
    db.flush()
    balance = db.query(Account.balance).filter(Account.id == account_id, Account.user_id == user_id).scalar()
    promised = (
        db.query(func.sum(SavingsGoalAllocation.amount))
        .filter(SavingsGoalAllocation.user_id == user_id, SavingsGoalAllocation.account_id == account_id)
        .scalar()
    )
    return money(balance) - money(promised) - held_by_account(db, user_id).get(account_id, ZERO)


# ─── Sources and refunds ──────────────────────────────────────────────────────
def _released_by_source(db: Session, user_id: int) -> dict[int, Decimal]:
    rows = (
        db.query(GoalSpendReturn.source_id, func.sum(GoalSpendReturn.released))
        .filter(GoalSpendReturn.user_id == user_id)
        .group_by(GoalSpendReturn.source_id)
        .all()
    )
    return {source_id: money(total) for source_id, total in rows}


def _sources(db: Session, spend: GoalSpend) -> list[GoalSpendSource]:
    return (
        db.query(GoalSpendSource)
        .filter(GoalSpendSource.spend_id == spend.id)
        .order_by(GoalSpendSource.id)
        .all()
    )


def _refunds(db: Session, spend: GoalSpend) -> list[GoalSpendRefund]:
    return (
        db.query(GoalSpendRefund)
        .filter(GoalSpendRefund.spend_id == spend.id)
        .order_by(GoalSpendRefund.id)
        .all()
    )


def _returns(db: Session, **by) -> list[GoalSpendReturn]:
    return db.query(GoalSpendReturn).filter_by(**by).order_by(GoalSpendReturn.id).all()


def _still_covered(db: Session, spend: GoalSpend) -> list[tuple[GoalSpendSource, Decimal]]:
    """Each source with what it still covers: its amount less what refunds released."""
    out = []
    for source in _sources(db, spend):
        released = sum((money(r.released) for r in _returns(db, source_id=source.id)), ZERO)
        out.append((source, money(source.amount) - released))
    return out


@dataclass
class Returned:
    """What went back to being set aside in one account, and what could not."""

    account_id: Optional[int]
    account_name: str
    restored: Decimal
    not_restored: Decimal


@dataclass
class ReturnSummary:
    goal: Optional[SavingsGoal] = None
    lines: list[Returned] = field(default_factory=list)

    @property
    def restored(self) -> Decimal:
        return sum((line.restored for line in self.lines), ZERO)

    @property
    def not_restored(self) -> Decimal:
        return sum((line.not_restored for line in self.lines), ZERO)


def _restore(db: Session, goal: SavingsGoal, account_id: Optional[int], wanted: Decimal) -> Decimal:
    """Set up to `wanted` aside again; returns how much fit. An archived goal takes nothing."""
    if account_id is None or goal.archived_at is not None or wanted <= ZERO:
        return ZERO
    fits = max(ZERO, min(wanted, free_capacity(db, goal.user_id, account_id)))
    if fits:
        _change_allocation(db, goal.user_id, goal.id, account_id, fits)
    return fits


def _account_name(source: GoalSpendSource) -> str:
    return source.account.name if source.account else "a deleted account"


def _release(
    db: Session, goal: SavingsGoal, spend: GoalSpend, amount: Decimal,
    write: Callable[[GoalSpendSource, Decimal, Decimal], None],
) -> list[Returned]:
    """Take `amount` off what the sources cover and set it aside again.

    `write(source, released, restored)` records it, adding to what it recorded
    before. Money goes back where there is room first; what fits nowhere is
    released all the same. The hold on a card falls with it, so the room is
    measured after the release is written.
    """
    covered = _still_covered(db, spend)
    where = {source.id: (source.account_id, _account_name(source)) for source, _ in covered}
    left = min(amount, sum((net for _, net in covered), ZERO))
    result: dict[int, Returned] = {}

    def record(source: GoalSpendSource, released: Decimal, restored: Decimal) -> None:
        line = result.setdefault(source.id, Returned(*where[source.id], ZERO, ZERO))
        line.restored += restored
        line.not_restored += released - restored

    after: list[tuple[GoalSpendSource, Decimal]] = []
    for source, net in covered:
        want = min(left, net)
        if want <= ZERO:
            after.append((source, net))
            continue
        write(source, want, ZERO)
        db.flush()
        restored = _restore(db, goal, where[source.id][0], want)
        write(source, restored - want, restored)
        db.flush()
        if restored:
            record(source, restored, restored)
        left -= restored
        after.append((source, net - restored))
    for source, net in after:
        rest = min(left, net)
        if rest > ZERO:
            write(source, rest, ZERO)
            record(source, rest, ZERO)
            left -= rest
    db.flush()
    return list(result.values())


def _add_refund(
    db: Session, goal: SavingsGoal, spend: GoalSpend, transaction_id: int, amount: Decimal,
    filed: Optional[tuple[Optional[int], Optional[int], Optional[str]]] = None,
) -> ReturnSummary:
    """`filed`: the category matching gave the deposit, and the category and
    source it had before."""
    refund = GoalSpendRefund(
        user_id=spend.user_id, spend_id=spend.id, transaction_id=transaction_id, amount=amount,
    )
    if filed is not None:
        refund.filed_category_id, refund.previous_category_id, refund.previous_category_source = filed
    db.add(refund)
    db.flush()
    rows: dict[int, GoalSpendReturn] = {}

    def write(source: GoalSpendSource, released: Decimal, restored: Decimal) -> None:
        row = rows.get(source.id)
        if row is None:
            row = rows[source.id] = GoalSpendReturn(
                user_id=spend.user_id, refund_id=refund.id, source_id=source.id, released=ZERO, restored=ZERO,
            )
            db.add(row)
        row.released = money(row.released) + released
        row.restored = money(row.restored) + restored

    lines = _release(db, goal, spend, amount, write)
    for row in rows.values():
        if not money(row.released):
            db.delete(row)
    db.flush()
    db.expire(spend)
    return ReturnSummary(goal, lines)


def _remove_refund(
    db: Session, goal: SavingsGoal, spend: GoalSpend, refund: GoalSpendRefund, *, keep_category: bool = False,
) -> None:
    """The refund no longer belongs here: used goes back up, and what it had
    put back is taken off the goal again, as far as it is still there."""
    for row in _returns(db, refund_id=refund.id):
        source = db.get(GoalSpendSource, row.source_id)
        restored = money(row.restored)
        taken = ZERO
        if restored and source.account_id is not None:
            taken = min(restored, _allocations(db, goal.user_id, goal.id).get(source.account_id, ZERO))
            _change_allocation(db, goal.user_id, goal.id, source.account_id, -taken)
        db.delete(row)
        db.flush()
        # Whatever the goal has since used elsewhere cannot cover this too.
        _shrink_source(db, source, restored - taken)
    _drop_refund(db, refund, keep_category=keep_category)
    db.expire(spend)


def _drop_refund(db: Session, refund: GoalSpendRefund, *, keep_category: bool = False) -> None:
    """Delete the link. If matching it filed the deposit under the purchase's
    category, the deposit gets back the one it had, unless the user has filed
    it since. While another refund still counts the deposit, that one keeps
    the memory instead."""
    from services.ledger import LedgerService

    filed, previous = refund.filed_category_id, refund.previous_category_id
    source = refund.previous_category_source
    tx, user_id = refund.transaction, refund.user_id
    db.delete(refund)
    db.flush()
    if keep_category or filed is None or tx is None or tx.category_id != filed or tx.splits:
        return
    other = (
        db.query(GoalSpendRefund)
        .filter(GoalSpendRefund.transaction_id == tx.id, GoalSpendRefund.user_id == user_id)
        .order_by(GoalSpendRefund.id)
        .first()
    )
    if other is not None:
        other.filed_category_id, other.previous_category_id = filed, previous
        other.previous_category_source = source
        db.flush()
        return
    LedgerService(db).stage_update(user_id, tx.id, {"category_id": previous})
    tx.category_source = source if previous is not None else None
    db.flush()


def category_chosen(db: Session, tx: Transaction) -> None:
    """The user filed this row: a refund taken off later leaves it alone."""
    db.query(GoalSpendRefund).filter(
        GoalSpendRefund.transaction_id == tx.id, GoalSpendRefund.user_id == tx.user_id,
        GoalSpendRefund.filed_category_id.isnot(None),
    ).update({"filed_category_id": None}, synchronize_session="fetch")


def _shrink_source(db: Session, source: GoalSpendSource, by: Decimal) -> None:
    if by <= ZERO:
        return
    left = money(source.amount) - by
    if left > ZERO:
        source.amount = left
    else:
        db.delete(source)
    db.flush()


# ─── Progress ─────────────────────────────────────────────────────────────────
@dataclass(frozen=True)
class Figures:
    """Where one goal stands. The one definition of progress on the server."""

    target: Decimal
    set_aside: Decimal
    used: Decimal
    is_emergency_fund: bool
    spend_count: int = 0
    review_count: int = 0

    @property
    def progress(self) -> Decimal:
        # An emergency fund that was used has to be filled again, so money used
        # is never progress there.
        return self.set_aside if self.is_emergency_fund else self.used + self.set_aside

    @property
    def remaining(self) -> Decimal:
        return max(ZERO, self.target - self.progress)


def figures(db: Session, user_id: int, goals: Sequence[SavingsGoal]) -> dict[int, Figures]:
    """Where each goal stands, from `goals` with their allocations loaded."""
    ids = [goal.id for goal in goals]
    spent: dict[int, tuple[Decimal, int, int]] = {}
    refunded: dict[int, Decimal] = {}
    if ids:
        for goal_id, amount, needs_review in (
            db.query(GoalSpend.goal_id, GoalSpend.amount, GoalSpend.needs_review)
            .filter(GoalSpend.user_id == user_id, GoalSpend.goal_id.in_(ids))
        ):
            total, count, review = spent.get(goal_id, (ZERO, 0, 0))
            spent[goal_id] = (total + money(amount), count + 1, review + int(bool(needs_review)))
    if spent:
        refunded = {
            goal_id: money(total)
            for goal_id, total in db.query(GoalSpend.goal_id, func.sum(GoalSpendRefund.amount))
            .join(GoalSpendRefund, GoalSpendRefund.spend_id == GoalSpend.id)
            .filter(GoalSpend.user_id == user_id, GoalSpend.goal_id.in_(ids))
            .group_by(GoalSpend.goal_id)
        }
    out = {}
    for goal in goals:
        total, count, review = spent.get(goal.id, (ZERO, 0, 0))
        out[goal.id] = Figures(
            target=money(goal.target_amount),
            set_aside=sum((money(a.amount) for a in goal.allocations), ZERO),
            used=total - refunded.get(goal.id, ZERO),
            is_emergency_fund=bool(goal.is_emergency_fund),
            spend_count=count,
            review_count=review,
        )
    return out


def milestone_reached(current: Decimal, target: Decimal) -> int:
    """The highest milestone (percent of target) the goal currently sits at, or 0."""
    if target <= 0:
        return 0
    pct = current / target * 100
    for level in MILESTONES:
        if pct >= level:
            return level
    return 0


def _lower_milestone(db: Session, goal: SavingsGoal) -> None:
    """Falling below a level re-arms it, so climbing past it again is news."""
    db.flush()
    db.expire(goal, ["allocations"])
    state = figures(db, goal.user_id, [goal])[goal.id]
    reached = milestone_reached(state.progress, state.target)
    if reached < (goal.milestone_notified or 0):
        goal.milestone_notified = reached
        db.flush()


# ─── Set aside, archive, restore ──────────────────────────────────────────────
def set_allocations(db: Session, user_id: int, goal_id: int, wanted: Sequence[tuple[int, Decimal]]) -> SavingsGoal:
    """Replace what a goal has set aside. No commit."""
    lock(db, user_id)
    amounts: dict[int, Decimal] = {}
    for account_id, amount in wanted:
        if amount > ZERO:
            amounts[account_id] = amounts.get(account_id, ZERO) + money(amount)
    accounts = _accounts(db, user_id, amounts)
    goal = _goal(db, user_id, goal_id, active=True)
    current = _allocations(db, user_id, goal_id)
    held = held_by_account(db, user_id)
    for account_id, amount in amounts.items():
        account = accounts[account_id]
        if account.type == "credit_card":
            raise GoalSpendError(f"{account.name} is a credit card. Money can only be set aside from cash you hold.")
        others = (
            db.query(func.sum(SavingsGoalAllocation.amount))
            .filter(
                SavingsGoalAllocation.user_id == user_id,
                SavingsGoalAllocation.account_id == account_id,
                SavingsGoalAllocation.goal_id != goal_id,
            )
            .scalar()
        )
        kept = held.get(account_id, ZERO)
        available = money(account.balance) - money(others) - kept
        # Keeping or lowering an amount is always allowed, even when the
        # account has since dropped below what is promised from it.
        if amount > available and amount > current.get(account_id, ZERO):
            why = "balance minus other goals and card payments" if kept else "balance minus other goals"
            raise GoalSpendError(f"Only ${available:.2f} available in '{account.name}' ({why})")
    for account_id in sorted(set(current) | set(amounts)):
        _change_allocation(
            db, user_id, goal_id, account_id, amounts.get(account_id, ZERO) - current.get(account_id, ZERO),
        )
    return goal


def link_collection(db: Session, user_id: int, goal_id: Optional[int], collection_id: Optional[int]) -> None:
    """Check that the user may link this collection to this goal."""
    if collection_id is None:
        return
    from services.collections import CollectionNotFound, owned_collection

    try:
        collection = owned_collection(db, user_id, collection_id)
    except CollectionNotFound:
        raise GoalNotFound("Collection not found")
    other = (
        db.query(SavingsGoal)
        .filter(SavingsGoal.collection_id == collection_id, SavingsGoal.id != (goal_id or 0))
        .first()
    )
    if other is not None:
        raise GoalConflict(f"{collection.name} is already linked to {other.name}.")


def next_priority(db: Session, user_id: int) -> int:
    highest = db.query(func.max(SavingsGoal.priority)).filter(SavingsGoal.user_id == user_id).scalar()
    return (highest or 0) + 1


def archive(db: Session, user_id: int, goal_id: int) -> SavingsGoal:
    """Put a goal away. What it had set aside becomes free, and it leaves the
    paycheck plan; what it paid for keeps its label. No commit."""
    lock(db, user_id)
    goal = _goal(db, user_id, goal_id)
    if goal.archived_at is None:
        db.query(SavingsGoalAllocation).filter(
            SavingsGoalAllocation.goal_id == goal.id, SavingsGoalAllocation.user_id == user_id,
        ).delete(synchronize_session=False)
        for line in db.query(PaycheckLine).filter(PaycheckLine.goal_id == goal.id, PaycheckLine.user_id == user_id):
            db.delete(line)
        goal.archived_at = utc_now()
        db.flush()
        _forget_allocations(db, goal.id)
    return goal


def restore(db: Session, user_id: int, goal_id: int) -> SavingsGoal:
    """Bring an archived goal back, at the end of the order. No commit.

    Its money was freed when it was archived and may be promised elsewhere by
    now, so nothing is set aside again until the user does it.
    """
    lock(db, user_id)
    goal = _goal(db, user_id, goal_id)
    if goal.archived_at is not None:
        goal.priority = next_priority(db, user_id)
        goal.archived_at = None
        db.flush()
        _lower_milestone(db, goal)
    return goal


def remove(db: Session, user_id: int, goal_id: int) -> None:
    """Delete a goal that never paid for anything; archive one that did. No commit."""
    lock(db, user_id)
    goal = _goal(db, user_id, goal_id)
    if db.query(GoalSpend.id).filter(GoalSpend.goal_id == goal.id).first() is not None:
        archive(db, user_id, goal_id)
    else:
        db.delete(goal)
        db.flush()


# ─── Paying from a goal ───────────────────────────────────────────────────────
def _default_sources(allocations: Mapping[int, Decimal], amount: Decimal, paid_with: int) -> dict[int, Decimal]:
    """The account that paid gives its own set-aside money up first, because
    that cash has already left it; then the largest amounts."""
    order = sorted(allocations, key=lambda account_id: (account_id != paid_with, -allocations[account_id], account_id))
    out: dict[int, Decimal] = {}
    for account_id in order:
        part = min(amount, allocations[account_id])
        if part > ZERO:
            out[account_id] = part
            amount -= part
    return out


def pay(
    db: Session, user_id: int, goal_id: int, transaction_id: int,
    amount: Optional[Decimal] = None, sources: Optional[Sequence[tuple[int, Decimal]]] = None,
) -> tuple[GoalSpend, bool]:
    """Pay for a purchase in the ledger from a goal. No commit.

    Returns the record and whether it is new: sending the same request twice
    changes nothing the second time.
    """
    lock(db, user_id)
    tx = _transactions(db, user_id, [transaction_id])[transaction_id]
    chosen: Optional[dict[int, Decimal]] = None
    if sources is not None:
        chosen = {}
        for account_id, part in sources:
            chosen[account_id] = chosen.get(account_id, ZERO) + money(part)
    _accounts(db, user_id, chosen or ())
    goal = _goal(db, user_id, goal_id, active=True)

    existing = (
        db.query(GoalSpend).filter(GoalSpend.goal_id == goal.id, GoalSpend.transaction_id == tx.id).first()
    )
    if existing is not None:
        if amount is None or money(amount) == money(existing.amount):
            return existing, False
        raise GoalConflict(f"This purchase is already paid from {goal.name}. Undo that first to change the amount.")

    if classify(tx, load_lookups(db, user_id)) != "expense":
        raise GoalSpendError("Only a purchase can be paid from a goal, not money in, a transfer or an investment.")
    cost = abs(money(tx.amount))
    taken = money(db.query(func.sum(GoalSpend.amount)).filter(GoalSpend.transaction_id == tx.id).scalar())
    room = cost - taken
    if room <= ZERO:
        raise GoalConflict("This purchase is already paid from goals in full.")
    amount = room if amount is None else money(amount)
    if amount <= ZERO:
        raise GoalSpendError("Amount must be positive")
    if amount > room:
        raise GoalSpendError(f"Only {dollars(room)} of this purchase is left to pay from a goal.")

    allocations = _allocations(db, user_id, goal.id)
    if chosen is None:
        chosen = _default_sources(allocations, amount, tx.account_id)
    if sum(chosen.values(), ZERO) > amount:
        raise GoalSpendError("The money used is more than the amount paid from the goal.")
    for account_id, part in chosen.items():
        have = allocations.get(account_id, ZERO)
        if part > have:
            raise GoalConflict(f"Only {dollars(have)} is set aside there for {goal.name} now.")

    spend = GoalSpend(user_id=user_id, goal_id=goal.id, transaction_id=tx.id, amount=amount)
    db.add(spend)
    db.flush()
    for account_id in sorted(chosen):
        _change_allocation(db, user_id, goal.id, account_id, -chosen[account_id])
        db.add(GoalSpendSource(user_id=user_id, spend_id=spend.id, account_id=account_id, amount=chosen[account_id]))
    db.flush()
    _changed(db, tx)
    _lower_milestone(db, goal)
    return spend, True


def pay_by_hand(
    db: Session, user_id: int, goal_id: int, *, account_id: int, amount: Decimal, description: Optional[str],
    on: date, category_id: Optional[int] = None, sources: Optional[Sequence[tuple[int, Decimal]]] = None,
) -> GoalSpend:
    """Record a purchase on an account no bank feeds, and pay it from the goal.

    One transaction: the entry, its balance effect and the goal change land
    together or not at all. No commit.
    """
    from services.ledger import LedgerService

    amount = money(amount)
    lock(db, user_id)
    goal = db.query(SavingsGoal).filter(SavingsGoal.id == goal_id, SavingsGoal.user_id == user_id).first()
    if goal is None:
        raise GoalNotFound("Goal not found")
    if amount <= ZERO:
        raise GoalSpendError("Amount must be positive")
    account = db.query(Account).filter(Account.id == account_id, Account.user_id == user_id).first()
    if account is None:
        raise GoalNotFound("Account not found")
    if account.bank_linked:
        raise GoalConflict(
            f"{account.name} is connected to your bank, so this purchase will arrive on its own. "
            "Pay it from the goal then."
        )
    if sources is None:
        have = _allocations(db, user_id, goal_id).get(account_id)
        if have is None:
            raise GoalNotFound("No allocation found for this account on this goal")
        if amount > have:
            raise GoalSpendError(f"Only ${have:.2f} allocated from this account")
        sources = [(account_id, amount)]
    tx = LedgerService(db).stage_transaction(user_id, {
        "account_id": account_id,
        "amount": -amount,
        "description": description or f"Spent from {goal.name}",
        "transaction_date": on,
        **({"category_id": category_id} if category_id is not None else {}),
    })
    return pay(db, user_id, goal_id, tx.id, amount, sources)[0]


def _undo(db: Session, goal: SavingsGoal, spend: GoalSpend) -> ReturnSummary:
    """Take the purchase off the goal. A refund already put its part back, so
    only the rest of each source is due."""
    due = []
    for source in _sources(db, spend):
        back = sum((money(r.restored) for r in _returns(db, source_id=source.id)), ZERO)
        due.append((source.account_id, _account_name(source), money(source.amount) - back))
    transaction_id = spend.transaction_id
    refunds = _refunds(db, spend)
    refunded_by = [refund.transaction_id for refund in refunds]
    # Removed first: the hold on a card ends with it, which frees the room the
    # money goes back into.
    for refund in refunds:
        for row in _returns(db, refund_id=refund.id):
            db.delete(row)
        db.flush()
        _drop_refund(db, refund)
    for source in _sources(db, spend):
        db.delete(source)
    db.delete(spend)
    db.flush()
    summary = ReturnSummary(goal)
    for account_id, name, wanted in due:
        if wanted > ZERO:
            fits = _restore(db, goal, account_id, wanted)
            summary.lines.append(Returned(account_id, name, fits, wanted - fits))
    _changed(db, *(db.get(Transaction, tx_id) for tx_id in [transaction_id, *refunded_by]))
    _lower_milestone(db, goal)
    return summary


def undo(db: Session, user_id: int, goal_id: int, spend_id: int) -> tuple[ReturnSummary, int]:
    """Undo a payment from a goal; returns what went back and the purchase's id. No commit."""
    lock(db, user_id)
    spend = _spend(db, user_id, goal_id, spend_id)
    transaction_id = spend.transaction_id
    _transactions(db, user_id, [transaction_id, *(refund.transaction_id for refund in _refunds(db, spend))])
    goal = _goal(db, user_id, goal_id)
    return _undo(db, goal, _spend(db, user_id, goal_id, spend_id)), transaction_id


def _changed(db: Session, *transactions: Optional[Transaction]) -> None:
    for tx in transactions:
        if tx is not None:
            db.expire(tx, ["goal_spends", "goal_refunds"])


# ─── Refunds ──────────────────────────────────────────────────────────────────
def _refundable(back: Transaction, lookups: Lookups) -> tuple[Decimal, bool]:
    """How much of a deposit can be a refund, and whether it still has to be
    filed under a spending category. Of a split one, only the parts that are."""
    if back.splits:
        lines = (line for line in back.splits if lookups.category_types.get(line.category_id) == "expense")
        return sum((money(line.amount) for line in lines), ZERO), False
    return money(back.amount), classify(back, lookups) != "refund"


def match_refund(
    db: Session, user_id: int, goal_id: int, spend_id: int, refund_transaction_id: int,
    amount: Optional[Decimal] = None,
) -> ReturnSummary:
    """The user says this money back belongs to that purchase. No commit."""
    from services.ledger import LedgerService

    lock(db, user_id)
    spend = _spend(db, user_id, goal_id, spend_id)
    rows = _transactions(db, user_id, [refund_transaction_id, spend.transaction_id])
    back, purchase = rows[refund_transaction_id], rows[spend.transaction_id]
    goal = _goal(db, user_id, goal_id)
    refunds = _refunds(db, spend)
    if any(refund.transaction_id == back.id for refund in refunds):
        return ReturnSummary(goal)

    lookups = load_lookups(db, user_id)
    if classify(back, lookups) not in ("refund", "card-payment", "income"):
        raise GoalSpendError("Only money that came back to you can be a refund.")
    whole, unfiled = _refundable(back, lookups)
    if whole <= ZERO:
        raise GoalSpendError("No part of this deposit is filed under a spending category. File the refunded part first.")
    credit = whole - money(
        db.query(func.sum(GoalSpendRefund.amount)).filter(GoalSpendRefund.transaction_id == back.id).scalar()
    )
    open_amount = money(spend.amount) - sum((money(refund.amount) for refund in refunds), ZERO)
    most = min(credit, open_amount)
    if most <= ZERO:
        raise GoalConflict("This is already refunded in full.")
    amount = most if amount is None else money(amount)
    if amount <= ZERO:
        raise GoalSpendError("Amount must be positive")
    if amount > most:
        raise GoalSpendError(f"At most {dollars(most)} of this refund can come off this purchase.")
    before = None
    if unfiled:
        # Filed under no category, money back on a card reads as a card payment
        # and in a bank account as income. It comes off spending only under the
        # purchase's own category. That files the whole deposit, so all of it
        # has to be the refund.
        if amount < whole:
            raise GoalSpendError(
                f"Only {dollars(amount)} of this {dollars(whole)} deposit would be a refund for this goal. "
                "Give the deposit a spending category first, or split it."
            )
        if lookups.category_types.get(purchase.category_id) != "expense":
            raise GoalSpendError("Give the purchase a category first, so its refund can come off the same one.")
        before = (purchase.category_id, back.category_id, back.category_source)
        LedgerService(db).stage_update(user_id, back.id, {"category_id": purchase.category_id})
    summary = _add_refund(db, goal, spend, back.id, amount, before)
    _changed(db, back, purchase)
    return summary


def unmatch_refund(db: Session, user_id: int, goal_id: int, spend_id: int, refund_id: int) -> int:
    """Returns the deposit's id. No commit."""
    lock(db, user_id)
    spend = _spend(db, user_id, goal_id, spend_id)
    refund = next((r for r in _refunds(db, spend) if r.id == refund_id), None)
    if refund is None:
        raise GoalNotFound("Refund not found")
    deposit = refund.transaction_id
    rows = _transactions(db, user_id, [deposit, spend.transaction_id])
    goal = _goal(db, user_id, goal_id)
    _remove_refund(db, goal, spend, refund)
    _changed(db, *rows.values())
    _lower_milestone(db, goal)
    return deposit


def set_card_paid(db: Session, user_id: int, goal_id: int, card_account_id: int, paid: bool) -> SavingsGoal:
    """The user says this card is already paid for what the goal bought on it. No commit."""
    lock(db, user_id)
    _accounts(db, user_id, [card_account_id])
    goal = _goal(db, user_id, goal_id)
    held = {hold.spend_id for hold in card_holds(db, user_id) if hold.card_account_id == card_account_id}
    spends = (
        db.query(GoalSpend)
        .join(Transaction, Transaction.id == GoalSpend.transaction_id)
        .filter(GoalSpend.goal_id == goal.id, Transaction.account_id == card_account_id)
    )
    for spend in spends:
        if not paid:
            spend.card_paid_at = None
        elif spend.id in held:
            spend.card_paid_at = utc_now()
    db.flush()
    return goal


def mark_reviewed(db: Session, user_id: int, goal_id: int, spend_id: int) -> GoalSpend:
    lock(db, user_id)
    spend = _spend(db, user_id, goal_id, spend_id)
    spend.needs_review = False
    db.flush()
    return spend


# ─── What the ledger tells us ─────────────────────────────────────────────────
# The caller holds `lock` already: the ledger and every Plaid path take it
# before they touch a row.
def _spends_of(db: Session, tx: Transaction) -> list[GoalSpend]:
    """What goals paid of a purchase, newest first."""
    return (
        db.query(GoalSpend)
        .filter(GoalSpend.transaction_id == tx.id, GoalSpend.user_id == tx.user_id)
        .order_by(GoalSpend.id.desc())
        .all()
    )


def _refunds_of(db: Session, tx: Transaction) -> list[GoalSpendRefund]:
    return (
        db.query(GoalSpendRefund)
        .filter(GoalSpendRefund.transaction_id == tx.id, GoalSpendRefund.user_id == tx.user_id)
        .order_by(GoalSpendRefund.id.desc())
        .all()
    )


def linked_imports(db: Session, user_id: int) -> list[Transaction]:
    """Imported rows that a goal paid for or was refunded by, for a bulk delete."""
    ids = {
        row[0]
        for model in (GoalSpend, GoalSpendRefund)
        for row in db.query(model.transaction_id).filter(model.user_id == user_id)
    }
    return (
        db.query(Transaction)
        .filter(Transaction.user_id == user_id, Transaction.id.in_(ids), Transaction.plaid_tx_id.isnot(None))
        .order_by(Transaction.id)
        .with_for_update()
        .all()
    )


def before_delete(db: Session, tx: Transaction) -> None:
    """The row is about to go: give back what goals paid for it, and take back
    what it returned to them as a refund."""
    db.flush()
    spends, refunds = _spends_of(db, tx), _refunds_of(db, tx)
    if not spends and not refunds:
        return
    _lock_accounts_of(db, tx.user_id, spends + [refund.spend for refund in refunds])
    for refund in refunds:
        goal = _goal(db, tx.user_id, refund.spend.goal_id)
        _remove_refund(db, goal, refund.spend, refund, keep_category=True)
        _lower_milestone(db, goal)
    for spend in spends:
        _undo(db, _goal(db, tx.user_id, spend.goal_id), spend)


def after_change(db: Session, tx: Transaction) -> None:
    """The row's amount or category changed. A goal never pays for more than the
    purchase costs; more than before is left for the user to add."""
    db.flush()
    spends, refunds = _spends_of(db, tx), _refunds_of(db, tx)
    if not spends and not refunds:
        return
    _lock_accounts_of(db, tx.user_id, spends + [refund.spend for refund in refunds])
    amount = money(tx.amount)
    over = sum((money(refund.amount) for refund in refunds), ZERO) - max(ZERO, amount)
    for refund in refunds:
        if over <= ZERO:
            break
        spend, had = refund.spend, money(refund.amount)
        goal = _goal(db, tx.user_id, spend.goal_id)
        keep = max(ZERO, had - over)
        over -= had - keep
        filed = (refund.filed_category_id, refund.previous_category_id, refund.previous_category_source)
        _remove_refund(db, goal, spend, refund, keep_category=keep > ZERO)
        if keep:
            _add_refund(db, goal, spend, tx.id, keep, filed)
        spend.needs_review = True
        _lower_milestone(db, goal)

    over = sum((money(spend.amount) for spend in spends), ZERO) - max(ZERO, -amount)
    for spend in spends:
        if over <= ZERO:
            break
        had = money(spend.amount)
        cut = min(had, over)
        over -= cut
        goal = _goal(db, tx.user_id, spend.goal_id)
        if cut == had:
            _undo(db, goal, spend)
        else:
            _trim(db, goal, spend, cut)
            _lower_milestone(db, goal)
    remaining = _spends_of(db, tx)
    if remaining and classify(tx, load_lookups(db, tx.user_id)) != "expense":
        for spend in remaining:
            spend.needs_review = True
    db.flush()
    _changed(db, tx)


def _trim(db: Session, goal: SavingsGoal, spend: GoalSpend, cut: Decimal) -> None:
    """The purchase got smaller. The money that covered the difference goes back."""
    # A source used up entirely is removed, and comes back if part of it could
    # not be returned after all.
    amounts = {source.id: (source.account_id, money(source.amount)) for source in _sources(db, spend)}
    rows: dict[int, Optional[GoalSpendSource]] = {source.id: source for source in _sources(db, spend)}

    def write(source: GoalSpendSource, released: Decimal, restored: Decimal) -> None:
        account_id, amount = amounts[source.id]
        amounts[source.id] = (account_id, amount := amount - released)
        row = rows[source.id]
        if amount > ZERO and row is not None:
            row.amount = amount
        elif amount > ZERO:
            rows[source.id] = row = GoalSpendSource(
                user_id=spend.user_id, spend_id=spend.id, account_id=account_id, amount=amount,
            )
            db.add(row)
        elif row is not None:
            db.delete(row)
            rows[source.id] = None

    _release(db, goal, spend, cut, write)
    spend.amount = money(spend.amount) - cut
    spend.needs_review = True
    db.flush()

    over = sum((money(refund.amount) for refund in _refunds(db, spend)), ZERO) - money(spend.amount)
    for refund in reversed(_refunds(db, spend)):
        if over <= ZERO:
            break
        less = min(over, money(refund.amount))
        over -= less
        keep = money(refund.amount) - less
        rows = _returns(db, refund_id=refund.id)
        extra = sum((money(row.released) for row in rows), ZERO) - keep
        for row in rows:
            part = min(max(ZERO, extra), money(row.released))
            if not part:
                continue
            extra -= part
            source = db.get(GoalSpendSource, row.source_id)
            left = money(row.released) - part
            if left:
                row.released, row.restored = left, min(money(row.restored), left)
            else:
                db.delete(row)
            db.flush()
            _shrink_source(db, source, part)
        if keep:
            refund.amount = keep
        else:
            _drop_refund(db, refund)
        db.flush()
    db.expire(spend)


def _lock_accounts_of(db: Session, user_id: int, spends: Iterable[GoalSpend]) -> None:
    ids = {source.account_id for spend in spends for source in spend.sources if source.account_id is not None}
    if ids:
        _accounts(db, user_id, ids)


def repoint(db: Session, old: Transaction, new: Transaction) -> None:
    """The bank replaced one row with another: the links move before the old one goes."""
    db.flush()
    for model, other in ((GoalSpend, GoalSpend.goal_id), (GoalSpendRefund, GoalSpendRefund.spend_id)):
        taken = {row[0] for row in db.query(other).filter(model.transaction_id == new.id)}
        for row in db.query(model).filter(model.transaction_id == old.id, model.user_id == old.user_id):
            if getattr(row, other.key) not in taken:
                row.transaction_id = new.id
    db.flush()
    _changed(db, old, new)
    before_delete(db, old)
    after_change(db, new)


# ─── Reading ──────────────────────────────────────────────────────────────────
def prefetch(db: Session, user_id: int, transactions: Sequence[Transaction]) -> None:
    """Load every row's goal links in one query, however many rows there are."""
    spends = (
        db.query(GoalSpend)
        .options(joinedload(GoalSpend.goal), joinedload(GoalSpend.refunds))
        .filter(GoalSpend.user_id == user_id)
        .order_by(GoalSpend.id)
        .all()
    )
    paid: dict[int, list[GoalSpend]] = defaultdict(list)
    returned: dict[int, list[GoalSpendRefund]] = defaultdict(list)
    for spend in spends:
        paid[spend.transaction_id].append(spend)
        for refund in spend.refunds:
            set_committed_value(refund, "spend", spend)
            returned[refund.transaction_id].append(refund)
    for tx in transactions:
        set_committed_value(tx, "goal_spends", paid.get(tx.id, []))
        set_committed_value(tx, "goal_refunds", returned.get(tx.id, []))


def usual_month_parts(db: Session, user_id: int) -> dict[int, Decimal]:
    """What a usual month leaves out because a goal was for it, by transaction:
    positive on a purchase, negative on a refund of one."""
    parts: dict[int, Decimal] = defaultdict(lambda: ZERO)
    for model, sign in ((GoalSpend, 1), (GoalSpendRefund, -1)):
        for transaction_id, amount in (
            db.query(model.transaction_id, func.sum(model.amount))
            .filter(model.user_id == user_id)
            .group_by(model.transaction_id)
        ):
            parts[transaction_id] += sign * money(amount)
    return dict(parts)


def refunds_outside_collections(db: Session, user_id: int) -> dict[int, Decimal]:
    """By collection: refunds matched to its purchases whose own row is not in
    it. One that is in it already lowers the collection's total."""
    bought, returned = aliased(CollectionTransaction), aliased(CollectionTransaction)
    rows = (
        db.query(bought.collection_id, func.sum(GoalSpendRefund.amount))
        .join(GoalSpend, GoalSpend.transaction_id == bought.transaction_id)
        .join(GoalSpendRefund, GoalSpendRefund.spend_id == GoalSpend.id)
        .outerjoin(returned, and_(
            returned.collection_id == bought.collection_id,
            returned.transaction_id == GoalSpendRefund.transaction_id,
        ))
        .filter(bought.user_id == user_id, GoalSpend.user_id == user_id, returned.transaction_id.is_(None))
        .group_by(bought.collection_id)
    )
    return {collection_id: money(amount) for collection_id, amount in rows}


def history(db: Session, user_id: int, goal_id: int) -> list[GoalSpend]:
    return (
        db.query(GoalSpend)
        .options(
            joinedload(GoalSpend.transaction).joinedload(Transaction.account),
            selectinload(GoalSpend.sources).joinedload(GoalSpendSource.account),
            selectinload(GoalSpend.refunds).joinedload(GoalSpendRefund.transaction),
        )
        .filter(GoalSpend.goal_id == goal_id, GoalSpend.user_id == user_id)
        .all()
    )


@dataclass
class RefundOption:
    refund: Transaction
    spend: GoalSpend
    amount: Decimal
    likely: bool


def _open_spends(db: Session, user_id: int) -> list[tuple[GoalSpend, Decimal]]:
    """Purchases paid from a goal that are not refunded in full."""
    spends = (
        db.query(GoalSpend)
        .options(joinedload(GoalSpend.goal), joinedload(GoalSpend.transaction), selectinload(GoalSpend.refunds))
        .filter(GoalSpend.user_id == user_id)
        .all()
    )
    open_spends = [(spend, money(spend.amount) - money(spend.refunded)) for spend in spends]
    return [(spend, left) for spend, left in open_spends if left > ZERO]


def _same_shop(a: Transaction, b: Transaction) -> bool:
    if a.plaid_merchant_entity_id and a.plaid_merchant_entity_id == b.plaid_merchant_entity_id:
        return True
    key = a.merchant_key or merchant_key(a.description or "")
    return bool(key) and key == (b.merchant_key or merchant_key(b.description or ""))


def _could_refund(back: Transaction, spend: GoalSpend) -> bool:
    days = (back.transaction_date - spend.transaction.transaction_date).days
    return 0 <= days <= REFUND_WINDOW_DAYS


def refund_options(db: Session, user_id: int, transaction_id: int) -> list[RefundOption]:
    """The goal-paid purchases one deposit could be a refund of, likeliest first."""
    back = db.query(Transaction).filter(Transaction.id == transaction_id, Transaction.user_id == user_id).first()
    if back is None:
        raise GoalNotFound("Transaction not found")
    lookups = load_lookups(db, user_id)
    credit = _refundable(back, lookups)[0] - sum((money(refund.amount) for refund in back.goal_refunds), ZERO)
    if credit <= ZERO or classify(back, lookups) not in ("refund", "card-payment", "income"):
        return []
    already = {refund.spend_id for refund in back.goal_refunds}
    options = [
        RefundOption(back, spend, min(left, credit), _same_shop(back, spend.transaction))
        for spend, left in _open_spends(db, user_id)
        if spend.id not in already and _could_refund(back, spend)
    ]
    options.sort(key=lambda o: (not o.likely, -o.spend.transaction.transaction_date.toordinal(), -o.spend.id))
    return options


def suggested_refunds(db: Session, user_id: int, today: date, lookups: Optional[Lookups] = None) -> list[RefundOption]:
    """Recent money back from a shop a goal paid, offered once per deposit.

    Only the same shop, and never more than the goal paid there: anything less
    certain is left for the user to point at.
    """
    open_spends = _open_spends(db, user_id)
    if not open_spends:
        return []
    lookups = lookups or load_lookups(db, user_id)
    matched = db.query(GoalSpendRefund.transaction_id).filter(GoalSpendRefund.user_id == user_id)
    deposits = (
        db.query(Transaction)
        .filter(
            Transaction.user_id == user_id, Transaction.amount > 0,
            Transaction.transaction_date >= today - timedelta(days=SUGGEST_REFUND_DAYS),
            ~Transaction.id.in_(matched),
        )
        .order_by(Transaction.transaction_date.desc(), Transaction.id.desc())
        .all()
    )
    out = []
    for back in deposits:
        if classify(back, lookups) not in ("refund", "card-payment", "income"):
            continue
        amount = _refundable(back, lookups)[0]
        if amount <= ZERO:
            continue
        fits = [
            (spend, left) for spend, left in open_spends
            if amount <= left and _could_refund(back, spend) and _same_shop(back, spend.transaction)
        ]
        if fits:
            # The purchase of exactly this size, else the latest one.
            spend, _ = min(fits, key=lambda f: (f[1] != amount, -f[0].transaction.transaction_date.toordinal(), -f[0].id))
            out.append(RefundOption(back, spend, amount, True))
    return out
