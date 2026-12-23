"""Refunds the user is waiting for. The rules are in `services.expected_refunds`."""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from models.auth import User
from models.database import ExpectedRefund, Transaction, get_db
from services import expected_refunds as service
from utils.auth import get_current_user
from utils.dates import user_today

router = APIRouter(prefix="/refunds", tags=["refunds"])


class RefundRow(BaseModel):
    id: int
    description: Optional[str]
    amount: Decimal
    transaction_date: date
    account_id: Optional[int]


class RefundOut(BaseModel):
    id: int
    amount: Decimal
    expected_by: Optional[date]
    # Past `expected_by` with no sign of the money.
    late: bool
    purchase: RefundRow
    # The row that looks like it, for the user to confirm.
    arrived: Optional[RefundRow] = None


class ExpectBody(BaseModel):
    amount: Decimal = Field(gt=0, le=Decimal("9999999999999.99"))
    expected_by: Optional[date] = None


class ReceivedBody(BaseModel):
    transaction_id: Optional[int] = None


def _row(tx: Transaction) -> RefundRow:
    return RefundRow(
        id=tx.id, description=tx.description, amount=tx.amount,
        transaction_date=tx.transaction_date, account_id=tx.account_id,
    )


def _out(refund: ExpectedRefund, arrived: Optional[Transaction], today: date) -> RefundOut:
    return RefundOut(
        id=refund.id, amount=refund.amount, expected_by=refund.expected_by,
        late=arrived is None and refund.expected_by is not None and refund.expected_by < today,
        purchase=_row(refund.transaction), arrived=_row(arrived) if arrived is not None else None,
    )


def _own_transaction(db: Session, user_id: int, transaction_id: int) -> Transaction:
    row = db.query(Transaction).filter(Transaction.id == transaction_id, Transaction.user_id == user_id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Transaction not found")
    return row


def _own_refund(db: Session, user_id: int, refund_id: int) -> ExpectedRefund:
    row = db.query(ExpectedRefund).filter(ExpectedRefund.id == refund_id, ExpectedRefund.user_id == user_id).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Refund not found")
    return row


@router.get("", response_model=List[RefundOut])
def list_refunds(db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """What is still being waited for, soonest first, with any row that looks like it."""
    refunds = service.waiting(db, current_user.id)
    found = service.arrivals(db, current_user.id, refunds)
    today = user_today(current_user)
    return [_out(refund, found.get(refund.id), today) for refund in refunds]


@router.put("/for/{transaction_id}", response_model=RefundOut)
def expect_refund(transaction_id: int, body: ExpectBody, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    purchase = _own_transaction(db, current_user.id, transaction_id)
    try:
        refund = service.expect(db, current_user.id, purchase, body.amount, body.expected_by)
        db.commit()
    except service.InvalidRefund as exc:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _out(refund, service.arrivals(db, current_user.id, [refund]).get(refund.id), user_today(current_user))


@router.post("/{refund_id}/received", status_code=status.HTTP_204_NO_CONTENT)
def refund_received(refund_id: int, body: ReceivedBody, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    refund = _own_refund(db, current_user.id, refund_id)
    row = _own_transaction(db, current_user.id, body.transaction_id) if body.transaction_id is not None else None
    try:
        service.receive(db, refund, row, user_today(current_user))
        db.commit()
    except service.InvalidRefund as exc:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.delete("/{refund_id}", status_code=status.HTTP_204_NO_CONTENT)
def stop_waiting(refund_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    db.delete(_own_refund(db, current_user.id, refund_id))
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
