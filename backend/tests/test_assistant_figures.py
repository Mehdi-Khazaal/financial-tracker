"""Fin's figures are the app's figures.

One ledger with everything that used to make Fin wrong: refunds, a split, a
transfer, a one-off, a card payment, goal money, a Roth IRA and a 401(k). Every
number Fin quotes is compared with the service or route a screen reads.
"""

import inspect
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

import pytest
from fastapi import HTTPException

from models.database import (
    Account, Budget, Category, PaycheckLine, PaycheckPlan, PaycheckSource, PayrollContribution,
    SavingsGoal, SavingsGoalAllocation, Transaction, TransactionSplit, Transfer, utc_now,
)
from routers import assistant
from routers.assistant import tools
from routers.assistant.helpers import _visual_block_for_tool
from routers.plaid_router.models import PlaidItem
from services import weekly_summary
from services.cash_position import cash_position
from services.merchants import merchant_key
from tests.goal_world import World
from utils.dates import user_today

READ = assistant.READ_TOOLS


@pytest.fixture
def rich(db_session, user):
    """Four complete months; last month carries the awkward rows."""
    def add(row):
        db_session.add(row)
        db_session.flush()
        return row

    cats = {
        name: add(Category(user_id=user.id, name=name, type=kind, color="#fff"))
        for name, kind in (
            ("Groceries", "expense"), ("Household", "expense"), ("Travel", "expense"),
            ("Salary", "income"), ("Moves", "transfer"), ("Metals", "investment"),
        )
    }
    accounts = {
        name: add(Account(user_id=user.id, name=name, type=kind, balance=Decimal(balance), currency="USD", investment_kind=ira))
        for name, kind, balance, ira in (
            ("Spend", "checking", "1500", None), ("Reserve", "savings", "4000", None), ("Card", "credit_card", "-300", None),
            ("Roth", "capital", "2000", "roth_ira"), ("Work 401k", "capital", "900", "401k"),
        )
    }
    today = user_today(user)
    this_month = today.replace(day=1)
    last_month = assistant._add_months(this_month, -1)

    def tx(amount, on, text, category=None, account="Spend", **extra):
        return add(Transaction(
            user_id=user.id, account_id=accounts[account].id, amount=Decimal(str(amount)), transaction_date=on,
            category_id=cats[category].id if category else None, description=text, merchant_key=merchant_key(text), **extra,
        ))

    for back in range(1, 5):
        month = assistant._add_months(this_month, -back)
        tx(4000, month, "Employer", "Salary")
        tx(-1200, month + timedelta(days=1), "Rent", "Household")
        tx(-600, month + timedelta(days=2), "Corner Market", "Groceries")
    refund = tx(100, last_month + timedelta(days=3), "Corner Market", "Groceries")
    split = tx(-300, last_month + timedelta(days=4), "Costco", "Groceries", account="Card")
    for name, amount in (("Groceries", "-180"), ("Household", "-120")):
        add(TransactionSplit(transaction_id=split.id, user_id=user.id, category_id=cats[name].id, amount=Decimal(amount)))
    tx(-500, last_month + timedelta(days=5), "To savings", "Moves")
    tx(-700, last_month + timedelta(days=6), "Gold dealer", "Metals")
    tx(300, last_month + timedelta(days=7), "Payment thank you", account="Card")
    trip = tx(-2400, last_month + timedelta(days=8), "Airline", "Travel")

    goals = {
        "Emergency": add(SavingsGoal(user_id=user.id, name="Emergency", target_amount=Decimal("5000"), is_emergency_fund=True)),
        "Trip": add(SavingsGoal(user_id=user.id, name="Trip", target_amount=Decimal("3000"))),
    }
    for goal, account, amount in (("Emergency", "Reserve", "1000"), ("Trip", "Reserve", "2500"), ("Trip", "Spend", "400")):
        add(SavingsGoalAllocation(
            user_id=user.id, goal_id=goals[goal].id, account_id=accounts[account].id, amount=Decimal(amount),
        ))
    add(Budget(user_id=user.id, category_id=cats["Groceries"].id, amount=Decimal("500"), starts_on=assistant._add_months(this_month, -4)))
    add(Transfer(user_id=user.id, from_account_id=accounts["Spend"].id, to_account_id=accounts["Roth"].id,
                 amount=Decimal("250"), transfer_date=today))
    for kind, amount in (("own", "90"), ("employer", "45")):
        add(PayrollContribution(user_id=user.id, account_id=accounts["Work 401k"].id, amount=Decimal(amount),
                                contributed_on=today, kind=kind))
    db_session.commit()
    end = this_month - timedelta(days=1)
    return {
        "cats": cats, "accounts": accounts, "goals": goals, "trip": trip, "refund": refund, "split": split,
        "last_month": {"date_from": last_month.isoformat(), "date_to": end.isoformat()},
        "last_month_key": last_month.strftime("%Y-%m"), "today": today,
    }


