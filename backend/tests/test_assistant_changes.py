"""Changes Fin prepares: the card says what will happen, and only that happens.

Each test proposes as the model would and confirms as the person would, with a
token, through the API. Between the two, the world may have moved on.
"""

import json
from datetime import date, timedelta
from decimal import Decimal

import pytest
from fastapi import HTTPException

from models.auth import User
from models.database import (
    Account, AssistantMessage, AssistantConversation, Budget, Category, Collection, CollectionTransaction,
    InvestmentTrade, RecurringTransaction, SavingsGoal, SavingsGoalAllocation, Transaction, TransactionSplit, Transfer,
)
from routers import assistant
from routers.assistant import writes
from utils import auth as auth_utils
from tests.goal_world import World
from utils.dates import user_today


@pytest.fixture
def book(db_session, user):
    def add(row):
        db_session.add(row)
        db_session.flush()
        return row

    out = {"add": add}
    for name, kind in (("Dining", "expense"), ("Transport", "expense"), ("Salary", "income")):
        out[name] = add(Category(user_id=user.id, name=name, type=kind, color="#fff"))
    for name, kind, balance, extra in (
        ("Spend", "checking", "1000", {}), ("Reserve", "savings", "2000", {}),
        ("Card", "credit_card", "-50", {"plaid_account_id": "p1"}), ("Roth", "capital", "500", {"investment_kind": "roth_ira"}),
    ):
        out[name] = add(Account(user_id=user.id, name=name, type=kind, balance=Decimal(balance), currency="USD", **extra))
    out["rides"] = [
        add(Transaction(user_id=user.id, account_id=out["Spend"].id, category_id=cat, amount=Decimal(amount),
                        description=f"UBER TRIP {n}", transaction_date=date(2026, 11, n)))
        for n, (cat, amount) in enumerate([(out["Dining"].id, "-12.50"), (None, "-8"), (out["Dining"].id, "-20")], start=1)
    ]
    db_session.commit()
    return out


@pytest.fixture
def run(client, db_session, user, auth_headers):
    """Prepare a change; confirm it with `.confirm()`."""
    class Prepared:
        def __init__(self, tool, inp):
            self.tool = tool
            self.card = writes.propose(db_session, user, tool, inp)
            self.token = assistant._register_pending_action(db_session, user.id, None, tool, self.card.input)

        def confirm(self):
            # As the browser does: the input came to it as JSON and goes back.
            body = {"tool": self.tool, "input": json.loads(json.dumps(self.card.input)), "action_token": self.token}
            response = client.post("/assistant/execute", headers=auth_headers, json=body)
            db_session.expire_all()
            return response

    return Prepared


def refused(db_session, user, tool, **inp):
    with pytest.raises(HTTPException) as error:
        writes.propose(db_session, user, tool, inp)
    return error.value.detail


# ─── Recategorize ─────────────────────────────────────────────────────────────
def test_recategorize_shows_every_step_and_files_all_rows(db_session, user, book, run):
    prepared = run("recategorize_transactions", {"category": "transport", "search": "uber"})

    assert prepared.card.summary == 'File 3 transactions under "Transport"'
    assert prepared.card.details == [
        "From Dining (2), Uncategorized (1) to Transport",
        "Nov 3, 2026 · UBER TRIP 3 · -$20.00 · Dining → Transport",
        "Nov 2, 2026 · UBER TRIP 2 · -$8.00 · Uncategorized → Transport",
        "Nov 1, 2026 · UBER TRIP 1 · -$12.50 · Dining → Transport",
    ]
    assert all(t.category_id != book["Transport"].id for t in book["rides"])  # nothing yet

    done = prepared.confirm()

    assert done.json()["message"] == "3 transactions filed under Transport. Before: Dining (2), Uncategorized (1)."
    assert {t.category_id for t in book["rides"]} == {book["Transport"].id}
    assert {t.category_source for t in book["rides"]} == {"user"}
    assert db_session.get(Account, book["Spend"].id).balance == Decimal("1000")


def test_a_second_confirm_does_nothing(book, run):
    prepared = run("recategorize_transactions", {"category": "Transport", "search": "uber"})
    first, second = prepared.confirm(), prepared.confirm()
    assert first.status_code == second.status_code == 200 and first.json() == second.json()


