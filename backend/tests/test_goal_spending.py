"""Paying for purchases from a goal.

"If I have money on the side for a trip and I use it for the trip, I need you
to actually decrease the amount of the trip goal because it's used already."

The first group is the agreed table of figures, row by row, through the API.
"""

from datetime import date, timedelta
from decimal import Decimal

import pytest

from models.database import (
    Account, GoalSpend, GoalSpendRefund, GoalSpendReturn, GoalSpendSource, PaycheckLine, SavingsGoal,
    SavingsGoalAllocation, Transaction,
)
from services import goal_spending
from services.cash_position import cash_position
from services.classification import load_lookups
from services.one_offs import outside_usual_month
from tests.goal_world import World
from utils.dates import user_today

D = Decimal


@pytest.fixture
def world(client, auth_headers, db_session, user):
    return World(client, auth_headers, db_session, user)


def usual_exclusion(world) -> Decimal:
    rows = world.rows()
    parts = goal_spending.usual_month_parts(world.db, world.user.id)
    return sum(outside_usual_month(rows, load_lookups(world.db, world.user.id), parts).values(), D("0"))


def spent_this_month(world) -> Decimal:
    category = next(b for b in world.call("GET", "/budgets/progress")["budgets"] if b["category_id"] == world.travel)
    return D(category["spent"])


# ─── The agreed table ────────────────────────────────────────────────────────
def test_partial_cover(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(2500)

    world.pay(goal, flight)

    assert world.state(goal) == (D("2500"), D("0"), D("2500"))
    # The purchase itself is untouched, and a usual month leaves all of it out.
    assert D(world.transaction(flight)["amount"]) == D("-2500")
    assert usual_exclusion(world) == D("2500")


def test_credit_card(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)

    result = world.pay(goal, flight)

    assert world.state(goal) == (D("500"), D("1500"), D("3000"))
    assert (world.balance(world.card), world.balance(world.savings)) == (D("-500"), D("2000"))
    assert result["transaction"]["paid_from"][0]["goal_name"] == "Trip"
    # Paying the card later moves balances, never the goal.
    world.call("POST", "/transfers/", {
        "from_account_id": world.savings, "to_account_id": world.card, "amount": "500", "transfer_date": "2026-12-20",
    }, 201)
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))


def test_refund(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    back = world.buy(-100, on="2026-12-10")
    assert world.state(goal) == (D("500"), D("1500"), D("3000")), "an unconfirmed refund changes nothing"

    result = world.refund(goal, world.spend_id(flight), back)

    assert world.state(goal) == (D("400"), D("1600"), D("3000"))
    assert (D(result["restored"]), D(result["not_restored"])) == (D("100"), D("0"))
    assert usual_exclusion(world) == D("400")


def test_refund_with_no_capacity(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    world.set_balance(world.card, -100)  # the card is all but paid, from this account
    world.set_balance(world.savings, 1500)
    back = world.buy(-100, on="2026-12-10")

    result = world.refund(goal, world.spend_id(flight), back)

    assert world.state(goal) == (D("400"), D("1500"), D("3100"))
    assert (D(result["restored"]), D(result["not_restored"])) == (D("0"), D("100"))


def test_undo_after_edits(world):
    goal = world.goal(aside={world.savings: 1500})
    flight = world.buy(500, account=world.account("Checking", "checking", 900))
    world.pay(goal, flight)
    world.set_balance(world.savings, 1100)
    assert world.state(goal) == (D("500"), D("1000"), D("3500"))

    result = world.undo(goal, world.spend_id(flight))

    assert world.state(goal) == (D("0"), D("1100"), D("3900"))
    assert (D(result["restored"]), D(result["not_restored"])) == (D("100"), D("400"))
    assert result["returns"][0]["account_name"] == "Savings"
    assert result["transaction"]["paid_from"] == []


@pytest.mark.parametrize("route", ["delete", "archive"])
def test_deleting_a_goal_that_paid_for_something_archives_it(world, route):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)

    if route == "delete":
        world.call("DELETE", f"/savings-goals/{goal}", expect=204)
    else:
        world.call("POST", f"/savings-goals/{goal}/archive")

    assert world.goals() == []
    archived = world.goals(archived=True)[0]
    assert (D(archived["used_amount"]), D(archived["set_aside_amount"])) == (D("500"), D("0"))
    assert world.transaction(flight)["paid_from"][0]["goal_name"] == "Trip"
    assert usual_exclusion(world) == D("500")
    # The $1,500 is free; the $500 is still owed to the card.
    assert goal_spending.free_capacity(world.db, world.user.id, world.savings) == D("1500")


def test_emergency_fund(world):
    world.set_balance(world.savings, 5000)
    goal = world.goal("Emergency", 5000, {world.savings: 5000}, is_emergency_fund=True)
    repair = world.buy(1000, description="Mechanic")

    world.pay(goal, repair)

    assert world.state(goal) == (D("1000"), D("4000"), D("1000"))
    row = world.goals()[0]
    assert D(row["progress_amount"]) / D(row["target_amount"]) == D("0.8")


# ─── It counts as spending, and not twice ────────────────────────────────────
def test_the_purchase_still_counts_in_its_month_and_budget(world):
    today = user_today(world.user).isoformat()
    world.call("POST", "/budgets/", {"category_id": world.travel, "amount": "1000"}, 201)
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500, on=today)
    assert spent_this_month(world) == D("500")

    world.pay(goal, flight)

    assert spent_this_month(world) == D("500")


