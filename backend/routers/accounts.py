from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import TypeAdapter
from sqlalchemy import or_
from sqlalchemy.orm import Session
from typing import List
from models.database import (
    Account,
    PayrollContribution,
    RecurringTransaction,
    SavingsGoal,
    SavingsGoalAllocation,
    Transaction,
    Transfer,
    get_db,
)
from models.auth import User
from models.schemas import AccountCreate, AccountUpdate, AccountResponse
from routers.plaid_router import account_links
from services import goal_spending
from utils.auth import get_current_user
from utils.etag import body_etag, check_etag

router = APIRouter(prefix="/accounts", tags=["accounts"])

_ACCOUNTS = TypeAdapter(List[AccountResponse])


@router.post("/", response_model=AccountResponse, status_code=status.HTTP_201_CREATED)
def create_account(account: AccountCreate, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    db_account = Account(**account.model_dump(), user_id=current_user.id)
    db.add(db_account)
    db.commit()
    db.refresh(db_account)
    return db_account


@router.get("/", response_model=List[AccountResponse])
def get_accounts(request: Request, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    rows = db.query(Account).filter(Account.user_id == current_user.id).order_by(Account.created_at).all()
    goal_spending.mark_held(db, current_user.id, rows)
    # Hashed from the rows themselves: cash held for a card moves with payments
    # and goals, which no timestamp on the account records.
    body = _ACCOUNTS.dump_json(_ACCOUNTS.validate_python(rows, from_attributes=True))
    etag = body_etag(body)
    headers = {"ETag": f'W/"{etag}"', "Cache-Control": "private, no-cache"}
    if check_etag(request, etag):
        return Response(status_code=304, headers=headers)
    return Response(content=body, media_type="application/json", headers=headers)


@router.get("/{account_id}", response_model=AccountResponse)
def get_account(account_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    account = db.query(Account).filter(Account.id == account_id, Account.user_id == current_user.id).first()
    if not account:
        raise HTTPException(status_code=404, detail="Account not found")
    goal_spending.mark_held(db, current_user.id, [account])
    return account


@router.put("/{account_id}", response_model=AccountResponse)
def update_account(account_id: int, update: AccountUpdate, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    account = db.query(Account).filter(Account.id == account_id, Account.user_id == current_user.id).first()
    if not account:
        raise HTTPException(status_code=404, detail="Account not found")
    for field, value in update.model_dump(exclude_unset=True).items():
        setattr(account, field, value)
    # An account kind (Roth IRA, 401(k)) belongs to investment accounts only.
    if account.type != "capital":
        account.investment_kind = None
    elif account.investment_kind is None:
        db.rollback()
        raise HTTPException(status_code=400, detail="Choose what kind of investment account this is")
    db.commit()
    db.refresh(account)
    goal_spending.mark_held(db, current_user.id, [account])
    return account


@router.delete("/{account_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_account(account_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    account = db.query(Account).filter(Account.id == account_id, Account.user_id == current_user.id).first()
    if not account:
        raise HTTPException(status_code=404, detail="Account not found")
    has_financial_history = any(
        (
            db.query(Transaction.id).filter(Transaction.account_id == account.id).first(),
            db.query(Transfer.id)
            .filter(or_(Transfer.from_account_id == account.id, Transfer.to_account_id == account.id))
            .first(),
            db.query(PayrollContribution.id).filter(PayrollContribution.account_id == account.id).first(),
            db.query(RecurringTransaction.id).filter(RecurringTransaction.account_id == account.id).first(),
            db.query(SavingsGoal.id).filter(SavingsGoal.account_id == account.id).first(),
            db.query(SavingsGoalAllocation.id).filter(SavingsGoalAllocation.account_id == account.id).first(),
        )
    )
    if has_financial_history:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Account with financial history cannot be deleted",
        )
    account_links.ignore_account(db, account)
    db.delete(account)
    db.commit()
