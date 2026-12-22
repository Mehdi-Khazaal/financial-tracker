"""Capital accounts: a Roth IRA tracked by what was put in.

Shaped on the owner's real start: a $1,000 bank withdrawal labelled "Fidelity"
leaving Reserve (savings) on Nov 24, 2026, and $999.60 of SPY bought in two
pieces, leaving $0.40 of cash.
"""

from datetime import date, timedelta
from decimal import Decimal

import pytest

from models.auth import User
from models.database import Account, Category, InvestmentTrade, Transaction, Transfer
from services import investment_accounts as service
from services.balance_snapshots import balance_movements
from services.cash_position import cash_position
from services.net_worth import current_net_worth
from utils import auth as auth_utils
from utils.dates import user_today


@pytest.fixture
def today(user):
    return user_today(user)


@pytest.fixture
def reserve(db_session, user):
    row = Account(user_id=user.id, name="Reserve", type="savings", balance=Decimal("3000"),
                  currency="USD", plaid_account_id="reserve-1")
    db_session.add(row)
    db_session.commit()
    return row


@pytest.fixture
def roth(db_session, user):
    row = Account(user_id=user.id, name="Fidelity Roth IRA", type="capital", investment_kind="roth_ira",
                  balance=Decimal("0"), currency="USD")
    db_session.add(row)
    db_session.commit()
    return row


def _withdrawal(db, user, account, amount="1000.00", on=None, description="Fidelity", **extra):
    row = Transaction(user_id=user.id, account_id=account.id, amount=-Decimal(amount), description=description,
                      transaction_date=on, **extra)
    db.add(row)
    db.commit()
    return row


@pytest.fixture
def fidelity_row(db_session, user, reserve, today):
    return _withdrawal(db_session, user, reserve, on=today - timedelta(days=6),
                       personal_finance_category_detailed="TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS")


def _summary(client, auth_headers, account_id):
    res = client.get(f"/investments/accounts/{account_id}", headers=auth_headers)
    assert res.status_code == 200, res.text
    return res.json()


# ─── Creating the account ────────────────────────────────────────────────────
def test_an_investment_account_needs_a_kind(client, auth_headers):
    res = client.post("/accounts/", headers=auth_headers, json={"name": "Roth", "type": "capital"})
    assert res.status_code == 422

    res = client.post("/accounts/", headers=auth_headers,
                      json={"name": "Fidelity Roth IRA", "type": "capital", "investment_kind": "roth_ira"})
    assert res.status_code == 201, res.text
    assert res.json()["investment_kind"] == "roth_ira"


def test_only_an_investment_account_takes_a_kind(client, auth_headers):
    res = client.post("/accounts/", headers=auth_headers,
                      json={"name": "Spend", "type": "checking", "investment_kind": "roth_ira"})
    assert res.status_code == 422


def test_changing_the_type_away_drops_the_kind(client, auth_headers, roth):
    res = client.put(f"/accounts/{roth.id}", headers=auth_headers, json={"type": "savings"})
    assert res.status_code == 200
    assert res.json()["investment_kind"] is None


def test_changing_the_type_to_capital_needs_a_kind(client, auth_headers, reserve):
    res = client.put(f"/accounts/{reserve.id}", headers=auth_headers, json={"type": "capital"})
    assert res.status_code == 400
    res = client.put(f"/accounts/{reserve.id}", headers=auth_headers, json={"type": "capital", "investment_kind": "401k"})
    assert res.status_code == 200


# ─── Adding the bank withdrawal ──────────────────────────────────────────────
def test_review_suggests_the_withdrawal_as_a_deposit_into_the_roth(client, auth_headers, roth, fidelity_row):
    body = client.get("/transactions/transfer-suggestions", headers=auth_headers).json()
    assert len(body) == 1
    assert body[0]["reason"] == "investment-deposit"
    assert body[0]["transaction_ids"] == [fidelity_row.id]
    assert body[0]["to_account_id"] == roth.id
    assert body[0]["from_account_id"] == fidelity_row.account_id


