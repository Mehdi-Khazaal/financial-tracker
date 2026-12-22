"""Tax folder choices: saved per person and per year, and nothing else touched."""

import pytest
from alembic import command
from sqlalchemy import create_engine, inspect

from models.auth import User
from models.database import TaxFolderChoice
from routers import tax_folder
from utils import auth as auth_utils
from utils import migrations


@pytest.fixture
def stranger_headers(db_session):
    row = User(
        email="tax-stranger@example.com", username="taxstranger",
        hashed_password=auth_utils.get_password_hash("Password123"), is_verified=True,
    )
    db_session.add(row)
    db_session.commit()
    return {"Authorization": f"Bearer {auth_utils.create_access_token({'sub': str(row.id)})}"}


def _patch(client, headers, choices, year=2026):
    return client.patch(f"/tax-folder/{year}", json={"choices": choices}, headers=headers)


def test_signed_out_is_refused(client):
    assert client.get("/tax-folder/2026").status_code == 401
    assert client.patch("/tax-folder/2026", json={"choices": {"d:w2:philips": True}}).status_code == 401


def test_a_folder_nobody_touched_is_empty(client, auth_headers):
    assert client.get("/tax-folder/2026", headers=auth_headers).json() == {"year": 2026, "choices": {}}


def test_choices_are_kept_changed_and_forgotten(client, auth_headers, db_session):
    assert _patch(client, auth_headers, {"d:w2:philips": True, "g:tuition:penn state": False}).status_code == 200
    body = _patch(client, auth_headers, {"g:tuition:penn state": True, "i:interest:tx:41": False}).json()
    assert body["choices"] == {"d:w2:philips": True, "g:tuition:penn state": True, "i:interest:tx:41": False}

    _patch(client, auth_headers, {"d:w2:philips": None, "g:gold:never set": None})
    assert client.get("/tax-folder/2026", headers=auth_headers).json()["choices"] == {
        "g:tuition:penn state": True, "i:interest:tx:41": False,
    }
    assert db_session.query(TaxFolderChoice).count() == 2


def test_each_year_and_each_person_is_apart(client, auth_headers, stranger_headers):
    _patch(client, auth_headers, {"d:w2:philips": True})
    _patch(client, stranger_headers, {"d:w2:philips": False})
    assert client.get("/tax-folder/2025", headers=auth_headers).json()["choices"] == {}
    assert client.get("/tax-folder/2026", headers=auth_headers).json()["choices"] == {"d:w2:philips": True}
    assert client.get("/tax-folder/2026", headers=stranger_headers).json()["choices"] == {"d:w2:philips": False}


@pytest.mark.parametrize("body", [
    {"choices": {}},
    {"choices": {"philips": True}},
    {"choices": {"d:w2:" + "x" * 200: True}},
    {"choices": {"d:w2:philips": True}, "user_id": 1},
])
def test_a_malformed_change_is_refused(client, auth_headers, body):
    assert client.patch("/tax-folder/2026", json=body, headers=auth_headers).status_code == 422


def test_an_impossible_year_is_refused(client, auth_headers):
    assert client.get("/tax-folder/1", headers=auth_headers).status_code == 422


def test_a_folder_cannot_grow_without_end(client, auth_headers, db_session, monkeypatch):
    monkeypatch.setattr(tax_folder, "MAX_CHOICES", 2)
    _patch(client, auth_headers, {"i:gold:tx:1": True, "i:gold:tx:2": True})
    assert _patch(client, auth_headers, {"i:gold:tx:3": True}).status_code == 400
    assert db_session.query(TaxFolderChoice).count() == 2


def test_the_export_has_them(client, auth_headers):
    _patch(client, auth_headers, {"d:w2:philips": True})
    body = client.get("/account/export", headers=auth_headers).json()
    [row] = body["tax_folder"]
    assert (row["year"], row["key"], row["value"]) == (2026, "d:w2:philips", True)


def test_choices_die_with_their_user():
    fk = next(iter(TaxFolderChoice.__table__.c.user_id.foreign_keys))
    assert (fk.column.table.name, fk.ondelete) == ("users", "CASCADE")


def test_the_migration_goes_down_and_up_again(tmp_path, monkeypatch):
    url = f"sqlite:///{(tmp_path / 'tax.db').as_posix()}"
    monkeypatch.setenv("DATABASE_URL", url)
    engine = create_engine(url)
    migrations.run_startup_migrations(engine)
    config = migrations.alembic_config()
    command.downgrade(config, "20261222_000038")
    assert "tax_folder_choices" not in inspect(engine).get_table_names()
    command.upgrade(config, "20261222_000041")
    command.upgrade(config, "20261222_000041")
    assert "tax_folder_choices" in inspect(engine).get_table_names()
    engine.dispose()