# ─── Spending ─────────────────────────────────────────────────────────────────
def test_categories_take_refunds_off_and_read_split_lines(db_session, user, rich):
    rows = {r["category"]: r["total_spent"] for r in READ["spending_by_category"](db_session, user, **rich["last_month"])}

    # 600 + 180 of the split - 100 refunded; 1200 + 120 of the split.
    assert rows == {"Travel": 2400.0, "Household": 1320.0, "Groceries": 680.0}


def test_categories_add_up_to_the_month_and_match_the_budget(db_session, user, rich):
    rows = READ["spending_by_category"](db_session, user, **rich["last_month"])
    month = next(m for m in READ["cashflow_trend"](db_session, user, months=3) if m["month"] == rich["last_month_key"])
    budget = READ["list_budgets"](db_session, user, month=rich["last_month_key"])["budgets"][0]

    assert sum(r["total_spent"] for r in rows) == month["spending"] == 4400.0
    assert month["income"] == 4000.0
    assert budget["spent"] == next(r["total_spent"] for r in rows if r["category"] == "Groceries")


def test_a_week_agrees_with_the_weekly_summary(db_session, user, rich):
    after = date.fromisoformat(rich["last_month"]["date_from"]) + timedelta(days=7)
    summary = weekly_summary.build_summary(db_session, user, after)
    rows = READ["spending_by_category"](
        db_session, user, date_from=(after - timedelta(days=7)).isoformat(), date_to=(after - timedelta(days=1)).isoformat(),
    )

    assert Decimal(str(sum(r["total_spent"] for r in rows))) == summary.spent
    assert (rows[0]["category"], Decimal(str(rows[0]["total_spent"]))) == (summary.top_category, summary.top_amount)


def test_trends_are_net_of_refunds_and_split_by_line(db_session, user, rich):
    trends = {t["category"]: t for t in READ["analyze_spending_trends"](db_session, user)["category_trends"]}

    assert trends["Groceries"]["latest_month_spend"] == 680.0
    assert trends["Household"]["latest_month_spend"] == 1320.0
    assert trends["Groceries"]["prior_months_average"] == 600.0
    assert "Moves" not in trends and "Metals" not in trends


def test_a_merchant_total_is_computed_for_the_model(db_session, user, rich):
    rows = READ["spending_by_category"](db_session, user, search="corner market")
    assert rows == [{"category": "Groceries", "total_spent": 2300.0, "after_refunds_of": 100.0}]


# ─── The usual month ──────────────────────────────────────────────────────────
def test_every_surplus_is_quoted_with_the_usual_month_beside_it(db_session, user, rich):
    health = READ["financial_health"](db_session, user)
    afford = READ["affordability_check"](db_session, user, amount=100)
    scenario = READ["simulate_scenario"](db_session, user, monthly_contribution=10, months=1)["feasibility"]
    goal = READ["project_savings_goals"](db_session, user)[0]

    # Four months keeping 2,200, less 200 net extra and a 2,400 flight in one of them.
    for quoted in (health, afford, scenario, goal):
        assert quoted["avg_monthly_surplus"] == 1550.0
        assert quoted["usual_monthly_surplus"] == 2150.0
        assert quoted["one_off_spending_monthly"] == 600.0
    assert health["usual_monthly_spending"] == 1850.0


# ─── Cash ─────────────────────────────────────────────────────────────────────
def test_goal_money_never_counts_as_affordable(db_session, user, rich):
    cash = cash_position(db_session, user.id)
    check = READ["affordability_check"](db_session, user, amount=1700)

    assert check["available_to_spend_now"] == float(cash.available_to_spend) == 1100.0
    assert check["set_aside_for_goals_now"] == float(cash.set_aside) == 3900.0
    assert check["savings_not_set_aside_now"] == 500.0
    # 5,500 is in the bank, but this would dip into the emergency fund.
    assert check["covers_cost"] is False
    assert check["verdict"] == "only by using the emergency fund"
    assert check["would_use"] == {"available_to_spend": 1100.0, "savings_not_set_aside": 500.0, "emergency_fund": 100.0}


