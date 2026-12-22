"""A bill keeps the day of the month it falls on.

Stepping from an already clamped date moved a bill on the 31st to the 28th
every February and left it there. The dates here are repeated in
`frontend/src/features/recurring/schedule.test.ts`, which steps the same way.
"""

from datetime import date
from decimal import Decimal

import pytest
from alembic import command
from sqlalchemy import create_engine, text

from models.database import RecurringTransaction, Transaction
from services import recurring_bills, recurring_detection
from services.recurring_schedule import advance, anchor_for, due_dates, infer_anchor, next_occurrence
from utils import migrations


def _walk(start, period, anchor, steps):
    out = [start]
    for _ in range(steps):
        out.append(next_occurrence(out[-1], period, anchor))
    return [d.isoformat() for d in out]


@pytest.mark.parametrize("start, period, anchor, expected", [
    (date(2026, 12, 31), "monthly", 31, ["2026-12-31", "2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"]),
    (date(2026, 12, 30), "monthly", 30, ["2026-12-30", "2027-01-30", "2027-02-28", "2027-03-30"]),
    (date(2026, 12, 29), "monthly", 29, ["2026-12-29", "2027-01-29", "2027-02-28", "2027-03-29"]),
    (date(2028, 1, 31), "monthly", 31, ["2028-01-31", "2028-02-29", "2028-03-31"]),
    (date(2027, 2, 28), "monthly", 31, ["2027-02-28", "2027-03-31"]),
    (date(2027, 2, 28), "monthly", 28, ["2027-02-28", "2027-03-28"]),
    (date(2026, 11, 30), "quarterly", 30, ["2026-11-30", "2027-02-28", "2027-05-30"]),
    (date(2028, 2, 29), "yearly", 29, ["2028-02-29", "2029-02-28", "2030-02-28", "2031-02-28", "2032-02-29"]),
    (date(2026, 12, 29), "weekly", 29, ["2026-12-29", "2027-01-05"]),
])
def test_stepping_keeps_the_day(start, period, anchor, expected):
    assert _walk(start, period, anchor, len(expected) - 1) == expected


def test_a_projection_without_a_stored_day_still_does_not_drift():
    dates = due_dates(date(2027, 1, 31), "monthly", None, date(2027, 4, 1))
    assert dates == [date(2027, 1, 31), date(2027, 2, 28), date(2027, 3, 31)]


def test_choosing_the_anchor():
    assert anchor_for(date(2027, 1, 31), "monthly") == 31
    assert anchor_for(date(2027, 2, 28), "monthly") == 28
    assert anchor_for(date(2027, 2, 28), "monthly", chosen=31) == 31
    assert anchor_for(date(2027, 2, 28), "monthly", previous=31) == 31
    assert anchor_for(date(2027, 2, 15), "monthly", chosen=31, previous=31) == 15
    assert anchor_for(date(2027, 2, 28), "weekly") is None
    assert infer_anchor([date(2026, 12, 31), date(2027, 1, 31), date(2027, 2, 28)]) == 31
    assert infer_anchor([date(2027, 1, 29), date(2027, 2, 28), date(2027, 3, 31)]) is None


def _bill(db, user, account, next_date, **extra):
    row = RecurringTransaction(user_id=user.id, account_id=account.id, amount=Decimal("-900"), description="Rent",
                               merchant_key="rent", period=extra.pop("period", "monthly"), next_date=next_date,
                               is_active=True, **extra)
    db.add(row)
    db.commit()
    return row


def test_an_older_row_learns_its_day_unless_it_may_be_clamped(db_session, user, account):
    known = _bill(db_session, user, account, date(2027, 1, 31))
    advance(known)
    assert (known.next_date, known.anchor_day) == (date(2027, 2, 28), 31)
    advance(known)
    assert known.next_date == date(2027, 3, 31)

    unknown = _bill(db_session, user, account, date(2027, 2, 28))
    advance(unknown)
    assert (unknown.next_date, unknown.anchor_day) == (date(2027, 3, 28), None)


