"""Capital accounts (Roth IRA, 401(k)): what was put in, how it is split, and the yearly limit.

The arithmetic lives in `services.investment_accounts`; this module only maps
it to JSON. Paths avoid a bare trailing-slash collection route so the Vercel
rewrite and the dev proxy need no new entries.
"""

from datetime import date
from decimal import Decimal
from typing import List, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from models.auth import User
from models.database import get_db
from services import investment_accounts as service
from utils.auth import get_current_user

router = APIRouter(prefix="/investments", tags=["investments"])


# ─── Schemas ────────────────────────────────────────────────────────────────
class PositionOut(BaseModel):
    symbol: str
    amount: Decimal


class PaceOut(BaseModel):
    per: Literal["paycheck", "month"]
    amount: Decimal
    count: int


class LimitYearOut(BaseModel):
    year: int
    limit: Decimal
    limit_estimated: bool
    contributed: Decimal
    remaining: Decimal
    over: Decimal
    deadline: date
    days_left: int
    pace: Optional[PaceOut] = None


class MovementOut(BaseModel):
    transfer_id: int
    date: date
    amount: Decimal
    other_account_id: int
    other_account_name: str
    year: Optional[int] = None
    years: List[int] = []
    from_bank_row: bool
    note: Optional[str] = None


class TradeOut(BaseModel):
    id: int
    symbol: str
    amount: Decimal
    traded_on: date


class PayrollContributionOut(BaseModel):
    id: int
    date: date
    amount: Decimal
    kind: Literal["own", "employer"]


class DepositCandidateOut(BaseModel):
    transaction_id: int
    date: date
    amount: Decimal
    account_id: int
    account_name: str
    description: str
    years: List[int]


class InvestmentSummaryOut(BaseModel):
    account_id: int
    name: str
    kind: Optional[str] = None
    kind_label: str
    put_in: Decimal
    before_tracking: Decimal
    positions: List[PositionOut]
    invested: Decimal
    cash: Decimal
    idle_cash_since: Optional[date] = None
    limit_years: List[LimitYearOut]
    movements: List[MovementOut]
    trades: List[TradeOut]
    deposits_to_add: List[DepositCandidateOut]
    # A 401(k)'s contributions taken from pay, and the employer's match.
    payroll: List[PayrollContributionOut] = []


class TradeIn(BaseModel):
    symbol: str = Field(min_length=1, max_length=12)
    amount: Decimal = Field(gt=0, max_digits=15, decimal_places=2)
    traded_on: date
    side: Literal["buy", "sell"] = "buy"


class PayrollContributionIn(BaseModel):
    amount: Decimal = Field(gt=0, max_digits=15, decimal_places=2)
    date: date
    kind: Literal["own", "employer"]


class AddDepositIn(BaseModel):
    transaction_id: int
    year: Optional[int] = None


class ContributionYearIn(BaseModel):
    year: int


def _out(summary: service.Summary) -> InvestmentSummaryOut:
    account = summary.account
    return InvestmentSummaryOut(
        account_id=account.id,
        name=account.name,
        kind=account.investment_kind,
        kind_label=service.kind_label(account),
        put_in=summary.put_in,
        before_tracking=summary.before_tracking,
        positions=[PositionOut(symbol=p.symbol, amount=p.amount) for p in summary.positions],
        invested=summary.invested,
        cash=summary.cash,
        idle_cash_since=summary.idle_cash_since,
        limit_years=[
            LimitYearOut(
                year=m.year, limit=m.limit, limit_estimated=m.limit_estimated,
                contributed=m.contributed, remaining=m.remaining, over=m.over,
                deadline=m.deadline, days_left=m.days_left,
                pace=PaceOut(per=m.pace.per, amount=m.pace.amount, count=m.pace.count) if m.pace else None,
            )
            for m in summary.limit_years
        ],
        movements=[
            MovementOut(
                transfer_id=m.transfer_id, date=m.on, amount=m.amount,
                other_account_id=m.other_account_id, other_account_name=m.other_account_name,
                year=m.year, years=m.years, from_bank_row=m.from_bank_row, note=m.note,
            )
            for m in summary.movements
        ],
        trades=[
            TradeOut(id=t.id, symbol=t.symbol, amount=t.amount, traded_on=t.traded_on)
            for t in summary.trades
        ],
        deposits_to_add=[
            DepositCandidateOut(
                transaction_id=c.transaction_id, date=c.on, amount=c.amount,
                account_id=c.account_id, account_name=c.account_name,
                description=c.description, years=c.years,
            )
            for c in summary.deposits_to_add
        ],
        payroll=[
            PayrollContributionOut(id=c.id, date=c.contributed_on, amount=c.amount, kind=c.kind)
            for c in summary.payroll
        ],
    )