def test_one_row_changed_since_means_none_change(db_session, user, book, run):
    prepared = run("recategorize_transactions", {"category": "Transport", "search": "uber"})
    book["rides"][1].category_id = book["Dining"].id
    db_session.commit()

    response = prepared.confirm()

    assert response.status_code == 409 and "changed after Fin prepared it" in response.json()["detail"]
    assert [t.category_id for t in book["rides"]] == [book["Dining"].id] * 3


def test_a_deleted_row_or_a_new_amount_is_refused_too(db_session, book, run):
    prepared = run("recategorize_transactions", {"category": "Transport", "search": "uber"})
    book["rides"][0].amount = Decimal("-13")
    db_session.commit()
    assert prepared.confirm().status_code == 409

    prepared = run("recategorize_transactions", {"category": "Transport", "search": "uber"})
    db_session.delete(book["rides"][0])
    db_session.commit()
    assert prepared.confirm().status_code == 409


def test_split_purchases_are_left_alone_and_said_so(db_session, user, book, run):
    for name, amount in (("Dining", "-12"), ("Transport", "-8")):
        book["add"](TransactionSplit(transaction_id=book["rides"][2].id, user_id=user.id, category_id=book[name].id, amount=Decimal(amount)))
    db_session.commit()
    db_session.expire_all()
    prepared = run("recategorize_transactions", {"category": "Transport", "search": "uber"})

    assert prepared.card.summary.startswith("File 2 transactions")
    assert prepared.card.details[-1] == "1 split purchase left as it is"
    prepared.confirm()
    assert len(book["rides"][2].splits) == 2


def test_recategorize_refuses_what_it_cannot_show(db_session, user, book, monkeypatch):
    assert "Closest: Transport" in refused(db_session, user, "recategorize_transactions", category="Transprt", search="uber")
    assert "Give transaction_ids" in refused(db_session, user, "recategorize_transactions", category="Transport")
    assert "not found" in refused(db_session, user, "recategorize_transactions", category="Transport", transaction_ids=[999])
    monkeypatch.setattr(writes, "MAX_ROWS", 2)
    assert "3 transactions match; at most 2" in refused(db_session, user, "recategorize_transactions", category="Transport", search="uber")


def test_a_full_card_fits_the_request_limit(db_session, user, book):
    db_session.add_all(
        Transaction(user_id=user.id, account_id=book["Spend"].id, amount=Decimal("-12345.67"), description="Bulk", transaction_date=date(2026, 10, 1))
        for _ in range(writes.MAX_ROWS)
    )
    db_session.commit()
    card = writes.propose(db_session, user, "recategorize_transactions", {"category": "Transport", "search": "bulk"})
    assert len(card.input["rows"]) == writes.MAX_ROWS
    assert assistant.ExecuteRequest(tool="x", input=card.input, action_token="t" * 40)


# ─── Whose rows ───────────────────────────────────────────────────────────────
@pytest.fixture
def stranger(db_session):
    other = User(email="s@example.com", username="stranger", hashed_password=auth_utils.get_password_hash("Password123"))
    db_session.add(other)
    db_session.flush()
    account = Account(user_id=other.id, name="Theirs", type="checking", balance=Decimal("100"))
    db_session.add(account)
    db_session.flush()
    row = Transaction(user_id=other.id, account_id=account.id, amount=Decimal("-5"), description="UBER THEIRS", transaction_date=date(2026, 11, 1))
    db_session.add(row)
    db_session.commit()
    return other, account, row


def test_another_persons_rows_cannot_be_proposed(db_session, user, book, stranger):
    _, _, row = stranger
    assert "not found" in refused(db_session, user, "recategorize_transactions", category="Transport", transaction_ids=[row.id])
    assert "No account is called" in refused(db_session, user, "record_transfer", from_account="Spend", to_account="Theirs", amount=1)


