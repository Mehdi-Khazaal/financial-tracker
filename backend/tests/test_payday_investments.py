"""Paycheck lines into a retirement account, new and quiet payers, and the payday card.

Shaped on the owner: two part-time employers paying every other Friday, and a
Roth IRA whose deposits are bank rows he confirms in Review.
"""

from datetime import date, timedelta
from decimal import Decimal

import pytest
from sqlalchemy.exc import IntegrityError

from models.auth import User
from models.database import (
    Account, Category, PaycheckIgnoredPayer, PaycheckLine, PaycheckPlan, SavingsGoal, SavingsGoalAllocation,
    Transaction, Transfer,
)
from services import investment_accounts, paycheck_plan as service
from utils import auth as auth_utils
from utils.dates import user_today

BOTH = [("philips", "PHILIPS"), ("passavant", "Passavant")]


@pytest.fixture
def today(user):
    return user_today(user)


@pytest.fixture
def last_payday(today):
    return today - timedelta(days=3)


@pytest.fixture
def salary(db_session, user):
    row = Category(user_id=user.id, name="Salary", type="income")
    db_session.add(row)
    db_session.commit()
    return row


def _account(db, user, **values):
    row = Account(**{"user_id": user.id, "currency": "USD", "balance": Decimal("0"), **values})
    db.add(row)
    db.commit()
    return row


@pytest.fixture
def reserve(db_session, user):
    return _account(db_session, user, name="Reserve", type="savings", balance=Decimal("3000"), plaid_account_id="reserve-1")


@pytest.fixture
def roth(db_session, user):
    return _account(db_session, user, name="Fidelity Roth IRA", type="capital", investment_kind="roth_ira")


@pytest.fixture
def pay(db_session, user, account, salary):
    def add(key, on, amount="1000"):
        db_session.add(Transaction(user_id=user.id, account_id=account.id, category_id=salary.id, amount=Decimal(amount),
                                   description=key.title(), merchant_key=key, transaction_date=on))
        db_session.commit()
    return add


@pytest.fixture
def paychecks(pay, last_payday):
    for n in range(6):
        for key in ("philips", "passavant"):
            pay(key, last_payday - timedelta(days=14 * n))


def _put(client, headers, lines, sources=BOTH, **extra):
    return client.put("/paycheck-plan", headers=headers, json={
        "sources": [{"merchant_key": k, "name": n} for k, n in sources], "lines": lines, **extra,
    })


def _get(client, headers):
    return client.get("/paycheck-plan", headers=headers).json()


def _line(body):
    line = body["latest"]["lines"][0]
    return line["done"], Decimal(line["deposited"])


def _sent(db, user, account, on, amount="300", **extra):
    row = Transaction(user_id=user.id, account_id=account.id, amount=-Decimal(amount), description="Fidelity",
                      transaction_date=on, **extra)
    db.add(row)
    db.commit()
    return row


def _add_deposit(client, headers, roth, row):
    res = client.post(f"/investments/accounts/{roth.id}/deposits", headers=headers, json={"transaction_id": row.id})
    assert res.status_code == 201, res.text
    return res.json()["movements"][0]["transfer_id"]


# ─── One target per line ──────────────────────────────────────────────────────
def test_a_line_has_exactly_one_target(client, db_session, user, auth_headers, roth, reserve, paychecks):
    goal = SavingsGoal(user_id=user.id, name="Trip", target_amount=Decimal("100"))
    db_session.add(goal)
    db_session.commit()
    both = {"goal_id": goal.id, "investment_account_id": roth.id, "amount": 5}
    assert _put(client, auth_headers, [both]).status_code == 422
    assert _put(client, auth_headers, [{"amount": 5}]).status_code == 422
    # Not a retirement account, and one account twice.
    assert _put(client, auth_headers, [{"investment_account_id": reserve.id, "amount": 5}]).status_code == 400
    twice = [{"investment_account_id": roth.id, "amount": 5}] * 2
    assert _put(client, auth_headers, twice).status_code == 400

    plan = PaycheckPlan(user_id=user.id)
    db_session.add(plan)
    db_session.commit()
    user_id, plan_id, goal_id, roth_id = user.id, plan.id, goal.id, roth.id
    for targets in ({}, {"goal_id": goal_id, "investment_account_id": roth_id}):
        db_session.add(PaycheckLine(user_id=user_id, plan_id=plan_id, amount=Decimal("5"), **targets))
        with pytest.raises(IntegrityError):
            db_session.commit()
        db_session.rollback()


