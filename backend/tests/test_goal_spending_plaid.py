"""What a goal paid for, when the bank changes its mind. The bank is faked at `requests.post`."""

from decimal import Decimal

import pytest

from models.database import Account, GoalSpend, Transaction
from routers.plaid_router import PlaidItem, _do_sync_and_notify
from tests.fake_plaid import FakePlaid, bank_account, bank_tx
from tests.goal_world import World

D = Decimal


@pytest.fixture
def bank(monkeypatch):
    return FakePlaid(monkeypatch)


@pytest.fixture
def world(client, auth_headers, db_session, user, bank):
    world = World(client, auth_headers, db_session, user)
    world.bank, world.connections = bank, 0

    def connect(prefix, flight, current=500):
        world.connections += 1
        bank.accounts = [bank_account(f"{prefix}-card", "Rewards Card", "9999", "credit card", current)]
        bank.pages = [{"added": [flight]}]
        bank.exchange = {"access_token": f"access-{world.connections}", "item_id": f"item-{world.connections}"}
        world.call("POST", "/plaid/exchange-token", {"public_token": "p", "institution_name": "First Bank"})
        return db_session.query(PlaidItem).filter_by(item_id=f"item-{world.connections}").one().id

    def sync(item_id, **page):
        bank.pages = [page]
        assert _do_sync_and_notify(item_id, user.id) == "ok"
        db_session.expire_all()

    world.connect, world.sync = connect, sync
    return world


def flight(tx_id="t-1", account="a-card", amount=500, **extra):
    return bank_tx(tx_id, account, amount, day="2026-12-05", name="UNITED 0162", **extra)


@pytest.fixture
def paid(world):
    item = world.connect("a", flight())
    row = world.db.query(Transaction).one()
    goal = world.goal(aside={world.savings: 2000})
    world.pay(goal, row.id)
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))
    return item, goal, row.id


def test_a_larger_or_smaller_final_amount(world, paid):
    item, goal, tx_id = paid
    world.sync(item, modified=[flight(amount=540)])
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))
    assert world.transaction(tx_id)["paid_from"][0]["needs_review"] is False

    world.bank.accounts[0]["balances"]["current"] = 450
    world.sync(item, modified=[flight(amount=450)])
    assert world.state(goal) == (D("450"), D("1550"), D("3000"))
    assert world.transaction(tx_id)["paid_from"][0]["needs_review"] is True
    assert world.held(world.savings) == D("450")


def test_a_purchase_the_bank_removes(world, paid):
    item, goal, _ = paid
    world.bank.accounts[0]["balances"]["current"] = 0
    world.sync(item, removed=[{"transaction_id": "t-1"}])
    assert world.state(goal) == (D("0"), D("2000"), D("3000"))
    assert world.db.query(Transaction).count() + world.db.query(GoalSpend).count() == 0


def test_a_pending_row_replaced_by_the_posted_one(world, paid):
    item, goal, tx_id = paid
    world.sync(item, added=[flight("t-2", pending_transaction_id="t-1")], removed=[{"transaction_id": "t-1"}])
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))
    assert world.db.query(GoalSpend).one().transaction_id == tx_id


def test_links_move_when_the_posted_row_is_already_there(world, paid):
    """The bank sent the posted row on its own first, then said which one it replaces."""
    item, goal, old = paid
    world.sync(item, added=[flight("t-2")])
    new = world.db.query(Transaction).filter_by(plaid_tx_id="t-2").one().id
    world.sync(item, modified=[flight("t-3", pending_transaction_id="t-1")])  # adopts the pending row in place
    world.sync(item, added=[flight("t-2", pending_transaction_id="t-3")])
    assert world.db.get(Transaction, old) is None
    assert [p["goal_name"] for p in world.transaction(new)["paid_from"]] == ["Trip"]
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))


def test_disconnect_and_reconnect_keep_what_was_paid(world, paid):
    item, goal, tx_id = paid
    world.call("DELETE", f"/plaid/items/{item}")
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))

    world.connect("b", flight("new-1", "b-card"))

    assert [(t.id, t.plaid_tx_id) for t in world.db.query(Transaction)] == [(tx_id, "new-1")]
    assert world.transaction(tx_id)["paid_from"][0]["goal_name"] == "Trip"
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))
    assert world.held(world.savings) == D("500")


def test_a_reconnect_that_brings_a_smaller_amount(world, paid):
    """The user edited the amount up; the bank's own row is claimed at its own figure."""
    item, goal, tx_id = paid
    world.call("PUT", f"/transactions/{tx_id}", {"amount": "-600"})
    world.call("DELETE", f"/plaid/items/{item}")
    again = world.connect("b", flight("new-1", "b-card"))
    assert world.db.query(Transaction).count() == 1
    world.sync(again, modified=[flight("new-1", "b-card", amount=300)])
    assert world.state(goal) == (D("300"), D("1700"), D("3000"))


def test_clearing_all_bank_data_gives_the_money_back(world, paid):
    _, goal, _ = paid
    world.call("POST", "/plaid/reset")
    assert world.db.query(GoalSpend).count() == 0
    assert world.state(goal) == (D("0"), D("2000"), D("3000"))


def test_a_card_payment_from_the_bank_ends_the_hold(world, paid):
    item, goal, _ = paid
    world.bank.accounts[0]["balances"]["current"] = 0
    world.sync(item, added=[bank_tx("t-9", "a-card", -500, day="2026-12-18", name="PAYMENT THANK YOU")])
    assert world.held(world.savings) == D("0")
    assert world.state(goal) == (D("500"), D("1500"), D("3000"))
    assert world.db.query(Account).filter_by(type="credit_card", plaid_mask="9999").one().balance == 0
