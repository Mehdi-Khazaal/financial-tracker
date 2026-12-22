"""Revision 000037 on a database that already has banks and history."""

from pathlib import Path

import sqlalchemy as sa
from alembic import command
from alembic.config import Config


def test_upgrade_backfills_and_downgrade_puts_the_schema_back(tmp_path, monkeypatch):
    url = f"sqlite:///{(tmp_path / 'bank.db').as_posix()}"
    monkeypatch.setenv("DATABASE_URL", url)
    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[1] / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, "20261130_000036")
    engine = sa.create_engine(url)

    def columns():
        inspector = sa.inspect(engine)
        return {t: {c["name"] for c in inspector.get_columns(t)} for t in ("plaid_items", "accounts", "transactions")}

    before = columns()
    with engine.begin() as db:
        db.execute(sa.text("INSERT INTO users (id, email, username, hashed_password) VALUES (1, 'a@b.c', 'a', 'x')"))
        for item, ok in ((1, 1), (2, 0)):
            db.execute(sa.text(
                "INSERT INTO plaid_items (id, user_id, access_token, item_id, last_sync_at, last_sync_ok) "
                "VALUES (:i, 1, 't', :n, '2026-12-01 03:00:00', :ok)"), {"i": item, "n": f"item-{item}", "ok": ok})
        for account, plaid in ((1, "p1"), (2, None)):
            db.execute(sa.text(
                "INSERT INTO accounts (id, user_id, name, type, balance, plaid_account_id) "
                "VALUES (:i, 1, 'A', 'checking', 5, :p)"), {"i": account, "p": plaid})

    command.upgrade(config, "20261222_000037")
    with engine.connect() as db:
        success = db.execute(sa.text("SELECT id, last_success_at IS NOT NULL FROM plaid_items ORDER BY id")).all()
        balance = db.execute(sa.text("SELECT id, balance, bank_balance_at IS NOT NULL FROM accounts ORDER BY id")).all()
    assert [tuple(r) for r in success] == [(1, 1), (2, 0)]
    # A pre-migration balance may include later manual rows. Only a real bank
    # snapshot can establish when imported rows became absorbed into it.
    assert [tuple(r) for r in balance] == [(1, 5, 0), (2, 5, 0)]

    command.downgrade(config, "20261130_000036")
    assert columns() == before and "cron_runs" not in sa.inspect(engine).get_table_names()
    engine.dispose()
