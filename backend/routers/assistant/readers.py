"""Read tools for the plan, the year, the categories and the banks.

Like `tools`, each one only reads and does its own arithmetic. They reuse what
the screens read (the paycheck plan's own response, the shared classifier), so
Fin and the page cannot show two different figures.
"""

from calendar import monthrange
from datetime import date, timezone
from decimal import Decimal
from typing import Optional

from fastapi import HTTPException
from sqlalchemy.orm import Session

from models.auth import User
from models.database import Account, Category, PayrollContribution, Transaction, Transfer
from routers.assistant import _user_today
from routers.assistant.helpers import _jsonable
from utils.dates import user_zone

ZERO = Decimal("0")
MAX_LISTED_CATEGORIES = 150


def _t_list_categories(db: Session, user: User, **_) -> dict:
    """Every category the user can file under, by what it counts as."""
    rows = (
        db.query(Category.name, Category.type)
        .filter((Category.user_id == user.id) | (Category.user_id.is_(None)))
        .order_by(Category.type, Category.name)
        .limit(MAX_LISTED_CATEGORIES)
        .all()
    )
    by_type: dict[str, list[str]] = {}
    for name, kind in rows:
        names = by_type.setdefault(kind or "expense", [])
        if name not in names:
            names.append(name)
    return {
        "categories": by_type,
        "note": "Transfer and investment categories count as neither income nor spending.",
    }


def _t_get_paycheck_plan(db: Session, user: User, **_) -> dict:
    """The Savings page's paycheck plan: the latest payday, its split, what is free."""
    from routers.paycheck_plan import _response

    plan = _response(db, user)

    def payers(rows) -> list[dict]:
        return [
            {
                "name": s.name, "paychecks_seen": s.count, "typical_amount": _jsonable(s.typical_amount),
                "every_days": s.gap_days, "last_paid": _jsonable(s.last_on),
            }
            for s in rows
        ]

    out: dict = {"configured": plan.configured}
    if not plan.configured:
        out["regular_payers_found"] = payers(plan.suggested_sources)
        out["note"] = "No paycheck plan is set up. The user can start one on the Savings page."
        return out

    out.update({
        "payers": [s.name for s in plan.sources],
        "days_between_paydays": plan.gap_days,
        "paydays_per_month": _jsonable(plan.paydays_per_month),
        "lines": [
            {
                "for": line.goal_name,
                "kind": "goal" if line.goal_id is not None else "retirement",
                "amount_each_payday": _jsonable(line.amount),
                "kept_in": line.account_name,
            }
            for line in plan.lines
        ],
        "new_payers_to_ask_about": payers(plan.new_payers),
        "payers_gone_quiet": [{"name": q.name, "last_paid": _jsonable(q.last_on)} for q in plan.quiet_payers],
        "retirement_room": [
            {
                "account": target.name,
                "years": [
                    {
                        "tax_year": y.year, "room_left": _jsonable(y.remaining), "deadline": _jsonable(y.deadline),
                        "suggested_each_payday": _jsonable(y.suggested), "paydays_left": y.paydays_left,
                    }
                    for y in target.years
                ],
            }
            for target in plan.investment_targets
        ],
    })
    latest = plan.latest
    if latest is None:
        out["latest_payday"] = None
        return out
    out["latest_payday"] = {
        "date": _jsonable(latest.date),
        "paid": _jsonable(latest.amount),
        "from": [d.name for d in latest.deposits],
        "next_payday": _jsonable(latest.next_payday),
        "bills_until_then": [
            {"name": b.name, "amount": _jsonable(b.amount), "date": _jsonable(b.date), "paid": b.paid, "overdue": b.overdue}
            for b in latest.bills
        ],
        "bills_total": _jsonable(latest.bills_total),
        "lines": [
            {
                "for": line.goal_name, "amount": _jsonable(line.amount), "done": line.done,
                **({"deposited_since_payday": _jsonable(line.deposited)} if line.investment_account_id is not None else {}),
            }
            for line in latest.lines
        ],
        "planned_total": _jsonable(latest.planned_total),
        # The paycheck less bills and lines, whether or not they are done yet.
        "free_from_this_paycheck": _jsonable(latest.free),
    }
    return out


def _bank_connections(db: Session, user: User) -> list[dict]:
    from routers.plaid_router import attention
    from routers.plaid_router.models import PlaidItem

    zone = user_zone(user)
    linked: dict[int, list[str]] = {}
    for item_id, name in (
        db.query(Account.plaid_item_id, Account.name)
        .filter(Account.user_id == user.id, Account.plaid_item_id.isnot(None))
        .order_by(Account.id)
    ):
        linked.setdefault(item_id, []).append(name)
    out = []
    for item in db.query(PlaidItem).filter(PlaidItem.user_id == user.id).order_by(PlaidItem.id):
        good = attention.last_good(item)
        fix = attention.action(item)
        out.append({
            "bank": item.institution_name or "A bank",
            "accounts": linked.get(item.id, []),
            "data_as_of": good.replace(tzinfo=timezone.utc).astimezone(zone).date().isoformat() if good else None,
            "stale": attention.stale_days(item) is not None or fix is not None,
            "needs_user_to": {"reconnect": "sign in to the bank again", "connect": "connect the bank again"}.get(fix),
        })
    return out


