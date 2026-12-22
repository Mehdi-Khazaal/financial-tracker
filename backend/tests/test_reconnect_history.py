"""Disconnect a bank, connect it again: the same accounts and rows come back.

A new connection gives everything new ids. These tests go through the real
routes and the real HTTP client, with the bank faked at `requests.post`.
"""

from datetime import date
from decimal import Decimal

import pytest

from models.database import Account, Category, Collection, CollectionTransaction, Transaction, TransactionSplit
from routers.plaid_router import PlaidItem, _do_sync_and_notify
from tests.fake_plaid import FakePlaid, bank_account, bank_tx, error


@pytest.fixture
def bank(monkeypatch):
    return FakePlaid(monkeypatch)


@pytest.fixture
def connect(client, auth_headers, bank, db_session):
    """Connect the bank; the first sync runs as the request's background task."""
    count = 0

    def run(accounts, pages=(), name="First Bank", expect=200):
        nonlocal count
        count += 1
        bank.accounts, bank.pages = list(accounts), list(pages)
        bank.exchange = {"access_token": f"access-sandbox-{count}", "item_id": f"item-{count}"}
        result = client.post(
            "/plaid/exchange-token", headers=auth_headers,
            json={"public_token": "public-x", "institution_name": name},
        )
        assert result.status_code == expect, result.text
        db_session.expire_all()
        return db_session.query(PlaidItem).filter_by(item_id=f"item-{count}").one_or_none()

    return run


@pytest.fixture
def disconnect(client, auth_headers, db_session):
    def run(item):
        assert client.delete(f"/plaid/items/{item.id}", headers=auth_headers).status_code == 200
        db_session.expire_all()
    return run


def rows(db, **by):
    return db.query(Transaction).filter_by(**by).order_by(Transaction.id).all()


def accounts(db, user):
    return db.query(Account).filter_by(user_id=user.id).order_by(Account.id).all()


# ─── The whole trip ──────────────────────────────────────────────────────────
def test_accounts_rows_and_everything_filed_on_them_survive(
    client, auth_headers, db_session, user, category, connect, disconnect
):
    item = connect(
        [bank_account("old-chk"), bank_account("old-sav", "Savings", "2222", "savings", 500)],
        [{"added": [bank_tx("old-1", "old-chk", 40), bank_tx("old-2", "old-sav", 5, name="FEE")]}],
    )
    before = {row.plaid_tx_id: row.id for row in rows(db_session)}
    first = db_session.get(Transaction, before["old-1"])
    second = Category(user_id=user.id, name="Other", type="expense")
    trip = Collection(user_id=user.id, name="Trip")
    db_session.add_all([second, trip])
    first.category_id, first.category_source = category.id, "user"
    db_session.flush()
    db_session.add_all([
        TransactionSplit(transaction_id=first.id, user_id=user.id, category_id=category.id, amount=Decimal("-30"), note="mine"),
        TransactionSplit(transaction_id=first.id, user_id=user.id, category_id=second.id, amount=Decimal("-10")),
        CollectionTransaction(collection_id=trip.id, transaction_id=first.id, user_id=user.id),
    ])
    db_session.commit()
    account_ids = [a.id for a in accounts(db_session, user)]

    disconnect(item)
    again = connect(
        [bank_account("new-chk", current=900), bank_account("new-sav", "Savings", "2222", "savings", 450)],
        [{"added": [
            bank_tx("new-1", "new-chk", 40), bank_tx("new-2", "new-sav", 5, name="FEE"),
            bank_tx("new-3", "new-chk", 7, day="2026-11-09", name="BAKERY"),
        ]}],
    )

    now = accounts(db_session, user)
    assert [a.id for a in now] == account_ids, "no second copy of either account"
    assert [(a.plaid_account_id, a.balance, a.plaid_item_id) for a in now] == [
        ("new-chk", 900, again.id), ("new-sav", 450, again.id),
    ]
    assert {row.plaid_tx_id: row.id for row in rows(db_session)} == {
        "new-1": before["old-1"], "new-2": before["old-2"], "new-3": rows(db_session, plaid_tx_id="new-3")[0].id,
    }
    kept = db_session.get(Transaction, before["old-1"])
    assert (kept.category_id, kept.category_source, kept.relink_pending) == (category.id, "user", None)
    assert [(s.amount, s.note) for s in kept.splits] == [(Decimal("-30"), "mine"), (Decimal("-10"), None)]
    assert kept.collection_ids == [trip.id]