def test_without_an_investment_account_it_stays_a_plain_bank_suggestion(client, auth_headers, fidelity_row):
    body = client.get("/transactions/transfer-suggestions", headers=auth_headers).json()
    assert [s["reason"] for s in body] == ["bank-category"]


def test_adding_the_deposit_moves_only_the_roth(client, db_session, auth_headers, reserve, roth, fidelity_row):
    res = client.post(f"/investments/accounts/{roth.id}/deposits", headers=auth_headers,
                      json={"transaction_id": fidelity_row.id})
    assert res.status_code == 201, res.text
    body = res.json()
    assert Decimal(body["put_in"]) == Decimal("1000.00")
    assert body["deposits_to_add"] == []
    assert body["movements"][0]["from_bank_row"] is True
    assert body["movements"][0]["other_account_name"] == "Reserve"

    db_session.expire_all()
    # The bank row already took the money out of Reserve; its balance is the bank's.
    assert db_session.get(Account, reserve.id).balance == Decimal("3000")
    assert db_session.get(Account, roth.id).balance == Decimal("1000")
    row = db_session.get(Transaction, fidelity_row.id)
    category = db_session.get(Category, row.category_id)
    assert category.type == "transfer"
    assert row.category_source == "user"
    # Filed, so Review stops suggesting it.
    assert client.get("/transactions/transfer-suggestions", headers=auth_headers).json() == []


def test_a_withdrawal_can_only_be_added_once(client, auth_headers, db_session, user, roth, fidelity_row):
    second = Account(user_id=user.id, name="Fidelity Brokerage", type="capital", investment_kind="brokerage")
    db_session.add(second)
    db_session.commit()
    assert client.post(f"/investments/accounts/{roth.id}/deposits", headers=auth_headers,
                       json={"transaction_id": fidelity_row.id}).status_code == 201
    res = client.post(f"/investments/accounts/{second.id}/deposits", headers=auth_headers,
                      json={"transaction_id": fidelity_row.id})
    assert res.status_code == 400
    assert "already" in res.json()["detail"]


def test_only_bank_withdrawals_can_be_added(client, db_session, user, auth_headers, account, reserve, roth, today):
    manual = _withdrawal(db_session, user, account, on=today)  # Primary Checking has no Plaid link
    res = client.post(f"/investments/accounts/{roth.id}/deposits", headers=auth_headers, json={"transaction_id": manual.id})
    assert res.status_code == 400
    money_in = Transaction(user_id=user.id, account_id=reserve.id, amount=Decimal("50"), description="Fidelity",
                           transaction_date=today)
    db_session.add(money_in)
    db_session.commit()
    res = client.post(f"/investments/accounts/{roth.id}/deposits", headers=auth_headers, json={"transaction_id": money_in.id})
    assert res.status_code == 400


def test_a_withdrawal_already_filed_as_a_transfer_waits_on_the_roth_screen(
    client, db_session, user, auth_headers, reserve, roth, today,
):
    """The owner may tap "Mark as transfer" in Review before the Roth exists."""
    transfer = Category(user_id=user.id, name="Transfer", type="transfer")
    food = Category(user_id=user.id, name="Food", type="expense")
    db_session.add_all([transfer, food])
    db_session.commit()
    filed = _withdrawal(db_session, user, reserve, on=today - timedelta(days=6), category_id=transfer.id)
    _withdrawal(db_session, user, reserve, "20", on=today, description="Fidelity cafe", category_id=food.id)
    _withdrawal(db_session, user, reserve, "300", on=today - timedelta(days=200))
    _withdrawal(db_session, user, reserve, "75", on=today, description="Vanguard",
                category_id=transfer.id, personal_finance_category_detailed="TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS")

    body = _summary(client, auth_headers, roth.id)
    assert [d["transaction_id"] for d in body["deposits_to_add"]] == [filed.id]
    assert Decimal(body["deposits_to_add"][0]["amount"]) == Decimal("1000.00")

    res = client.post(f"/investments/accounts/{roth.id}/deposits", headers=auth_headers, json={"transaction_id": filed.id})
    assert res.status_code == 201
    db_session.expire_all()
    assert db_session.get(Transaction, filed.id).category_id == transfer.id