@pytest.mark.parametrize("amount, verdict, covers", [
    (1100, "yes, from what is available to spend", True),
    (1600, "yes, using savings that are not set aside for anything", True),
    (2700, "only by taking money set aside for other goals", False),
    (5501, "costs more than all the cash there is", False),
])
def test_the_verdict_names_what_a_purchase_eats_into(db_session, user, rich, amount, verdict, covers):
    check = READ["affordability_check"](db_session, user, amount=amount)
    assert (check["verdict"], check["covers_cost"]) == (verdict, covers)


def test_the_pots_add_up_and_the_overview_agrees(db_session, user, rich):
    overview = READ["get_overview"](db_session, user)
    check = READ["affordability_check"](db_session, user, amount=5500)

    assert sum(check["would_use"].values()) == overview["liquid_balance"] == 5500.0
    assert overview["retirement_put_in"] == 2900.0
    assert READ["financial_health"](db_session, user)["available_to_spend"] == overview["available_to_spend"]


def test_saving_first_uses_the_usual_month(db_session, user, rich):
    check = READ["affordability_check"](db_session, user, amount=3000, in_months=1)
    assert check["saved_before_buying"] == 2150.0
    assert check["verdict"] == "yes, from what is available to spend"


# ─── A change in pay ──────────────────────────────────────────────────────────
def test_a_new_take_home_pay_from_a_month(db_session, user, rich):
    start = assistant._add_months(rich["today"].replace(day=1), 3)
    result = READ["simulate_scenario"](
        db_session, user, months=4, new_monthly_income=5000, income_from=start.strftime("%Y-%m"), initial_amount=0,
    )

    change = result["income_change"]
    assert change["from"] == start.strftime("%Y-%m")
    assert (change["surplus_before"], change["surplus_after"], change["surplus_changes_by"]) == (2150.0, 3150.0, 1000.0)
    # Two months at the usual surplus, two at the new one.
    assert result["final_balance"] == 2 * 2150.0 + 2 * 3150.0


def test_a_bare_month_means_the_next_one_and_nonsense_is_refused():
    assert tools._month_of("6", date(2026, 12, 22)) == date(2027, 6, 1)
    assert tools._month_of("2027-06", date(2026, 12, 22)) == date(2027, 6, 1)
    with pytest.raises(HTTPException):
        tools._month_of("soon", date(2026, 12, 22))


# ─── Finding transactions ─────────────────────────────────────────────────────
def test_rows_carry_names_and_say_when_the_sign_misleads(db_session, user, rich):
    rows = READ["list_transactions"](db_session, user, search="corner market", limit=100)
    refund = next(r for r in rows if r["id"] == rich["refund"].id)

    assert (refund["account"], refund["category"], refund["counts_as"]) == ("Spend", "Groceries", "refund")
    split = READ["list_transactions"](db_session, user, search="costco")[0]
    assert split["split"] == [{"category": "Groceries", "amount": -180.0}, {"category": "Household", "amount": -120.0}]


def test_filters_combine(db_session, user, rich):
    def ids(**filters):
        return [r["id"] for r in READ["list_transactions"](db_session, user, limit=100, **filters)]

    assert ids(category="travel") == [rich["trip"].id]
    assert rich["split"].id in ids(category="Household")  # found by one of its lines
    assert ids(account="card", max_amount=300, type="expense") == [rich["split"].id]
    assert ids(min_amount=2000, type="expense") == [rich["trip"].id]
    assert len(ids(category="uncategorized")) == 1


def test_a_cut_list_says_how_many_there_are(db_session, user, rich):
    rows = READ["list_transactions"](db_session, user, limit=2)
    assert len(rows) == 3 and rows[-1]["more"].startswith("18 transactions match")
    assert len(assistant._visual_block_for_tool("list_transactions", {}, rows)["rows"]) == 2


def test_unknown_names_come_back_with_the_close_ones(db_session, user, rich):
    with pytest.raises(HTTPException) as category:
        READ["list_transactions"](db_session, user, category="Grocery")
    assert "Closest: Groceries" in category.value.detail
    with pytest.raises(HTTPException) as account:
        READ["list_transactions"](db_session, user, account="Chase")
    assert "Accounts: Spend, Reserve, Card" in account.value.detail