def test_two_identical_purchases_both_survive_every_way(db_session, user, connect, disconnect):
    """Same shop, same price, same day, twice. Never one, never three."""
    twins = [bank_tx("old-a", "old-chk", 4), bank_tx("old-b", "old-chk", 4)]
    item = connect([bank_account("old-chk")], [{"added": twins}])
    ids = {row.id for row in rows(db_session)}
    disconnect(item)
    # The bank splits them across two pages this time.
    connect([bank_account("new-chk")], [
        {"added": [bank_tx("new-a", "new-chk", 4)]}, {"added": [bank_tx("new-b", "new-chk", 4)]},
    ])
    assert {row.id for row in rows(db_session)} == ids
    assert {row.plaid_tx_id for row in rows(db_session)} == {"new-a", "new-b"}


def test_a_twin_that_posted_while_disconnected_is_added(db_session, user, connect, disconnect):
    item = connect([bank_account("old-chk")], [{"added": [bank_tx("old-a", "old-chk", 4)]}])
    disconnect(item)
    connect([bank_account("new-chk")], [{"added": [bank_tx("new-a", "new-chk", 4), bank_tx("new-b", "new-chk", 4)]}])
    assert sorted(row.plaid_tx_id for row in rows(db_session)) == ["new-a", "new-b"]


def test_a_new_twin_after_the_reconnect_does_not_take_a_matched_row(
    db_session, user, bank, connect, disconnect
):
    item = connect([bank_account("old-chk")], [{"added": [bank_tx("old-a", "old-chk", 4)]}])
    disconnect(item)
    again = connect([bank_account("new-chk")], [{"added": [bank_tx("new-a", "new-chk", 4)]}])
    bank.pages = [{"added": [bank_tx("new-b", "new-chk", 4)]}]
    _do_sync_and_notify(again.id, user.id)
    db_session.expire_all()
    assert sorted(row.plaid_tx_id for row in rows(db_session)) == ["new-a", "new-b"]


def test_history_that_arrives_in_a_later_sync_still_matches(db_session, user, bank, connect, disconnect):
    """Plaid sends the last month first and the rest hours later."""
    item = connect([bank_account("old-chk")], [{"added": [
        bank_tx("old-new", "old-chk", 4), bank_tx("old-old", "old-chk", 9, day="2025-06-01"),
    ]}])
    ids = {row.id for row in rows(db_session)}
    disconnect(item)
    again = connect([bank_account("new-chk")], [{"added": [bank_tx("new-new", "new-chk", 4)]}])
    assert len(rows(db_session)) == 2
    bank.pages = [{"added": [bank_tx("new-old", "new-chk", 9, day="2025-06-01")]}]
    _do_sync_and_notify(again.id, user.id)
    db_session.expire_all()
    assert {row.id for row in rows(db_session)} == ids


def test_rows_with_the_same_amount_and_day_keep_their_own_identity(
    db_session, user, category, connect, disconnect
):
    item = connect([bank_account("old-chk")], [{"added": [
        bank_tx("old-coffee", "old-chk", 10, name="COFFEE"), bank_tx("old-park", "old-chk", 10, name="PARKING"),
    ]}])
    parking = rows(db_session, plaid_tx_id="old-park")[0]
    parking.category_id = category.id
    db_session.commit()
    disconnect(item)
    connect([bank_account("new-chk")], [{"added": [
        bank_tx("new-park", "new-chk", 10, name="PARKING"), bank_tx("new-coffee", "new-chk", 10, name="COFFEE"),
    ]}])
    assert len(rows(db_session)) == 2
    assert rows(db_session, plaid_tx_id="new-park")[0].id == parking.id
    assert rows(db_session, plaid_tx_id="new-coffee")[0].description == "COFFEE"


def test_an_unclear_match_adds_a_visible_duplicate(db_session, user, connect, disconnect):
    """Two old rows, two new ones, no name in common: nothing is guessed."""
    item = connect([bank_account("old-chk")], [{"added": [
        bank_tx("o1", "old-chk", 10, name="AAA"), bank_tx("o2", "old-chk", 10, name="BBB"),
    ]}])
    disconnect(item)
    connect([bank_account("new-chk")], [{"added": [
        bank_tx("n1", "new-chk", 10, name="CCC"), bank_tx("n2", "new-chk", 10, name="DDD"),
    ]}])
    assert sorted(r.plaid_tx_id for r in rows(db_session)) == ["n1", "n2", "o1", "o2"]


