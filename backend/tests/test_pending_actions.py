"""Pending assistant actions live in the database, not in the process.

The property under test: a confirmation minted by one process, before a
restart or on another worker, still executes once — and only once.
"""

from datetime import timedelta

import pytest
from fastapi import HTTPException

from models.database import Account, AssistantPendingAction, utc_now
from routers import assistant
from routers.assistant.pending import _consume_pending_action, prune_expired_pending_actions


def test_token_is_stored_hashed_and_survives_a_fresh_session(db_session, user):
    from sqlalchemy.orm import Session

    token = assistant._register_pending_action(db_session, user.id, None, "add_account", {"name": "x", "type": "cash"})

    row = db_session.query(AssistantPendingAction).one()
    assert row.token_hash != token and len(row.token_hash) == 64
    assert row.consumed_at is None

    # A different session stands in for "a different process".
    other = Session(bind=db_session.get_bind())
    try:
        action = _consume_pending_action(other, token, user.id, None)
    finally:
        other.close()
    assert action["tool"] == "add_account"
    assert action["input"] == {"name": "x", "type": "cash"}


def test_a_consumed_token_cannot_be_used_twice(db_session, user):
    token = assistant._register_pending_action(db_session, user.id, None, "add_account", {"name": "x", "type": "cash"})
    _consume_pending_action(db_session, token, user.id, None)

    with pytest.raises(HTTPException) as excinfo:
        _consume_pending_action(db_session, token, user.id, None)
    assert excinfo.value.status_code == 400


def test_an_expired_token_is_refused(db_session, user):
    token = assistant._register_pending_action(db_session, user.id, None, "add_account", {"name": "x", "type": "cash"})
    row = db_session.query(AssistantPendingAction).one()
    row.expires_at = utc_now() - timedelta(seconds=1)
    db_session.commit()

    with pytest.raises(HTTPException) as excinfo:
        _consume_pending_action(db_session, token, user.id, None)
    assert excinfo.value.status_code == 400


def test_another_users_token_is_not_found(db_session, user):
    token = assistant._register_pending_action(db_session, user.id, None, "add_account", {"name": "x", "type": "cash"})

    with pytest.raises(HTTPException) as excinfo:
        _consume_pending_action(db_session, token, user.id + 1, None)
    assert excinfo.value.status_code == 404
    # Still unconsumed for the rightful owner.
    assert _consume_pending_action(db_session, token, user.id, None)["tool"] == "add_account"


def test_execute_through_the_api_is_exactly_once(client, db_session, user, auth_headers):
    payload = {"name": "Persisted", "type": "checking", "balance": 5}
    token = assistant._register_pending_action(db_session, user.id, None, "add_account", payload)
    body = {"tool": "add_account", "input": payload, "action_token": token}

    first = client.post("/assistant/execute", headers=auth_headers, json=body)
    second = client.post("/assistant/execute", headers=auth_headers, json=body)

    assert first.status_code == 200
    # The recorded outcome, not "invalid": the person may have missed the first answer.
    assert second.status_code == 200 and second.json() == first.json()
    assert db_session.query(Account).filter(Account.name == "Persisted").count() == 1


def test_prune_removes_expired_rows_and_keeps_a_used_one_to_repeat_its_answer(db_session, user):
    live = assistant._register_pending_action(db_session, user.id, None, "add_account", {"name": "a", "type": "cash"})
    used = assistant._register_pending_action(db_session, user.id, None, "add_account", {"name": "b", "type": "cash"})
    stale = assistant._register_pending_action(db_session, user.id, None, "add_account", {"name": "c", "type": "cash"})
    _consume_pending_action(db_session, used, user.id, None)
    from routers.assistant.pending import _token_hash
    db_session.query(AssistantPendingAction).filter_by(token_hash=_token_hash(stale)).update(
        {"expires_at": utc_now() - timedelta(minutes=1)}
    )
    db_session.commit()

    assert prune_expired_pending_actions(db_session) == 1
    remaining = db_session.query(AssistantPendingAction).all()
    assert [r.token_hash for r in remaining] == [_token_hash(live), _token_hash(used)]


# ─── One transaction ──────────────────────────────────────────────────────────
@pytest.fixture
def two_accounts(db_session, user):
    rows = [Account(user_id=user.id, name=n, type="checking", balance=100) for n in ("One", "Two")]
    db_session.add_all(rows)
    db_session.commit()
    return rows


def _transfer(db_session, user, accounts, conversation_id=None):
    from routers.assistant.writes import propose

    card = propose(db_session, user, "record_transfer", {"from_account": "One", "to_account": "Two", "amount": 5})
    token = assistant._register_pending_action(db_session, user.id, conversation_id, "record_transfer", card.input)
    return {"tool": "record_transfer", "input": card.input, "action_token": token, "conversation_id": conversation_id}


def test_a_failure_after_the_money_moved_undoes_it_and_the_card_still_works(client, db_session, user, auth_headers, two_accounts, monkeypatch):
    """The transfer helper commits by itself; the note after it used to be able to fail alone."""
    from models.database import AssistantConversation, AssistantMessage, Transfer
    from routers.assistant import chat

    conv = AssistantConversation(user_id=user.id, title="t")
    db_session.add(conv)
    db_session.commit()
    body = _transfer(db_session, user, two_accounts, conv.id)

    def broken(*_args):
        raise RuntimeError("the note could not be written")

    with monkeypatch.context() as patch:
        patch.setattr(chat, "_action_summary", broken)
        with pytest.raises(RuntimeError):
            client.post("/assistant/execute", headers=auth_headers, json=body)
    db_session.expire_all()
    assert db_session.query(Transfer).count() == 0 and two_accounts[0].balance == 100

    answers = [client.post("/assistant/execute", headers=auth_headers, json=body) for _ in range(2)]
    db_session.expire_all()
    assert [a.status_code for a in answers] == [200, 200] and answers[0].json() == answers[1].json()
    assert db_session.query(Transfer).count() == 1 and two_accounts[0].balance == 95
    assert db_session.query(AssistantMessage).count() == 1


def test_a_repeat_with_another_payload_is_still_refused(client, db_session, user, auth_headers, two_accounts):
    body = _transfer(db_session, user, two_accounts)
    assert client.post("/assistant/execute", headers=auth_headers, json=body).status_code == 200
    changed = {**body, "input": {**body["input"], "amount": "50"}}
    assert client.post("/assistant/execute", headers=auth_headers, json=changed).status_code == 400


def test_a_refused_change_leaves_the_card_usable(client, db_session, user, auth_headers, two_accounts):
    body = _transfer(db_session, user, two_accounts)
    two_accounts[0].user_id, owner = None, two_accounts[0].user_id
    two_accounts[0].plaid_account_id = "linked"
    two_accounts[0].user_id = owner
    db_session.commit()
    assert client.post("/assistant/execute", headers=auth_headers, json=body).status_code == 409
    two_accounts[0].plaid_account_id = None
    db_session.commit()
    assert client.post("/assistant/execute", headers=auth_headers, json=body).status_code == 200
