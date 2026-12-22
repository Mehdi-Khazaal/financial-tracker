"""A broken bank connection reaches the user: once, promptly, and it ends."""

import json
from datetime import timedelta

import pytest

from models.auth import User
from models.database import CronRun, utc_now
from routers import plaid_router
from routers.plaid_router import PlaidItem, _do_sync_and_notify, attention
from tests.fake_plaid import FakePlaid, bank_account, bank_tx, error, response
from utils.secret_box import encrypt_secret

CRON = {"X-Cron-Secret": "cron-secret"}


@pytest.fixture(autouse=True)
def cron_secret(monkeypatch):
    monkeypatch.setenv("CRON_SECRET", "cron-secret")


@pytest.fixture
def bank(monkeypatch):
    fake = FakePlaid(monkeypatch)
    fake.accounts = [bank_account("chk")]
    return fake


class Pushes(list):
    result = 1


@pytest.fixture
def pushes(monkeypatch):
    sent = Pushes()

    def send(db, user_id, title, body, url="/", tag=""):
        sent.append((user_id, title, url))
        return sent.result

    monkeypatch.setattr(attention, "send_push_to_user", send)
    return sent


def make_item(db, user, name="Chase", item_id="item-1", **fields):
    item = PlaidItem(
        user_id=user.id, item_id=item_id, institution_name=name,
        **{"access_token": encrypt_secret("access-sandbox-1"), "last_success_at": utc_now(), **fields},
    )
    db.add(item)
    db.commit()
    db.refresh(item)
    return item


@pytest.fixture
def item(db_session, user):
    return make_item(db_session, user)


@pytest.fixture
def webhook(client, monkeypatch, db_session):
    monkeypatch.setattr(plaid_router, "_verify_plaid_webhook", lambda body, token: True)

    def send(code, item_id="item-1", **extra):
        result = client.post("/plaid/webhook", content=json.dumps(
            {"webhook_type": "ITEM", "webhook_code": code, "item_id": item_id, **extra}
        ))
        assert result.status_code == 200
        db_session.expire_all()
    return send


LOGIN = {"error": {"error_code": "ITEM_LOGIN_REQUIRED"}}


# ─── Plaid's error bodies ────────────────────────────────────────────────────
def test_the_code_in_an_http_400_decides_the_error(bank):
    cases = {
        "ITEM_NOT_FOUND": plaid_router.PlaidItemNotFound,
        "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION": plaid_router.PlaidMutationDuringPagination,
        "ITEM_LOGIN_REQUIRED": plaid_router.PlaidAPIError,
    }
    for code, kind in cases.items():
        bank.overrides["/accounts/get"] = error(code)
        with pytest.raises(kind):
            plaid_router._plaid_post("/accounts/get", {})


@pytest.mark.parametrize("answer", [
    response(500, b"<html>oops</html>"), response(400, {"nothing": 1}), response(429, ["x"]),
    response(400, {"error_code": "access-sandbox-1234 leaked"}),
])
def test_an_answer_without_a_usable_code_is_still_a_502(bank, answer):
    bank.overrides["/accounts/get"] = answer
    with pytest.raises(plaid_router.PlaidAPIError) as raised:
        plaid_router._plaid_post("/accounts/get", {})
    assert (raised.value.status_code, raised.value.error_code) == (502, None)
    assert "access-" not in plaid_router._safe_error(raised.value)


def test_the_health_record_keeps_the_code_and_no_secret(db_session, user, item, bank, pushes):
    bank.overrides["/accounts/get"] = error("INSTITUTION_DOWN")
    assert _do_sync_and_notify(item.id, user.id) == "failed"
    db_session.expire_all()
    assert item.last_sync_error == "PlaidAPIError: INSTITUTION_DOWN"
    assert item.attention_reason is None and pushes == [], "the bank's outage is not the user's to fix"


def test_disconnect_finishes_when_plaid_says_400_not_found(client, auth_headers, db_session, item, bank):
    bank.overrides["/item/remove"] = error("ITEM_NOT_FOUND")
    assert client.delete(f"/plaid/items/{item.id}", headers=auth_headers).status_code == 200
    assert db_session.query(PlaidItem).count() == 0