def test_a_different_merchant_never_takes_a_row(db_session, user, connect, disconnect):
    item = connect([bank_account("old-chk")], [{"added": [
        bank_tx("o1", "old-chk", 10, name="AAA", merchant_entity_id="ent-a"),
    ]}])
    disconnect(item)
    connect([bank_account("new-chk")], [{"added": [
        bank_tx("n1", "new-chk", 10, name="ZZZ", merchant_entity_id="ent-z"),
    ]}])
    assert sorted(r.plaid_tx_id for r in rows(db_session)) == ["n1", "o1"]


def test_edited_rows_are_still_recognised_and_keep_the_edits(
    client, auth_headers, db_session, user, connect, disconnect
):
    item = connect([bank_account("old-chk")], [{"added": [bank_tx("old-1", "old-chk", 40)]}])
    row = rows(db_session)[0]
    assert client.put(f"/transactions/{row.id}", headers=auth_headers, json={
        "description": "Lunch with Sam", "transaction_date": "2026-11-05", "amount": -25,
    }).status_code == 200
    disconnect(item)
    connect([bank_account("new-chk")], [{"added": [bank_tx("new-1", "new-chk", 40)]}])
    after = rows(db_session)
    assert [r.id for r in after] == [row.id]
    assert (after[0].plaid_tx_id, after[0].description, after[0].transaction_date, after[0].amount) == (
        "new-1", "Lunch with Sam", date(2026, 11, 5), Decimal("-25"),
    )


def test_a_hand_typed_row_is_never_claimed(client, auth_headers, db_session, user, connect, disconnect):
    item = connect([bank_account("old-chk")])
    account = accounts(db_session, user)[0]
    client.post("/transactions/", headers=auth_headers, json={
        "account_id": account.id, "amount": -4, "description": "COFFEE SHOP 12", "transaction_date": "2026-11-02",
    })
    disconnect(item)
    connect([bank_account("new-chk")], [{"added": [bank_tx("new-1", "new-chk", 4)]}])
    assert sorted(r.plaid_tx_id or "typed" for r in rows(db_session)) == ["new-1", "typed"]


def test_going_round_twice_changes_nothing(db_session, user, connect, disconnect):
    ids = None
    for n in range(3):
        item = connect([bank_account(f"chk-{n}")], [{"added": [
            bank_tx(f"a-{n}", f"chk-{n}", 4), bank_tx(f"b-{n}", f"chk-{n}", 4), bank_tx(f"c-{n}", f"chk-{n}", 9),
        ]}])
        now = {r.id for r in rows(db_session)}
        assert ids in (None, now) and len(now) == 3 and len(accounts(db_session, user)) == 1
        ids = now
        disconnect(item)


def test_a_page_restart_does_not_double_or_lose(db_session, user, connect, disconnect):
    item = connect([bank_account("old-chk")], [{"added": [
        bank_tx("o1", "old-chk", 4), bank_tx("o2", "old-chk", 6),
    ]}])
    ids = {r.id for r in rows(db_session)}
    disconnect(item)
    page = {"added": [bank_tx("n1", "new-chk", 4)]}
    connect([bank_account("new-chk")], [
        page, error("TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION"), page, {"added": [bank_tx("n2", "new-chk", 6)]},
    ])
    assert {r.id for r in rows(db_session)} == ids
    assert {r.plaid_tx_id for r in rows(db_session)} == {"n1", "n2"}


# ─── Which account ───────────────────────────────────────────────────────────
def test_a_renamed_account_is_found_by_its_last_digits(client, auth_headers, db_session, user, connect, disconnect):
    item = connect([bank_account("old-chk")])
    account = accounts(db_session, user)[0]
    client.put(f"/accounts/{account.id}", headers=auth_headers, json={"name": "My money"})
    disconnect(item)
    connect([bank_account("new-chk")])
    assert [(a.id, a.name) for a in accounts(db_session, user)] == [(account.id, "My money")]


@pytest.mark.parametrize("incoming, bank_name", [
    (bank_account("new", mask="9999"), "First Bank"),           # other digits
    (bank_account("new"), "Second Bank"),                        # other bank
    (bank_account("new", "Holiday fund", "1111", "savings"), "First Bank"),  # same digits, nothing else
])
def test_another_account_is_not_adopted(db_session, user, connect, disconnect, incoming, bank_name):
    item = connect([bank_account("old-chk")])
    disconnect(item)
    connect([incoming], name=bank_name)
    assert [a.plaid_account_id for a in accounts(db_session, user)] == ["old-chk", "new"]


