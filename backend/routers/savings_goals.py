from fastapi import APIRouter, Depends, HTTPException, Request, Response, status, BackgroundTasks
from sqlalchemy.orm import Session, joinedload
from sqlalchemy import func
from typing import List
from decimal import Decimal
from models.database import get_db, SavingsGoal, SavingsGoalAllocation, Account
from models.auth import User
from models.schemas import (
    GoalOrderRequest, SavingsGoalCreate, SavingsGoalUpdate, SavingsGoalResponse,
    AllocationResponse, SetAllocationsRequest, SpendFromGoalRequest,
    TransactionResponse,
)
from services.ledger import LedgerResourceNotFound, LedgerService
from utils.auth import get_current_user
from utils.etag import check_etag, compute_user_etag, set_etag_headers
from utils.push_sender import send_push_to_user

router = APIRouter(prefix="/savings-goals", tags=["savings"])


def _serialize_goal(goal: SavingsGoal) -> SavingsGoalResponse:
    allocs = [
        AllocationResponse(
            id=a.id,
            account_id=a.account_id,
            account_name=a.account.name if a.account else "Unknown",
            amount=a.amount,
        )
        for a in goal.allocations
    ]
    current = sum((Decimal(str(a.amount)) for a in goal.allocations), Decimal("0"))
    return SavingsGoalResponse(
        id=goal.id,
        user_id=goal.user_id,
        name=goal.name,
        target_amount=goal.target_amount,
        deadline=goal.deadline,
        is_emergency_fund=bool(goal.is_emergency_fund),
        priority=goal.priority,
        created_at=goal.created_at,
        allocations=allocs,
        current_amount=current,
    )


def _next_priority(db: Session, user_id: int) -> int:
    highest = db.query(func.max(SavingsGoal.priority)).filter(SavingsGoal.user_id == user_id).scalar()
    return (highest or 0) + 1


MILESTONES = (100, 75, 50)


def milestone_reached(current: Decimal, target: Decimal) -> int:
    """The highest milestone (percent of target) the goal currently sits at, or 0."""
    if target <= 0:
        return 0
    pct = current / target * 100
    for level in MILESTONES:
        if pct >= level:
            return level
    return 0


def _load_goal(goal_id: int, user_id: int, db: Session) -> SavingsGoal:
    goal = (
        db.query(SavingsGoal)
        .options(joinedload(SavingsGoal.allocations).joinedload(SavingsGoalAllocation.account))
        .filter(SavingsGoal.id == goal_id, SavingsGoal.user_id == user_id)
        .first()
    )
    if not goal:
        raise HTTPException(status_code=404, detail="Goal not found")
    return goal