@pytest.mark.parametrize("tool, inp, move", [
    ("recategorize_transactions", {"category": "Transport", "search": "uber"}, "rides"),
    ("add_transaction", {"account_id": None, "amount": 5, "direction": "expense", "transaction_date": "2026-11-05"}, "Spend"),
    ("record_transfer", {"from_account": "Spend", "to_account": "Reserve", "amount": 5}, "Reserve"),
    ("set_aside_for_goal", {"goal": "Trip", "account": "Reserve", "amount": 5}, "Trip"),
    ("record_fund_trade", {"symbol": "SPY", "amount": 5, "side": "buy"}, "Roth"),
    ("pause_recurring_bill", {"bill": "Gym"}, "Gym"),
    ("add_to_collection", {"collection": "Ohio", "search": "uber"}, "Ohio"),
])
def test_ownership_is_checked_again_when_it_runs(db_session, user, book, stranger, run, tool, inp, move):
    """Between the card and the tap, the row now belongs to someone else."""
    other = stranger[0]
    book["Trip"] = book["add"](SavingsGoal(user_id=user.id, name="Trip", target_amount=Decimal("100")))
    book["Ohio"] = book["add"](Collection(user_id=user.id, name="Ohio"))
    book["Gym"] = book["add"](RecurringTransaction(
        user_id=user.id, account_id=book["Spend"].id, amount=Decimal("-30"), description="Gym", period="monthly", next_date=date(2027, 1, 1), is_active=True))
    db_session.commit()
    if "account_id" in inp:
        inp = {**inp, "account_id": book["Spend"].id}
    prepared = run(tool, inp)
    target = book[move][0] if move == "rides" else book[move]
    target.user_id = other.id
    db_session.commit()
    before = (db_session.query(Transaction).count(), db_session.query(Transfer).count())

    assert prepared.confirm().status_code in (404, 409)

    assert (db_session.query(Transaction).count(), db_session.query(Transfer).count()) == before
    assert db_session.query(SavingsGoalAllocation).count() == db_session.query(InvestmentTrade).count() == 0
    assert db_session.query(CollectionTransaction).count() == 0
    assert db_session.get(RecurringTransaction, book["Gym"].id).is_active is True


# ─── Adding a transaction ─────────────────────────────────────────────────────
def test_an_unknown_category_is_said_not_dropped(client, db_session, user, book, auth_headers):
    inp = {"account_id": book["Spend"].id, "amount": 12, "direction": "expense", "transaction_date": "2026-11-05", "category": "Coffee"}
    assert 'No category called "Coffee"' in refused(db_session, user, "add_transaction", **inp)

    token = assistant._register_pending_action(db_session, user.id, None, "add_transaction", inp)
    response = client.post("/assistant/execute", headers=auth_headers, json={"tool": "add_transaction", "input": inp, "action_token": token})
    assert response.status_code == 404
    assert db_session.query(Transaction).filter(Transaction.amount == -12).count() == 0


def test_a_bank_account_warns_that_the_bank_imports_it_too(db_session, user, book, run):
    inp = {"amount": 12, "direction": "expense", "transaction_date": "2026-11-05", "category": "Dining", "description": "Coffee"}
    by_hand = run("add_transaction", {**inp, "account_id": book["Spend"].id})
    linked = writes.propose(db_session, user, "add_transaction", {**inp, "account_id": book["Card"].id})

    assert by_hand.card.warning is None
    assert linked.warning == "Card is connected to a bank, which will import this too. You would have it twice."
    assert by_hand.card.summary == 'Record expense of $12.00: "Coffee" on Nov 5, 2026'
    assert by_hand.confirm().status_code == 200
    assert db_session.get(Account, book["Spend"].id).balance == Decimal("988")


# ─── One-offs ─────────────────────────────────────────────────────────────────
def test_a_one_off_mark_and_what_it_changes(db_session, user, book, run):
    ride = book["rides"][2]
    prepared = run("mark_one_off", {"transaction_ids": [ride.id], "one_off": True})
    assert prepared.card.summary == "Mark 1 purchase as a one-off"
    assert prepared.card.details[0].endswith("part of a usual month → left out of a usual month")
    assert prepared.confirm().status_code == 200
    assert db_session.get(Transaction, ride.id).one_off is True

    stale = run("mark_one_off", {"transaction_ids": [ride.id], "one_off": False})
    ride.one_off = None
    db_session.commit()
    assert stale.confirm().status_code == 409