def test_list_categories_groups_by_what_they_count_as(db_session, user, rich):
    found = READ["list_categories"](db_session, user)["categories"]
    assert found["expense"] == ["Groceries", "Household", "Travel"] and found["transfer"] == ["Moves"]


# ─── The paycheck plan, the year, the banks ───────────────────────────────────
def test_the_paycheck_plan_is_the_pages_own(client, db_session, user, auth_headers, rich):
    today = rich["today"]
    for back in (2, 16, 30):
        db_session.add(Transaction(
            user_id=user.id, account_id=rich["accounts"]["Spend"].id, amount=Decimal("2000"), category_id=rich["cats"]["Salary"].id,
            description="Second Job", merchant_key=merchant_key("Second Job"), transaction_date=today - timedelta(days=back),
        ))
    plan = PaycheckPlan(user_id=user.id, notify=True)
    db_session.add(plan)
    db_session.flush()
    db_session.add_all([
        PaycheckSource(user_id=user.id, plan_id=plan.id, merchant_key=merchant_key("Second Job"), name="Second Job"),
        PaycheckLine(user_id=user.id, plan_id=plan.id, goal_id=rich["goals"]["Trip"].id, amount=Decimal("300")),
        PaycheckLine(user_id=user.id, plan_id=plan.id, investment_account_id=rich["accounts"]["Roth"].id, amount=Decimal("200")),
    ])
    db_session.commit()

    page = client.get("/paycheck-plan", headers=auth_headers).json()
    fin = READ["get_paycheck_plan"](db_session, user)

    latest = fin["latest_payday"]
    assert latest["free_from_this_paycheck"] == float(page["latest"]["free"]) == 1500.0
    assert latest["next_payday"] == page["latest"]["next_payday"]
    kinds = {line["for"]: line["kind"] for line in fin["lines"]}
    assert kinds == {"Trip": "goal", "Roth": "retirement"}
    # 250 went into the Roth today, after that payday.
    roth = next(line for line in latest["lines"] if line["for"] == "Roth")
    assert roth["done"] is True and roth["deposited_since_payday"] == 250.0
    # The retirement line is no goal of its own in the goal plan.
    assert READ["project_savings_goals"](db_session, user)


def test_payroll_contributions_are_reported(db_session, user, rich):
    work = next(a for a in READ["list_investment_accounts"](db_session, user) if a["name"] == "Work 401k")
    assert work["from_pay_this_year"] == {"own": 90.0, "employer": 45.0}


def test_a_year_adds_up_like_its_months(db_session, user, rich):
    year = rich["today"].year
    summary = READ["year_summary"](db_session, user)
    months = [m for m in READ["cashflow_trend"](db_session, user, months=12) if m["month"].startswith(str(year))]

    assert summary["income"] == sum(m["income"] for m in months)
    assert summary["spending"] == sum(m["spending"] for m in months)
    assert summary["into_retirement_accounts"] == 250.0
    assert summary["retirement_from_pay"] == {"own": 90.0, "employer": 45.0}
    assert READ["year_summary"](db_session, user, year=year - 5)["income"] == 0


def test_a_stale_bank_dates_its_numbers(db_session, user, rich):
    assert "stopped updating" not in assistant._live_context_text(db_session, user)
    item = PlaidItem(user_id=user.id, access_token="x", item_id="i1", institution_name="First Bank",
                     last_success_at=utc_now() - timedelta(days=9))
    db_session.add(item)
    db_session.flush()
    rich["accounts"]["Spend"].plaid_item_id = item.id
    db_session.commit()

    status = READ["get_bank_status"](db_session, user)
    as_of = (datetime.now(timezone.utc) - timedelta(days=9)).date().isoformat()
    assert status["all_up_to_date"] is False
    assert status["banks"][0] == {
        "bank": "First Bank", "accounts": ["Spend"], "data_as_of": as_of, "stale": True, "needs_user_to": None,
    }
    assert f"First Bank (Spend) as of {as_of}" in assistant._live_context_text(db_session, user)
    assert "First Bank" not in " ".join(b["text"] for b in assistant._build_system_blocks(db_session, user))


# ─── The registry and what the model is told ──────────────────────────────────
def test_schemas_and_tools_name_the_same_parameters():
    schemas = {s["name"]: s["input_schema"].get("properties", {}) for s in assistant._tool_schemas()}
    assert set(schemas) == set(READ) | assistant.WRITE_TOOLS
    for name, tool in READ.items():
        accepted = {
            p for p, spec in inspect.signature(tool).parameters.items()
            if p not in ("db", "user") and spec.kind is not inspect.Parameter.VAR_KEYWORD
        }
        assert set(schemas[name]) == accepted, name


