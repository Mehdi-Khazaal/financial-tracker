"""The paycheck plan API. The rules live in `services.paycheck_plan`."""

from datetime import date
from decimal import Decimal
from typing import List, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, model_validator
from sqlalchemy.orm import Session

from models.auth import User
from models.database import get_db
from services import paycheck_plan as service
from services import investment_accounts, recurring_bills
from utils.auth import get_current_user
from utils.dates import user_today

router = APIRouter(prefix="/paycheck-plan", tags=["paycheck plan"])


# ─── Schemas ──────────────────────────────────────────────────────────────────
class PaycheckSourceIn(BaseModel):
    merchant_key: str = Field(min_length=1, max_length=120)
    name: str = Field(min_length=1, max_length=120)


class PaycheckLineIn(BaseModel):
    """Toward a goal (kept in `account_id`) or into a retirement account, never both."""

    goal_id: Optional[int] = None
    investment_account_id: Optional[int] = None
    amount: Decimal = Field(gt=0, le=1_000_000)
    account_id: Optional[int] = None

    @model_validator(mode="after")
    def one_target(self):
        if (self.goal_id is None) == (self.investment_account_id is None):
            raise ValueError("Each line goes to one goal or one retirement account")
        return self


class PaycheckPlanIn(BaseModel):
    sources: List[PaycheckSourceIn] = Field(default_factory=list, max_length=20)
    lines: List[PaycheckLineIn] = Field(default_factory=list, max_length=50)
    notify: bool = True
    # Payers the user unticked: remembered, so they are not asked about again.
    not_paychecks: List[PaycheckSourceIn] = Field(default_factory=list, max_length=20)


class PayerAnswerIn(PaycheckSourceIn):
    answer: Literal["paycheck", "not_paycheck", "retire", "keep"]


class DismissIn(BaseModel):
    payday: date


class TickIn(BaseModel):
    payday: date
    line_id: int
    set_aside: bool = True


class PaycheckSourceOut(BaseModel):
    merchant_key: str
    name: str


class PaycheckLineOut(BaseModel):
    id: int
    goal_id: Optional[int] = None
    investment_account_id: Optional[int] = None
    # The goal's name, or the retirement account's.
    goal_name: str
    amount: Decimal
    account_id: Optional[int] = None
    account_name: Optional[str] = None


class SourceSuggestionOut(BaseModel):
    merchant_key: str
    name: str
    count: int
    typical_amount: Decimal
    gap_days: int
    last_on: date


class QuietPayerOut(PaycheckSourceOut):
    last_on: Optional[date] = None


class TargetYearOut(BaseModel):
    year: int
    limit_estimated: bool
    remaining: Decimal
    over: Decimal
    deadline: date
    suggested: Optional[Decimal] = None
    paydays_left: Optional[int] = None


class InvestmentTargetOut(BaseModel):
    account_id: int
    name: str
    kind_label: str
    years: List[TargetYearOut]


class DepositOut(BaseModel):
    name: str
    amount: Decimal
    account_id: int


class BillDueOut(BaseModel):
    name: str
    amount: Decimal
    date: date
    paid: bool
    overdue: bool = False


class PaydayLineOut(PaycheckLineOut):
    done: bool
    set_aside: bool
    # The payday it was ticked for, to undo it.
    ticked_on: Optional[date] = None
    # Retirement lines: what has been recorded into the account since payday.
    deposited: Decimal = Decimal("0")


class PaydayOut(BaseModel):
    date: date
    amount: Decimal
    deposits: List[DepositOut]
    next_payday: date
    bills: List[BillDueOut]
    bills_total: Decimal
    lines: List[PaydayLineOut]
    planned_total: Decimal
    free: Decimal


class PaycheckPlanOut(BaseModel):
    configured: bool
    notify: bool
    sources: List[PaycheckSourceOut]
    lines: List[PaycheckLineOut]
    suggested_sources: List[SourceSuggestionOut]
    gap_days: int
    paydays_per_month: Decimal
    latest: Optional[PaydayOut] = None
    dismissed_payday: Optional[date] = None
    # Regular deposits that may be a new job, and payers that went quiet.
    new_payers: List[SourceSuggestionOut] = []
    quiet_payers: List[QuietPayerOut] = []
    investment_targets: List[InvestmentTargetOut] = []


# ─── Serialisation ────────────────────────────────────────────────────────────
def _line_out(line) -> dict:
    return {
        "id": line.id,
        "goal_id": line.goal_id,
        "investment_account_id": line.investment_account_id,
        "goal_name": service.line_name(line),
        "amount": line.amount,
        "account_id": line.account_id,
        "account_name": line.account.name if line.account else None,
    }


def _suggestion_out(s: service.SourceSuggestion) -> SourceSuggestionOut:
    return SourceSuggestionOut(
        merchant_key=s.merchant_key, name=s.name, count=s.count,
        typical_amount=s.typical_amount, gap_days=s.gap_days, last_on=s.last_on,
    )


def _targets(db: Session, user: User, today: date, gap: int, has_paydays: bool = False) -> List[InvestmentTargetOut]:
    return [
        InvestmentTargetOut(
            account_id=t.account.id, name=t.account.name, kind_label=investment_accounts.kind_label(t.account),
            years=[
                TargetYearOut(
                    year=y.year, limit_estimated=y.limit_estimated, remaining=y.remaining, over=y.over,
                    deadline=y.deadline, suggested=y.suggested, paydays_left=y.paydays_left,
                )
                for y in t.years
            ],
        )
        for t in investment_accounts.plan_targets(db, user, today, gap, has_paydays=has_paydays)
    ]