def test_income_cannot_be_a_one_off(db_session, user, book):
    pay = book["add"](Transaction(user_id=user.id, account_id=book["Spend"].id, category_id=book["Salary"].id, amount=Decimal("900"), description="Pay", transaction_date=date(2026, 11, 9)))
    db_session.commit()
    assert "Only spending" in refused(db_session, user, "mark_one_off", transaction_ids=[pay.id], one_off=True)


# ─── Transfers ────────────────────────────────────────────────────────────────
def test_a_transfer_moves_both_balances(db_session, user, book, run):
    prepared = run("record_transfer", {"from_account": "spend", "to_account": "Reserve", "amount": 250, "transfer_date": "2026-12-01"})
    assert prepared.card.summary == "Record a transfer of $250.00 from Spend to Reserve on Dec 1, 2026"
    assert prepared.card.details == ["Spend: $1,000.00 → $750.00", "Reserve: $2,000.00 → $2,250.00"]
    assert prepared.card.warning is None
    assert prepared.confirm().json()["message"] == "Transfer of $250.00 recorded."
    assert db_session.get(Account, book["Spend"].id).balance == Decimal("750")
    assert db_session.get(Account, book["Reserve"].id).balance == Decimal("2250")


def test_a_transfer_warns_about_banks_and_overdrafts_and_checks_the_ira_year(db_session, user, book, run):
    card = writes.propose(db_session, user, "record_transfer", {"from_account": "Spend", "to_account": "Card", "amount": 5000})
    assert "Card is connected to a bank" in card.warning and "more than Spend holds" in card.warning

    roth = run("record_transfer", {"from_account": "Spend", "to_account": "Roth", "amount": 100, "transfer_date": "2026-02-01", "contribution_year": 2025})
    assert "Counts toward the 2025 contribution limit" in roth.card.details
    assert roth.confirm().status_code == 200
    assert db_session.query(Transfer).one().contribution_year == 2025
    assert "can only count for" in refused(
        db_session, user, "record_transfer", from_account="Spend", to_account="Roth", amount=1, transfer_date="2026-08-01", contribution_year=2025)


# ─── Goal money ───────────────────────────────────────────────────────────────
def test_money_set_aside_must_be_free_then_and_now(db_session, user, book, run):
    trip = book["add"](SavingsGoal(user_id=user.id, name="Trip", target_amount=Decimal("3000")))
    other = book["add"](SavingsGoal(user_id=user.id, name="Car", target_amount=Decimal("9000")))
    book["add"](SavingsGoalAllocation(user_id=user.id, goal_id=trip.id, account_id=book["Reserve"].id, amount=Decimal("500")))
    db_session.commit()

    assert "Only $1,500.00 in Reserve is not set aside" in refused(db_session, user, "set_aside_for_goal", goal="Trip", account="Reserve", amount=1600)
    prepared = run("set_aside_for_goal", {"goal": "trip", "account": "Reserve", "amount": 700})
    late = run("set_aside_for_goal", {"goal": "Trip", "account": "Reserve", "amount": 1000})
    assert prepared.card.details[:2] == ["Trip: $500.00 → $1,200.00 of $3,000.00", "Free in Reserve: $1,500.00 → $800.00"]

    assert prepared.confirm().status_code == 200
    allocation = db_session.query(SavingsGoalAllocation).filter(SavingsGoalAllocation.goal_id == trip.id).one()
    assert allocation.amount == Decimal("1200")
    # The second card was fine when it was shown; 800 is left now.
    response = late.confirm()
    assert response.status_code == 400 and "Only $800.00" in response.json()["detail"]
    assert db_session.query(SavingsGoalAllocation).filter(SavingsGoalAllocation.goal_id == other.id).count() == 0
    assert "checking, savings or cash" in refused(db_session, user, "set_aside_for_goal", goal="Trip", account="Roth", amount=1)


@pytest.fixture
def trip(client, db_session, user, auth_headers):
    """A trip goal with $1,500 in savings and $500 in checking, and an $1,800 flight on the card."""
    world = World(client, auth_headers, db_session, user)
    world.checking = world.account("Everyday", "checking", 900)
    world.trip = world.goal("Trip", 5000, {world.savings: 1500, world.checking: 500})
    world.flight = world.buy(1800)
    return world