def test_a_one_off_paid_from_a_goal_is_left_out_once(world):
    world.set_balance(world.savings, 5000)
    goal = world.goal(target=9000, aside={world.savings: 5000})
    big = world.buy(4000)
    assert usual_exclusion(world) == D("4000")
    world.pay(goal, big, 1500)
    assert usual_exclusion(world) == D("4000")

    small = world.buy(300)
    world.pay(goal, small, 120)
    assert usual_exclusion(world) == D("4120"), "only the part the goal was for"


def test_an_uncategorised_refund_is_filed_with_its_purchase(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    back = world.buy(-100, category=None, on="2026-12-10", description="United credit")
    world.refund(goal, world.spend_id(flight), back)
    assert world.transaction(back)["category_id"] == world.travel
    assert usual_exclusion(world) == D("400")


def category_of(world, tx_id):
    row = world.transaction(tx_id)
    return row["category_id"], row["category_source"]


def test_taking_an_uncategorised_refund_off_puts_its_category_back(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    back = world.buy(-100, category=None, on="2026-12-10", description="United credit")
    before = category_of(world, back)
    for take_off in ("unmatch", "undo", "delete the purchase"):
        world.refund(goal, world.spend_id(flight), back)
        assert category_of(world, back)[0] == world.travel
        link = world.transaction(back)["refund_of"][0]
        if take_off == "unmatch":
            answer = world.call("DELETE", f"/savings-goals/{goal}/spends/{link['spend_id']}/refunds/{link['refund_id']}")
            assert answer["transaction"]["id"] == back and answer["transaction"]["category_id"] is None
        elif take_off == "undo":
            world.undo(goal, world.spend_id(flight))
            world.pay(goal, flight)
        else:
            world.call("DELETE", f"/transactions/{flight}", expect=204)
        assert category_of(world, back) == before, take_off


def test_a_category_chosen_after_the_match_stays(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    # Chosen again, even the same one, it is the user's.
    for chosen in (world.moves, world.travel):
        back = world.buy(-100, category=None, on="2026-12-10", description="United credit")
        world.refund(goal, world.spend_id(flight), back)
        world.call("PUT", f"/transactions/{back}", {"category_id": chosen})
        for link in world.transaction(back)["refund_of"]:
            world.call("DELETE", f"/savings-goals/{goal}/spends/{link['spend_id']}/refunds/{link['refund_id']}")
        assert category_of(world, back) == (chosen, "user")


def test_a_deposit_split_after_the_match_keeps_the_users_filing(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    back = world.buy(-100, category=None, on="2026-12-10")
    world.refund(goal, world.spend_id(flight), back)
    food = world.call("POST", "/categories/", {"name": "Meals", "type": "expense", "color": "#123456"}, 201)["id"]
    world.call("PUT", f"/transactions/{back}/splits", {"splits": [
        {"category_id": world.travel, "amount": "80"}, {"category_id": food, "amount": "20"},
    ]})
    world.call("DELETE", f"/transactions/{back}/splits")
    world.undo(goal, world.spend_id(flight))
    assert category_of(world, back) == (world.travel, "user")


def test_a_refund_edited_smaller_still_remembers_its_category(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    back = world.buy(-100, category=None, on="2026-12-10")
    world.refund(goal, world.spend_id(flight), back)
    world.call("PUT", f"/transactions/{back}", {"amount": "60"})
    assert category_of(world, back)[0] == world.travel
    link = world.transaction(back)["refund_of"][0]
    world.call("DELETE", f"/savings-goals/{goal}/spends/{link['spend_id']}/refunds/{link['refund_id']}")
    assert category_of(world, back)[0] is None


def test_part_of_an_uncategorised_deposit_is_not_a_refund_until_it_is_filed_or_split(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    back = world.buy(-800, category=None, on="2026-12-10")
    for amount in (None, 100):
        detail = world.refund(goal, world.spend_id(flight), back, amount, expect=400)["detail"]
        assert "split it" in detail and "$800.00" in detail
    assert category_of(world, back)[0] is None
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))

    income = world.call("POST", "/categories/", {"name": "Side job", "type": "income", "color": "#123456"}, 201)["id"]
    world.call("PUT", f"/transactions/{back}/splits", {"splits": [
        {"category_id": income, "amount": "700"}, {"category_id": world.travel, "amount": "100"},
    ]})
    world.refund(goal, world.spend_id(flight), back)
    assert world.state(goal) == (D("400"), D("1600"), D("3000"))
    row = world.transaction(back)
    assert row["category_id"] == income and len(row["splits"]) == 2


def test_a_refund_waits_for_the_purchase_to_have_a_category(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500, category=None)
    world.pay(goal, flight)
    back = world.buy(-100, category=None, on="2026-12-10")
    detail = world.refund(goal, world.spend_id(flight), back, expect=400)["detail"]
    assert "category" in detail
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))


# ─── Choosing what pays ──────────────────────────────────────────────────────
def test_the_whole_purchase_comes_from_the_largest_amount_first(world):
    small, large = world.account("Cash", "cash", 300), world.account("Ally", "savings", 900)
    goal = world.goal(aside={small: 300, large: 900})
    world.pay(goal, world.buy(1000))
    sources = {s.account_id: s.amount for s in world.db.query(GoalSpendSource)}
    assert sources == {large: D("900"), small: D("100")}


def test_the_account_that_paid_gives_its_own_money_first(world):
    """Its cash is gone already; keeping it set aside there would promise money
    the account no longer has."""
    checking = world.account("Checking", "checking", 500)
    goal = world.goal(aside={checking: 500, world.savings: 1500})
    world.pay(goal, world.buy(500, account=checking))
    assert [(a["account_id"], D(a["amount"])) for a in world.goals()[0]["allocations"]] == [(world.savings, D("1500"))]


def test_chosen_sources_and_a_partly_covered_purchase(world):
    cash = world.account("Cash", "cash", 300)
    goal = world.goal(aside={cash: 300, world.savings: 1000})
    world.pay(goal, world.buy(500), 400, {cash: 250})
    assert world.state(goal) == (D("400"), D("1050"), D("3550"))


@pytest.mark.parametrize("amount, sources, status", [
    (600, None, 400), (0, None, 422), ("1.005", None, 422), (100, {"savings": 200}, 400), (500, {"savings": 501}, 400),
])
def test_impossible_requests_change_nothing(world, amount, sources, status):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    named = {getattr(world, name): value for name, value in sources.items()} if sources else None
    world.pay(goal, flight, amount, named, expect=status)
    assert world.state(goal) == (D("0"), D("2000"), D("3000"))
    assert world.db.query(GoalSpend).count() == 0


def test_more_than_is_set_aside_there_now_is_refused(world):
    goal = world.goal(aside={world.savings: 100})
    assert "$100.00" in world.pay(goal, world.buy(500), 500, {world.savings: 300}, expect=409)["detail"]


def test_only_purchases_can_be_paid(world):
    goal = world.goal(aside={world.savings: 2000})
    checking = world.account("Checking", "checking", 5000)
    world.pay(goal, world.buy(-500, account=checking), expect=400)
    world.pay(goal, world.buy(500, account=checking, category="moves"), expect=400)


def test_money_set_aside_beyond_what_is_left_is_allowed(world):
    goal = world.goal(target=1000, aside={world.savings: 1000})
    world.pay(goal, world.buy(400), 400, {})
    assert world.state(goal) == (D("400"), D("1000"), D("0"))
    world.call("PUT", f"/savings-goals/{goal}", {"target_amount": "300"})
    assert world.state(goal) == (D("400"), D("1000"), D("0"))


# ─── Sending things twice ────────────────────────────────────────────────────
def test_a_double_submit_pays_once(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    first, second = world.pay(goal, flight), world.pay(goal, flight)
    assert first == second
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))
    assert "Undo" in world.pay(goal, flight, 300, expect=409)["detail"]


def test_a_second_undo_and_a_second_refund_change_nothing(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    spend, back = world.spend_id(flight), world.buy(-100, on="2026-12-10")
    world.refund(goal, spend, back)
    world.refund(goal, spend, back)
    assert world.state(goal) == (D("400"), D("1600"), D("3000"))
    world.undo(goal, spend)
    world.undo(goal, spend, expect=404)
    assert world.state(goal) == (D("0"), D("2000"), D("3000"))


# ─── Two goals, refunds, undo ────────────────────────────────────────────────
def test_a_purchase_paid_from_two_goals(world):
    world.set_balance(world.savings, 3000)
    trip, gifts = world.goal(aside={world.savings: 2000}), world.goal("Gifts", 1000, {world.savings: 1000})
    flight = world.buy(500)
    world.pay(trip, flight, 300)
    world.pay(gifts, flight)  # the rest
    assert (world.state(trip)[:2], world.state(gifts)[:2]) == ((D("300"), D("1700")), (D("200"), D("800")))
    assert [p["goal_name"] for p in world.transaction(flight)["paid_from"]] == ["Trip", "Gifts"]
    world.pay(world.goal("Third"), flight, expect=409)
    assert usual_exclusion(world) == D("500")

    # The purchase shrinks: the newest link gives way first.
    world.call("PUT", f"/transactions/{flight}", {"amount": "-250"})
    assert (world.state(trip)[:2], world.state(gifts)[:2]) == ((D("250"), D("1750")), (D("0"), D("1000")))
    link = world.transaction(flight)["paid_from"]
    assert [(p["goal_name"], p["needs_review"]) for p in link] == [("Trip", True)]
    world.call("POST", f"/savings-goals/{trip}/spends/{link[0]['spend_id']}/reviewed", {})
    assert world.goals()[0]["review_count"] == 0


def test_refund_after_undo_has_nothing_to_come_off(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    spend = world.spend_id(flight)
    world.undo(goal, spend)
    back = world.buy(-100, on=user_today(world.user).isoformat())
    world.refund(goal, spend, back, expect=404)
    assert world.goals()[0]["refund_suggestions"] == []
    assert world.call("GET", f"/savings-goals/refund-options/{back}") == []
    assert world.state(goal) == (D("0"), D("2000"), D("3000"))


def test_undoing_after_a_refund_gives_back_only_the_rest(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    back = world.buy(-100, on="2026-12-10")
    world.refund(goal, world.spend_id(flight), back)
    result = world.undo(goal, world.spend_id(flight))
    assert D(result["restored"]) == D("400")
    assert world.state(goal) == (D("0"), D("2000"), D("3000"))
    assert world.transaction(back)["refund_of"] == []
    assert world.db.query(GoalSpendRefund).count() + world.db.query(GoalSpendReturn).count() == 0


def test_taking_a_refund_back_off(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    back = world.buy(-100, on="2026-12-10")
    world.refund(goal, world.spend_id(flight), back)
    link = world.transaction(back)["refund_of"][0]
    world.call("DELETE", f"/savings-goals/{goal}/spends/{link['spend_id']}/refunds/{link['refund_id']}")
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))


def test_a_refund_whose_money_was_used_again_cannot_be_counted_twice(world):
    goal = world.goal(aside={world.savings: 500})
    checking = world.account("Checking", "checking", 5000)
    flight = world.buy(500, account=checking)
    world.pay(goal, flight)
    back = world.buy(-100, account=checking, on="2026-12-10")
    world.refund(goal, world.spend_id(flight), back)
    world.pay(goal, world.buy(100, account=checking, description="Bus"))
    world.call("DELETE", f"/transactions/{back}", expect=204)
    assert world.state(goal) == (D("600"), D("0"), D("4400"))
    # Everything undone, the goal is back at the $500 it started with.
    for spend in world.db.query(GoalSpend.id).all():
        world.undo(goal, spend.id)
    assert world.state(goal) == (D("0"), D("500"), D("4500"))


def test_a_refund_is_suggested_only_from_the_same_shop(world):
    today = user_today(world.user)
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500, on=(today - timedelta(days=10)).isoformat())
    world.pay(goal, flight)
    back = world.buy(-100, on=today.isoformat())
    other = world.buy(-50, on=today.isoformat(), description="Target")
    found = world.goals()[0]["refund_suggestions"]
    assert [(f["transaction_id"], f["purchase_description"], D(f["amount"])) for f in found] == [(back, "United", D("100"))]
    # The user can still point any deposit at the purchase.
    options = world.call("GET", f"/savings-goals/refund-options/{other}")
    assert [(o["spend_id"], o["likely"]) for o in options] == [(world.spend_id(flight), False)]


# ─── The card hold ───────────────────────────────────────────────────────────
def test_cash_for_the_card_is_not_free(world):
    checking = world.account("Checking", "checking", 2000)
    goal = world.goal(aside={checking: 2000})
    world.pay(goal, world.buy(500))

    position = cash_position(world.db, world.user.id)
    assert (position.available_to_spend, position.set_aside) == (D("0"), D("1500"))
    assert position.emergency_cash == D("2000"), "the $2,000 in savings only"
    assert world.held(checking) == D("500")
    assert world.goals()[0]["card_holds"] == [{"card_account_id": world.card, "card_name": "Visa", "amount": "500.00", "spendable_amount": "500.00"}]
    # Neither another goal nor this one can have it.
    other = world.goal("Gifts", 1000)
    assert "card payments" in world.set_aside(other, {checking: 1}, expect=400)["detail"]


def test_the_hold_falls_as_the_card_is_paid(world):
    goal = world.goal(aside={world.savings: 2000})
    world.buy(400, on="2026-12-01", description="Groceries")
    flight = world.buy(500)
    world.pay(goal, flight)
    checking = world.account("Checking", "checking", 5000)

    def pay_card(amount, on):
        world.call("POST", "/transfers/", {
            "from_account_id": checking, "to_account_id": world.card, "amount": str(amount), "transfer_date": on,
        }, 201)

    pay_card(100, "2026-12-04")
    assert world.held(world.savings) == D("500"), "paid before the flight, so not for the flight"
    pay_card(200, "2026-12-15")
    assert world.held(world.savings) == D("300")
    world.buy(-50, on="2026-12-16", category=None, description="Payment thank you")
    assert world.held(world.savings) == D("250")
    pay_card(1000, "2026-12-20")
    assert world.held(world.savings) == D("0")
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))