def test_reconciling_a_february_charge_returns_to_the_31st(db_session, user, account):
    bill = _bill(db_session, user, account, date(2027, 2, 28), anchor_day=31)
    db_session.add(Transaction(user_id=user.id, account_id=account.id, amount=Decimal("-900"), description="Rent",
                               merchant_key="rent", transaction_date=date(2027, 3, 1)))
    db_session.commit()

    assert recurring_bills.reconcile_user(db_session, user, today=date(2027, 3, 2)) == 1
    assert bill.next_date == date(2027, 3, 31)


def test_the_api_stores_and_keeps_the_day(client, auth_headers, account):
    body = {"account_id": account.id, "amount": "-900", "description": "Rent", "period": "monthly"}
    made = client.post("/recurring/", headers=auth_headers, json={**body, "next_date": "2027-01-31"}).json()
    assert made["anchor_day"] == 31
    month_end = client.post("/recurring/", headers=auth_headers,
                            json={**body, "next_date": "2027-02-28", "anchor_day": 31}).json()
    assert month_end["anchor_day"] == 31

    url = f"/recurring/{month_end['id']}"
    edit = lambda **changes: client.patch(url, headers=auth_headers, json=changes).json()["anchor_day"]  # noqa: E731
    # The edit form sends the date and period even when only the amount changed.
    assert edit(amount="-950", next_date="2027-02-28", period="monthly") == 31
    assert edit(next_date="2027-03-15") == 15
    assert edit(period="weekly") is None
    assert edit(period="monthly", next_date="2027-04-30") == 30
    assert edit(anchor_day=31) == 31


def test_logging_a_bill_moves_it_by_its_own_day(client, db_session, user, auth_headers, account):
    bill = _bill(db_session, user, account, date(2027, 2, 28), anchor_day=31, is_variable=True)
    res = client.post(f"/recurring/{bill.id}/log", headers=auth_headers, json={"amount": "-900"})
    assert res.status_code == 200, res.text
    db_session.expire_all()
    assert db_session.get(RecurringTransaction, bill.id).next_date == date(2027, 3, 31)


def test_a_detected_month_end_bill_is_suggested_for_the_31st(db_session, user, account):
    for on in (date(2026, 11, 30), date(2026, 12, 31), date(2027, 1, 31), date(2027, 2, 28)):
        db_session.add(Transaction(user_id=user.id, account_id=account.id, amount=Decimal("-15.49"),
                                   description="Netflix", merchant_key="netflix", transaction_date=on))
    db_session.commit()

    [found] = recurring_detection.detect(db_session, user.id, date(2027, 3, 3))
    assert (found.next_date, found.anchor_day) == (date(2027, 3, 31), 31)


def test_the_migration_fills_in_only_the_days_it_can_know(tmp_path, monkeypatch):
    url = f"sqlite:///{(tmp_path / 'anchor.db').as_posix()}"
    monkeypatch.setenv("DATABASE_URL", url)
    config = migrations.alembic_config()
    command.upgrade(config, "20261130_000036")
    engine = create_engine(url)
    rows = {1: ("monthly", "2027-01-31"), 2: ("monthly", "2027-01-05"), 3: ("monthly", "2027-02-28"),
            4: ("yearly", "2027-04-30"), 5: ("weekly", "2027-01-05"), 6: ("quarterly", "2028-02-29"),
            7: ("monthly", "2028-02-28")}
    with engine.begin() as conn:
        for bill_id, (period, on) in rows.items():
            conn.execute(text(
                "INSERT INTO recurring_transactions (id, user_id, amount, period, next_date) VALUES (:i, 1, -5, :p, :d)"
            ), {"i": bill_id, "p": period, "d": on})

    command.upgrade(config, "20261222_000038")
    with engine.connect() as conn:
        found = dict(conn.execute(text("SELECT id, anchor_day FROM recurring_transactions")).all())
    assert found == {1: 31, 2: 5, 3: None, 4: None, 5: None, 6: None, 7: 28}

    command.downgrade(config, "20261130_000036")
    with engine.connect() as conn:
        assert "anchor_day" not in conn.execute(text("SELECT * FROM recurring_transactions")).keys()
    engine.dispose()