def test_setting_more_aside_keeps_the_other_accounts_and_respects_card_holds(db_session, user, trip, run):
    trip.pay(trip.trip, trip.flight, 1000)
    # Savings: 2,000 less 500 still aside less 1,000 kept for the card.
    assert "$1,000.00 is kept for card payments" in refused(
        db_session, user, "set_aside_for_goal", goal="Trip", account="Savings", amount=501)
    prepared = run("set_aside_for_goal", {"goal": "Trip", "account": "Savings", "amount": 500})
    assert prepared.card.details[:2] == ["Trip: $1,000.00 → $1,500.00 of $5,000.00, $1,000.00 already used", "Free in Savings: $500.00 → $0.00"]

    assert prepared.confirm().status_code == 200
    goal = trip.goals()[0]
    assert {a["account_name"]: Decimal(a["amount"]) for a in goal["allocations"]} == {"Savings": 1000, "Everyday": 500}
    assert trip.state(trip.trip) == (1000, 1500, 2500)


def test_an_archived_goal_takes_no_money(db_session, user, trip, run):
    trip.pay(trip.trip, trip.flight, 1000)
    late = [run("set_aside_for_goal", {"goal": "Trip", "account": "Everyday", "amount": 5})]
    other = trip.buy(20, description="Museum")
    late.append(run("pay_from_goal", {"goal": "Trip", "transaction_id": other}))
    trip.call("POST", f"/savings-goals/{trip.trip}/archive")

    assert [card.confirm().status_code for card in late] == [409, 409]
    assert "Trip is archived" in refused(db_session, user, "set_aside_for_goal", goal="Trip", account="Everyday", amount=5)
    assert "Trip is archived" in refused(db_session, user, "pay_from_goal", goal="trip", transaction_id=other)
    # A new goal of the same name is the one meant.
    again = trip.goal("Trip", 100)
    assert run("set_aside_for_goal", {"goal": "Trip", "account": "Everyday", "amount": 5}).card.input["goal_id"] == again


def test_a_goal_added_by_fin_joins_the_end_of_the_plan(trip, run):
    assert run("add_savings_goal", {"name": "Laptop", "target_amount": 900}).confirm().status_code == 200
    assert [(g["name"], g["priority"]) for g in trip.goals()] == [("Trip", 1), ("Laptop", 2)]


def test_paying_from_a_goal_shows_it_all_then_does_exactly_that(db_session, user, trip, run):
    before = trip.balance(trip.savings), trip.balance(trip.card), len(trip.rows())
    prepared = run("pay_from_goal", {"goal": "trip", "transaction_id": trip.flight})
    card = prepared.card

    # Preparing it changed nothing.
    assert trip.state(trip.trip) == (0, 2000, 3000)
    assert trip.transaction(trip.flight)["paid_from"] == []
    assert card.summary == "Pay $1,800.00 from Trip" and card.warning is None
    assert card.details[:6] == [
        "Dec 5, 2026 · United · -$1,800.00 · Visa",
        "Trip set aside: $2,000.00 → $200.00",
        "Trip used: $0.00 → $1,800.00",
        "From Savings: $1,500.00",
        "From Everyday: $300.00",
        "$1,800.00 stays kept for the card payment",
    ]

    first, second = prepared.confirm(), prepared.confirm()
    assert (first.status_code, second.status_code) == (200, 200)
    assert first.json()["message"] == second.json()["message"] == "$1,800.00 paid from Trip."
    assert trip.state(trip.trip) == (1800, 200, 3000)
    assert (trip.balance(trip.savings), trip.balance(trip.card), len(trip.rows())) == before
    assert trip.held(trip.savings) == 1500
    assert "already paid from Trip" in refused(db_session, user, "pay_from_goal", goal="Trip", transaction_id=trip.flight)