def test_the_hold_never_exceeds_what_the_card_owes(world):
    goal = world.goal(aside={world.savings: 2000})
    world.pay(goal, world.buy(500))
    world.set_balance(world.card, -120)
    assert world.held(world.savings) == D("120")
    world.set_balance(world.card, 30)
    assert world.held(world.savings) == D("0")


def test_the_user_can_say_the_card_is_paid(world):
    goal = world.goal(aside={world.savings: 2000})
    world.pay(goal, world.buy(500))
    result = world.call("POST", f"/savings-goals/{goal}/card-paid", {"card_account_id": world.card})
    assert result["card_holds"] == [] and world.held(world.savings) == D("0")
    # A later purchase on the card is held again on its own.
    world.pay(goal, world.buy(80, on="2026-12-12"))
    assert world.held(world.savings) == D("80")
    world.call("POST", f"/savings-goals/{goal}/card-paid", {"card_account_id": world.card, "paid": False})
    assert world.held(world.savings) == D("580")


def test_one_payment_pays_one_hold_once(world):
    world.set_balance(world.savings, 2000)
    goal = world.goal(aside={world.savings: 2000})
    world.pay(goal, world.buy(500, on="2026-12-05"))
    world.pay(goal, world.buy(300, on="2026-12-06"))
    world.buy(-600, on="2026-12-15", category="moves", description="Card payment")
    assert world.held(world.savings) == D("200")