# ─── Webhooks ────────────────────────────────────────────────────────────────
@pytest.mark.parametrize("code, extra, reason, action", [
    ("ERROR", LOGIN, "ITEM_LOGIN_REQUIRED", "reconnect"),
    ("PENDING_DISCONNECT", {}, "PENDING_DISCONNECT", "reconnect"),
    ("PENDING_EXPIRATION", {}, "PENDING_EXPIRATION", "reconnect"),
    ("USER_ACCOUNT_REVOKED", {"account_id": "a"}, "USER_ACCOUNT_REVOKED", "reconnect"),
    ("USER_PERMISSION_REVOKED", {}, "USER_PERMISSION_REVOKED", "connect"),
])
def test_each_problem_is_stored_shown_and_pushed_once(
    client, auth_headers, db_session, user, item, webhook, pushes, code, extra, reason, action
):
    for _ in range(3):
        webhook(code, **extra)
    assert item.attention_reason == reason
    assert item.attention_since and item.attention_notified_at
    assert len(pushes) == 1
    assert pushes[0][0] == user.id and "Chase" in pushes[0][1] and pushes[0][2] == "/settings?tab=connections"
    row = client.get("/plaid/sync-status", headers=auth_headers).json()["items"][0]
    assert (row["attention_reason"], row["attention_action"]) == (reason, action)


def test_repaired_elsewhere_clears_it_and_catches_up(db_session, item, bank, webhook, pushes):
    webhook("ERROR", **LOGIN)
    webhook("LOGIN_REPAIRED")
    assert (item.attention_reason, item.attention_since, item.attention_notified_at) == (None, None, None)
    assert "/transactions/sync" in bank.paths()
    webhook("ERROR", **LOGIN)
    assert len(pushes) == 2, "a new episode is announced again"


def test_a_warning_that_comes_true_is_a_new_episode(item, webhook, pushes):
    webhook("PENDING_DISCONNECT")
    webhook("ERROR", **LOGIN)
    webhook("PENDING_DISCONNECT")
    assert item.attention_reason == "ITEM_LOGIN_REQUIRED"
    assert [title for _, title, _ in pushes] == ["Chase will disconnect soon", "Chase needs you to sign in again"]


def test_new_accounts_are_offered_once_and_are_not_a_problem(
    client, auth_headers, db_session, item, bank, webhook, pushes
):
    webhook("NEW_ACCOUNTS_AVAILABLE")
    webhook("NEW_ACCOUNTS_AVAILABLE")
    assert item.new_accounts_at and item.attention_reason is None and len(pushes) == 1
    client.post(f"/plaid/link-token/update/{item.id}", headers=auth_headers)
    body = dict(bank.calls)["/link/token/create"]
    assert body["update"] == {"account_selection_enabled": True} and "products" not in body
    client.post(f"/plaid/items/{item.id}/reconnected", headers=auth_headers)
    db_session.expire_all()
    assert item.new_accounts_at is None


def test_an_unknown_item_or_code_does_nothing(item, webhook, pushes):
    webhook("ERROR", item_id="nobody", **LOGIN)
    webhook("WEBHOOK_UPDATE_ACKNOWLEDGED")
    assert item.attention_reason is None and pushes == []


# ─── Syncs ───────────────────────────────────────────────────────────────────
def test_a_sync_that_hits_a_sign_in_error_says_so_once_and_a_good_one_ends_it(
    db_session, user, item, bank, pushes
):
    bank.overrides["/transactions/sync"] = error("ITEM_LOGIN_REQUIRED")
    assert [_do_sync_and_notify(item.id, user.id) for _ in range(2)] == ["attention", "attention"]
    db_session.expire_all()
    assert item.attention_reason == "ITEM_LOGIN_REQUIRED" and len(pushes) == 1
    assert item.last_sync_error == "PlaidAPIError: ITEM_LOGIN_REQUIRED"
    del bank.overrides["/transactions/sync"]
    assert _do_sync_and_notify(item.id, user.id) == "ok"
    db_session.expire_all()
    assert item.attention_reason is None and item.last_sync_ok is True


def test_old_data_served_while_the_item_is_broken_is_not_a_success(db_session, user, item, bank, pushes):
    good = item.last_success_at
    bank.item_error = {"error_code": "ITEM_LOGIN_REQUIRED"}
    assert _do_sync_and_notify(item.id, user.id) == "attention"
    db_session.expire_all()
    assert (item.last_sync_ok, item.last_success_at, len(pushes)) == (False, good, 1)


def test_a_working_sync_does_not_hide_a_coming_disconnect(client, auth_headers, db_session, user, item, bank, webhook, pushes):
    webhook("PENDING_DISCONNECT")
    _do_sync_and_notify(item.id, user.id)
    db_session.expire_all()
    assert item.attention_reason == "PENDING_DISCONNECT"
    assert client.post(f"/plaid/items/{item.id}/reconnected", headers=auth_headers).status_code == 200
    db_session.expire_all()
    assert item.attention_reason is None and len(pushes) == 1


