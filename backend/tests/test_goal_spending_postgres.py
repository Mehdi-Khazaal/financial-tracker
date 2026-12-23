"""Two requests at the same instant, on a real Postgres.

SQLite has no row locks, so this needs a scratch server and is skipped without
one. Never point it at anything real; it only accepts this computer:

    GOAL_TEST_POSTGRES_URL=postgresql://postgres@127.0.0.1:55432/race pytest tests/test_goal_spending_postgres.py
"""

import os
import threading
from datetime import date
from decimal import Decimal
from urllib.parse import urlsplit

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from models.auth import User
from models.database import (
    Account, Base, Category, GoalSpend, PaycheckLine, PaycheckPlan, SavingsGoal, SavingsGoalAllocation, Transaction,
)
from services import goal_spending, paycheck_plan
from services.goal_spending import GoalSpendError
from services.ledger import LedgerResourceNotFound, LedgerService

URL = os.getenv("GOAL_TEST_POSTGRES_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="needs a scratch Postgres (GOAL_TEST_POSTGRES_URL)")
D = Decimal


@pytest.fixture
def pg():
    assert urlsplit(URL).hostname in ("127.0.0.1", "localhost"), "a scratch server on this computer only"
    engine = create_engine(URL, pool_size=20)
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False)
    with Session() as db:
        user = User(email="a@b.c", username="a", hashed_password="x")
        db.add(user)
        db.flush()
        travel = Category(user_id=user.id, name="Travel", type="expense")
        savings = Account(user_id=user.id, name="Savings", type="savings", balance=1000)
        card = Account(user_id=user.id, name="Visa", type="credit_card", balance=-1000)
        trip = SavingsGoal(user_id=user.id, name="Trip", target_amount=5000)
        bike = SavingsGoal(user_id=user.id, name="Bike", target_amount=5000)
        db.add_all([travel, savings, card, trip, bike])
        db.flush()
        buys = [Transaction(user_id=user.id, account_id=card.id, category_id=travel.id, amount=D("-400"),
                            description=f"Buy {i}", transaction_date=date(2026, 12, 5)) for i in range(4)]
        plan = PaycheckPlan(user_id=user.id)
        db.add_all([*buys, plan, SavingsGoalAllocation(user_id=user.id, goal_id=trip.id, account_id=savings.id, amount=500)])
        db.flush()
        line = PaycheckLine(user_id=user.id, plan_id=plan.id, goal_id=bike.id, amount=100, account_id=savings.id)
        db.add(line)
        db.commit()
        ids = dict(user=user.id, savings=savings.id, card=card.id, trip=trip.id, bike=bike.id, line=line.id,
                   buys=[b.id for b in buys])
    yield Session, ids
    engine.dispose()


def together(Session, *jobs):
    """Run every job at once, each in its own transaction; returns what each did."""
    gate, results = threading.Barrier(len(jobs)), [None] * len(jobs)

    def run(index, job):
        with Session() as db:
            gate.wait()
            try:
                job(db)
                db.commit()
                results[index] = "ok"
            except (GoalSpendError, LedgerResourceNotFound, paycheck_plan.PlanError) as error:
                db.rollback()
                results[index] = type(error).__name__
            except Exception as error:  # a deadlock or a broken constraint lands here
                db.rollback()
                results[index] = error

    threads = [threading.Thread(target=run, args=item) for item in enumerate(jobs)]
    [t.start() for t in threads]
    [t.join(30) for t in threads]
    assert not [r for r in results if not isinstance(r, str)], results
    return results


def aside(Session, goal_id):
    with Session() as db:
        return sum((a.amount for a in db.query(SavingsGoalAllocation).filter_by(goal_id=goal_id)), D("0"))


@pytest.mark.parametrize("attempt", range(5))
def test_the_same_payment_sent_many_times_at_once(pg, attempt):
    Session, ids = pg
    pay = lambda db: goal_spending.pay(db, ids["user"], ids["trip"], ids["buys"][0])  # noqa: E731
    assert together(Session, *[pay] * 8) == ["ok"] * 8
    with Session() as db:
        assert [s.amount for s in db.query(GoalSpend)] == [D("400")]
    assert aside(Session, ids["trip"]) == D("100")