def test_a_bank_copy_of_a_recorded_card_payment_counts_once(world, db_session):
    goal = world.goal(aside={world.savings: 2000})
    checking = world.account("Checking", "checking", 5000)
    world.pay(goal, world.buy(500))
    world.db.get(Account, world.card).plaid_account_id = "p-card"
    world.db.commit()
    world.call("POST", "/transfers/", {
        "from_account_id": checking, "to_account_id": world.card, "amount": "200", "transfer_date": "2026-12-10",
    }, 201)
    world.db.add(Transaction(user_id=world.user.id, account_id=world.card, amount=D("200"), description="PAYMENT",
                             plaid_tx_id="p-1", transaction_date=date(2026, 12, 11)))
    world.db.commit()
    world.set_balance(world.card, -5000)
    assert world.held(world.savings) == D("300")


def test_a_purchase_from_a_bank_account_is_never_held(world):
    goal = world.goal(aside={world.savings: 2000})
    world.pay(goal, world.buy(500, account=world.account("Checking", "checking", 900)))
    assert world.held(world.savings) == D("0")
    assert goal_spending.free_capacity(world.db, world.user.id, world.savings) == D("500")


def test_the_paycheck_plan_cannot_set_held_cash_aside(world):
    checking = world.account("Checking", "checking", 1000)
    goal = world.goal(aside={checking: 1000})
    world.pay(goal, world.buy(600))
    plan = world.call("PUT", "/paycheck-plan", {
        "sources": [], "lines": [{"goal_id": goal, "amount": "100", "account_id": checking}],
    })
    tick = {"payday": "2026-12-18", "line_id": plan["lines"][0]["id"]}
    assert world.call("POST", "/paycheck-plan/ticks", tick, 409)["detail"]["available"] == "0"
    world.call("POST", f"/savings-goals/{goal}/card-paid", {"card_account_id": world.card})
    world.call("POST", "/paycheck-plan/ticks", tick)
    assert world.state(goal) == (D("600"), D("500"), D("3900"))