def _account(db: Session, user: User, account_id: int):
    account = service.get_capital_account(db, user.id, account_id)
    if account is None:
        raise HTTPException(status_code=404, detail="Investment account not found")
    return account


def _summary(db: Session, user: User, account) -> InvestmentSummaryOut:
    db.refresh(account)
    return _out(service.summarize(db, user, account))


# ─── Routes ─────────────────────────────────────────────────────────────────
@router.get("/accounts", response_model=List[InvestmentSummaryOut])
def list_investment_accounts(db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    return [_out(service.summarize(db, current_user, a)) for a in service.capital_accounts(db, current_user.id)]


@router.get("/accounts/{account_id}", response_model=InvestmentSummaryOut)
def get_investment_account(account_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    return _out(service.summarize(db, current_user, _account(db, current_user, account_id)))


@router.post("/accounts/{account_id}/trades", response_model=InvestmentSummaryOut, status_code=status.HTTP_201_CREATED)
def add_trade(
    account_id: int, body: TradeIn,
    db: Session = Depends(get_db), current_user: User = Depends(get_current_user),
):
    account = _account(db, current_user, account_id)
    try:
        service.add_trade(db, current_user, account, body.symbol, body.amount, body.traded_on, body.side)
    except service.InvestmentError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return _summary(db, current_user, account)


@router.delete("/accounts/{account_id}/trades/{trade_id}", response_model=InvestmentSummaryOut)
def delete_trade(
    account_id: int, trade_id: int,
    db: Session = Depends(get_db), current_user: User = Depends(get_current_user),
):
    account = _account(db, current_user, account_id)
    try:
        service.delete_trade(db, current_user, account, trade_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return _summary(db, current_user, account)


@router.post("/accounts/{account_id}/payroll", response_model=InvestmentSummaryOut, status_code=status.HTTP_201_CREATED)
def add_payroll_contribution(
    account_id: int, body: PayrollContributionIn,
    db: Session = Depends(get_db), current_user: User = Depends(get_current_user),
):
    """Record a 401(k) contribution that came straight from a paycheck, or an employer match."""
    account = _account(db, current_user, account_id)
    try:
        service.add_payroll_contribution(db, current_user, account, body.amount, body.date, body.kind)
    except service.InvestmentError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return _summary(db, current_user, account)


@router.delete("/accounts/{account_id}/payroll/{contribution_id}", response_model=InvestmentSummaryOut)
def remove_payroll_contribution(
    account_id: int, contribution_id: int,
    db: Session = Depends(get_db), current_user: User = Depends(get_current_user),
):
    account = _account(db, current_user, account_id)
    try:
        service.remove_payroll_contribution(db, current_user, account, contribution_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return _summary(db, current_user, account)


@router.post("/accounts/{account_id}/deposits", response_model=InvestmentSummaryOut, status_code=status.HTTP_201_CREATED)
def add_bank_deposit(
    account_id: int, body: AddDepositIn,
    db: Session = Depends(get_db), current_user: User = Depends(get_current_user),
):
    """Add a bank withdrawal (a row the bank imported) as a deposit into this account."""
    account = _account(db, current_user, account_id)
    try:
        service.add_bank_deposit(db, current_user, account, body.transaction_id, body.year)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except service.InvestmentError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return _summary(db, current_user, account)


@router.patch("/accounts/{account_id}/deposits/{transfer_id}", response_model=InvestmentSummaryOut)
def set_contribution_year(
    account_id: int, transfer_id: int, body: ContributionYearIn,
    db: Session = Depends(get_db), current_user: User = Depends(get_current_user),
):
    account = _account(db, current_user, account_id)
    try:
        service.set_contribution_year(db, current_user, account, transfer_id, body.year)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except service.InvestmentError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return _summary(db, current_user, account)


@router.delete("/accounts/{account_id}/movements/{transfer_id}", response_model=InvestmentSummaryOut)
def remove_movement(
    account_id: int, transfer_id: int,
    db: Session = Depends(get_db), current_user: User = Depends(get_current_user),
):
    """Undo a deposit or withdrawal. A bank row it came from stays, filed as it was."""
    account = _account(db, current_user, account_id)
    try:
        service.remove_movement(db, current_user, account, transfer_id)
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return _summary(db, current_user, account)