def test_a_goal_that_covers_only_part_says_where_the_rest_comes_from(trip, run):
    big = trip.buy(2500, description="Cruise")
    part = run("pay_from_goal", {"goal": "Trip", "transaction_id": big})
    assert part.card.warning == "Trip has only $2,000.00 set aside, so $500.00 of this comes from your other money."
    assert part.confirm().status_code == 200
    assert trip.state(trip.trip) == (2500, 0, 2500)

    empty = run("pay_from_goal", {"goal": "Trip", "transaction_id": trip.flight, "amount": 100})
    assert empty.card.warning == "Trip has nothing set aside, so $100.00 of this comes from your other money."


@pytest.mark.parametrize("change", ["set aside", "price", "paid by another goal", "undone and spent", "renamed"])
def test_a_pay_card_is_refused_when_what_it_showed_moved(trip, run, change):
    other = trip.goal("Beach", 500, {trip.checking: 100})
    prepared = run("pay_from_goal", {"goal": "Trip", "transaction_id": trip.flight, "amount": 700})
    if change == "set aside":
        trip.set_aside(trip.trip, {trip.savings: 1400, trip.checking: 600})
    elif change == "price":
        trip.call("PUT", f"/transactions/{trip.flight}", {"amount": "-1750"})
    elif change == "paid by another goal":
        trip.pay(other, trip.flight, 50)
    elif change == "undone and spent":
        trip.pay(trip.trip, trip.buy(30))
    else:
        trip.call("PUT", f"/savings-goals/{trip.trip}", {"name": "Japan"})
    before = trip.state(trip.trip)

    response = prepared.confirm()

    assert response.status_code == 409 and "changed after Fin prepared it" in response.json()["detail"]
    assert trip.state(trip.trip) == before
    assert "Trip" not in [p["goal_name"] for p in trip.transaction(trip.flight)["paid_from"]]


def test_only_a_recorded_purchase_of_ones_own_can_be_paid_from_a_goal(db_session, user, trip, stranger):
    _, _, theirs = stranger
    income = trip.buy(-50, account=trip.checking, category=None)
    for goal, transaction_id, why in (
        ("Trip", theirs.id, "Transaction not found"), ("Trip", None, "transaction_id is required"),
        ("Trip", income, "Only a purchase"), ("Moon", trip.flight, "No goal is called"),
    ):
        assert why in refused(db_session, user, "pay_from_goal", goal=goal, transaction_id=transaction_id)
    assert "Only $1,800.00" in refused(db_session, user, "pay_from_goal", goal="Trip", transaction_id=trip.flight, amount=1801)
    assert trip.state(trip.trip) == (0, 2000, 3000)


@pytest.mark.parametrize("taken", ["purchase", "goal"])
def test_a_pay_card_checks_whose_rows_they_are_again(db_session, trip, run, stranger, taken):
    from models.database import GoalSpend

    prepared = run("pay_from_goal", {"goal": "Trip", "transaction_id": trip.flight})
    row = db_session.get(Transaction, trip.flight) if taken == "purchase" else db_session.get(SavingsGoal, trip.trip)
    row.user_id = stranger[0].id
    db_session.commit()

    assert prepared.confirm().status_code in (404, 409)
    assert db_session.query(GoalSpend).count() == 0


def test_a_one_off_card_knows_a_goal_already_took_the_purchase_out(db_session, user, trip):
    trip.pay(trip.trip, trip.flight)
    for mark in (True, False):
        card = writes.propose(db_session, user, "mark_one_off", {"transaction_ids": [trip.flight], "one_off": mark})
        assert card.details[0].endswith("stays left out of a usual month, because a goal paid for it")


# ─── Recurring bills ──────────────────────────────────────────────────────────
def test_a_bill_is_added_then_paused(db_session, user, book, run):
    first = user_today(user) + timedelta(days=9)
    inp = {"description": "Gym", "amount": 30, "period": "monthly", "next_date": first.isoformat(), "account": "Spend", "category": "Dining"}
    added = run("add_recurring_bill", inp)
    assert added.card.summary == 'Add recurring bill "Gym": $30.00 monthly' and added.card.warning is None
    assert added.confirm().status_code == 200
    bill = db_session.query(RecurringTransaction).one()
    assert (bill.amount, bill.period, bill.next_date, bill.anchor_day) == (Decimal("-30"), "monthly", first, first.day)

    assert "already on the list" in writes.propose(db_session, user, "add_recurring_bill", inp).warning
    assert "period must be" in refused(db_session, user, "add_recurring_bill", **{**inp, "period": "daily"})

    paused = run("pause_recurring_bill", {"bill": "gym"})
    again = run("pause_recurring_bill", {"bill": "gym"})
    assert paused.confirm().json()["message"] == '"Gym" paused.'
    assert db_session.query(RecurringTransaction).one().is_active is False
    assert again.confirm().status_code == 409


