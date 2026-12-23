"""Refunds the user is waiting for.

The user says "I'm getting this back" on a purchase. Fintrack watches for the
money and points at the row that looks like it; the user confirms, as with
transfers and collections. Nothing here moves money or changes a total: a
refund already lowers spending by itself when the bank imports it.

A row looks like the refund when it came in on or after the purchase, is not
already another refund's answer, and is either from the same merchant for no
more than was expected, or for exactly that amount on the same account.
"""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from typing import Optional

from sqlalchemy import or_
from sqlalchemy.orm import Session, joinedload

from models.auth import lock_user
from models.database import Category, ExpectedRefund, Transaction

CENTS = Decimal("0.01")


class InvalidRefund(ValueError):
    """The refund cannot be saved; the message is for the user."""


def waiting(db: Session, user_id: int) -> list[ExpectedRefund]:
    return (
        db.query(ExpectedRefund)
        .options(joinedload(ExpectedRefund.transaction))
        .filter(ExpectedRefund.user_id == user_id, ExpectedRefund.received_on.is_(None))
        .order_by(ExpectedRefund.expected_by.is_(None), ExpectedRefund.expected_by, ExpectedRefund.id)
        .all()
    )


def expect(db: Session, user_id: int, purchase: Transaction, amount: Decimal, expected_by: Optional[date]) -> ExpectedRefund:
    """Start waiting, or change what is being waited for. Stages only."""
    amount = Decimal(str(amount)).quantize(CENTS)
    paid = -Decimal(str(purchase.amount))
    if paid <= 0:
        raise InvalidRefund("Only a purchase can be refunded.")
    if amount <= 0 or amount > paid:
        raise InvalidRefund(f"Enter an amount up to ${paid:,.2f}, what you paid.")
    if expected_by is not None and expected_by < purchase.transaction_date:
        raise InvalidRefund("The refund can't come before the purchase.")
    lock_user(db, user_id)
    row = db.query(ExpectedRefund).filter(ExpectedRefund.transaction_id == purchase.id).first()
    if row is None:
        row = ExpectedRefund(user_id=user_id, transaction_id=purchase.id)
        db.add(row)
    row.amount = amount
    row.expected_by = expected_by
    row.received_on = None
    row.refund_transaction_id = None
    db.flush()
    return row


def _candidates(db: Session, user_id: int, since: date) -> list[Transaction]:
    used = db.query(ExpectedRefund.refund_transaction_id).filter(
        ExpectedRefund.user_id == user_id, ExpectedRefund.refund_transaction_id.isnot(None),
    )
    return (
        db.query(Transaction)
        .outerjoin(Category, Category.id == Transaction.category_id)
        .filter(
            Transaction.user_id == user_id, Transaction.amount > 0,
            Transaction.transaction_date >= since, Transaction.id.notin_(used),
            # Money already filed as pay or as a move between accounts.
            or_(Transaction.category_id.is_(None), Category.type == "expense"),
        )
        .order_by(Transaction.transaction_date, Transaction.id)
        .all()
    )


def _score(refund: ExpectedRefund, row: Transaction) -> int:
    """How surely this row is the refund: 0 is not at all, more is surer."""
    purchase = refund.transaction
    if row.transaction_date < purchase.transaction_date:
        return 0
    amount, expected = Decimal(str(row.amount)), Decimal(str(refund.amount))
    same_merchant = bool(
        (purchase.plaid_merchant_entity_id and purchase.plaid_merchant_entity_id == row.plaid_merchant_entity_id)
        or (purchase.merchant_key and purchase.merchant_key == row.merchant_key)
    )
    if amount == expected:
        return 3 if same_merchant else 1 if row.account_id == purchase.account_id else 0
    return 2 if same_merchant and amount < expected else 0


def arrivals(db: Session, user_id: int, refunds: list[ExpectedRefund]) -> dict[int, Transaction]:
    """The row that looks like each refund, by refund id. One row answers one refund."""
    if not refunds:
        return {}
    rows = _candidates(db, user_id, min(r.transaction.transaction_date for r in refunds))
    pairs = sorted(
        ((_score(refund, row), refund.id, row) for refund in refunds for row in rows if _score(refund, row)),
        key=lambda pair: (-pair[0], pair[2].transaction_date, pair[2].id),
    )
    found: dict[int, Transaction] = {}
    taken: set[int] = set()
    for _, refund_id, row in pairs:
        if refund_id not in found and row.id not in taken:
            found[refund_id] = row
            taken.add(row.id)
    return found


def receive(db: Session, refund: ExpectedRefund, row: Optional[Transaction], today: date) -> None:
    """The user says it came, with the row that paid it when there is one. Stages only."""
    if row is not None:
        lock_user(db, refund.user_id)
        if Decimal(str(row.amount)) <= 0:
            raise InvalidRefund("A refund is money coming in.")
        taken = db.query(ExpectedRefund.id).filter(
            ExpectedRefund.refund_transaction_id == row.id, ExpectedRefund.id != refund.id,
        ).first()
        if taken:
            raise InvalidRefund("That one already answers another refund.")
    refund.refund_transaction_id = row.id if row is not None else None
    refund.received_on = row.transaction_date if row is not None else today