def test_a_401k_cannot_be_a_line_and_a_strangers_account_is_unknown(client, db_session, user, auth_headers, paychecks):
    plan_401k = _account(db_session, user, name="Work 401(k)", type="capital", investment_kind="401k")
    stranger = User(email="s@example.com", username="stranger", is_verified=True,
                    hashed_password=auth_utils.get_password_hash("Password123"))
    db_session.add(stranger)
    db_session.commit()
    theirs = _account(db_session, stranger, name="Theirs", type="capital", investment_kind="roth_ira")

    for target in (plan_401k, theirs):
        res = _put(client, auth_headers, [{"investment_account_id": target.id, "amount": 5}])
        assert res.status_code == 400
    assert "comes out before your pay" in _put(
        client, auth_headers, [{"investment_account_id": plan_401k.id, "amount": 5}]).json()["detail"]
    assert _get(client, auth_headers)["investment_targets"] == []


# ─── Completing by itself ─────────────────────────────────────────────────────
def test_confirmed_deposits_complete_the_line_and_undoing_one_reopens_it(
    client, db_session, user, auth_headers, reserve, roth, paychecks, last_payday,
):
    body = _put(client, auth_headers, [{"investment_account_id": roth.id, "amount": 300}]).json()
    assert body["latest"]["lines"][0]["goal_name"] == "Fidelity Roth IRA"
    assert _line(body) == (False, Decimal("0"))
    free = Decimal(body["latest"]["free"])
    assert free == Decimal("1700")

    before = _sent(db_session, user, reserve, last_payday - timedelta(days=1), "500")
    first = _sent(db_session, user, reserve, last_payday, "100")
    second = _sent(db_session, user, reserve, last_payday + timedelta(days=1), "200")
    # A bank row alone is not enough: the user confirms it in Review.
    assert _line(_get(client, auth_headers)) == (False, Decimal("0"))

    _add_deposit(client, auth_headers, roth, before)
    assert _line(_get(client, auth_headers)) == (False, Decimal("0"))
    _add_deposit(client, auth_headers, roth, first)
    assert _line(_get(client, auth_headers)) == (False, Decimal("100"))
    transfer_id = _add_deposit(client, auth_headers, roth, second)
    done = _get(client, auth_headers)
    assert _line(done) == (True, Decimal("300"))
    # Taken off once: the money leaving the bank changes nothing here.
    assert Decimal(done["latest"]["free"]) == free

    client.delete(f"/investments/accounts/{roth.id}/movements/{transfer_id}", headers=auth_headers)
    assert _line(_get(client, auth_headers)) == (False, Decimal("100"))


def test_a_transfer_counts_and_a_move_between_retirement_accounts_does_not(
    client, db_session, user, auth_headers, reserve, roth, paychecks, last_payday,
):
    old = _account(db_session, user, name="Old IRA", type="capital", investment_kind="traditional_ira", balance=Decimal("900"))
    _put(client, auth_headers, [{"investment_account_id": roth.id, "amount": 300}])

    def transfer(source, amount):
        assert client.post("/transfers/", headers=auth_headers, json={
            "from_account_id": source.id, "to_account_id": roth.id, "amount": amount,
            "transfer_date": last_payday.isoformat(),
        }).status_code == 201

    transfer(old, 300)
    assert _line(_get(client, auth_headers)) == (False, Decimal("0"))
    transfer(reserve, 300)
    assert _line(_get(client, auth_headers)) == (True, Decimal("300"))