@router.post("/", response_model=SavingsGoalResponse, status_code=status.HTTP_201_CREATED)
def create_goal(goal: SavingsGoalCreate, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    db_goal = SavingsGoal(
        user_id=current_user.id,
        name=goal.name,
        target_amount=goal.target_amount,
        deadline=goal.deadline,
        is_emergency_fund=goal.is_emergency_fund,
        # A new goal joins the end of the plan; the user moves it up if it matters more.
        priority=_next_priority(db, current_user.id),
    )
    db.add(db_goal)
    db.commit()
    db.refresh(db_goal)
    return _serialize_goal(db_goal)


@router.get("/", response_model=List[SavingsGoalResponse])
def get_goals(request: Request, response: Response, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    # Include SavingsGoalAllocation in the digest so allocation changes also
    # invalidate the cached response — the payload embeds current allocations.
    etag = compute_user_etag(db, current_user.id, [SavingsGoal, SavingsGoalAllocation])
    if check_etag(request, etag):
        return Response(status_code=304, headers={"ETag": f'W/"{etag}"', "Cache-Control": "private, no-cache"})
    set_etag_headers(response, etag)
    goals = (
        db.query(SavingsGoal)
        .options(joinedload(SavingsGoal.allocations).joinedload(SavingsGoalAllocation.account))
        .filter(SavingsGoal.user_id == current_user.id)
        .order_by(SavingsGoal.priority.is_(None), SavingsGoal.priority, SavingsGoal.created_at, SavingsGoal.id)
        .all()
    )
    return [_serialize_goal(g) for g in goals]


@router.put("/order", response_model=List[SavingsGoalResponse])
def set_goal_order(
    request: GoalOrderRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Set the order goals are funded in. Must name every goal the user has, once."""
    goals = db.query(SavingsGoal).filter(SavingsGoal.user_id == current_user.id).all()
    by_id = {g.id: g for g in goals}
    if len(request.goal_ids) != len(set(request.goal_ids)) or set(request.goal_ids) != set(by_id):
        raise HTTPException(status_code=400, detail="List every goal exactly once.")
    for position, goal_id in enumerate(request.goal_ids, start=1):
        by_id[goal_id].priority = position
    db.commit()
    ordered = (
        db.query(SavingsGoal)
        .options(joinedload(SavingsGoal.allocations).joinedload(SavingsGoalAllocation.account))
        .filter(SavingsGoal.user_id == current_user.id)
        .order_by(SavingsGoal.priority, SavingsGoal.id)
        .all()
    )
    return [_serialize_goal(g) for g in ordered]


@router.put("/{goal_id}", response_model=SavingsGoalResponse)
def update_goal(goal_id: int, update: SavingsGoalUpdate, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    goal = _load_goal(goal_id, current_user.id, db)
    for field, value in update.model_dump(exclude_unset=True).items():
        setattr(goal, field, value)
    db.commit()
    db.refresh(goal)
    return _serialize_goal(_load_goal(goal_id, current_user.id, db))


@router.put("/{goal_id}/allocations", response_model=SavingsGoalResponse)
def set_allocations(
    goal_id: int,
    request: SetAllocationsRequest,
    background: BackgroundTasks,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    _load_goal(goal_id, current_user.id, db)  # verify ownership

    # Validate each allocation against available balance
    for item in request.allocations:
        if item.amount <= 0:
            continue
        account = db.query(Account).filter(
            Account.id == item.account_id,
            Account.user_id == current_user.id,
        ).first()
        if not account:
            raise HTTPException(status_code=404, detail=f"Account {item.account_id} not found")

        # Sum already allocated from this account to OTHER goals
        used_by_others = db.query(func.sum(SavingsGoalAllocation.amount)).filter(
            SavingsGoalAllocation.user_id == current_user.id,
            SavingsGoalAllocation.account_id == item.account_id,
            SavingsGoalAllocation.goal_id != goal_id,
        ).scalar() or Decimal("0")

        available = Decimal(str(account.balance)) - Decimal(str(used_by_others))
        if item.amount > available:
            raise HTTPException(
                status_code=400,
                detail=f"Only ${available:.2f} available in '{account.name}' (balance minus other goals)",
            )

    # Replace existing allocations for this goal
    db.query(SavingsGoalAllocation).filter(
        SavingsGoalAllocation.goal_id == goal_id,
        SavingsGoalAllocation.user_id == current_user.id,
    ).delete()

    for item in request.allocations:
        if item.amount > 0:
            db.add(SavingsGoalAllocation(
                user_id=current_user.id,
                goal_id=goal_id,
                account_id=item.account_id,
                amount=item.amount,
            ))

    db.commit()
    goal = _load_goal(goal_id, current_user.id, db)
    result = _serialize_goal(goal)

    # Announce a milestone (50 / 75 / 100 %) only when this save crosses it.
    # The last announced level is stored on the goal, so re-saving the same
    # allocations, or nudging an amount, stays silent. Falling back below a
    # level resets it, so climbing past it again is worth announcing again.
    reached = milestone_reached(Decimal(str(result.current_amount)), Decimal(str(result.target_amount)))
    previous = goal.milestone_notified or 0
    if reached != previous:
        goal.milestone_notified = reached
        db.commit()
    if reached > previous:
        icon = "🎉" if reached == 100 else "🎯"
        msg = "Goal reached!" if reached == 100 else f"You're {reached}% of the way there!"
        background.add_task(_announce_milestone, db, current_user.id, goal_id, f"{icon} {result.name}", msg, reached, previous)

    return result


def _announce_milestone(
    db: Session, user_id: int, goal_id: int, title: str, body: str, reached: int, previous: int,
) -> None:
    if send_push_to_user(db, user_id, title, body, url="/savings", tag=f"goal-{goal_id}") != 0:
        return
    # There are devices and none got it: not announced, so the next save may.
    db.query(SavingsGoal).filter(
        SavingsGoal.id == goal_id, SavingsGoal.user_id == user_id, SavingsGoal.milestone_notified == reached,
    ).update({"milestone_notified": previous}, synchronize_session=False)
    db.commit()


@router.post("/{goal_id}/spend", response_model=SavingsGoalResponse)
def spend_from_goal(
    goal_id: int,
    body: SpendFromGoalRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Deduct a spend from a goal allocation and record it as a transaction."""
    goal = _load_goal(goal_id, current_user.id, db)

    alloc = next((a for a in goal.allocations if a.account_id == body.account_id), None)
    if not alloc:
        raise HTTPException(status_code=404, detail="No allocation found for this account on this goal")

    if body.amount <= 0:
        raise HTTPException(status_code=400, detail="Amount must be positive")
    alloc_amount = Decimal(str(alloc.amount))
    if body.amount > alloc_amount:
        raise HTTPException(status_code=400, detail=f"Only ${alloc_amount:.2f} allocated from this account")

    # Reduce allocation
    new_alloc_amount = alloc_amount - body.amount
    if new_alloc_amount <= 0:
        db.delete(alloc)
    else:
        alloc.amount = new_alloc_amount

    # The spend is an ordinary expense and goes through the ledger like one:
    # ownership check, merchant identity, and an atomic balance update.
    try:
        LedgerService(db).stage_transaction(
            current_user.id,
            {
                "account_id": body.account_id,
                "amount": -abs(body.amount),
                "description": body.description or f"Spent from {goal.name}",
                "transaction_date": body.transaction_date,
            },
        )
        db.commit()
    except LedgerResourceNotFound as error:
        db.rollback()
        raise HTTPException(status_code=404, detail=error.detail) from error
    except Exception:
        db.rollback()
        raise
    return _serialize_goal(_load_goal(goal_id, current_user.id, db))


@router.delete("/{goal_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_goal(goal_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    goal = db.query(SavingsGoal).filter(SavingsGoal.id == goal_id, SavingsGoal.user_id == current_user.id).first()
    if not goal:
        raise HTTPException(status_code=404, detail="Goal not found")
    db.delete(goal)
    db.commit()
