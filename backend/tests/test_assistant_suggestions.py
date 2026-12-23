"""The questions on an empty chat follow from the day's figures."""

from datetime import timedelta
from decimal import Decimal

import pytest

from models.database import Budget, RecurringTransaction, SavingsGoal, Transaction
from routers import assistant
from routers.assistant.suggestions import suggested_questions
from utils.dates import user_today


def prompts(db, user):
    return [s["prompt"] for s in suggested_questions(db, user)]


def test_a_new_person_is_asked_nothing_about_money_that_is_not_there(db_session, user):
    assert prompts(db_session, user)[0] == "What can you do for me?"


def test_a_quiet_day_offers_the_usual_four(db_session, user, account):
    asked = prompts(db_session, user)
    assert len(asked) == 4 and asked[0] == "How does this month compare with a usual one?"


def test_todays_figures_come_first(db_session, user, account, category):
    today = user_today(user)
    db_session.add_all([
        Budget(user_id=user.id, category_id=category.id, amount=Decimal("100"), starts_on=today.replace(day=1), is_active=True),
        Transaction(user_id=user.id, account_id=account.id, category_id=category.id, amount=Decimal("-150"), transaction_date=today),
        RecurringTransaction(user_id=user.id, account_id=account.id, amount=Decimal("-30"), description="Gym", period="monthly",
                             next_date=today + timedelta(days=3), is_active=True),
        SavingsGoal(user_id=user.id, name="Trip", target_amount=Decimal("500"), deadline=today + timedelta(days=60)),
    ])
    db_session.commit()
    assert prompts(db_session, user) == [
        f"Why is {category.name} over budget this month?",
        "Which bills are due in the next 7 days, and is the money there?",
        "Am I on track for Trip?",
        "How does this month compare with a usual one?",
    ]


def test_only_a_goal_with_money_still_to_find_is_asked_about(client, db_session, user, auth_headers):
    from tests.goal_world import World

    world = World(client, auth_headers, db_session, user)
    soon = (user_today(user) + timedelta(days=60)).isoformat()
    world.goal("Shelter", 500, deadline=soon, is_emergency_fund=True)
    bought = world.goal("Laptop", 700, deadline=soon)
    world.pay(bought, world.buy(700))
    old = world.goal("Old trip", 900, deadline=soon)
    world.pay(old, world.buy(10))
    world.call("POST", f"/savings-goals/{old}/archive")
    assert not [p for p in prompts(db_session, user) if p.startswith("Am I on track")]


def test_rows_without_a_category_are_counted(db_session, user, account):
    today = user_today(user)
    db_session.add_all(Transaction(user_id=user.id, account_id=account.id, amount=Decimal("-5"), transaction_date=today) for _ in range(3))
    db_session.commit()
    assert "Help me file my 3 transactions without a category" in prompts(db_session, user)


@pytest.mark.parametrize("message", [
    "Mark my last transaction as a one-off", "Use my trip money for my last transaction", "File my recent transactions under Dining", "Move $50, my balance allows it",
])
def test_a_change_never_goes_to_the_tier_without_write_tools(message):
    assert assistant._route_request(message) == "standard"


def test_a_category_that_jumped_is_compared_over_the_same_days(db_session, user, account, category):
    from datetime import date

    from routers.assistant.suggestions import _biggest_jump

    def spend(amount, on):
        db_session.add(Transaction(user_id=user.id, account_id=account.id, category_id=category.id, amount=Decimal(amount), transaction_date=on))
        db_session.commit()

    today = date(2026, 3, 31)  # February has no 31st.
    spend("-200", date(2026, 3, 5))
    assert _biggest_jump(db_session, user, today) is None
    spend("-60", date(2026, 2, 28))
    assert _biggest_jump(db_session, user, today) == category.name
    assert _biggest_jump(db_session, user, date(2026, 3, 10)) is None  # nothing by the 10th of February to compare with