def test_undoing_a_deposit_leaves_the_bank_row_filed(client, db_session, auth_headers, reserve, roth, fidelity_row):
    body = client.post(f"/investments/accounts/{roth.id}/deposits", headers=auth_headers,
                       json={"transaction_id": fidelity_row.id}).json()
    transfer_id = body["movements"][0]["transfer_id"]

    res = client.delete(f"/investments/accounts/{roth.id}/movements/{transfer_id}", headers=auth_headers)
    assert res.status_code == 200
    assert Decimal(res.json()["put_in"]) == Decimal("0")
    # Back on the list, still filed as a transfer.
    assert [d["transaction_id"] for d in res.json()["deposits_to_add"]] == [fidelity_row.id]
    db_session.expire_all()
    assert db_session.get(Account, reserve.id).balance == Decimal("3000")
    assert db_session.get(Transaction, fidelity_row.id).category_id is not None


def test_deleting_a_bank_row_transfer_elsewhere_does_not_refund_the_bank(
    client, db_session, auth_headers, reserve, roth, fidelity_row,
):
    body = client.post(f"/investments/accounts/{roth.id}/deposits", headers=auth_headers,
                       json={"transaction_id": fidelity_row.id}).json()
    transfer_id = body["movements"][0]["transfer_id"]
    assert client.delete(f"/transfers/{transfer_id}", headers=auth_headers).status_code == 204
    db_session.expire_all()
    assert db_session.get(Account, reserve.id).balance == Decimal("3000")
    assert db_session.get(Account, roth.id).balance == Decimal("0")


# ─── Positions ───────────────────────────────────────────────────────────────
def test_the_owners_spy_buys_leave_forty_cents_of_cash(client, auth_headers, roth, fidelity_row, today):
    client.post(f"/investments/accounts/{roth.id}/deposits", headers=auth_headers, json={"transaction_id": fidelity_row.id})
    bought_on = today - timedelta(days=7)
    for amount in ("722.77", "276.83"):
        res = client.post(f"/investments/accounts/{roth.id}/trades", headers=auth_headers,
                          json={"symbol": "spy", "amount": amount, "traded_on": bought_on.isoformat()})
        assert res.status_code == 201, res.text
    body = res.json()
    assert body["positions"] == [{"symbol": "SPY", "amount": "999.60"}]
    assert Decimal(body["invested"]) == Decimal("999.60")
    assert Decimal(body["cash"]) == Decimal("0.40")
    # Forty cents is a leftover, not money waiting to be invested.
    assert body["idle_cash_since"] is None
    assert len(body["trades"]) == 2


def test_a_sale_moves_money_back_to_cash_up_to_what_is_held(client, auth_headers, roth, today):
    on = today.isoformat()
    client.post(f"/investments/accounts/{roth.id}/trades", headers=auth_headers,
                json={"symbol": "FXAIX", "amount": "400", "traded_on": on})
    res = client.post(f"/investments/accounts/{roth.id}/trades", headers=auth_headers,
                      json={"symbol": "FXAIX", "amount": "500", "traded_on": on, "side": "sell"})
    assert res.status_code == 400
    res = client.post(f"/investments/accounts/{roth.id}/trades", headers=auth_headers,
                      json={"symbol": "FXAIX", "amount": "400", "traded_on": on, "side": "sell"})
    assert res.status_code == 201
    assert res.json()["positions"] == []


