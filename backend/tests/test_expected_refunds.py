"""Waiting for a refund: what may be expected, and which row looks like it."""

from datetime import date, timedelta

import pytest

from models.database import Category, ExpectedRefund, Transaction
from utils.dates import user_today


@pytest.fixture
def tx(db_session, user, account):
    def make(amount, day=1, key="shop", **values):
        row = Transaction(**{
            "user_id": user.id, "account_id": account.id, "amount": amount, "description": key.title(),
            "transaction_date": date(2026, 12, day), "merchant_key": key, **values,
        })
        db_session.add(row)
        db_session.commit()
        return row
    return make


@pytest.fixture
def api(client, auth_headers):
    class Api:
        def expect(self, row, amount="40", **body):
            return client.put(f"/refunds/for/{row.id}", json={"amount": amount, **body}, headers=auth_headers)

        def waiting(self):
            return client.get("/refunds", headers=auth_headers).json()

        def received(self, refund_id, row=None):
            return client.post(f"/refunds/{refund_id}/received", json={"transaction_id": row.id if row else None}, headers=auth_headers)

        def stop(self, refund_id):
            return client.delete(f"/refunds/{refund_id}", headers=auth_headers)
    return Api()


def arrived(api):
    return [(r["arrived"] or {}).get("id") for r in api.waiting()]


def test_only_a_purchase_up_to_what_was_paid(api, tx):
    buy = tx(-40)
    assert api.expect(buy, "40.01").status_code == 422
    assert api.expect(buy, "0").status_code == 422
    assert api.expect(tx(40), "5").status_code == 422
    assert api.expect(buy, expected_by="2026-11-30").status_code == 422
    assert api.expect(buy, "25").status_code == 200
    assert api.expect(buy, "30").status_code == 200, "asking again changes it"
    assert [r["amount"] for r in api.waiting()] == ["30.00"]


@pytest.mark.parametrize("amount, key, day, match", [
    (40, "shop", 5, True), (25, "shop", 5, True),
    (40, "other", 5, True),    # exactly the amount, same account
    (25, "other", 5, False), (41, "shop", 5, False),
    (40, "shop", 1, True),
])
def test_what_looks_like_the_refund(api, tx, amount, key, day, match):
    api.expect(tx(-40))
    row = tx(amount, day, key)
    assert arrived(api) == [row.id if match else None]


def test_money_before_the_purchase_or_filed_as_pay_is_not_it(api, tx, db_session, user):
    pay = Category(user_id=user.id, name="Pay", type="income", color="#112233")
    db_session.add(pay)
    db_session.commit()
    tx(40, 1)
    tx(40, 9, category_id=pay.id)
    api.expect(tx(-40, 3))
    assert arrived(api) == [None]


def test_one_row_answers_one_refund_and_the_surest_wins(api, tx):
    api.expect(tx(-40, 1, "other"))
    api.expect(tx(-40, 2, "shop"))
    row = tx(40, 6, "shop")
    assert arrived(api) == [None, row.id]


def test_confirming_uses_the_row_up_and_ends_the_wait(api, tx, db_session):
    first = api.expect(tx(-40)).json()
    row = tx(40, 5)
    assert api.received(first["id"], row).status_code == 204
    assert api.waiting() == []
    second = api.expect(tx(-40)).json()
    assert arrived(api) == [None]
    assert api.received(second["id"], row).status_code == 422
    assert api.received(second["id"], tx(-3)).status_code == 422
    assert api.received(second["id"]).status_code == 204
    db_session.expire_all()
    assert db_session.query(ExpectedRefund).filter_by(id=first["id"]).one().received_on == date(2026, 12, 5)


def test_late_means_past_the_day_with_nothing_in(api, tx, user):
    today = user_today(user)
    buy = tx(-40, transaction_date=today - timedelta(days=20))
    assert api.expect(buy, expected_by=(today - timedelta(days=1)).isoformat()).json()["late"] is True
    assert api.expect(buy, expected_by=today.isoformat()).json()["late"] is False
    refund = api.waiting()[0]
    assert api.stop(refund["id"]).status_code == 204 and api.waiting() == []


def test_deleting_the_purchase_or_the_refund_row_leaves_nothing_broken(api, tx, client, auth_headers, db_session):
    buy, row = tx(-40), tx(40, 5)
    refund = api.expect(buy).json()
    api.received(refund["id"], row)
    assert client.delete(f"/transactions/{row.id}", headers=auth_headers).status_code == 204
    db_session.expire_all()
    assert db_session.query(ExpectedRefund).one().refund_transaction_id is None
    assert client.delete(f"/transactions/{buy.id}", headers=auth_headers).status_code == 204
    db_session.expire_all()
    assert db_session.query(ExpectedRefund).count() == 0