def test_a_push_no_device_took_is_tried_again(client, db_session, user, item, bank, webhook, pushes):
    pushes.result = 0
    webhook("PENDING_DISCONNECT")
    assert item.attention_notified_at is None
    pushes.result = 1
    client.post("/cron/sync-banks", headers=CRON)
    client.post("/cron/sync-banks", headers=CRON)
    db_session.expire_all()
    assert item.attention_notified_at and len(pushes) == 2


def test_reconnected_is_only_for_your_own_bank(client, auth_headers, db_session):
    other = User(email="o@example.com", username="other", hashed_password="x", is_verified=True)
    db_session.add(other)
    db_session.commit()
    theirs = make_item(db_session, other, attention_reason="ITEM_LOGIN_REQUIRED")
    assert client.post(f"/plaid/items/{theirs.id}/reconnected", headers=auth_headers).status_code == 404
    db_session.expire_all()
    assert theirs.attention_reason == "ITEM_LOGIN_REQUIRED"


# ─── The nightly job ─────────────────────────────────────────────────────────
def test_nightly_sync_takes_only_what_is_due_and_isolates_failures(client, db_session, user, bank, pushes):
    old = utc_now() - timedelta(hours=30)
    fresh = make_item(db_session, user, "Fresh", "i-fresh")
    down = make_item(db_session, user, "Down", "i-down", last_success_at=old, access_token=encrypt_secret("access-down"))
    login = make_item(db_session, user, "Login", "i-login", last_success_at=old, access_token=encrypt_secret("access-login"))
    good = make_item(db_session, user, "Good", "i-good", last_success_at=None)

    def accounts(body):
        if body["access_token"] == "access-down":
            return error("INSTITUTION_DOWN")
        if body["access_token"] == "access-login":
            return error("ITEM_LOGIN_REQUIRED")
        return response(200, {"accounts": bank.accounts})

    bank.overrides["/accounts/get"] = accounts
    bank.pages = [{"added": [bank_tx("t1", "chk")]}]
    result = client.post("/cron/sync-banks", headers=CRON)
    assert result.status_code == 500
    assert result.json() == {"due": 3, "synced": 1, "needs_attention": 1, "failed": 1, "remaining": 0, "stale": 0}
    db_session.expire_all()
    assert (good.last_sync_ok, good.last_sync_source, fresh.last_sync_at) == (True, "nightly", None)
    assert (down.attention_reason, login.attention_reason) == (None, "ITEM_LOGIN_REQUIRED")


def test_a_bank_that_only_needs_a_sign_in_is_not_a_failed_job(client, db_session, user, bank, pushes):
    make_item(db_session, user, last_success_at=utc_now() - timedelta(days=1))
    bank.overrides["/accounts/get"] = error("ITEM_LOGIN_REQUIRED")
    assert client.post("/cron/sync-banks", headers=CRON).status_code == 200


def test_days_without_data_are_flagged_once_and_end_with_a_sync(client, auth_headers, db_session, user, bank, pushes):
    item = make_item(db_session, user, last_success_at=utc_now() - timedelta(days=4))
    bank.overrides["/accounts/get"] = error("INSTITUTION_DOWN")
    for _ in range(2):
        client.post("/cron/sync-banks", headers=CRON)
    db_session.expire_all()
    assert item.attention_reason == "NOT_UPDATING"
    assert [title for _, title, _ in pushes] == ["Chase has not updated in 4 days"]
    row = client.get("/plaid/sync-status", headers=auth_headers).json()["items"][0]
    assert (row["stale_days"], row["attention_action"]) == (4, None)
    del bank.overrides["/accounts/get"]
    assert client.post("/cron/sync-banks", headers=CRON).status_code == 200
    db_session.expire_all()
    assert item.attention_reason is None


def test_nightly_sync_stops_in_time_and_says_what_is_left(client, db_session, user, bank, pushes, monkeypatch):
    monkeypatch.setattr("routers.cron.SNAPSHOT_TIME_BUDGET_SECONDS", -1)
    make_item(db_session, user, last_success_at=None)
    body = client.post("/cron/sync-banks", headers=CRON).json()
    assert (body["due"], body["remaining"]) == (1, 1)


