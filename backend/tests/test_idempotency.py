"""Idempotency-Key middleware behavior."""

from datetime import timedelta
from uuid import uuid4

from models.database import IdempotencyKey, utc_now


def test_repeat_post_with_same_key_replays_response(client, db_session, user, auth_headers, account):
    key = str(uuid4())
    payload = {
        "account_id": account.id,
        "amount": -12.50,
        "description": "Lunch",
        "transaction_date": "2026-03-10",
    }
    headers = {**auth_headers, "Idempotency-Key": key}

    first = client.post("/transactions/", json=payload, headers=headers)
    assert first.status_code == 201
    first_id = first.json()["id"]

    second = client.post("/transactions/", json=payload, headers=headers)
    assert second.status_code == 201
    # Same response body — no new row created.
    assert second.json()["id"] == first_id

    stored = db_session.query(IdempotencyKey).filter_by(user_id=user.id, key=key).count()
    assert stored == 1


def test_reusing_key_with_different_body_returns_409(client, auth_headers, account):
    key = str(uuid4())
    headers = {**auth_headers, "Idempotency-Key": key}

    first_payload = {
        "account_id": account.id,
        "amount": -5,
        "description": "Coffee",
        "transaction_date": "2026-03-10",
    }
    assert client.post("/transactions/", json=first_payload, headers=headers).status_code == 201

    second_payload = {**first_payload, "amount": -999}
    conflict = client.post("/transactions/", json=second_payload, headers=headers)
    assert conflict.status_code == 409
    assert "Idempotency-Key" in conflict.json()["detail"]


def test_missing_key_header_bypasses_idempotency(client, auth_headers, account):
    payload = {
        "account_id": account.id,
        "amount": -1,
        "description": "no-key",
        "transaction_date": "2026-03-10",
    }
    a = client.post("/transactions/", json=payload, headers=auth_headers)
    b = client.post("/transactions/", json=payload, headers=auth_headers)
    assert a.status_code == 201 and b.status_code == 201
    # Two distinct rows, no idempotency short-circuit.
    assert a.json()["id"] != b.json()["id"]


def test_expired_key_permits_new_execution(client, db_session, user, auth_headers, account):
    key = str(uuid4())
    headers = {**auth_headers, "Idempotency-Key": key}
    payload = {
        "account_id": account.id,
        "amount": -3,
        "description": "expired",
        "transaction_date": "2026-03-10",
    }
    first = client.post("/transactions/", json=payload, headers=headers)
    assert first.status_code == 201

    # Force expiry.
    row = db_session.query(IdempotencyKey).filter_by(user_id=user.id, key=key).one()
    row.expires_at = utc_now() - timedelta(minutes=1)
    db_session.commit()

    second = client.post("/transactions/", json=payload, headers=headers)
    assert second.status_code == 201
    assert second.json()["id"] != first.json()["id"]


def _payload(account, description="entry"):
    return {
        "account_id": account.id,
        "amount": -7,
        "description": description,
        "transaction_date": "2026-03-10",
    }


def _claim(db_session, user, key, age=timedelta(0), body_hash="x"):
    """The row a request leaves while it is still running."""
    db_session.add(IdempotencyKey(
        user_id=user.id, key=key, method="POST", path="/transactions/", request_hash=body_hash,
        response_status=0, response_body="",
        created_at=utc_now() - age, expires_at=utc_now() + timedelta(hours=24),
    ))
    db_session.commit()


def _hash(payload):
    # The exact bytes the test client sends.
    import httpx
    from utils.idempotency import _hash_request
    return _hash_request("POST", "/transactions/", httpx.Request("POST", "http://t", json=payload).content)


def test_repeat_while_the_first_is_still_running_waits_instead_of_posting_twice(
    client, db_session, user, auth_headers, account,
):
    key, payload = str(uuid4()), _payload(account)
    _claim(db_session, user, key, body_hash=_hash(payload))

    repeat = client.post("/transactions/", json=payload, headers={**auth_headers, "Idempotency-Key": key})

    assert repeat.status_code == 425
    assert int(repeat.headers["Retry-After"]) > 0
    assert client.get("/transactions/", headers=auth_headers).json() == []


def test_a_claim_left_by_a_stopped_process_is_never_run_again_blindly(
    client, db_session, user, auth_headers, account,
):
    key, payload = str(uuid4()), _payload(account)
    _claim(db_session, user, key, age=timedelta(minutes=10), body_hash=_hash(payload))

    repeat = client.post("/transactions/", json=payload, headers={**auth_headers, "Idempotency-Key": key})

    assert repeat.status_code == 409
    assert "may already be saved" in repeat.json()["detail"]
    assert client.get("/transactions/", headers=auth_headers).json() == []


def test_simultaneous_duplicates_post_once(client, auth_headers, account, monkeypatch):
    """The real race: the second request arrives while the endpoint is running."""
    import threading
    from concurrent.futures import ThreadPoolExecutor
    from services.ledger import LedgerService

    entered, finish = threading.Event(), threading.Event()
    original = LedgerService.create_transaction

    def slow(self, *args, **kwargs):
        entered.set()
        assert finish.wait(10)
        return original(self, *args, **kwargs)

    monkeypatch.setattr(LedgerService, "create_transaction", slow)
    headers = {**auth_headers, "Idempotency-Key": str(uuid4())}
    payload = _payload(account)
    with ThreadPoolExecutor(1) as pool:
        first = pool.submit(client.post, "/transactions/", json=payload, headers=headers)
        assert entered.wait(10)
        during = client.post("/transactions/", json=payload, headers=headers)
        finish.set()
        done = first.result(10)

    assert during.status_code == 425
    assert done.status_code == 201
    after = client.post("/transactions/", json=payload, headers=headers)
    assert after.status_code == 201 and after.json()["id"] == done.json()["id"]
    assert len(client.get("/transactions/", headers=auth_headers).json()) == 1


def test_a_refused_write_can_be_retried_under_the_same_key(client, db_session, user, auth_headers, account):
    headers = {**auth_headers, "Idempotency-Key": str(uuid4())}
    refused = client.post("/transactions/", json={**_payload(account), "account_id": 999999}, headers=headers)
    assert refused.status_code == 404
    assert db_session.query(IdempotencyKey).filter_by(user_id=user.id).count() == 0

    assert client.post("/transactions/", json=_payload(account), headers=headers).status_code == 201


def test_a_repeated_delete_reads_as_done(client, auth_headers, account):
    created = client.post("/transactions/", json=_payload(account), headers=auth_headers).json()
    headers = {**auth_headers, "Idempotency-Key": str(uuid4())}
    assert client.delete(f"/transactions/{created['id']}", headers=headers).status_code == 204
    assert client.delete(f"/transactions/{created['id']}", headers=headers).status_code == 204