def test_two_cards_that_look_alike_are_not_guessed(client, auth_headers, db_session, user, connect, disconnect):
    old = [bank_account(f"old-{n}", "Card", "7777", "credit card") for n in (1, 2)]
    item = connect(old)
    disconnect(item)
    connect([bank_account(f"new-{n}", "Card", "7777", "credit card") for n in (1, 2)])
    assert [a.plaid_account_id for a in accounts(db_session, user)] == ["old-1", "old-2", "new-1", "new-2"]


def test_an_unnamed_bank_never_adopts(db_session, user, bank, connect, disconnect):
    item = connect([bank_account("old-chk")], name="Bank")
    disconnect(item)
    connect([bank_account("new-chk")], name="Bank")
    assert len(accounts(db_session, user)) == 2


def test_another_live_bank_keeps_its_account(db_session, user, connect):
    connect([bank_account("one")], name="First Bank")
    connect([bank_account("two")], name="Second Bank")
    assert [a.plaid_account_id for a in accounts(db_session, user)] == ["one", "two"]


def test_an_account_linked_before_this_release_is_adopted_after_a_disconnect(
    db_session, user, account, connect, disconnect
):
    """No bank, digits or connection stored on it: with one bank connected it
    can only be that bank's."""
    item = connect([])
    account.plaid_account_id = "legacy"
    db_session.add(Transaction(
        user_id=user.id, account_id=account.id, amount=Decimal("-4"), description="COFFEE SHOP 12",
        transaction_date=date(2026, 11, 2), plaid_tx_id="legacy-tx",
    ))
    db_session.commit()
    disconnect(item)
    connect([bank_account("new-chk", "Primary Checking")], [{"added": [bank_tx("new-1", "new-chk", 4)]}])
    assert [a.id for a in accounts(db_session, user)] == [account.id]
    assert [r.plaid_tx_id for r in rows(db_session)] == ["new-1"]


def test_remove_from_fintrack_anyway_keeps_the_same_promise(
    client, auth_headers, db_session, user, connect
):
    item = connect([bank_account("old-chk")], [{"added": [bank_tx("old-1", "old-chk")]}])
    assert client.post(f"/plaid/items/{item.id}/remove-local", headers=auth_headers).status_code == 200
    connect([bank_account("new-chk")], [{"added": [bank_tx("new-1", "new-chk")]}])
    assert len(accounts(db_session, user)) == len(rows(db_session)) == 1


def test_a_revoked_connection_is_replaced_without_disconnecting_first(db_session, user, connect):
    item = connect([bank_account("old-chk")], [{"added": [bank_tx("old-1", "old-chk")]}])
    connect([bank_account("x")], expect=400)  # a working connection is not replaced
    item.attention_reason = "USER_PERMISSION_REVOKED"
    db_session.commit()
    connect([bank_account("new-chk")], [{"added": [bank_tx("new-1", "new-chk")]}])
    assert db_session.query(PlaidItem).count() == 1
    assert [a.plaid_account_id for a in accounts(db_session, user)] == ["new-chk"]
    assert [r.plaid_tx_id for r in rows(db_session)] == ["new-1"]


# ─── Nothing dropped on the way in ───────────────────────────────────────────
def test_an_account_opened_later_is_added_by_a_sync(db_session, user, bank, connect):
    item = connect([bank_account("chk")])
    bank.accounts.append(bank_account("card", "Rewards Card", "3333", "credit card", 120))
    bank.pages = [{"added": [bank_tx("t1", "card", 20)]}]
    _do_sync_and_notify(item.id, user.id)
    db_session.expire_all()
    card = db_session.query(Account).filter_by(plaid_account_id="card").one()
    assert (card.type, card.balance, card.name) == ("credit_card", Decimal("-120"), "Rewards Card")
    assert rows(db_session, plaid_tx_id="t1")[0].account_id == card.id


def test_a_failed_first_account_list_still_connects_and_loses_nothing(db_session, user, bank, connect):
    bank.overrides["/accounts/get"] = error("INTERNAL_SERVER_ERROR", 500)
    item = connect([])
    assert item is not None and item.last_sync_ok is False
    del bank.overrides["/accounts/get"]
    bank.accounts = [bank_account("chk")]
    bank.pages = [{"added": [bank_tx("t1", "chk")]}]
    _do_sync_and_notify(item.id, user.id)
    db_session.expire_all()
    assert [a.plaid_account_id for a in accounts(db_session, user)] == ["chk"]
    assert [r.plaid_tx_id for r in rows(db_session)] == ["t1"]