def test_a_ticker_must_look_like_one(client, auth_headers, roth, today):
    res = client.post(f"/investments/accounts/{roth.id}/trades", headers=auth_headers,
                      json={"symbol": "S&P 500", "amount": "10", "traded_on": today.isoformat()})
    assert res.status_code == 400


def test_a_trade_can_be_deleted(client, auth_headers, roth, today):
    body = client.post(f"/investments/accounts/{roth.id}/trades", headers=auth_headers,
                       json={"symbol": "SPY", "amount": "10", "traded_on": today.isoformat()}).json()
    res = client.delete(f"/investments/accounts/{roth.id}/trades/{body['trades'][0]['id']}", headers=auth_headers)
    assert res.status_code == 200
    assert res.json()["trades"] == []


def test_money_put_in_before_tracking_is_shown_on_its_own(db_session, user, today):
    account = Account(user_id=user.id, name="Old 401k", type="capital", investment_kind="401k", balance=Decimal("2500"))
    db_session.add(account)
    db_session.commit()
    summary = service.summarize(db_session, user, account, today=today)
    assert summary.before_tracking == Decimal("2500.00")
    assert summary.cash == Decimal("2500.00")
    # A 401(k) has its own, different limit, so no IRA meter.
    assert summary.limit_years == []


# ─── The yearly limit ────────────────────────────────────────────────────────
def test_the_2026_meter_after_the_first_deposit(db_session, user, reserve, roth):
    row = _withdrawal(db_session, user, reserve, on=date(2026, 11, 24))
    service.add_bank_deposit(db_session, user, roth, row.id)
    summary = service.summarize(db_session, user, roth, today=date(2026, 11, 30))

    [meter] = summary.limit_years
    assert meter.year == 2026
    assert meter.limit == Decimal("7500")
    assert meter.limit_estimated is False
    assert meter.contributed == Decimal("1000.00")
    assert meter.remaining == Decimal("6500.00")
    assert meter.deadline == date(2027, 4, 15)
    assert meter.days_left == 136
    # No paycheck plan: the pace is per month, five months to go.
    assert (meter.pace.per, meter.pace.count, meter.pace.amount) == ("month", 5, Decimal("1300.00"))


def test_pace_counts_the_paydays_left_before_the_deadline():
    pace = service.pace_until(Decimal("6500"), date(2027, 4, 15), date(2026, 11, 30), date(2026, 11, 27), 14)
    assert (pace.per, pace.count, pace.amount) == ("paycheck", 9, Decimal("722.22"))
    assert service.pace_until(Decimal("0"), date(2027, 4, 15), date(2026, 11, 30), None, 0) is None


def test_early_in_the_year_a_deposit_can_count_for_the_year_before(db_session, user, reserve, roth):
    assert service.years_for_deposit(date(2027, 2, 1)) == [2027, 2026]
    assert service.years_for_deposit(date(2027, 4, 16)) == [2027]
    with pytest.raises(service.InvestmentError):
        service.check_year(date(2026, 11, 24), 2025)

    row = _withdrawal(db_session, user, reserve, "500", on=date(2027, 2, 1))
    transfer = service.add_bank_deposit(db_session, user, roth, row.id, 2026)
    assert transfer.contribution_year == 2026

    summary = service.summarize(db_session, user, roth, today=date(2027, 2, 10))
    by_year = {m.year: m for m in summary.limit_years}
    assert set(by_year) == {2026, 2027}
    assert by_year[2026].contributed == Decimal("500.00")
    assert by_year[2027].contributed == Decimal("0")
    assert (by_year[2027].limit, by_year[2027].limit_estimated) == (Decimal("7500"), False)


def test_a_year_without_a_published_limit_uses_the_last_one_as_an_estimate():
    assert service.ira_limit(2028) == (Decimal("7500"), True)


