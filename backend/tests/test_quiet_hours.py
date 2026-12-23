"""Alerts at night wait for the morning, and each kind has a switch."""

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from models.database import utc_now
from models.push import HeldPush, PushSubscription
from services import quiet_hours, user_preferences
from tests.test_push_delivery import devices  # noqa: F401
from utils import push_sender


@pytest.fixture
def clock(db_session, user, monkeypatch):
    """Set the user's local hour."""
    user.timezone = "America/New_York"
    db_session.commit()

    def at(hour):
        monkeypatch.setattr(quiet_hours, "user_now", lambda _: datetime(2026, 12, 23, hour, tzinfo=ZoneInfo("America/New_York")))
    return at


def send(db, user, tag="a", title="t", **kwargs):
    return push_sender.send_push_to_user(db, user.id, title, "b", tag=tag, **kwargs)


@pytest.mark.parametrize("hour, start, end, quiet", [
    (23, 22, 8, True), (3, 22, 8, True), (8, 22, 8, False), (21, 22, 8, False), (22, 22, 8, True),
    (13, 12, 14, True), (14, 12, 14, False), (5, 9, 9, True),
])
def test_the_hours_may_cross_midnight(hour, start, end, quiet):
    assert quiet_hours.hour_is_quiet(hour, start, end) is quiet


def test_an_alert_at_night_goes_out_in_the_morning_once(db_session, user, devices, clock):  # noqa: F811
    clock(2)
    assert send(db_session, user) == 3, "kept, so whoever sent it must not send it again"
    assert devices["seen"] == []
    assert quiet_hours.release_due(db_session, push_sender.send_push_to_user) == 0
    clock(8)
    assert quiet_hours.release_due(db_session, push_sender.send_push_to_user) == 1
    assert len(devices["seen"]) == 3
    assert quiet_hours.release_due(db_session, push_sender.send_push_to_user) == 0


def test_the_newest_word_on_each_thing_is_kept(db_session, user, devices, clock):  # noqa: F811
    clock(2)
    send(db_session, user, "bills", "old")
    send(db_session, user, "bills", "new")
    send(db_session, user, "budget", "over")
    assert sorted(r.title for r in db_session.query(HeldPush)) == ["new", "over"]


def test_a_held_alert_nobody_got_waits_for_the_next_run_and_old_news_is_dropped(db_session, user, devices, clock):  # noqa: F811
    clock(2)
    send(db_session, user)
    clock(9)
    devices.update(a=500, b=500, c=500)
    assert quiet_hours.release_due(db_session, push_sender.send_push_to_user) == 0
    row = db_session.query(HeldPush).one()
    row.created_at = utc_now() - timedelta(days=2)
    db_session.commit()
    quiet_hours.release_due(db_session, push_sender.send_push_to_user)
    assert db_session.query(HeldPush).count() == 0


def test_nothing_is_held_when_off_without_a_time_zone_or_for_the_test_button(db_session, user, devices, clock):  # noqa: F811
    clock(2)
    send(db_session, user, even_if_quiet=True)
    user_preferences.upsert(db_session, user.id, {"quiet_hours_enabled": False})
    db_session.commit()
    send(db_session, user)
    user_preferences.upsert(db_session, user.id, {"quiet_hours_enabled": True})
    user.timezone = None
    db_session.commit()
    send(db_session, user)
    assert len(devices["seen"]) == 9 and db_session.query(HeldPush).count() == 0


def test_any_scheduled_job_releases_what_waited(client, db_session, user, devices, clock, monkeypatch):  # noqa: F811
    monkeypatch.setenv("CRON_SECRET", "s")
    clock(2)
    send(db_session, user)
    clock(9)
    assert client.post("/cron/prune-idempotency-keys", headers={"X-Cron-Secret": "s"}).status_code == 200
    assert len(devices["seen"]) == 3