# ─── When the purchase changes ───────────────────────────────────────────────
def test_a_larger_amount_leaves_the_difference_to_the_user(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    world.call("PUT", f"/transactions/{flight}", {"amount": "-650"})
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))
    assert world.transaction(flight)["paid_from"][0]["needs_review"] is False


def test_a_smaller_amount_gives_the_difference_back(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    world.call("PUT", f"/transactions/{flight}", {"amount": "-420"})
    assert world.state(goal) == (D("420"), D("1580"), D("3000"))
    assert world.goals()[0]["review_count"] == 1
    assert world.held(world.savings) == D("420")


def test_shrinking_a_purchase_below_what_was_refunded(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    world.refund(goal, world.spend_id(flight), world.buy(-300, on="2026-12-10"))
    assert world.state(goal) == (D("200"), D("1800"), D("3000"))
    world.call("PUT", f"/transactions/{flight}", {"amount": "-250"})
    assert world.state(goal) == (D("0"), D("2000"), D("3000"))


def test_a_smaller_refund_takes_the_difference_off_again(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    back = world.buy(-100, on="2026-12-10")
    world.refund(goal, world.spend_id(flight), back)
    world.call("PUT", f"/transactions/{back}", {"amount": "60"})
    assert world.state(goal) == (D("440"), D("1560"), D("3000"))


def test_splitting_a_purchase_leaves_the_goal_alone(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    food = world.call("POST", "/categories/", {"name": "Meals", "type": "expense", "color": "#111111"}, 201)["id"]
    world.call("PUT", f"/transactions/{flight}/splits", {"splits": [
        {"category_id": world.travel, "amount": "-400"}, {"category_id": food, "amount": "-100"},
    ]})
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))


def test_a_purchase_refiled_as_a_transfer_asks_for_a_look(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    world.call("PUT", f"/transactions/{flight}", {"category_id": world.moves})
    assert world.transaction(flight)["paid_from"][0]["needs_review"] is True
    assert usual_exclusion(world) == D("0"), "it is not spending any more"


def test_deleting_the_purchase_gives_everything_back(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    world.call("DELETE", f"/transactions/{flight}", expect=204)
    assert world.state(goal) == (D("0"), D("2000"), D("3000"))
    assert (world.held(world.savings), world.balance(world.card)) == (D("0"), D("0"))


def test_undoing_an_import_gives_goal_money_back(world):
    goal = world.goal(aside={world.savings: 2000})
    row = Transaction(user_id=world.user.id, account_id=world.card, category_id=world.travel, amount=D("-300"),
                      description="Hotel", transaction_date=date(2026, 12, 3), import_batch_id="batch")
    world.db.add(row)
    world.db.commit()
    world.pay(goal, row.id)
    world.call("DELETE", "/transactions/import/batch")
    assert world.state(goal) == (D("0"), D("2000"), D("3000"))


# ─── Hand entry ──────────────────────────────────────────────────────────────
def test_a_typed_purchase_lands_with_the_goal_change_or_not_at_all(world):
    wallet = world.account("Wallet", "cash", 400)
    goal = world.goal(aside={wallet: 300, world.savings: 700})
    body = {"account_id": wallet, "amount": "350", "description": "Hostel", "transaction_date": "2026-12-05",
            "category_id": world.travel}
    # Older copies of the app send no sources: then the account must cover it.
    world.call("POST", f"/savings-goals/{goal}/spend", body, 400)
    assert world.rows() == [] and world.balance(wallet) == D("400")

    sources = [{"account_id": wallet, "amount": "300"}, {"account_id": world.savings, "amount": "50"}]
    world.call("POST", f"/savings-goals/{goal}/spend", {**body, "sources": sources})
    assert world.state(goal) == (D("350"), D("650"), D("4000"))
    assert (world.balance(wallet), len(world.rows())) == (D("50"), 1)

    income = world.call("POST", "/categories/", {"name": "Pay", "type": "transfer", "color": "#111111"}, 201)["id"]
    world.call("POST", f"/savings-goals/{goal}/spend", {**body, "amount": "10", "category_id": income, "sources": []}, 400)
    assert (world.balance(wallet), len(world.rows())) == (D("50"), 1)


def test_a_bank_account_waits_for_the_banks_own_row(world):
    checking = world.account("Checking", "checking", 900, plaid_account_id="p-1", plaid_item_id=7, institution_name="Bank")
    goal = world.goal(aside={checking: 300})
    body = {"account_id": checking, "amount": "50", "transaction_date": "2026-12-05"}
    assert "connected to your bank" in world.call("POST", f"/savings-goals/{goal}/spend", body, 409)["detail"]
    assert world.accounts()[checking]["bank_linked"] is True
    # Disconnected, nothing will arrive, so typing it is the only way.
    world.db.get(Account, checking).plaid_item_id = None
    world.db.commit()
    world.call("POST", f"/savings-goals/{goal}/spend", body)
    assert world.accounts()[checking]["bank_linked"] is False


# ─── Archive, restore, collections, accounts ─────────────────────────────────
def test_an_unused_goal_is_really_deleted(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    world.undo(goal, world.spend_id(flight))
    world.call("DELETE", f"/savings-goals/{goal}", expect=204)
    assert world.db.query(SavingsGoal).count() + world.db.query(SavingsGoalAllocation).count() == 0


def test_an_archived_goal_can_be_undone_and_restored(world):
    first = world.goal("First")
    goal = world.goal(aside={world.savings: 2000})
    world.call("PUT", "/paycheck-plan", {"sources": [], "lines": [{"goal_id": goal, "amount": "100"}]})
    flight = world.buy(500)
    world.pay(goal, flight)
    world.call("POST", f"/savings-goals/{goal}/archive")
    assert world.db.query(PaycheckLine).count() == 0
    world.pay(goal, world.buy(50), expect=409)
    world.set_aside(goal, {world.savings: 1}, expect=409)
    world.call("PUT", "/savings-goals/order", {"goal_ids": [first]})

    restored = world.call("POST", f"/savings-goals/{goal}/restore")
    assert (D(restored["used_amount"]), D(restored["set_aside_amount"])) == (D("500"), D("0"))
    assert [g["id"] for g in world.goals()] == [first, goal]

    world.call("POST", f"/savings-goals/{goal}/archive")
    result = world.undo(goal, world.spend_id(flight))
    assert (D(result["restored"]), D(result["not_restored"])) == (D("0"), D("500"))
    assert world.state(goal)[1] == D("0")


def test_a_matched_refund_comes_off_what_the_collection_cost_once(world):
    trip = world.call("POST", "/collections/", {"name": "Lisbon"}, 201)["id"]
    goal = world.goal(aside={world.savings: 2000}, collection_id=trip)
    flight = world.buy(1060)
    world.call("PUT", f"/transactions/{flight}/collections", {"collection_ids": [trip]})
    world.pay(goal, flight)
    back = world.buy(-100, on="2026-12-10")

    def cost_and_used():
        row = world.goals()[0]
        return D(row["collection_total"]), D(row["used_amount"])

    assert cost_and_used() == (D("1060"), D("1060"))
    world.refund(goal, world.spend_id(flight), back)
    assert cost_and_used() == (D("960"), D("960"))
    # Only the goal's line counts it: the collection holds what the user put in it.
    assert D(world.call("GET", f"/collections/{trip}")["totals"]["net"]) == D("1060")
    # In the collection as well, it is still one refund.
    world.call("PUT", f"/transactions/{back}/collections", {"collection_ids": [trip]})
    assert cost_and_used() == (D("960"), D("960"))


def test_one_goal_for_each_collection(world):
    trip = world.call("POST", "/collections/", {"name": "Lisbon", "emoji": "✈️"}, 201)["id"]
    goal = world.goal(aside={world.savings: 2000}, collection_id=trip)
    flight, dinner = world.buy(500), world.buy(80, description="Dinner")
    world.call("PUT", f"/transactions/{flight}/collections", {"collection_ids": [trip]})
    world.call("PUT", f"/transactions/{dinner}/collections", {"collection_ids": [trip]})
    row = world.goals()[0]
    assert (row["collection_name"], D(row["collection_total"]), D(row["used_amount"])) == ("Lisbon", D("580"), D("0"))

    other = world.goal("Other")
    detail = world.call("PUT", f"/savings-goals/{other}", {"collection_id": trip}, 409)["detail"]
    assert detail == "Lisbon is already linked to Trip."
    world.call("PUT", f"/savings-goals/{goal}", {"collection_id": None})
    world.call("PUT", f"/savings-goals/{other}", {"collection_id": trip})
    world.call("DELETE", f"/collections/{trip}", expect=204)
    assert [g["collection_id"] for g in world.goals()] == [None, None]


def test_someone_elses_collection_cannot_be_linked(world, db_session):
    from models.auth import User
    from models.database import Collection
    stranger = User(email="s@example.com", username="s", hashed_password="x", is_verified=True)
    db_session.add(stranger)
    db_session.flush()
    theirs = Collection(user_id=stranger.id, name="Theirs")
    db_session.add(theirs)
    db_session.commit()
    world.call("POST", "/savings-goals/", {"name": "Mine", "target_amount": 1, "collection_id": theirs.id}, 404)


def test_deleting_an_account_the_money_came_from(world):
    """An account with no history of its own can go. What it paid for stays."""
    wallet = world.account("Envelope", "cash", 500)
    goal = world.goal(aside={wallet: 500})
    flight = world.buy(500, account=world.account("Checking", "checking", 900))
    world.pay(goal, flight)
    world.call("DELETE", f"/accounts/{wallet}", expect=204)
    assert world.state(goal) == (D("500"), D("0"), D("4500"))
    assert world.call("GET", f"/savings-goals/{goal}/spends")[0]["sources"][0]["account_name"] == "Deleted account"
    result = world.undo(goal, world.spend_id(flight))
    assert (D(result["restored"]), D(result["not_restored"])) == (D("0"), D("500"))


def test_the_account_a_purchase_was_made_on_cannot_be_deleted(world):
    goal = world.goal(aside={world.savings: 2000})
    world.pay(goal, world.buy(500))
    world.call("DELETE", f"/accounts/{world.card}", expect=409)


def test_deleting_the_person_removes_everything(world):
    goal = world.goal(aside={world.savings: 2000})
    flight = world.buy(500)
    world.pay(goal, flight)
    world.refund(goal, world.spend_id(flight), world.buy(-100, on="2026-12-10"))
    world.db.delete(world.db.merge(world.user))
    world.db.commit()
    for model in (GoalSpend, GoalSpendSource, GoalSpendRefund, GoalSpendReturn, SavingsGoal, Transaction):
        assert world.db.query(model).count() == 0


# ─── What did not change ─────────────────────────────────────────────────────
def test_lowering_an_amount_is_allowed_when_the_account_ran_low(world):
    goal = world.goal(aside={world.savings: 2000})
    world.set_balance(world.savings, 1000)
    world.set_aside(goal, {world.savings: 1800})
    world.set_aside(goal, {world.savings: 1900}, expect=400)
    assert world.state(goal)[1] == D("1800")


def test_the_same_account_twice_is_added_up(world):
    goal = world.goal()
    world.call("PUT", f"/savings-goals/{goal}/allocations", {"allocations": [
        {"account_id": world.savings, "amount": "100"}, {"account_id": world.savings, "amount": "50"},
    ]})
    assert world.state(goal) == (D("0"), D("150"), D("4850"))


def test_milestones_count_money_used(world, monkeypatch):
    from routers import savings_goals
    sent = []
    monkeypatch.setattr(savings_goals, "send_push_to_user", lambda db, uid, title, body, **kw: sent.append(body) or 1)
    goal = world.goal(target=1000, aside={world.savings: 500})
    assert sent == ["You're 50% of the way there!"]
    # Fully covered: used up, set aside down, still halfway. No news.
    world.pay(goal, world.buy(500), 500)
    assert len(sent) == 1
    # Paid with other money too: the goal moved.
    world.pay(goal, world.buy(500, on="2026-12-06"))
    assert sent[1:] == ["Goal reached!"]
