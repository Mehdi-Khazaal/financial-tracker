"""Savings goals: what they aim for, what is set aside, and what they paid for.

The rules for goal money live in `services.goal_spending`; this file loads,
commits and words the answers.
"""

from decimal import Decimal
from typing import Callable, List, Optional, Sequence, TypeVar

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request, Response, status
from pydantic import TypeAdapter
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload

from models.auth import User
from models.database import Account, Collection, SavingsGoal, SavingsGoalAllocation, Transaction, get_db
from models.schemas import (
    AllocationResponse,
    CardHoldOut,
    CardPaidRequest,
    GoalOrderRequest,
    GoalRefundRequest,
    GoalSpendOut,
    GoalSpendRequest,
    GoalSpendResult,
    RefundSuggestionOut,
    ReturnedOut,
    SavingsGoalCreate,
    SavingsGoalResponse,
    SavingsGoalUpdate,
    SetAllocationsRequest,
    SpendFromGoalRequest,
    SpendRefundOut,
    SpendSourceOut,
    TransactionResponse,
)
from services import collections as collection_service
from services import goal_spending, user_preferences
from services.cash_position import SPENDABLE_TYPES
from services.goal_spending import milestone_reached
from services.ledger import LedgerResourceNotFound
from utils.auth import get_current_user
from utils.dates import user_today
from utils.etag import body_etag, check_etag
from utils.push_sender import send_push_to_user

router = APIRouter(prefix="/savings-goals", tags=["savings"])

_GOALS = TypeAdapter(List[SavingsGoalResponse])
T = TypeVar("T")


# ─── Serialisation ────────────────────────────────────────────────────────────
def _refund_out(option: goal_spending.RefundOption) -> RefundSuggestionOut:
    purchase = option.spend.transaction
    return RefundSuggestionOut(
        transaction_id=option.refund.id,
        description=option.refund.description or "Refund",
        date=option.refund.transaction_date,
        amount=option.amount,
        spend_id=option.spend.id,
        goal_id=option.spend.goal_id,
        goal_name=option.spend.goal.name,
        purchase_description=purchase.description or "Purchase",
        purchase_date=purchase.transaction_date,
        likely=option.likely,
    )


def _serialize(db: Session, user: User, goals: Sequence[SavingsGoal]) -> list[SavingsGoalResponse]:
    figures = goal_spending.figures(db, user.id, goals)
    # The rest only exists once a goal has paid for something or is linked.
    holds: dict[int, dict[int, list[Decimal]]] = {}
    refunds: dict[int, list[RefundSuggestionOut]] = {}
    card_names: dict[int, str] = {}
    if any(state.spend_count for state in figures.values()):
        spendable = {
            row.id for row in db.query(Account.id).filter(Account.user_id == user.id, Account.type.in_(SPENDABLE_TYPES))
        }
        for hold in goal_spending.card_holds(db, user.id):
            cards = holds.setdefault(hold.goal_id, {})
            total = cards.setdefault(hold.card_account_id, [Decimal("0"), Decimal("0")])
            total[0] += hold.amount
            if hold.account_id in spendable:
                total[1] += hold.amount
        if holds:
            card_names = dict(db.query(Account.id, Account.name).filter(Account.user_id == user.id).all())
        for option in goal_spending.suggested_refunds(db, user.id, user_today(user)):
            refunds.setdefault(option.spend.goal_id, []).append(_refund_out(option))
    linked = {goal.collection_id for goal in goals if goal.collection_id is not None}
    collections: dict[int, Collection] = {}
    totals: dict[int, collection_service.Totals] = {}
    refunded_outside: dict[int, Decimal] = {}
    if linked:
        collections = {
            row.id: row
            for row in db.query(Collection).filter(Collection.user_id == user.id, Collection.id.in_(linked))
        }
        totals = collection_service.totals_by_collection(db, user.id)
        refunded_outside = goal_spending.refunds_outside_collections(db, user.id)

    out = []
    for goal in goals:
        state = figures[goal.id]
        collection = collections.get(goal.collection_id)
        out.append(SavingsGoalResponse(
            id=goal.id,
            user_id=goal.user_id,
            name=goal.name,
            target_amount=goal.target_amount,
            deadline=goal.deadline,
            is_emergency_fund=bool(goal.is_emergency_fund),
            priority=goal.priority,
            created_at=goal.created_at,
            allocations=[
                AllocationResponse(
                    id=a.id,
                    account_id=a.account_id,
                    account_name=a.account.name if a.account else "Unknown",
                    amount=a.amount,
                )
                for a in goal.allocations
            ],
            current_amount=state.set_aside,
            set_aside_amount=state.set_aside,
            used_amount=state.used,
            progress_amount=state.progress,
            remaining_amount=state.remaining,
            spend_count=state.spend_count,
            review_count=state.review_count,
            archived_at=goal.archived_at,
            collection_id=collection.id if collection else None,
            collection_name=collection.name if collection else None,
            collection_emoji=collection.emoji if collection else None,
            # The cost beside what this goal paid, so a refund counts in both.
            collection_total=(
                totals.get(collection.id, collection_service.Totals()).net
                - refunded_outside.get(collection.id, Decimal("0"))
            ) if collection else None,
            card_holds=[
                CardHoldOut(
                    card_account_id=card_id, card_name=card_names.get(card_id, "your card"),
                    amount=amount, spendable_amount=spendable_amount,
                )
                for card_id, (amount, spendable_amount) in sorted(holds.get(goal.id, {}).items())
            ],
            refund_suggestions=refunds.get(goal.id, []),
        ))
    return out