@pytest.mark.parametrize("posted, authorized, years", [
    (date(2027, 4, 15), None, [2027, 2026]),
    (date(2027, 4, 22), None, [2027, 2026]),  # up to a week to post
    (date(2027, 4, 23), None, [2027]),
    (date(2027, 4, 17), date(2027, 4, 14), [2027, 2026]),
    (date(2027, 4, 26), date(2027, 4, 15), [2027, 2026]),  # the bank says when it was sent
    (date(2027, 4, 17), date(2027, 4, 16), [2027]),  # and that it was too late
    (date(2027, 1, 2), date(2026, 12, 31), [2027, 2026]),
])
def test_a_bank_deposit_is_judged_by_the_day_it_was_sent(posted, authorized, years):
    assert service.years_for_deposit(posted, from_bank=True, authorized_on=authorized) == years


def test_a_deposit_sent_by_april_15_and_posted_after_counts_for_the_year_before(db_session, user, reserve, roth):
    row = _withdrawal(db_session, user, reserve, "500", on=date(2027, 4, 19))
    [candidate] = service.deposits_to_add(db_session, user, roth, date(2027, 4, 20))
    assert candidate.years == [2027, 2026]

    transfer = service.add_bank_deposit(db_session, user, roth, row.id, 2026)
    assert transfer.contribution_year == 2026
    summary = service.summarize(db_session, user, roth, today=date(2027, 4, 20))
    assert summary.movements[0].years == [2027, 2026]
    [prior, _] = summary.limit_years  # still there to receive it
    assert (prior.year, prior.contributed, prior.days_left, prior.pace) == (2026, Decimal("500.00"), 0, None)

    # It can be changed both ways afterwards.
    assert service.set_contribution_year(db_session, user, roth, transfer.id, 2027).contribution_year is None
    assert service.set_contribution_year(db_session, user, roth, transfer.id, 2026).contribution_year == 2026

    late = _withdrawal(db_session, user, reserve, "500", on=date(2027, 4, 19), authorized_date=date(2027, 4, 18))
    with pytest.raises(service.InvestmentError):
        service.add_bank_deposit(db_session, user, roth, late.id, 2026)
    assert service.open_years(date(2027, 4, 23)) == [2027]


def test_a_transfer_typed_after_the_deadline_gets_no_grace(client, auth_headers, account, roth):
    res = client.post("/transfers/", headers=auth_headers, json={
        "from_account_id": account.id, "to_account_id": roth.id, "amount": "100",
        "transfer_date": "2027-04-16", "contribution_year": 2026,
    })
    assert res.status_code == 400


def test_the_tax_year_of_a_deposit_can_be_changed_within_the_rules(client, db_session, user, auth_headers, reserve, roth):
    row = _withdrawal(db_session, user, reserve, "500", on=date(2027, 3, 1))
    transfer = service.add_bank_deposit(db_session, user, roth, row.id)
    assert transfer.contribution_year is None  # the year it was made

    url = f"/investments/accounts/{roth.id}/deposits/{transfer.id}"
    assert client.patch(url, headers=auth_headers, json={"year": 2026}).status_code == 200
    db_session.expire_all()
    assert db_session.get(Transfer, transfer.id).contribution_year == 2026
    assert client.patch(url, headers=auth_headers, json={"year": 2025}).status_code == 400


def test_a_manual_transfer_into_the_roth_takes_a_tax_year(client, auth_headers, account, roth):
    def send(on, year):
        return client.post("/transfers/", headers=auth_headers, json={
            "from_account_id": account.id, "to_account_id": roth.id, "amount": "100",
            "transfer_date": on, "contribution_year": year,
        })

    assert send("2026-11-20", 2025).status_code == 400
    res = send("2027-01-10", 2026)
    assert res.status_code == 201
    assert res.json()["contribution_year"] == 2026
    assert send("2027-01-11", None).json()["contribution_year"] is None