def test_a_running_year_ends_with_this_month_as_the_year_page_does(db_session, user, account, monkeypatch):
    from routers.assistant import readers

    monkeypatch.setattr(readers, "_user_today", lambda _user: date(2026, 6, 10))
    for on, amount in ((date(2026, 5, 1), "-10"), (date(2026, 6, 30), "-5"), (date(2026, 9, 1), "-700")):
        db_session.add(Transaction(user_id=user.id, account_id=account.id, amount=Decimal(amount), transaction_date=on))
    db_session.commit()
    assert readers._t_year_summary(db_session, user)["spending"] == 15.0
    assert readers._t_year_summary(db_session, user, year=2025)["spending"] == 0


# ─── Goals that paid for something ────────────────────────────────────────────
@pytest.fixture
def paid(client, db_session, user, auth_headers, rich):
    """The trip goal paid an $800 hotel bought on the card, which is not paid yet."""
    world = World(client, auth_headers, db_session, user)
    world.set_balance(world.savings, 0)
    hotel = world.buy(800, account=rich["accounts"]["Card"].id, on=rich["today"].isoformat(), description="Hotel")
    world.pay(rich["goals"]["Trip"].id, hotel)
    world.hotel = hotel
    return world


def test_a_goal_that_paid_by_card_reads_as_the_savings_page_does(db_session, user, rich, paid):
    page = {g["name"]: g for g in paid.goals()}
    listed = {g["name"]: g for g in READ["list_savings_goals"](db_session, user)}
    planned = {g["name"]: g for g in READ["project_savings_goals"](db_session, user)}

    for name, goal in page.items():
        for key, shown in (("set_aside", "set_aside_amount"), ("used", "used_amount"), ("remaining", "remaining_amount")):
            assert Decimal(str(listed[name][key])) == Decimal(goal[shown]), (name, key)
            assert Decimal(str(planned[name][key])) == Decimal(goal[shown]), (name, key)
    trip = listed["Trip"]
    assert (trip["set_aside"], trip["used"], trip["remaining"]) == (2100.0, 800.0, 100.0)
    assert {a["account"]: a["amount"] for a in trip["kept_in"]} == {"Reserve": 1700.0, "Spend": 400.0}
    assert trip["held_for_card_payments"] == [{"card": "Card", "amount": 800.0}]
    assert [(p["description"], p["amount"]) for p in trip["paid_for"]] == [("Hotel", 800.0)]


def test_cash_held_for_the_card_is_neither_free_nor_goal_money(db_session, user, rich, paid):
    cash = cash_position(db_session, user.id)
    overview = READ["get_overview"](db_session, user)
    account = next(a for a in READ["list_accounts"](db_session, user) if a["name"] == "Reserve")
    held = float(paid.accounts()[rich["accounts"]["Reserve"].id]["held_for_cards"])
    check = READ["affordability_check"](db_session, user, amount=4700)

    assert overview["held_for_card_payments"] == account["held_for_card_payments"] == held == 800.0
    assert check["savings_not_set_aside_now"] == float(cash.savings_free) == 500.0
    # 1,100 to spend, 500 free, 1,000 emergency, 2,100 for goals: 4,700 and no more.
    assert check["would_use"]["money_set_aside_for_other_goals"] == 2100.0
    assert sum(check["would_use"].values()) + held == overview["liquid_balance"] == 5500.0
    more = READ["affordability_check"](db_session, user, amount=4701)
    assert (more["short_by"], more["covers_cost"]) == (1.0, False)
    assert more["verdict"].startswith("no: the rest of the cash is kept to pay a card")