def _t_get_bank_status(db: Session, user: User, **_) -> dict:
    """Whether each connected bank is still sending data, and how old it is."""
    banks = _bank_connections(db, user)
    stale = [b for b in banks if b["stale"]]
    return {
        "banks": banks,
        "all_up_to_date": not stale,
        "note": (
            "Balances and transactions of a stale bank are only as of its data_as_of date: say so when quoting them. "
            "Connections are repaired in Settings, Connections."
            if stale else None if banks else "No bank is connected; accounts are kept by hand."
        ),
    }


def _stale_bank_line(db: Session, user: User) -> str:
    """One warning for the live context, or nothing when every bank is current."""
    stale = [b for b in _bank_connections(db, user) if b["stale"]]
    if not stale:
        return ""
    named = "; ".join(
        f"{b['bank']} ({', '.join(b['accounts']) or 'its accounts'}) as of {b['data_as_of'] or 'an unknown date'}" for b in stale
    )
    return (
        f"Bank data that has stopped updating: {named}. "
        "When an answer uses these accounts, say the numbers are as of that date.\n"
    )


def _t_year_summary(db: Session, user: User, year: Optional[int] = None, **_) -> dict:
    """One calendar year, added up as the Your year page does."""
    from routers.assistant.tools import _pieces, _add_to_flow, _close_flow, _category_names
    from services.classification import load_lookups
    from services.investment_accounts import IRA_KINDS, PAYROLL_KIND
    from services.one_offs import one_offs

    today = _user_today(user)
    try:
        year = int(year) if year is not None else today.year
        start, year_end = date(year, 1, 1), date(year, 12, 31)
    except (TypeError, ValueError, OverflowError):
        raise HTTPException(status_code=400, detail="year must be a year, like 2026")
    # As the Your year page: a year in progress ends with the current month, so
    # rows dated for later months are left out. Retirement money there goes by
    # calendar year, whole.
    last_month = 12 if year < today.year else today.month if year == today.year else 1
    end = date(year, last_month, monthrange(year, last_month)[1])

    everything = db.query(Transaction).filter(Transaction.user_id == user.id).all()
    rows = [t for t in everything if start <= t.transaction_date <= end]
    lookups = load_lookups(db, user.id)
    flow = {"income": ZERO, "spending": ZERO, "refunds": ZERO}
    for tx in rows:
        _add_to_flow(flow, tx, lookups)
    totals = _close_flow(flow)
    kept = totals["income"] - totals["spending"]

    names = _category_names(db, user)
    by_category: dict[str, Decimal] = {}
    for piece in _pieces(rows, lookups):
        if piece.spent:
            label = names.get(piece.category_id) or "Uncategorized"
            by_category[label] = by_category.get(label, ZERO) + piece.spent

    big = one_offs(everything, lookups)
    in_year = {t.id: t for t in rows}

    retirement = {
        a.id for a in db.query(Account).filter(Account.user_id == user.id, Account.type == "capital")
        if a.investment_kind in IRA_KINDS or a.investment_kind == PAYROLL_KIND
    }
    added = taken_out = ZERO
    for t in db.query(Transfer).filter(
        Transfer.user_id == user.id, Transfer.transfer_date >= start, Transfer.transfer_date <= year_end,
    ):
        into, out_of = t.to_account_id in retirement, t.from_account_id in retirement
        if into and not out_of:
            added += Decimal(str(t.amount))
        elif out_of and not into:
            taken_out += Decimal(str(t.amount))
    payroll = {"own": ZERO, "employer": ZERO}
    for c in db.query(PayrollContribution).filter(
        PayrollContribution.user_id == user.id,
        PayrollContribution.contributed_on >= start, PayrollContribution.contributed_on <= year_end,
    ):
        payroll[c.kind] = payroll.get(c.kind, ZERO) + Decimal(str(c.amount))

    first = min((t.transaction_date for t in everything), default=None)
    return {
        "year": year,
        "through": _jsonable(min(end, today)) if start <= today else None,
        "records_start": _jsonable(first) if first and first > start else None,
        "income": _jsonable(totals["income"]),
        "spending": _jsonable(totals["spending"]),
        "refunds_taken_off_spending": _jsonable(flow["refunds"]),
        "kept": _jsonable(kept),
        "savings_rate_pct": _jsonable((kept / totals["income"] * 100).quantize(Decimal("0.1"))) if totals["income"] else None,
        "top_categories": [
            {"category": label, "spent": _jsonable(total)}
            for label, total in sorted(by_category.items(), key=lambda kv: kv[1], reverse=True)[:10] if total > 0
        ],
        "one_off_spending": _jsonable(sum((amount for tid, amount in big.items() if tid in in_year), ZERO)),
        "biggest_one_offs": [
            {"date": _jsonable(in_year[tid].transaction_date), "description": in_year[tid].description, "amount": _jsonable(amount)}
            for tid, amount in sorted(((t, a) for t, a in big.items() if t in in_year), key=lambda kv: kv[1], reverse=True)[:5]
        ],
        "into_retirement_accounts": _jsonable(added),
        "taken_out_of_retirement_accounts": _jsonable(taken_out),
        "retirement_from_pay": {"own": _jsonable(payroll["own"]), "employer": _jsonable(payroll["employer"])},
        "note": "Retirement from pay never reached a bank account, so it is in neither income nor what was kept.",
    }