def test_the_limit_is_shared_across_iras_and_moves_between_them_do_not_count(db_session, user, account):
    roth = Account(user_id=user.id, name="Roth", type="capital", investment_kind="roth_ira")
    traditional = Account(user_id=user.id, name="Traditional", type="capital", investment_kind="traditional_ira")
    db_session.add_all([roth, traditional])
    db_session.commit()
    on = date(2026, 6, 1)
    db_session.add_all([
        Transfer(user_id=user.id, from_account_id=account.id, to_account_id=roth.id, amount=Decimal("3000"), transfer_date=on),
        Transfer(user_id=user.id, from_account_id=account.id, to_account_id=traditional.id, amount=Decimal("5000"), transfer_date=on),
        Transfer(user_id=user.id, from_account_id=traditional.id, to_account_id=roth.id, amount=Decimal("1000"), transfer_date=on),
    ])
    db_session.commit()
    [meter] = service.summarize(db_session, user, roth, today=date(2026, 6, 2)).limit_years
    assert meter.contributed == Decimal("8000.00")
    assert meter.over == Decimal("500.00")
    assert meter.remaining == Decimal("0")
    assert meter.pace is None


# ─── Where the money counts ──────────────────────────────────────────────────
def test_net_worth_counts_what_was_put_in_but_spending_money_never_does(db_session, user, reserve, roth, fidelity_row):
    before = current_net_worth(db_session, user.id).total
    position_before = cash_position(db_session, user.id)
    service.add_bank_deposit(db_session, user, roth, fidelity_row.id)

    assert current_net_worth(db_session, user.id).total == before + Decimal("1000")
    after = cash_position(db_session, user.id)
    assert after.available_to_spend == position_before.available_to_spend
    assert after.emergency_cash == position_before.emergency_cash
    assert after.liquid == position_before.liquid


def test_history_counts_the_deposit_once_on_each_side(db_session, user, reserve, roth, fidelity_row):
    service.add_bank_deposit(db_session, user, roth, fidelity_row.id)
    moves = balance_movements(db_session, user.id, [reserve, roth])
    assert moves[reserve.id] == [(fidelity_row.transaction_date, Decimal("-1000.00"))]
    assert moves[roth.id] == [(fidelity_row.transaction_date, Decimal("1000.00"))]


# ─── "Cash not invested yet" ─────────────────────────────────────────────────
class Recorder:
    def __init__(self):
        self.sent = []

    def __call__(self, db, user_id, title, body, url=None, tag=None):
        self.sent.append({"user_id": user_id, "title": title, "body": body, "url": url, "tag": tag})


def test_cash_that_sits_for_a_week_is_announced_once(db_session, user, reserve, roth, today):
    row = _withdrawal(db_session, user, reserve, "500", on=today - timedelta(days=8))
    service.add_bank_deposit(db_session, user, roth, row.id)
    recorder = Recorder()

    assert service.check_idle_cash(db_session, user, recorder) == 1
    assert recorder.sent[0]["title"] == "$500.00 in Fidelity Roth IRA isn't invested yet"
    assert recorder.sent[0]["url"] == f"/investments/{roth.id}"
    assert service.check_idle_cash(db_session, user, recorder) == 0

    # Invested: the reminder re-arms for the next deposit that sits.
    db_session.add(InvestmentTrade(user_id=user.id, account_id=roth.id, symbol="SPY", amount=Decimal("495"),
                                   traded_on=today))
    db_session.commit()
    assert service.check_idle_cash(db_session, user, recorder) == 0
    db_session.refresh(roth)
    assert roth.idle_cash_notified_on is None


def test_cash_under_a_week_old_is_not_announced(db_session, user, reserve, roth, today):
    row = _withdrawal(db_session, user, reserve, "500", on=today - timedelta(days=3))
    service.add_bank_deposit(db_session, user, roth, row.id)
    assert service.check_idle_cash(db_session, user, Recorder()) == 0