def _response(db: Session, user: User) -> PaycheckPlanOut:
    today = user_today(user)
    # As on the Recurring page: a bill whose charge is already in the ledger is
    # paid, not overdue. Repeating it changes nothing.
    if recurring_bills.reconcile_user(db, user, today=today):
        db.commit()
    plan = service.get_plan(db, user.id)
    regular = service.suggest_sources(db, user.id, today, min_paychecks=service.MIN_TO_ASK)
    suggestions = [_suggestion_out(s) for s in regular if s.count >= service.MIN_PAYCHECKS]
    if plan is None:
        return PaycheckPlanOut(
            configured=False, notify=True, sources=[], lines=[], suggested_sources=suggestions,
            gap_days=service.DEFAULT_GAP_DAYS,
            paydays_per_month=service.paydays_per_month(service.DEFAULT_GAP_DAYS).quantize(Decimal("0.01")),
            investment_targets=_targets(db, user, today, service.DEFAULT_GAP_DAYS),
        )
    days = service.plan_paydays(db, plan, today)
    current, gap = service.latest_payday_plan(db, plan, today, days)
    latest = None
    if current is not None:
        latest = PaydayOut(
            date=current.payday.on,
            amount=current.payday.amount,
            deposits=[DepositOut(name=d.name, amount=d.amount, account_id=d.account_id) for d in current.payday.deposits],
            next_payday=current.next_payday,
            bills=[BillDueOut(name=b.name, amount=b.amount, date=b.on, paid=b.paid, overdue=b.overdue) for b in current.bills],
            bills_total=current.bills_total,
            lines=[
                PaydayLineOut(
                    **{**_line_out(s.line), "amount": s.amount},
                    done=s.done, set_aside=s.set_aside, ticked_on=s.ticked_on, deposited=s.deposited,
                )
                for s in current.lines
            ],
            planned_total=current.planned_total,
            free=current.free,
        )
    return PaycheckPlanOut(
        configured=bool(plan.sources),
        notify=plan.notify,
        sources=[PaycheckSourceOut(merchant_key=s.merchant_key, name=s.name) for s in plan.sources],
        lines=[PaycheckLineOut(**_line_out(line)) for line in plan.lines],
        suggested_sources=suggestions,
        gap_days=gap,
        paydays_per_month=service.paydays_per_month(gap).quantize(Decimal("0.01")),
        latest=latest,
        dismissed_payday=plan.dismissed_payday,
        new_payers=[_suggestion_out(s) for s in service.new_payers(db, plan, regular)] if plan.sources else [],
        quiet_payers=[
            QuietPayerOut(merchant_key=q.source.merchant_key, name=q.source.name, last_on=q.last_on)
            for q in service.quiet_payers(plan, days, today)
        ],
        investment_targets=_targets(db, user, today, gap, bool(days)),
    )


# ─── Routes ───────────────────────────────────────────────────────────────────
@router.get("", response_model=PaycheckPlanOut)
def get_paycheck_plan(db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """The plan, the latest payday worked through it, and payers that look like pay."""
    return _response(db, current_user)


@router.put("", response_model=PaycheckPlanOut)
def put_paycheck_plan(body: PaycheckPlanIn, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    try:
        service.save_plan(
            db,
            current_user.id,
            sources=[(s.merchant_key, s.name) for s in body.sources],
            lines=[
                service.LineInput(
                    goal_id=l.goal_id, investment_account_id=l.investment_account_id,
                    amount=l.amount, account_id=l.account_id,
                )
                for l in body.lines
            ],
            notify=body.notify,
            not_paychecks=[(s.merchant_key, s.name) for s in body.not_paychecks],
        )
    except service.PlanError as error:
        db.rollback()
        raise HTTPException(status_code=400, detail=str(error)) from error
    return _response(db, current_user)


@router.post("/payers", response_model=PaycheckPlanOut)
def answer_payer(body: PayerAnswerIn, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """Answer "is this a paycheck?" for a new payer, or keep or retire a quiet one."""
    try:
        service.answer_payer(db, current_user.id, body.merchant_key, body.name, body.answer, user_today(current_user))
    except LookupError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    return _response(db, current_user)


@router.post("/dismiss", response_model=PaycheckPlanOut)
def dismiss_payday(body: DismissIn, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """Put a payday's Dashboard card away. The plan itself does not change."""
    try:
        service.dismiss_payday(db, current_user.id, body.payday)
    except LookupError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    return _response(db, current_user)


@router.post("/ticks", response_model=PaycheckPlanOut)
def tick_line(body: TickIn, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """Mark a line done for a payday; with `set_aside`, also set its money aside for the goal."""
    try:
        service.tick(db, current_user.id, body.line_id, body.payday, body.set_aside)
    except LookupError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    except service.NotEnoughFree as error:
        db.rollback()
        raise HTTPException(status_code=409, detail={"message": str(error), "available": str(error.available)}) from error
    except service.PlanError as error:
        db.rollback()
        raise HTTPException(status_code=400, detail=str(error)) from error
    return _response(db, current_user)


@router.delete("/lines/{line_id}/ticks/{payday}", response_model=PaycheckPlanOut)
def untick_line(line_id: int, payday: date, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    """Undo a tick; money it set aside is taken back off the goal."""
    service.untick(db, current_user.id, line_id, payday)
    return _response(db, current_user)