def test_a_deposit_sent_before_payday_that_posts_after_it_does_not_count(
    client, db_session, user, auth_headers, reserve, roth, paychecks, last_payday,
):
    _put(client, auth_headers, [{"investment_account_id": roth.id, "amount": 300}])
    row = _sent(db_session, user, reserve, last_payday + timedelta(days=1), authorized_date=last_payday - timedelta(days=1))
    _add_deposit(client, auth_headers, roth, row)
    assert _line(_get(client, auth_headers)) == (False, Decimal("0"))


def test_one_deposit_never_completes_two_paydays(client, db_session, user, auth_headers, reserve, roth, pay, today):
    _put(client, auth_headers, [{"investment_account_id": roth.id, "amount": 300}], sources=[("philips", "PHILIPS")])
    for n in (15, 29, 43):
        pay("philips", today - timedelta(days=n))
    _add_deposit(client, auth_headers, roth, _sent(db_session, user, reserve, today - timedelta(days=10), "900"))
    assert _line(_get(client, auth_headers)) == (True, Decimal("900"))

    pay("philips", today - timedelta(days=1))
    assert _line(_get(client, auth_headers)) == (False, Decimal("0"))


def test_a_retirement_line_cannot_be_ticked_by_hand(client, auth_headers, roth, paychecks, last_payday):
    line_id = _put(client, auth_headers, [{"investment_account_id": roth.id, "amount": 300}]).json()["lines"][0]["id"]
    res = client.post("/paycheck-plan/ticks", headers=auth_headers, json={"payday": last_payday.isoformat(), "line_id": line_id})
    assert res.status_code == 400
    assert "by itself" in res.json()["detail"]


def test_the_payday_push_names_the_account(db_session, user, roth, paychecks, today):
    service.save_plan(db_session, user.id, sources=BOTH, notify=True,
                      lines=[service.LineInput(investment_account_id=roth.id, amount=Decimal("300"))])
    _, body = service.payday_message(service.payday_to_announce(db_session, user.id, today))
    assert "Fidelity Roth IRA $300.00" in body


# ─── Editing the plan mid-cycle ───────────────────────────────────────────────
def test_editing_mid_cycle_keeps_what_was_done(client, db_session, user, auth_headers, reserve, roth, paychecks, last_payday):
    home = _account(db_session, user, name="Home", type="cash", balance=Decimal("5000"))
    goal = SavingsGoal(user_id=user.id, name="Trip", target_amount=Decimal("5000"))
    db_session.add(goal)
    db_session.commit()

    def lines(trip, ira):
        return [{"goal_id": goal.id, "amount": trip, "account_id": home.id}, {"investment_account_id": roth.id, "amount": ira}]

    trip_id = _put(client, auth_headers, lines(500, 300)).json()["lines"][0]["id"]
    client.post("/paycheck-plan/ticks", headers=auth_headers, json={"payday": last_payday.isoformat(), "line_id": trip_id})
    _add_deposit(client, auth_headers, roth, _sent(db_session, user, reserve, last_payday))

    latest = _put(client, auth_headers, lines(200, 400)).json()["latest"]
    trip, ira = latest["lines"]
    # $500 was set aside from this paycheck; the edit is for the next one.
    assert (trip["done"], Decimal(trip["amount"])) == (True, Decimal("500"))
    assert (ira["done"], Decimal(ira["deposited"])) == (False, Decimal("300"))
    assert Decimal(latest["free"]) == Decimal("1100")

    client.delete(f"/paycheck-plan/lines/{trip_id}/ticks/{trip['ticked_on']}", headers=auth_headers)
    db_session.expire_all()
    assert db_session.query(SavingsGoalAllocation).filter_by(goal_id=goal.id).count() == 0
    assert _put(client, auth_headers, lines(200, 300)).json()["latest"]["lines"][1]["done"] is True