def test_an_empty_account_the_user_deleted_stays_deleted_until_it_is_used(
    client, auth_headers, db_session, user, bank, connect
):
    item = connect([bank_account("chk"), bank_account("spare", "Spare", "4444", "savings")])
    spare = db_session.query(Account).filter_by(plaid_account_id="spare").one()
    assert client.delete(f"/accounts/{spare.id}", headers=auth_headers).status_code == 204
    _do_sync_and_notify(item.id, user.id)
    db_session.expire_all()
    assert [a.plaid_account_id for a in accounts(db_session, user)] == ["chk"]

    bank.pages = [{"added": [bank_tx("t1", "spare")]}]
    _do_sync_and_notify(item.id, user.id)
    _do_sync_and_notify(item.id, user.id)
    db_session.expire_all()
    assert [a.plaid_account_id for a in accounts(db_session, user)] == ["chk", "spare"]
    assert len(rows(db_session, plaid_tx_id="t1")) == 1


def test_a_null_balance_keeps_the_last_one(db_session, user, bank, connect):
    item = connect([bank_account("chk", current=812)])
    bank.accounts = [bank_account("chk", current=None)]
    _do_sync_and_notify(item.id, user.id)
    db_session.expire_all()
    assert accounts(db_session, user)[0].balance == Decimal("812")


# ─── A bank revision and the user's own words ────────────────────────────────
def test_a_revision_leaves_the_users_description_and_date(
    client, auth_headers, db_session, user, bank, connect
):
    item = connect([bank_account("chk")], [{"added": [bank_tx("t1", "chk", 40), bank_tx("t2", "chk", 8)]}])
    mine = rows(db_session, plaid_tx_id="t1")[0]
    client.put(f"/transactions/{mine.id}", headers=auth_headers, json={
        "description": "Lunch", "transaction_date": "2026-11-01",
    })
    changed = {"merchant_name": "Coffee Shop", "day": "2026-11-03"}
    bank.pages = [{"modified": [bank_tx("t1", "chk", 44, **changed), bank_tx("t2", "chk", 9, **changed)]}]
    _do_sync_and_notify(item.id, user.id)
    db_session.expire_all()
    mine, theirs = rows(db_session)
    assert (mine.description, mine.transaction_date, mine.amount) == ("Lunch", date(2026, 11, 1), Decimal("-44"))
    assert (mine.plaid_merchant_name, mine.bank_date) == ("Coffee Shop", date(2026, 11, 3))
    assert (theirs.description, theirs.transaction_date, theirs.amount) == (
        "Coffee Shop", date(2026, 11, 3), Decimal("-9"),
    )


def test_a_description_edited_before_the_flag_existed_is_kept(db_session, user, bank, connect):
    item = connect([bank_account("chk")], [{"added": [bank_tx("t1", "chk")]}])
    row = rows(db_session)[0]
    row.description = "Typed long ago"
    db_session.commit()
    bank.pages = [{"modified": [bank_tx("t1", "chk", name="COFFEE SHOP 13")]}]
    _do_sync_and_notify(item.id, user.id)
    db_session.expire_all()
    assert rows(db_session)[0].description == "Typed long ago"


def test_another_users_rows_are_never_claimed(db_session, user, connect, disconnect):
    from models.auth import User

    item = connect([bank_account("old-chk")], [{"added": [bank_tx("o1", "old-chk")]}])
    disconnect(item)
    other = User(email="o@example.com", username="other", hashed_password="x", is_verified=True)
    db_session.add(other)
    db_session.flush()
    theirs = accounts(db_session, user)[0]
    theirs.user_id = other.id
    rows(db_session)[0].user_id = other.id
    db_session.commit()
    connect([bank_account("new-chk")], [{"added": [bank_tx("n1", "new-chk")]}])
    assert sorted((r.user_id, r.plaid_tx_id) for r in rows(db_session)) == [(user.id, "n1"), (other.id, "o1")]


def test_a_reset_then_a_reconnect_reuses_the_accounts(client, auth_headers, db_session, user, connect):
    connect([bank_account("old-chk")], [{"added": [bank_tx("o1", "old-chk")]}])
    assert client.post("/plaid/reset", headers=auth_headers).status_code == 200
    connect([bank_account("new-chk")], [{"added": [bank_tx("n1", "new-chk")]}])
    assert [a.plaid_account_id for a in accounts(db_session, user)] == ["new-chk"]
    assert [r.plaid_tx_id for r in rows(db_session)] == ["n1"]