def test_what_a_goal_paid_is_named_on_the_purchase_and_left_out_of_a_usual_month(client, db_session, user, auth_headers, rich, paid):
    row = READ["list_transactions"](db_session, user, search="hotel")[0]
    assert row["paid_from_goals"] == [{"goal": "Trip", "amount": 800.0}]

    # A routine-sized purchase of last month: nothing but the goal takes it out.
    before = READ["financial_health"](db_session, user)
    small = paid.buy(40, account=rich["accounts"]["Spend"].id, on=rich["last_month"]["date_from"], description="Museum")
    paid.pay(rich["goals"]["Trip"].id, small)
    after = READ["financial_health"](db_session, user)
    assert after["avg_monthly_surplus"] == before["avg_monthly_surplus"] - 10.0
    assert after["usual_monthly_surplus"] == before["usual_monthly_surplus"]
    for tool, inp in (("affordability_check", {"amount": 5}), ("simulate_scenario", {"months": 1})):
        result = READ[tool](db_session, user, **inp)
        assert result.get("feasibility", result)["usual_monthly_surplus"] == after["usual_monthly_surplus"]


def test_a_matched_refund_an_archived_goal_and_its_trip_are_said(client, db_session, user, auth_headers, rich, paid):
    trip = rich["goals"]["Trip"].id
    trip_book = paid.call("POST", "/collections/", {"name": "Lisbon"}, 201)["id"]
    paid.call("PUT", f"/savings-goals/{trip}", {"collection_id": trip_book})
    back = paid.call("POST", "/transactions/", {
        "account_id": rich["accounts"]["Card"].id, "amount": "100", "description": "Hotel",
        "transaction_date": rich["today"].isoformat(), "category_id": rich["cats"]["Travel"].id,
    }, 201)["id"]

    goal = next(g for g in READ["list_savings_goals"](db_session, user) if g["name"] == "Trip")
    assert [r["transaction_id"] for r in goal["refunds_to_match"]] == [back]
    assert goal["collection"]["name"] == "Lisbon"
    assert READ["list_collections"](db_session, user)["collections"][0]["savings_goal"] == "Trip"

    paid.refund(trip, paid.spend_id(paid.hotel), back)
    rows = {r["id"]: r for r in READ["list_transactions"](db_session, user, search="hotel")}
    assert rows[back]["refund_of_goal_purchase"] == [{"goal": "Trip", "amount": 100.0}]
    assert rows[paid.hotel]["paid_from_goals"] == [{"goal": "Trip", "amount": 800.0, "refunded": 100.0}]

    paid.call("POST", f"/savings-goals/{trip}/archive")
    listed = READ["list_savings_goals"](db_session, user)
    assert [g["name"] for g in listed] == ["Emergency", "Trip"]
    assert listed[1]["archived_on"] and listed[1]["used"] == 700.0
    assert [g["name"] for g in READ["project_savings_goals"](db_session, user)] == ["Emergency"]
    block = _visual_block_for_tool("list_savings_goals", {}, listed)
    assert [r["label"] for r in block["rows"]] == ["Emergency"]


def test_a_new_income_moves_every_goal_in_the_plan(db_session, user, rich):
    # The emergency fund lacks 4,000 at 2,150 a month: two months. Trip lacks 100.
    start = assistant._add_months(rich["today"].replace(day=1), 1).strftime("%Y-%m")
    now = {g["name"]: g for g in READ["project_savings_goals"](db_session, user)}
    then = {g["name"]: g for g in READ["project_savings_goals"](db_session, user, new_monthly_income=2350, income_from=start)}

    assert "with_new_income" not in now["Trip"]
    changed = then["Emergency"]["with_new_income"]
    assert changed == {"from": start, "monthly_surplus": 500.0, "finish_month_without_it": now["Emergency"]["planned_finish_month"]}
    ahead = assistant._add_months(rich["today"].replace(day=1), 8).strftime("%Y-%m")
    assert then["Emergency"]["planned_finish_month"] == ahead


def test_the_usual_month_covers_every_month_like_the_savings_page(db_session, user, account):
    """Six months in the chat and nine on the page gave two answers to one question."""
    from routers.assistant import _user_today

    this_month = _user_today(user).replace(day=1)
    pay = Category(user_id=user.id, name="Pay", type="income")
    db_session.add(pay)
    db_session.commit()
    for back, amount in [(9, 1000), (8, 1000), (7, 1000), *((m, 4000) for m in range(1, 7))]:
        month = this_month
        for _ in range(back):
            month = (month - timedelta(days=1)).replace(day=1)
        db_session.add(Transaction(user_id=user.id, account_id=account.id, category_id=pay.id, amount=Decimal(amount),
                                   description="Pay", transaction_date=month.replace(day=10)))
    db_session.commit()

    health = READ["financial_health"](db_session, user)
    assert health["months_of_data"] == 9
    assert health["usual_monthly_surplus"] == 3000.0
    assert len(health["monthly_history"]) == 6