def _query(db: Session, user_id: int):
    return (
        db.query(SavingsGoal)
        .options(joinedload(SavingsGoal.allocations).joinedload(SavingsGoalAllocation.account))
        .filter(SavingsGoal.user_id == user_id)
    )


def _load_goal(goal_id: int, user_id: int, db: Session) -> SavingsGoal:
    goal = _query(db, user_id).filter(SavingsGoal.id == goal_id).populate_existing().first()
    if not goal:
        raise HTTPException(status_code=404, detail="Goal not found")
    return goal


def _respond(db: Session, user: User, goal_id: int) -> SavingsGoalResponse:
    return _serialize(db, user, [_load_goal(goal_id, user.id, db)])[0]


def _run(db: Session, work: Callable[[], T], *, on_race: Optional[Callable[[], T]] = None) -> T:
    """Do the work and commit it, or change nothing and say why."""
    try:
        result = work()
        db.commit()
        return result
    except goal_spending.GoalSpendError as error:
        db.rollback()
        raise HTTPException(status_code=error.status, detail=str(error)) from error
    except LedgerResourceNotFound as error:
        db.rollback()
        raise HTTPException(status_code=404, detail=error.detail) from error
    except IntegrityError as error:
        # Two requests at the same instant: the database let one through.
        db.rollback()
        if on_race is not None:
            return _run(db, on_race)
        raise HTTPException(status_code=409, detail="This changed at the same moment. Try again.") from error
    except Exception:
        db.rollback()
        raise


def _announce(db: Session, background: BackgroundTasks, user_id: int, result: SavingsGoalResponse) -> None:
    """Announce a milestone (50 / 75 / 100 %) only when this change crosses it.

    The last announced level is stored on the goal, so saving the same amounts
    again, or nudging one, stays silent. Falling back below a level resets it,
    so climbing past it again is worth announcing again.
    """
    goal = _load_goal(result.id, user_id, db)
    reached = milestone_reached(result.progress_amount, result.target_amount)
    previous = goal.milestone_notified or 0
    if reached != previous:
        goal.milestone_notified = reached
        db.commit()
    if reached > previous:
        icon = "🎉" if reached == 100 else "🎯"
        msg = "Goal reached!" if reached == 100 else f"You're {reached}% of the way there!"
        background.add_task(_announce_milestone, db, user_id, goal.id, f"{icon} {result.name}", msg, reached, previous)


