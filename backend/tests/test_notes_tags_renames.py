"""Notes, tags, and rules that show another name."""

from datetime import date

import pytest

from models.database import CategorizationRule, Category, Tag, Transaction
from services.transaction_enrichment import PFC_TO_CATEGORY_NAME, resolve_transaction_merchant, suggest_transaction_category
from tests.test_plaid_sync import _sync, _tx, plaid_item  # noqa: F401


def make(db, user, account, **values):
    row = Transaction(**{
        "user_id": user.id, "account_id": account.id, "amount": -10, "description": "SQ *BLUE DOOR",
        "transaction_date": date(2026, 12, 1), "merchant_key": "blue door", **values,
    })
    db.add(row)
    db.commit()
    return row


# ─── Notes ───────────────────────────────────────────────────────────────────
def test_a_note_is_saved_found_and_cleared(client, auth_headers, db_session, user, account):
    row = make(db_session, user, account)
    put = lambda note: client.put(f"/transactions/{row.id}", json={"note": note}, headers=auth_headers)  # noqa: E731
    assert put("  birthday for Sam ").json()["note"] == "birthday for Sam"
    assert [t["id"] for t in client.get("/transactions/?search=sam", headers=auth_headers).json()] == [row.id]
    assert put(" ").json()["note"] is None
    assert put("x" * 501).status_code == 422
    created = client.post("/transactions/", json={
        "account_id": account.id, "amount": "-3", "transaction_date": "2026-12-02", "description": "tea", "note": "with Lee",
    }, headers=auth_headers)
    assert created.json()["note"] == "with Lee"


# ─── Tags ────────────────────────────────────────────────────────────────────
def test_tags_are_one_whatever_their_case_and_go_when_unused(client, auth_headers, db_session, user, account):
    first, second = make(db_session, user, account), make(db_session, user, account)
    put = lambda row, *tags: client.put(f"/transactions/{row.id}/tags", json={"tags": tags}, headers=auth_headers)  # noqa: E731
    assert put(first, "Work Trip", "#reimburse", " work  trip ").json()["tags"] == ["reimburse", "Work Trip"]
    assert put(second, "WORK TRIP").json()["tags"] == ["Work Trip"]
    assert client.get("/transactions/tags", headers=auth_headers).json() == [{"name": "Work Trip", "count": 2}, {"name": "reimburse", "count": 1}]
    assert len(client.get("/transactions/?search=work trip", headers=auth_headers).json()) == 2
    assert put(first).json()["tags"] == []
    assert [t.name for t in db_session.query(Tag)] == ["Work Trip"]
    assert put(first, "x" * 41).status_code == 422
    assert put(first, *[str(n) for n in range(11)]).status_code == 422


def test_deleting_a_tagged_transaction_works(client, auth_headers, db_session, user, account):
    row = make(db_session, user, account)
    client.put(f"/transactions/{row.id}/tags", json={"tags": ["a"]}, headers=auth_headers)
    assert client.delete(f"/transactions/{row.id}", headers=auth_headers).status_code == 204


def test_tags_and_refunds_are_private(client, db_session, user, account, auth_headers):
    from models.auth import User
    from utils.auth import create_access_token

    row = make(db_session, user, account)
    client.put(f"/transactions/{row.id}/tags", json={"tags": ["mine"]}, headers=auth_headers)
    refund = client.put(f"/refunds/for/{row.id}", json={"amount": "5"}, headers=auth_headers).json()
    other = User(email="b@example.com", username="b", hashed_password="x", is_verified=True)
    db_session.add(other)
    db_session.commit()
    theirs = {"Authorization": f"Bearer {create_access_token({'sub': str(other.id)})}"}
    assert client.get("/transactions/tags", headers=theirs).json() == []
    assert client.get("/refunds", headers=theirs).json() == []
    for call in (
        client.put(f"/transactions/{row.id}/tags", json={"tags": ["x"]}, headers=theirs),
        client.put(f"/refunds/for/{row.id}", json={"amount": "5"}, headers=theirs),
        client.post(f"/refunds/{refund['id']}/received", json={}, headers=theirs),
        client.delete(f"/refunds/{refund['id']}", headers=theirs),
    ):
        assert call.status_code == 404


# ─── Rules that rename ───────────────────────────────────────────────────────
def rule(client, headers, **body):
    return client.post("/rules/", json={"pattern": "blue door", **body}, headers=headers)


def test_a_rule_files_renames_or_both_but_not_neither(client, auth_headers, category):
    assert rule(client, auth_headers).status_code == 422
    assert rule(client, auth_headers, rename_to="  ").status_code == 422
    only_name = rule(client, auth_headers, rename_to=" Blue  Door ").json()
    assert (only_name["rename_to"], only_name["category_id"]) == ("Blue Door", None)
    both = rule(client, auth_headers, rename_to="Blue Door", category_id=category.id).json()
    assert client.put(f"/rules/{both['id']}", json={"rename_to": None}, headers=auth_headers).json()["rename_to"] is None
    assert client.put(f"/rules/{only_name['id']}", json={"rename_to": None}, headers=auth_headers).status_code == 422