# ─── Paydays that do not land where expected ──────────────────────────────────
FRIDAYS = [date(2026, 11, 13), date(2026, 11, 27), date(2026, 12, 11)]


def _plan(db, user, roth, amount="300"):
    return service.save_plan(db, user.id, sources=BOTH, notify=True,
                             lines=[service.LineInput(investment_account_id=roth.id, amount=Decimal(amount))])


def test_two_paychecks_on_the_same_day_fund_the_plan_once(db_session, user, roth, pay):
    plan = _plan(db_session, user, roth)
    for on in FRIDAYS:
        pay("philips", on, "1835.29")
    first, _ = service.latest_payday_plan(db_session, plan, FRIDAYS[-1])
    pay("passavant", FRIDAYS[-1], "1187.06")
    both, _ = service.latest_payday_plan(db_session, plan, FRIDAYS[-1])

    assert (first.payday.amount, first.free) == (Decimal("1835.29"), Decimal("1535.29"))
    assert (both.payday.amount, both.free) == (Decimal("3022.35"), Decimal("2722.35"))
    assert len(both.lines) == 1


def test_a_holiday_splitting_two_employers_is_still_one_payday(db_session, user, roth, pay):
    plan = _plan(db_session, user, roth)
    for on in FRIDAYS:
        pay("philips", on)
        pay("passavant", on)
    # Friday Dec 25: one employer pays on Wednesday, the other on Thursday.
    pay("philips", date(2026, 12, 23))
    pay("passavant", date(2026, 12, 24))

    current, gap = service.latest_payday_plan(db_session, plan, date(2026, 12, 24))

    assert current.payday.on == date(2026, 12, 23)
    assert current.payday.amount == Decimal("2000")
    assert gap == 14
    # The next one is still the Friday two weeks after Christmas.
    assert current.next_payday == date(2027, 1, 8)

    pay("philips", date(2027, 1, 8))
    after, _ = service.latest_payday_plan(db_session, plan, date(2027, 1, 8))
    assert (after.payday.on, after.next_payday) == (date(2027, 1, 8), date(2027, 1, 22))


def test_a_payer_paid_twice_in_a_week_is_two_paydays(db_session, user, pay):
    for on in (date(2026, 12, 1), date(2026, 12, 3)):
        pay("philips", on)
    assert [d.on for d in service.paydays(db_session, user.id, ["philips"], date(2026, 12, 4))] == [
        date(2026, 12, 1), date(2026, 12, 3)]


def test_adding_an_employer_that_paid_a_day_earlier_keeps_the_ticks(
    client, db_session, user, auth_headers, pay, last_payday,
):
    for n in range(3):
        pay("philips", last_payday - timedelta(days=14 * n))
        pay("passavant", last_payday - timedelta(days=14 * n + 1))
    goal = SavingsGoal(user_id=user.id, name="Trip", target_amount=Decimal("5000"))
    db_session.add(goal)
    db_session.commit()
    lines = [{"goal_id": goal.id, "amount": 100}]
    line_id = _put(client, auth_headers, lines, sources=BOTH[:1]).json()["lines"][0]["id"]
    client.post("/paycheck-plan/ticks", headers=auth_headers,
                json={"payday": last_payday.isoformat(), "line_id": line_id, "set_aside": False})

    latest = _put(client, auth_headers, lines).json()["latest"]

    assert latest["date"] == (last_payday - timedelta(days=1)).isoformat()
    assert latest["lines"][0]["done"] is True
    assert latest["lines"][0]["ticked_on"] == last_payday.isoformat()