def _announce_milestone(
    db: Session, user_id: int, goal_id: int, title: str, body: str, reached: int, previous: int,
) -> None:
    if not user_preferences.alerts_enabled(db, user_id, "goal"):
        return
    if send_push_to_user(db, user_id, title, body, url="/savings", tag=f"goal-{goal_id}") != 0:
        return
    # There are devices and none got it: not announced, so the next save may.
    db.query(SavingsGoal).filter(
        SavingsGoal.id == goal_id, SavingsGoal.user_id == user_id, SavingsGoal.milestone_notified == reached,
    ).update({"milestone_notified": previous}, synchronize_session=False)
    db.commit()


def _transaction_out(db: Session, user_id: int, transaction_id: int) -> TransactionResponse:
    db.expire_all()
    tx = db.query(Transaction).filter(Transaction.id == transaction_id, Transaction.user_id == user_id).one()
    return TransactionResponse.model_validate(tx)


def _result(
    db: Session, user: User, goal_id: int, transaction_id: int,
    summary: Optional[goal_spending.ReturnSummary] = None,
) -> GoalSpendResult:
    summary = summary or goal_spending.ReturnSummary()
    transaction = _transaction_out(db, user.id, transaction_id)
    return GoalSpendResult(
        goal=_respond(db, user, goal_id),
        transaction=transaction,
        restored=summary.restored,
        not_restored=summary.not_restored,
        returns=[
            ReturnedOut(
                account_id=line.account_id, account_name=line.account_name,
                restored=line.restored, not_restored=line.not_restored,
            )
            for line in summary.lines
        ],
    )