@pytest.mark.parametrize("attempt", range(5))
def test_two_goals_cannot_both_pay_for_all_of_it(pg, attempt):
    Session, ids = pg
    results = together(Session, *[
        lambda db, goal=goal: goal_spending.pay(db, ids["user"], goal, ids["buys"][0], D("400")) for goal in (ids["trip"], ids["bike"])
    ])
    assert sorted(results) == ["GoalConflict", "ok"]


@pytest.mark.parametrize("attempt", range(5))
def test_the_same_dollars_cannot_cover_two_purchases(pg, attempt):
    Session, ids = pg
    results = together(Session, *[
        lambda db, tx=tx: goal_spending.pay(db, ids["user"], ids["trip"], tx, D("400"), [(ids["savings"], D("400"))])
        for tx in ids["buys"]
    ])
    assert sorted(results) == ["GoalConflict"] * 3 + ["ok"]
    assert aside(Session, ids["trip"]) == D("100")


@pytest.mark.parametrize("attempt", range(5))
def test_everything_at_once_never_promises_more_than_there_is(pg, attempt):
    """Paying, undoing, deleting, setting aside and the paycheck plan together,
    in opposite orders: no deadlock, and the account is never over-promised."""
    Session, ids = pg
    with Session() as db:
        spend = goal_spending.pay(db, ids["user"], ids["trip"], ids["buys"][0])[0].id
        db.commit()
    user, buys = ids["user"], ids["buys"]
    together(
        Session,
        lambda db: goal_spending.undo(db, user, ids["trip"], spend),
        lambda db: LedgerService(db).delete_transaction(user, buys[0]),
        lambda db: LedgerService(db).update_transaction(user, buys[1], {"amount": D("-50")}),
        lambda db: goal_spending.pay(db, user, ids["bike"], buys[1]),
        lambda db: goal_spending.set_allocations(db, user, ids["bike"], [(ids["savings"], D("600"))]),
        lambda db: goal_spending.set_allocations(db, user, ids["bike"], [(ids["savings"], D("450"))]),
        lambda db: paycheck_plan.tick(db, user, ids["line"], date(2026, 12, 18), True),
        lambda db: LedgerService(db).stage_transaction(user, {
            "account_id": ids["card"], "amount": D("-5"), "description": "Tea", "transaction_date": date(2026, 12, 6)}),
    )
    with Session() as db:
        assert goal_spending.free_capacity(db, user, ids["savings"]) >= 0
        for tx in db.query(Transaction):
            assert sum((s.amount for s in tx.goal_spends), D("0")) <= abs(tx.amount)


@pytest.mark.parametrize("attempt", range(3))
def test_one_paycheck_tick_sets_money_aside_once(pg, attempt):
    Session, ids = pg
    tick = lambda db: paycheck_plan.tick(db, ids["user"], ids["line"], date(2026, 12, 18), True)  # noqa: E731
    together(Session, *[tick] * 4)
    assert aside(Session, ids["bike"]) == D("100")


def test_a_card_fin_is_showing_holds_no_lock_and_two_of_them_pay_once(pg):
    from sqlalchemy import text

    from fastapi import HTTPException
    from routers.assistant import writes

    Session, ids = pg
    with Session() as chat:
        user = chat.get(User, ids["user"])
        card = writes.propose(chat, user, "pay_from_goal", {"goal": "Trip", "transaction_id": ids["buys"][0]})
        # The chat's own transaction is still open while others write.
        with Session() as other:
            other.execute(text("SET LOCAL lock_timeout = '2s'"))
            goal_spending.lock(other, ids["user"])
            goal_spending.set_allocations(other, ids["user"], ids["bike"], [(ids["savings"], D("10"))])
            other.commit()

    gate, results = threading.Barrier(2), []

    def confirm():
        with Session() as db:
            me = db.get(User, ids["user"])
            gate.wait()
            try:
                results.append(writes.execute(db, me, "pay_from_goal", card.input))
            except HTTPException as error:
                results.append(error.status_code)

    threads = [threading.Thread(target=confirm) for _ in range(2)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert sorted(results, key=str) == ["$400.00 paid from Trip.", 409]
    with Session() as db:
        assert db.query(GoalSpend).count() == 1
        assert db.query(SavingsGoalAllocation.amount).filter_by(goal_id=ids["trip"]).scalar() == 100