def test_a_payday_across_new_year_takes_a_january_deposit_for_either_tax_year(
    db_session, user, reserve, roth, pay,
):
    plan = _plan(db_session, user, roth)
    for on in (date(2026, 12, 3), date(2026, 12, 17), date(2026, 12, 31)):
        pay("philips", on)
    db_session.add(Transfer(user_id=user.id, from_account_id=reserve.id, to_account_id=roth.id, amount=Decimal("300"),
                            transfer_date=date(2027, 1, 4), contribution_year=2026))
    db_session.commit()

    current, _ = service.latest_payday_plan(db_session, plan, date(2027, 1, 5))

    assert (current.payday.on, current.next_payday) == (date(2026, 12, 31), date(2027, 1, 14))
    assert current.lines[0].done is True
    years = {y.year: y for y in investment_accounts.plan_targets(
        db_session, user, date(2027, 1, 5), 14, has_paydays=True)[0].years}
    assert years[2026].remaining == Decimal("7200")
    assert years[2027].remaining == Decimal("7500")


# ─── What to put in ───────────────────────────────────────────────────────────
def test_the_suggestion_follows_the_yearly_pace_and_never_passes_the_room(db_session, user, roth, reserve, pay):
    plan = _plan(db_session, user, roth)
    for on in FRIDAYS:
        pay("philips", on)

    def years(today, has_paydays=True):
        return investment_accounts.plan_targets(db_session, user, today, 14, has_paydays=has_paydays)[0].years

    (only,) = years(date(2026, 12, 12))
    # Paydays Dec 25 to Apr 2.
    assert (only.year, only.paydays_left, only.suggested) == (2026, 8, Decimal("937"))
    assert only.suggested * only.paydays_left <= only.remaining

    # January to April 15: both years are offered, neither is chosen.
    assert [y.year for y in years(date(2027, 1, 2))] == [2026, 2027]
    # No payday is left before the deadline, so there is nothing to pace.
    last = years(date(2027, 4, 14))[0]
    assert (last.year, last.paydays_left, last.suggested, last.remaining) == (2026, 0, None, Decimal("7500"))
    # A week's grace keeps the meter for late rows, but no new money can go there.
    assert [y.year for y in years(date(2027, 4, 17))] == [2027]

    db_session.add(Transfer(user_id=user.id, from_account_id=reserve.id, to_account_id=roth.id, amount=Decimal("7600"),
                            transfer_date=date(2026, 12, 12)))
    db_session.commit()
    (over,) = years(date(2026, 12, 13))
    assert (over.remaining, over.over, over.suggested) == (Decimal("0"), Decimal("100"), None)
    assert plan.lines[0].amount == Decimal("300")


def test_without_paydays_the_monthly_pace_becomes_a_payday_amount(client, db_session, user, auth_headers, roth):
    target = _get(client, auth_headers)["investment_targets"][0]
    assert target["name"] == "Fidelity Roth IRA"
    newest = target["years"][-1]
    assert 0 < Decimal(newest["suggested"]) <= Decimal(newest["remaining"])


# ─── A new job, and the one left behind ───────────────────────────────────────
def test_two_regular_deposits_raise_the_question_and_one_tap_adds_the_payer(
    client, auth_headers, paychecks, pay, last_payday,
):
    pay("new clinic", last_payday - timedelta(days=14), "800")
    assert _put(client, auth_headers, []).json()["new_payers"] == []
    pay("new clinic", last_payday, "950")

    body = _get(client, auth_headers)
    assert [(p["merchant_key"], p["count"]) for p in body["new_payers"]] == [("new clinic", 2)]
    # Setup still waits for three.
    assert "new clinic" not in {s["merchant_key"] for s in body["suggested_sources"]}

    added = client.post("/paycheck-plan/payers", headers=auth_headers,
                        json={"merchant_key": "new clinic", "name": "New Clinic", "answer": "paycheck"}).json()
    assert added["new_payers"] == []
    assert Decimal(added["latest"]["amount"]) == Decimal("2950")