# ─── Heartbeat ───────────────────────────────────────────────────────────────
def test_every_cron_route_needs_the_secret_and_records_its_run(client, db_session):
    from services.cron_runs import JOBS

    routes = {path.rsplit("/", 1)[1] for path in client.app.openapi()["paths"] if path.startswith("/cron/")}
    assert routes == {job.name for job in JOBS}
    for name in routes:
        assert client.post(f"/cron/{name}", headers={"X-Cron-Secret": "no"}).status_code == 403
    assert db_session.query(CronRun).count() == 0
    for name in routes:
        assert client.post(f"/cron/{name}", headers=CRON).status_code == 200, name
    for run in db_session.query(CronRun).all():
        assert run.last_started_at and run.last_ok_at and run.last_error_at is None


def test_a_crash_is_recorded_without_its_text(client, db_session, monkeypatch):
    def boom(db):
        raise RuntimeError("postgres://user:hunter2@host/db")

    monkeypatch.setattr("services.merchants.refresh_canonical_defaults", boom)
    result = client.post("/cron/refresh-merchant-categories", headers=CRON)
    assert result.status_code == 500 and "hunter2" not in result.text
    run = db_session.get(CronRun, "refresh-merchant-categories")
    assert (run.last_error, run.last_ok_at) == ("RuntimeError", None)


def test_one_users_failure_answers_500_and_the_others_still_run(client, db_session, user, monkeypatch):
    from models.database import UserPreferences
    from services import alerts

    other = User(email="o@example.com", username="other", hashed_password="x", is_verified=True)
    db_session.add(other)
    db_session.flush()
    for owner in (user, other):
        db_session.add(UserPreferences(user_id=owner.id, low_balance_alerts_enabled=True))
    db_session.commit()
    seen = []

    def check(db, owner, send):
        seen.append(owner.id)
        if owner.id == user.id:
            raise ValueError("private")
        return 1

    monkeypatch.setattr(alerts, "check_low_balances", check)
    result = client.post("/cron/check-balances", headers=CRON)
    assert result.status_code == 500 and result.json()["alerts"] == 1 and len(seen) == 2
    assert db_session.get(CronRun, "check-balances").last_error == "1 failed"


def test_one_users_failing_bill_does_not_stop_the_others(client, db_session, user, account, monkeypatch):
    from datetime import date
    from models.database import Account, RecurringTransaction, Transaction
    from services.ledger import LedgerService

    other = User(email="o@example.com", username="other", hashed_password="x", is_verified=True)
    db_session.add(other)
    db_session.flush()
    wallet = Account(user_id=other.id, name="Wallet", type="cash", balance=100)
    db_session.add(wallet)
    db_session.flush()
    for owner, where in ((user, account), (other, wallet)):
        db_session.add(RecurringTransaction(
            user_id=owner.id, account_id=where.id, amount=-10, description="Rent", period="monthly",
            next_date=date.today() - timedelta(days=1), is_active=True, is_variable=False,
        ))
    db_session.commit()
    real = LedgerService.stage_transaction

    def stage(self, user_id, values):
        if user_id == user.id:
            raise RuntimeError("private")
        return real(self, user_id, values)

    monkeypatch.setattr(LedgerService, "stage_transaction", stage)
    result = client.post("/cron/process-recurring", headers=CRON)
    assert (result.status_code, result.json()["processed"], result.json()["failed"]) == (500, 1, 1)
    assert [row.user_id for row in db_session.query(Transaction).all()] == [other.id]


def test_admin_sees_overdue_jobs_and_nobody_else_does(client, auth_headers, db_session, user):
    assert client.get("/admin/cron", headers=auth_headers).status_code == 403
    user.is_admin = True
    long_ago = utc_now() - timedelta(days=2)
    db_session.add_all([
        CronRun(job="check-budgets", last_started_at=long_ago, last_ok_at=long_ago, created_at=long_ago),
        CronRun(job="check-balances", last_started_at=utc_now(), last_ok_at=long_ago, last_error_at=utc_now(),
                last_error="1 failed", created_at=long_ago),
        CronRun(job="process-recurring", last_started_at=utc_now(), last_ok_at=utc_now(), created_at=long_ago),
    ])
    db_session.commit()
    jobs = {job["job"]: job["status"] for job in client.get("/admin/cron", headers=auth_headers).json()["jobs"]}
    assert jobs["check-budgets"] == "overdue"
    assert jobs["check-balances"] == "failed"
    assert jobs["process-recurring"] == "ok"
    assert jobs["sync-banks"] == "overdue", "never seen since recording began two days ago"
    assert jobs["weekly-summary"] == "waiting", "not due yet"
    assert jobs["run-jobs"] == "waiting", "nothing queues jobs, so its silence is fine"