# ─── Funds ────────────────────────────────────────────────────────────────────
def test_a_fund_purchase_uses_the_cash_waiting_there(db_session, user, book, run):
    prepared = run("record_fund_trade", {"symbol": "spy", "amount": 300, "side": "buy", "traded_on": "2026-12-01"})
    assert prepared.card.details == ["Your money in SPY: $0.00 → $300.00", "Cash not invested: $500.00 → $200.00"]
    assert prepared.confirm().status_code == 200
    trade = db_session.query(InvestmentTrade).one()
    assert (trade.symbol, trade.amount, trade.traded_on) == ("SPY", Decimal("300"), date(2026, 12, 1))
    assert "more than the $200.00" in writes.propose(db_session, user, "record_fund_trade", {"symbol": "SPY", "amount": 900, "side": "buy"}).warning
    assert "Only $300.00" in refused(db_session, user, "record_fund_trade", symbol="SPY", amount=301, side="sell")


# ─── Collections, budgets, rules ──────────────────────────────────────────────
def test_transactions_join_a_collection_once(db_session, user, book, run):
    ohio = book["add"](Collection(user_id=user.id, name="Ohio trip"))
    book["add"](CollectionTransaction(collection_id=ohio.id, transaction_id=book["rides"][0].id, user_id=user.id))
    db_session.commit()
    prepared = run("add_to_collection", {"collection": "ohio", "search": "uber"})
    assert prepared.card.details[0] == "2 transactions, -$28.00 in all" and prepared.card.details[-1] == "1 already in it"
    assert prepared.confirm().json()["message"] == "2 transactions added to Ohio trip."
    assert db_session.query(CollectionTransaction).count() == 3


def test_a_budget_card_shows_the_old_amount_and_holds_to_it(db_session, user, book, run):
    db_session.add(Budget(user_id=user.id, category_id=book["Dining"].id, amount=Decimal("200"), starts_on=date(2026, 1, 1), rollover=True, is_active=True))
    db_session.commit()
    prepared = run("set_budget", {"category": "dining", "amount": 250})
    assert prepared.card.details == ["$200.00 with rollover → $250.00 with rollover"]
    db_session.query(Budget).update({"amount": Decimal("300")})
    db_session.commit()
    assert prepared.confirm().status_code == 409
    assert run("set_budget", {"category": "dining", "amount": 250}).confirm().status_code == 200
    assert db_session.query(Budget).one().rollover is True


def test_a_rule_card_counts_the_past_it_would_file(db_session, user, book, run):
    prepared = run("add_rule", {"pattern": "uber", "category": "Transport", "apply_to_past": True})
    # The two in Dining count as filed by hand.
    assert prepared.card.details[0] == "1 past transaction would move to Transport"
    assert prepared.card.details[-1] == "2 you filed by hand stay as they are"
    assert prepared.confirm().json()["message"] == 'Rule added: "uber" → Transport. 1 past transaction filed.'


# ─── In the conversation ──────────────────────────────────────────────────────
def test_chat_shows_a_card_or_tells_the_model_why_not(client, db_session, user, book, auth_headers, monkeypatch):
    from tests.test_assistant_turn import answer, script, text, tool_use

    sent = script(
        monkeypatch,
        answer(
            tool_use("recategorize_transactions", {"category": "Nope", "search": "uber"}, "bad"),
            tool_use("recategorize_transactions", {"category": "Transport", "search": "uber"}, "good"), stop="tool_use",
        ),
        answer(text("Ready for you to confirm.")),
    )
    body = client.post("/assistant/chat", headers=auth_headers, json={"message": "File my rides under transport"}).json()

    card, = body["pending_actions"]
    assert card["summary"] == 'File 3 transactions under "Transport"' and len(card["details"]) == 4 and card["warning"] is None
    results = {r["tool_use_id"]: r["content"] for r in sent[1]["messages"][-1]["content"]}
    assert "No category called" in results["bad"] and "Proposed" not in results["bad"]
    # Bank text in the preview reaches the model as data.
    assert '<tool_result tool="recategorize_transactions"' in results["good"]

    done = client.post("/assistant/execute", headers=auth_headers, json={
        "tool": card["tool"], "input": card["input"], "action_token": card["action_token"], "conversation_id": body["conversation_id"],
    })
    assert done.status_code == 200
    note = db_session.query(AssistantMessage).order_by(AssistantMessage.id.desc()).first()
    assert note.content == '[Confirmed] File 3 transactions under "Transport"'
    assert db_session.query(AssistantConversation).count() == 1