def test_not_a_paycheck_is_remembered_until_the_payer_is_chosen(client, db_session, auth_headers, paychecks, pay, last_payday):
    _put(client, auth_headers, [])
    for n in range(2):
        pay("roommate", last_payday - timedelta(days=30 * n), "400")
    answer = {"merchant_key": "roommate", "name": "Roommate", "answer": "not_paycheck"}
    for _ in range(2):
        assert client.post("/paycheck-plan/payers", headers=auth_headers, json=answer).json()["new_payers"] == []
    pay("roommate", last_payday - timedelta(days=60), "400")
    assert _get(client, auth_headers)["new_payers"] == []

    _put(client, auth_headers, [], sources=[*BOTH, ("roommate", "Roommate")])
    assert db_session.query(PaycheckIgnoredPayer).count() == 0


def test_a_payer_unticked_in_the_plan_is_not_asked_about(client, auth_headers, paychecks):
    _put(client, auth_headers, [])
    body = _put(client, auth_headers, [], sources=BOTH[:1],
                not_paychecks=[{"merchant_key": "passavant", "name": "Passavant"}]).json()
    assert body["new_payers"] == []


def test_interest_and_refunds_are_never_asked_about(client, db_session, user, auth_headers, account, paychecks, last_payday):
    shopping = Category(user_id=user.id, name="Shopping", type="expense")
    interest = Category(user_id=user.id, name="Interest", type="income")
    db_session.add_all([shopping, interest])
    db_session.commit()
    for n in range(2):
        on = last_payday - timedelta(days=30 * n)
        for key, category, amount in (("store", shopping, "250"), ("interest payment", interest, "0.11")):
            db_session.add(Transaction(user_id=user.id, account_id=account.id, category_id=category.id, merchant_key=key,
                                       description=key, amount=Decimal(amount), transaction_date=on))
    db_session.commit()
    assert _put(client, auth_headers, []).json()["new_payers"] == []


def test_a_payer_silent_for_45_days_can_be_kept_or_retired(client, db_session, user, auth_headers, paychecks, pay, today):
    pay("old job", today - timedelta(days=45))
    pay("old job", today - timedelta(days=75))
    pay("recent", today - timedelta(days=44))
    sources = [*BOTH, ("old job", "Old Job"), ("recent", "Recent")]
    body = _put(client, auth_headers, [], sources=sources).json()
    assert [(q["merchant_key"], q["last_on"]) for q in body["quiet_payers"]] == [
        ("old job", (today - timedelta(days=45)).isoformat())]

    def answer(word):
        return client.post("/paycheck-plan/payers", headers=auth_headers,
                           json={"merchant_key": "old job", "name": "Old Job", "answer": word})

    assert answer("keep").json()["quiet_payers"] == []
    plan = db_session.query(PaycheckPlan).filter_by(user_id=user.id).one()
    for later, asked in ((44, False), (45, True)):
        quiet = {q.source.merchant_key for q in service.quiet_payers(plan, [], today + timedelta(days=later))}
        assert ("old job" in quiet) is asked

    retired = answer("retire").json()
    assert "old job" not in {s["merchant_key"] for s in retired["sources"]}
    # A monthly payer is "regular" for longer than 45 days: it is not asked about as new.
    assert retired["new_payers"] == []
    assert answer("keep").status_code == 404


# ─── Dismissing the card ──────────────────────────────────────────────────────
def test_dismissing_is_remembered_and_never_moves_back(client, auth_headers, paychecks, last_payday):
    def dismiss(on):
        return client.post("/paycheck-plan/dismiss", headers=auth_headers, json={"payday": on.isoformat()})

    assert dismiss(last_payday).status_code == 404  # no plan yet
    _put(client, auth_headers, [])
    assert dismiss(last_payday).json()["dismissed_payday"] == last_payday.isoformat()
    assert dismiss(last_payday - timedelta(days=14)).json()["dismissed_payday"] == last_payday.isoformat()