# ─── Goals ────────────────────────────────────────────────────────────────────
@router.post("/", response_model=SavingsGoalResponse, status_code=status.HTTP_201_CREATED)
def create_goal(goal: SavingsGoalCreate, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    def work() -> int:
        goal_spending.link_collection(db, current_user.id, None, goal.collection_id)
        row = SavingsGoal(
            user_id=current_user.id,
            name=goal.name,
            target_amount=goal.target_amount,
            deadline=goal.deadline,
            is_emergency_fund=goal.is_emergency_fund,
            collection_id=goal.collection_id,
            # A new goal joins the end of the plan; the user moves it up if it matters more.
            priority=goal_spending.next_priority(db, current_user.id),
        )
        db.add(row)
        db.flush()
        return row.id

    return _respond(db, current_user, _run(db, work))


@router.get("/", response_model=List[SavingsGoalResponse])
def get_goals(
    request: Request,
    archived: bool = Query(False),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """The goals being saved for, first funded first; with `archived`, the ones put away."""
    query = _query(db, current_user.id)
    if archived:
        query = query.filter(SavingsGoal.archived_at.isnot(None)).order_by(SavingsGoal.archived_at.desc(), SavingsGoal.id)
    else:
        query = query.filter(SavingsGoal.archived_at.is_(None)).order_by(
            SavingsGoal.priority.is_(None), SavingsGoal.priority, SavingsGoal.created_at, SavingsGoal.id,
        )
    # Hashed from the rows sent: used money, card holds and collection totals
    # all move without touching the goal itself.
    body = _GOALS.dump_json(_serialize(db, current_user, query.all()))
    etag = body_etag(body)
    headers = {"ETag": f'W/"{etag}"', "Cache-Control": "private, no-cache"}
    if check_etag(request, etag):
        return Response(status_code=304, headers=headers)
    return Response(content=body, media_type="application/json", headers=headers)


@router.put("/order", response_model=List[SavingsGoalResponse])
def set_goal_order(
    request: GoalOrderRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Set the order goals are funded in. Must name every active goal, once."""
    active = _query(db, current_user.id).filter(SavingsGoal.archived_at.is_(None))
    by_id = {g.id: g for g in active.all()}
    if len(request.goal_ids) != len(set(request.goal_ids)) or set(request.goal_ids) != set(by_id):
        raise HTTPException(status_code=400, detail="List every goal exactly once.")
    for position, goal_id in enumerate(request.goal_ids, start=1):
        by_id[goal_id].priority = position
    db.commit()
    return _serialize(db, current_user, active.order_by(SavingsGoal.priority, SavingsGoal.id).all())


@router.get("/refund-options/{transaction_id}", response_model=List[RefundSuggestionOut])
def get_refund_options(transaction_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """The goal-paid purchases this deposit could be a refund of."""
    return [_refund_out(o) for o in _run(db, lambda: goal_spending.refund_options(db, current_user.id, transaction_id))]


@router.put("/{goal_id}", response_model=SavingsGoalResponse)
def update_goal(goal_id: int, update: SavingsGoalUpdate, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    goal = _load_goal(goal_id, current_user.id, db)
    changes = update.model_dump(exclude_unset=True)

    def work() -> None:
        if changes.get("collection_id") is not None:
            goal_spending.link_collection(db, current_user.id, goal_id, changes["collection_id"])
        for field, value in changes.items():
            setattr(goal, field, value)
        db.flush()

    _run(db, work)
    return _respond(db, current_user, goal_id)


@router.put("/{goal_id}/allocations", response_model=SavingsGoalResponse)
def set_allocations(
    goal_id: int,
    request: SetAllocationsRequest,
    background: BackgroundTasks,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    _load_goal(goal_id, current_user.id, db)  # verify ownership
    wanted = [(item.account_id, item.amount) for item in request.allocations]
    _run(db, lambda: goal_spending.set_allocations(db, current_user.id, goal_id, wanted))
    result = _respond(db, current_user, goal_id)
    _announce(db, background, current_user.id, result)
    return result


@router.delete("/{goal_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_goal(goal_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """Delete a goal. One that paid for something is archived instead, so its
    purchases keep their label."""
    _run(db, lambda: goal_spending.remove(db, current_user.id, goal_id))


@router.post("/{goal_id}/archive", response_model=SavingsGoalResponse)
def archive_goal(goal_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    _run(db, lambda: goal_spending.archive(db, current_user.id, goal_id))
    return _respond(db, current_user, goal_id)


@router.post("/{goal_id}/restore", response_model=SavingsGoalResponse)
def restore_goal(goal_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    _run(db, lambda: goal_spending.restore(db, current_user.id, goal_id))
    return _respond(db, current_user, goal_id)


# ─── Paying from a goal ───────────────────────────────────────────────────────
@router.get("/{goal_id}/spends", response_model=List[GoalSpendOut])
def list_spends(goal_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """What the goal paid for, newest first."""
    _load_goal(goal_id, current_user.id, db)
    held: dict[int, Decimal] = {}
    for hold in goal_spending.card_holds(db, current_user.id):
        held[hold.spend_id] = held.get(hold.spend_id, Decimal("0")) + hold.amount
    spends = goal_spending.history(db, current_user.id, goal_id)
    spends.sort(key=lambda s: (s.transaction.transaction_date, s.id), reverse=True)
    return [
        GoalSpendOut(
            spend_id=spend.id,
            transaction_id=spend.transaction_id,
            description=spend.transaction.description or "Purchase",
            date=spend.transaction.transaction_date,
            account_name=spend.transaction.account.name,
            purchase_amount=abs(spend.transaction.amount),
            amount=spend.amount,
            refunded=spend.refunded,
            sources=[
                SpendSourceOut(
                    account_id=source.account_id,
                    account_name=source.account.name if source.account else "Deleted account",
                    amount=source.amount,
                )
                for source in spend.sources
            ],
            refunds=[
                SpendRefundOut(
                    refund_id=refund.id,
                    transaction_id=refund.transaction_id,
                    description=refund.transaction.description or "Refund",
                    date=refund.transaction.transaction_date,
                    amount=refund.amount,
                )
                for refund in spend.refunds
            ],
            card_hold=held.get(spend.id, Decimal("0")),
            needs_review=bool(spend.needs_review),
        )
        for spend in spends
    ]


@router.post("/{goal_id}/spends", response_model=GoalSpendResult)
def pay_from_goal(
    goal_id: int,
    body: GoalSpendRequest,
    background: BackgroundTasks,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Pay for a purchase already in the ledger. No balance moves: the purchase
    did that. Sending it twice pays once."""
    sources = None if body.sources is None else [(s.account_id, s.amount) for s in body.sources]

    def work():
        return goal_spending.pay(db, current_user.id, goal_id, body.transaction_id, body.amount, sources)

    _run(db, work, on_race=work)
    result = _result(db, current_user, goal_id, body.transaction_id)
    _announce(db, background, current_user.id, result.goal)
    return result


@router.post("/{goal_id}/spend", response_model=SavingsGoalResponse)
def spend_from_goal(
    goal_id: int,
    body: SpendFromGoalRequest,
    background: BackgroundTasks,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Type a purchase in by hand and pay it from the goal, on an account no bank feeds."""
    _run(db, lambda: goal_spending.pay_by_hand(
        db, current_user.id, goal_id,
        account_id=body.account_id, amount=body.amount, description=body.description, on=body.transaction_date,
        category_id=body.category_id,
        sources=None if body.sources is None else [(s.account_id, s.amount) for s in body.sources],
    ))
    result = _respond(db, current_user, goal_id)
    _announce(db, background, current_user.id, result)
    return result


@router.delete("/{goal_id}/spends/{spend_id}", response_model=GoalSpendResult)
def undo_spend(goal_id: int, spend_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """Take a purchase off the goal. The money goes back to being set aside as
    far as the accounts still have it free; the answer says what could not."""
    summary, transaction_id = _run(db, lambda: goal_spending.undo(db, current_user.id, goal_id, spend_id))
    return _result(db, current_user, goal_id, transaction_id, summary)


@router.post("/{goal_id}/spends/{spend_id}/reviewed", response_model=GoalSpendResult)
def review_spend(goal_id: int, spend_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """The user looked at a purchase that changed after the goal paid it."""
    transaction_id = _run(
        db, lambda: goal_spending.mark_reviewed(db, current_user.id, goal_id, spend_id).transaction_id,
    )
    return _result(db, current_user, goal_id, transaction_id)


@router.post("/{goal_id}/spends/{spend_id}/refunds", response_model=GoalSpendResult)
def add_refund(
    goal_id: int,
    spend_id: int,
    body: GoalRefundRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Money back for something the goal paid: used goes down, and it is set aside again."""
    summary = _run(db, lambda: goal_spending.match_refund(
        db, current_user.id, goal_id, spend_id, body.transaction_id, body.amount,
    ))
    return _result(db, current_user, goal_id, body.transaction_id, summary)


@router.delete("/{goal_id}/spends/{spend_id}/refunds/{refund_id}", response_model=GoalSpendResult)
def remove_refund(
    goal_id: int, spend_id: int, refund_id: int,
    db: Session = Depends(get_db), current_user: User = Depends(get_current_user),
):
    deposit = _run(db, lambda: goal_spending.unmatch_refund(db, current_user.id, goal_id, spend_id, refund_id))
    return _result(db, current_user, goal_id, deposit)


@router.post("/{goal_id}/card-paid", response_model=SavingsGoalResponse)
def set_card_paid(goal_id: int, body: CardPaidRequest, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """Stop keeping cash aside for this card: the user says it is already paid."""
    _run(db, lambda: goal_spending.set_card_paid(db, current_user.id, goal_id, body.card_account_id, body.paid))
    return _respond(db, current_user, goal_id)