def test_every_write_has_a_schema_and_every_card_a_summary():
    schemas = {s["name"] for s in assistant._tool_schemas()}
    assert assistant.WRITE_TOOLS <= schemas
    assert not assistant.WRITE_TOOLS & set(assistant.READ_TOOLS)


# ─── The world moved between the card and the tap ─────────────────────────────
@pytest.mark.parametrize("change", [
    {"description": "SOMETHING ELSE"}, {"transaction_date": date(2026, 11, 20)}, {"amount": Decimal("-13")}, {"one_off": True},
])
@pytest.mark.parametrize("tool, inp", [
    ("recategorize_transactions", {"category": "Transport", "search": "uber"}),
    ("add_to_collection", {"collection": "Ohio", "search": "uber"}),
])
def test_a_row_that_reads_differently_now_is_refused(db_session, user, book, run, tool, inp, change):
    book["add"](Collection(user_id=user.id, name="Ohio"))
    db_session.commit()
    prepared = run(tool, inp)
    for name, value in change.items():
        setattr(book["rides"][0], name, value)
    db_session.commit()
    assert prepared.confirm().status_code == 409
    assert db_session.query(CollectionTransaction).count() == 0


def test_a_collection_gets_every_row_on_the_card_or_none(db_session, user, book, run):
    ohio = book["add"](Collection(user_id=user.id, name="Ohio"))
    db_session.commit()
    prepared = run("add_to_collection", {"collection": "Ohio", "search": "uber"})
    db_session.add(CollectionTransaction(collection_id=ohio.id, transaction_id=book["rides"][0].id, user_id=user.id))
    db_session.commit()
    assert prepared.confirm().status_code == 409
    assert db_session.query(CollectionTransaction).count() == 1


def test_a_rule_files_the_rows_on_the_card_not_as_many_others(db_session, user, book, run):
    prepared = run("add_rule", {"pattern": "uber", "category": "Transport", "apply_to_past": True})
    shown = book["rides"][1]
    shown.category_id, shown.category_source = book["Dining"].id, "user"
    other = book["add"](Transaction(user_id=user.id, account_id=book["Spend"].id, amount=Decimal("-9"), description="UBER NEW", transaction_date=date(2026, 11, 9)))
    db_session.commit()

    assert prepared.confirm().status_code == 409
    from models.database import CategorizationRule
    assert db_session.query(CategorizationRule).count() == 0
    assert db_session.get(Transaction, other.id).category_id is None


@pytest.mark.parametrize("tool, inp", [
    ("add_transaction", {"account_id": None, "amount": 5, "direction": "expense", "transaction_date": "2026-11-05"}),
    ("record_transfer", {"from_account": "Spend", "to_account": "Reserve", "amount": 5}),
    ("add_recurring_bill", {"description": "Gym", "amount": 30, "period": "monthly", "next_date": "2027-01-05", "account": "Spend"}),
])
def test_an_account_that_joined_a_bank_since_is_refused(db_session, user, book, run, tool, inp):
    if "account_id" in inp:
        inp = {**inp, "account_id": book["Spend"].id}
    prepared = run(tool, inp)
    book["Spend"].plaid_account_id = "new-link"
    db_session.commit()
    assert prepared.confirm().status_code == 409
    assert db_session.query(Transaction).count() == 3
    assert db_session.query(Transfer).count() == db_session.query(RecurringTransaction).count() == 0
