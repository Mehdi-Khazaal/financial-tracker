"""Revision 000042 up, up again, and down, on a database with a card in it."""

from pathlib import Path

import sqlalchemy as sa
from alembic import command
from alembic.config import Config


def test_upgrade_is_repeatable_and_downgrade_puts_the_schema_back(tmp_path, monkeypatch):
    url = f"sqlite:///{(tmp_path / 'fin.db').as_posix()}"
    monkeypatch.setenv("DATABASE_URL", url)
    root = Path(__file__).resolve().parents[1]
    config = Config(str(root / "alembic.ini"))
    config.set_main_option("script_location", str(root / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, "20261222_000041")
    engine = sa.create_engine(url)

    def shape():
        inspector = sa.inspect(engine)
        return {c["name"] for c in inspector.get_columns("assistant_pending_actions")}, "assistant_spend_daily" in inspector.get_table_names()

    before = shape()
    with engine.begin() as db:
        db.execute(sa.text("INSERT INTO users (id, email, username, hashed_password) VALUES (1, 'a@b.c', 'a', 'x')"))
        db.execute(sa.text("INSERT INTO assistant_pending_actions (token_hash, user_id, tool, input, expires_at) VALUES ('h', 1, 'add_loan', '{}', '2027-01-01')"))

    for _ in range(2):
        command.upgrade(config, "20261222_000042")
        assert shape() == (before[0] | {"result"}, True)
        command.stamp(config, "20261222_000041")
    command.stamp(config, "20261222_000042")
    command.downgrade(config, "20261222_000041")

    assert shape() == before
    with engine.connect() as db:
        assert db.execute(sa.text("SELECT token_hash FROM assistant_pending_actions")).scalar() == "h"
    engine.dispose()
