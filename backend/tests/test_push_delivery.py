"""What the push sender reports, and that nothing counts as sent when it was not."""

from decimal import Decimal

import pytest
import requests
from pywebpush import WebPushException

from models.push import PushSubscription
from tests.fake_plaid import response
from utils import push_sender


@pytest.fixture
def devices(db_session, user, monkeypatch):
    """Three devices. `outcome[endpoint]` is a status code or an exception."""
    outcome, seen = {}, []
    for name in "abc":
        db_session.add(PushSubscription(
            user_id=user.id, endpoint=f"https://push.example.com/{name}", p256dh="k", auth="a",
        ))
    db_session.commit()

    def webpush(subscription_info, **kwargs):
        name = subscription_info["endpoint"][-1]
        seen.append((name, kwargs))
        result = outcome.get(name, 201)
        if isinstance(result, Exception):
            raise result
        if result >= 400:
            raise WebPushException("failed", response=response(result, {}))

    monkeypatch.setattr(push_sender, "VAPID_PRIVATE_KEY", "key")
    monkeypatch.setattr("pywebpush.webpush", webpush)
    outcome["seen"] = seen
    return outcome


def endpoints(db):
    return sorted(row.endpoint[-1] for row in db.query(PushSubscription).all())


def test_gone_devices_are_removed_and_the_rest_are_counted(db_session, user, devices):
    devices.update(a=410, b=404)
    assert push_sender.send_push_to_user(db_session, user.id, "t", "b") == 1
    assert endpoints(db_session) == ["c"]


def test_one_silent_push_service_does_not_stop_the_others(db_session, user, devices):
    devices.update(a=requests.Timeout("slow"), b=500)
    assert push_sender.send_push_to_user(db_session, user.id, "t", "b") == 1
    assert endpoints(db_session) == ["a", "b", "c"], "a passing failure removes nobody"
    assert all(kwargs["timeout"] and kwargs["ttl"] for _, kwargs in devices["seen"])


def test_none_means_nobody_to_send_to_and_zero_means_nobody_got_it(db_session, user, devices, monkeypatch):
    devices.update(a=500, b=500, c=500)
    assert push_sender.send_push_to_user(db_session, user.id, "t", "b") == 0
    db_session.query(PushSubscription).delete()
    db_session.commit()
    assert push_sender.send_push_to_user(db_session, user.id, "t", "b") is None
    monkeypatch.setattr(push_sender, "VAPID_PRIVATE_KEY", None)
    assert push_sender.send_push_to_user(db_session, user.id, "t", "b") is None


def test_the_test_button_reports_what_happened(client, auth_headers, devices):
    devices.update(a=410)
    assert client.post("/push/test", headers=auth_headers).json() == {"delivered": 2}
    assert client.post("/push/test").status_code == 401


def _sender(results):
    calls = []

    def send(*args, **kwargs):
        calls.append(args)
        return results.pop(0)
    return send, calls


def test_a_low_balance_alert_nobody_got_is_sent_again(db_session, user, account):
    from services import alerts, user_preferences

    user_preferences.upsert(db_session, user.id, {"low_balance_alerts_enabled": True, "low_balance_threshold": Decimal("5000")})
    db_session.commit()
    send, calls = _sender([0, 1])
    assert [alerts.check_low_balances(db_session, user, send) for _ in range(3)] == [0, 1, 0]
    assert len(calls) == 2


def test_an_over_budget_alert_nobody_got_is_sent_again(db_session, user, account, category):
    from models.database import Budget, Transaction
    from services import budgets
    from utils.dates import user_today

    today = user_today(user)
    db_session.add_all([
        Budget(user_id=user.id, category_id=category.id, amount=10, starts_on=today.replace(day=1)),
        Transaction(user_id=user.id, account_id=account.id, category_id=category.id, amount=-50, transaction_date=today),
    ])
    db_session.commit()
    send, calls = _sender([0, None])
    assert [budgets.notify_over_budget(db_session, user, send) for _ in range(3)] == [0, 1, 0]
    assert len(calls) == 2


def test_a_weekly_summary_nobody_got_is_sent_again(db_session, user, account, category):
    from datetime import timedelta
    from models.database import Transaction
    from services import weekly_summary
    from utils.dates import user_today

    today = user_today(user)
    for days in range(1, 8):
        db_session.add(Transaction(
            user_id=user.id, account_id=account.id, category_id=category.id, amount=-50,
            transaction_date=today - timedelta(days=days),
        ))
    db_session.commit()
    send, _ = _sender([0, 1])
    assert [weekly_summary.send_weekly_summary(db_session, user, send) for _ in range(3)] == [False, True, False]


def test_a_bill_reminder_nobody_got_is_sent_again(client, db_session, user, account, monkeypatch):
    from datetime import timedelta
    from models.database import RecurringTransaction
    from utils.dates import user_today

    monkeypatch.setenv("CRON_SECRET", "s")
    bill = RecurringTransaction(
        user_id=user.id, account_id=account.id, amount=-10, description="Rent", period="monthly",
        next_date=user_today(user) + timedelta(days=1), is_active=True, is_variable=False,
    )
    db_session.add(bill)
    db_session.commit()
    send, _ = _sender([0, 1])
    monkeypatch.setattr("routers.cron.send_push_to_user", send)
    counts = [client.post("/cron/process-recurring", headers={"X-Cron-Secret": "s"}).json()["alerts"] for _ in range(3)]
    assert counts == [0, 1, 0]


def test_a_goal_milestone_nobody_got_is_announced_on_the_next_save(client, auth_headers, db_session, user, account, monkeypatch):
    goal = client.post("/savings-goals/", headers=auth_headers, json={"name": "Trip", "target_amount": 100}).json()
    send, calls = _sender([0, 1])
    monkeypatch.setattr("routers.savings_goals.send_push_to_user", send)
    for _ in range(3):
        assert client.put(
            f"/savings-goals/{goal['id']}/allocations", headers=auth_headers,
            json={"allocations": [{"account_id": account.id, "amount": 60}]},
        ).status_code == 200
    assert len(calls) == 2