def test_an_import_gets_the_name_and_keeps_the_banks(client, auth_headers, db_session, user, account, category, plaid_item, monkeypatch):  # noqa: F811
    rule(client, auth_headers, pattern="netflix", rename_to="Netflix family", category_id=category.id)
    page = {"added": [_tx("one"), _tx("two", merchant_name="Corner Shop", name="CORNER SHOP", merchant_entity_id="e2")], "modified": [], "removed": [], "next_cursor": "c", "has_more": False}
    _sync(db_session, plaid_item, user, [page], monkeypatch)
    renamed = db_session.query(Transaction).filter_by(plaid_tx_id="one").one()
    before = renamed.merchant_key
    assert (renamed.description, renamed.description_source, renamed.category_id) == ("Netflix family", "rule", category.id)
    assert renamed.original_description and "netflix" in before
    assert db_session.query(Transaction).filter_by(plaid_tx_id="two").one().description == "Corner Shop"
    # The bank revises it: the name and the shop's identity both stay.
    revised = {**page, "added": [], "modified": [_tx("one")]}
    _sync(db_session, plaid_item, user, [revised], monkeypatch)
    db_session.expire_all()
    renamed = db_session.query(Transaction).filter_by(plaid_tx_id="one").one()
    assert (renamed.description, renamed.merchant_key) == ("Netflix family", before)


def test_past_rows_are_renamed_once_and_never_over_the_users_own_words(client, auth_headers, db_session, user, account):
    bank = make(db_session, user, account, plaid_tx_id="a", original_description="SQ *BLUE DOOR")
    typed = make(db_session, user, account, plaid_tx_id="b", original_description="SQ *BLUE DOOR", description="Blue door with Sam", description_edited=True)
    manual = make(db_session, user, account)
    made = rule(client, auth_headers, rename_to="Blue Door").json()
    seen = client.post("/rules/preview", json={"pattern": "blue door", "rename_to": "Blue Door"}, headers=auth_headers).json()
    assert (seen["matched"], seen["would_rename"], seen["would_change"], seen["protected"]) == (3, 1, 0, 0)
    apply = lambda: client.post(f"/rules/{made['id']}/apply", headers=auth_headers).json()["changed"]  # noqa: E731
    assert (apply(), apply()) == (1, 0)
    # A different name in the same rule reaches the row it already renamed.
    client.put(f"/rules/{made['id']}", json={"rename_to": "Blue Door Cafe"}, headers=auth_headers)
    assert apply() == 1
    db_session.expire_all()
    assert [db_session.get(Transaction, i).description for i in (bank.id, typed.id, manual.id)] == ["Blue Door Cafe", "Blue door with Sam", "SQ *BLUE DOOR"]
    # Typing a name makes it theirs.
    client.put(f"/transactions/{bank.id}", json={"description": "My cafe"}, headers=auth_headers)
    assert apply() == 0


def test_deleting_a_category_keeps_a_rules_name(client, auth_headers, db_session, category):
    both = rule(client, auth_headers, rename_to="Blue Door", category_id=category.id).json()
    plain = rule(client, auth_headers, category_id=category.id).json()
    assert client.delete(f"/categories/{category.id}", headers=auth_headers).status_code == 204
    left = db_session.query(CategorizationRule).all()
    assert [(r.id, r.category_id, r.rename_to) for r in left] == [(both["id"], None, "Blue Door")]
    assert plain["id"] not in {r.id for r in left}


# ─── Renamed default categories ──────────────────────────────────────────────
def test_the_banks_categories_still_find_a_renamed_default(db_session, user):
    name = PFC_TO_CATEGORY_NAME["FOOD_AND_DRINK"]
    renamed = Category(user_id=user.id, name="Eating out", type="expense", color="#112233", is_system=True, system_key=name)
    db_session.add(renamed)
    db_session.commit()
    assert suggest_transaction_category(
        db_session, user.id, resolve_transaction_merchant("Cafe"), pfc_primary="FOOD_AND_DRINK",
    ) == (renamed.id, "plaid_pfc")


@pytest.mark.parametrize("name", ["Moves", "Transfer"])
def test_transfers_still_find_their_category(db_session, user, name):
    from services.transfer_suggestions import transfer_category

    row = Category(user_id=user.id, name=name, type="transfer", color="#112233", is_system=True, system_key="Transfer")
    db_session.add(row)
    db_session.commit()
    assert transfer_category(db_session, user.id).id == row.id