def test_a_deposit_invested_the_same_day_never_counts_as_idle():
    deposit = Transfer(amount=Decimal("500"), transfer_date=date(2026, 11, 1))
    trade = InvestmentTrade(amount=Decimal("500"), traded_on=date(2026, 11, 1))
    assert service.idle_cash_since(Decimal("0"), date(2026, 10, 1), [deposit], [], [trade]) is None
    assert service.idle_cash_since(Decimal("0"), date(2026, 10, 1), [deposit], [], []) == date(2026, 11, 1)


def test_the_nightly_balance_check_runs_the_cash_reminder(client, db_session, user, reserve, roth, today, monkeypatch):
    from routers import cron

    monkeypatch.setenv("CRON_SECRET", "s")
    recorder = Recorder()
    monkeypatch.setattr(cron, "send_push_to_user", recorder)
    row = _withdrawal(db_session, user, reserve, "500", on=today - timedelta(days=9))
    service.add_bank_deposit(db_session, user, roth, row.id)

    res = client.post("/cron/check-balances", headers={"X-Cron-Secret": "s"})
    assert res.status_code == 200
    assert res.json()["idle_cash_alerts"] == 1
    assert [s["tag"] for s in recorder.sent] == [f"idle-cash-{roth.id}"]


# ─── Fin ─────────────────────────────────────────────────────────────────────
def test_fin_sees_what_was_put_in_and_the_room_left(db_session, user, reserve, roth, fidelity_row):
    from routers.assistant.tools import _t_get_overview, _t_list_investment_accounts

    service.add_bank_deposit(db_session, user, roth, fidelity_row.id)
    [listed] = _t_list_investment_accounts(db_session, user)
    assert listed["kind"] == "Roth IRA"
    assert Decimal(str(listed["put_in"])) == Decimal("1000")
    assert listed["contribution_limits"][0]["limit"] in (7500, "7500", 7500.0)

    overview = _t_get_overview(db_session, user)
    parts = sum(Decimal(str(overview[k])) for k in ("liquid_balance", "credit_card_balance", "retirement_put_in", "holdings_value"))
    assert parts == Decimal(str(overview["net_worth"]))
    assert Decimal(str(overview["retirement_put_in"])) == Decimal("1000")


# ─── Isolation ───────────────────────────────────────────────────────────────
def test_another_users_investment_account_is_not_found(client, db_session, auth_headers, roth):
    other = User(email="o@example.com", username="other", hashed_password=auth_utils.get_password_hash("Password123"),
                 is_verified=True)
    db_session.add(other)
    db_session.commit()
    theirs = Account(user_id=other.id, name="Their Roth", type="capital", investment_kind="roth_ira")
    db_session.add(theirs)
    db_session.commit()
    assert client.get(f"/investments/accounts/{theirs.id}", headers=auth_headers).status_code == 404
    assert [a["account_id"] for a in client.get("/investments/accounts", headers=auth_headers).json()] == [roth.id]


def test_a_non_investment_account_is_not_an_investment_account(client, auth_headers, reserve):
    assert client.get(f"/investments/accounts/{reserve.id}", headers=auth_headers).status_code == 404


def test_a_bank_row_matching_a_typed_transfer_is_not_offered_again(client, db_session, user, auth_headers, reserve, roth, today):
    """Typed into the Transfer sheet, then imported by the bank: counted once."""
    res = client.post("/transfers/", headers=auth_headers, json={
        "from_account_id": reserve.id, "to_account_id": roth.id, "amount": "1000",
        "transfer_date": (today - timedelta(days=6)).isoformat(),
    })
    assert res.status_code == 201
    _withdrawal(db_session, user, reserve, on=today - timedelta(days=5),
                personal_finance_category_detailed="TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS")

    assert _summary(client, auth_headers, roth.id)["deposits_to_add"] == []
    reasons = [s["reason"] for s in client.get("/transactions/transfer-suggestions", headers=auth_headers).json()]
    assert reasons == ["bank-category"]