def test_the_hours_and_switches_are_saved_and_checked(client, auth_headers):
    saved = client.patch("/preferences", json={"quiet_start_hour": 23, "sync_alerts_enabled": False}, headers=auth_headers).json()
    assert (saved["quiet_start_hour"], saved["quiet_end_hour"], saved["sync_alerts_enabled"]) == (23, 8, False)
    for bad in ({"quiet_start_hour": 24}, {"quiet_end_hour": -1}, {"goal_alerts_enabled": None}):
        assert client.patch("/preferences", json=bad, headers=auth_headers).status_code == 422
    assert saved["payday_alerts_enabled"] is None
    assert client.patch("/preferences", json={"payday_alerts_enabled": False}, headers=auth_headers).status_code == 409


def test_the_payday_switch_is_the_plans_own(client, auth_headers, db_session, user):
    from models.database import PaycheckPlan

    db_session.add(PaycheckPlan(user_id=user.id, notify=True))
    db_session.commit()
    assert client.patch("/preferences", json={"payday_alerts_enabled": False}, headers=auth_headers).json()["payday_alerts_enabled"] is False
    db_session.expire_all()
    assert db_session.query(PaycheckPlan).one().notify is False


@pytest.mark.parametrize("switch, act", [
    ("sync", "sync"), ("goal", "goal"), ("connection", "bank"),
])
def test_a_switched_off_alert_is_not_sent(db_session, user, monkeypatch, switch, act):
    from routers import savings_goals
    from routers.plaid_router import attention
    from routers.plaid_router.models import PlaidItem

    sent = []
    record = lambda *a, **k: sent.append(a) or 1  # noqa: E731
    monkeypatch.setattr(savings_goals, "send_push_to_user", record)
    monkeypatch.setattr(attention, "send_push_to_user", record)
    item = PlaidItem(user_id=user.id, access_token="t", item_id="i", attention_reason="ITEM_LOGIN_REQUIRED")
    db_session.add(item)
    db_session.commit()

    def alert():
        if act == "goal":
            savings_goals._announce_milestone(db_session, user.id, 1, "t", "b", 50, 0)
        elif act == "bank":
            attention.notify(db_session, item.id)

    user_preferences.upsert(db_session, user.id, {user_preferences.ALERT_FIELDS[switch]: False})
    db_session.commit()
    alert()
    assert sent == [] and user_preferences.alerts_enabled(db_session, user.id, switch) is False
    user_preferences.upsert(db_session, user.id, {user_preferences.ALERT_FIELDS[switch]: True})
    db_session.commit()
    alert()
    assert len(sent) == (0 if act == "sync" else 1)


def test_a_push_carries_the_number_left_to_review(db_session, user, account, devices):  # noqa: F811
    import json
    from datetime import date
    from models.database import Transaction

    db_session.add_all([Transaction(user_id=user.id, account_id=account.id, amount=-1, transaction_date=date(2026, 12, 1)) for _ in range(2)])
    db_session.commit()
    send(db_session, user)
    assert json.loads(devices["seen"][0][1]["data"])["badge"] == 2


def test_two_jobs_at_once_send_a_held_alert_once(db_session, user):
    db_session.add(HeldPush(user_id=user.id, tag="bill", title="Rent", body="Due", url="/"))
    db_session.commit()
    calls = []

    def send(db, user_id, title, body, url, tag):
        calls.append(title)
        if len(calls) == 1:
            quiet_hours.release_due(db, send)  # the other job, while this one is sending
        return 1

    quiet_hours.release_due(db_session, send)
    assert calls == ["Rent"]


def test_a_send_that_breaks_keeps_the_alert_for_later(db_session, user):
    db_session.add(HeldPush(user_id=user.id, tag="bill", title="Rent", body="Due", url="/"))
    db_session.commit()

    def broken(*args, **kwargs):
        raise RuntimeError("no network")

    assert quiet_hours.release_due(db_session, broken) == 0
    assert db_session.query(HeldPush).count() == 1
