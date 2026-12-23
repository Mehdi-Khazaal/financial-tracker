"""401(k) money that comes out of pay before it lands, and the employer's match."""

from datetime import date, timedelta
from decimal import Decimal

import pytest

from models.auth import User
from models.database import Account, AccountBalanceSnapshot, PayrollContribution, Transaction, Transfer
from services.balance_snapshots import balance_movements
from services.cash_position import cash_position
from services.net_worth import current_net_worth
from utils import auth as auth_utils
from utils.dates import user_today


@pytest.fixture
def today(user):
    return user_today(user)


def _capital(db, user, kind, balance="0"):
    row = Account(user_id=user.id, name=kind, type="capital", investment_kind=kind, balance=Decimal(balance), currency="USD")
    db.add(row)
    db.commit()
    return row


@pytest.fixture
def work(db_session, user):
    return _capital(db_session, user, "401k", "2000")


def _add(client, headers, account, amount, on, kind="own"):
    return client.post(f"/investments/accounts/{account.id}/payroll", headers=headers,
                       json={"amount": amount, "date": on.isoformat(), "kind": kind})


def test_it_counts_as_put_in_and_net_worth_and_nothing_else(client, db_session, user, auth_headers, account, work, today):
    roth = _capital(db_session, user, "roth_ira")
    worth = current_net_worth(db_session, user.id).total
    cash = cash_position(db_session, user.id)
    limits = client.get(f"/investments/accounts/{roth.id}", headers=auth_headers).json()["limit_years"]

    assert _add(client, auth_headers, work, "150.00", today).status_code == 201
    body = _add(client, auth_headers, work, "75.00", today, "employer").json()

    assert Decimal(body["put_in"]) == Decimal("2225")
    assert Decimal(body["before_tracking"]) == Decimal("2000")
    assert [(c["kind"], Decimal(c["amount"])) for c in body["payroll"]] == [("employer", Decimal("75")), ("own", Decimal("150"))]
    assert body["movements"] == []
    db_session.expire_all()
    assert current_net_worth(db_session, user.id).total - worth == Decimal("225")
    assert cash_position(db_session, user.id) == cash
    assert db_session.query(Transaction).count() == db_session.query(Transfer).count() == 0
    assert client.get(f"/investments/accounts/{roth.id}", headers=auth_headers).json()["limit_years"] == limits


def test_history_places_it_on_its_date(client, db_session, user, auth_headers, work, today):
    on = today - timedelta(days=40)
    _add(client, auth_headers, work, "150", on)
    db_session.expire_all()
    assert balance_movements(db_session, user.id, [work])[work.id] == [(on, Decimal("150.00"))]
    points = client.get("/history/net-worth?months=6", headers=auth_headers).json()
    assert points[0]["month"] == on.strftime("%Y-%m")
    assert Decimal(points[0]["net_worth"]) == Decimal("2150")
    earlier = client.get("/history/accounts?months=3", headers=auth_headers).json()[str(work.id)]
    assert Decimal(earlier[0]["balance"]) == (Decimal("2150") if on.strftime("%Y-%m") <= earlier[0]["month"] else Decimal("2000"))


def test_backdated_add_and_remove_invalidate_only_later_snapshots_for_that_account(
    client, db_session, user, auth_headers, work,
):
    other = _capital(db_session, user, "401k")
    contributed_on = date(2026, 11, 15)

    def snapshot(account, on):
        return AccountBalanceSnapshot(
            user_id=user.id, account_id=account.id, snapshot_date=on, closing_balance=Decimal("2000"),
        )

    before = snapshot(work, date(2026, 10, 31))
    on_date = snapshot(work, contributed_on)
    after = snapshot(work, date(2026, 11, 30))
    other_account = snapshot(other, date(2026, 11, 30))
    db_session.add_all([before, on_date, after, other_account])
    db_session.commit()

    body = _add(client, auth_headers, work, "150", contributed_on).json()
    db_session.expire_all()
    remaining = db_session.query(AccountBalanceSnapshot).order_by(AccountBalanceSnapshot.id).all()
    assert {(row.account_id, row.snapshot_date) for row in remaining} == {
        (work.id, date(2026, 10, 31)),
        (other.id, date(2026, 11, 30)),
    }

    later = snapshot(work, date(2026, 12, 31))
    db_session.add(later)
    db_session.commit()
    later_id, before_id, other_account_id = later.id, before.id, other_account.id
    contribution_id = body["payroll"][0]["id"]
    assert client.delete(
        f"/investments/accounts/{work.id}/payroll/{contribution_id}", headers=auth_headers,
    ).status_code == 200
    db_session.expire_all()
    assert db_session.query(AccountBalanceSnapshot).filter_by(id=later_id).first() is None
    assert db_session.query(AccountBalanceSnapshot).filter_by(id=before_id).first() is not None
    assert db_session.query(AccountBalanceSnapshot).filter_by(id=other_account_id).first() is not None


def test_undo_takes_it_back_once(client, db_session, auth_headers, work, today):
    contribution = _add(client, auth_headers, work, "150", today).json()["payroll"][0]["id"]
    # An account with contributions has history.
    assert client.delete(f"/accounts/{work.id}", headers=auth_headers).status_code == 409
    path = f"/investments/accounts/{work.id}/payroll/{contribution}"
    body = client.delete(path, headers=auth_headers).json()
    assert (Decimal(body["put_in"]), body["payroll"]) == (Decimal("2000"), [])
    assert client.delete(path, headers=auth_headers).status_code == 404
    assert db_session.query(PayrollContribution).count() == 0


def test_only_a_401k_and_only_what_has_happened(client, db_session, user, auth_headers, work, today):
    for kind in ("roth_ira", "traditional_ira", "brokerage"):
        assert _add(client, auth_headers, _capital(db_session, user, kind), "10", today).status_code == 400
    assert _add(client, auth_headers, work, "10", today + timedelta(days=1)).status_code == 400
    assert _add(client, auth_headers, work, "0", today).status_code == 422
    assert _add(client, auth_headers, work, "10", today, "bonus").status_code == 422


def test_it_never_completes_a_paycheck_line_or_touches_another_user(client, db_session, user, auth_headers, today):
    stranger = User(email="s@example.com", username="stranger", is_verified=True,
                    hashed_password=auth_utils.get_password_hash("Password123"))
    db_session.add(stranger)
    db_session.commit()
    theirs = _capital(db_session, stranger, "401k", "50")
    row = PayrollContribution(user_id=stranger.id, account_id=theirs.id, amount=Decimal("50"), contributed_on=today, kind="own")
    db_session.add(row)
    db_session.commit()
    mine = _capital(db_session, user, "401k")

    assert _add(client, auth_headers, theirs, "10", today).status_code == 404
    assert client.delete(f"/investments/accounts/{theirs.id}/payroll/{row.id}", headers=auth_headers).status_code == 404
    assert client.delete(f"/investments/accounts/{mine.id}/payroll/{row.id}", headers=auth_headers).status_code == 404
    db_session.expire_all()
    assert theirs.balance == Decimal("50")


def test_history_keeps_it_when_the_account_is_relabelled(client, db_session, user, auth_headers, work, today):
    on = today - timedelta(days=40)
    _add(client, auth_headers, work, "150.00", on)
    assert client.put(f"/accounts/{work.id}", headers=auth_headers, json={"investment_kind": "brokerage"}).status_code == 200
    db_session.expire_all()
    assert balance_movements(db_session, user.id, [work])[work.id] == [(on, Decimal("150.00"))]
