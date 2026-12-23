"""Revision 000043 on a database that already has categories, rules and rows."""

from pathlib import Path

import sqlalchemy as sa
from alembic import command
from alembic.config import Config

TABLES = ("categories", "transactions", "categorization_rules", "user_preferences")


def test_upgrade_keeps_every_row_and_downgrade_puts_the_schema_back(tmp_path, monkeypatch):
    root = Path(__file__).resolve().parents[1]
    url = f"sqlite:///{(tmp_path / 'round.db').as_posix()}"
    monkeypatch.setenv("DATABASE_URL", url)
    config = Config(str(root / "alembic.ini"))
    config.set_main_option("script_location", str(root / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, "20261222_000042")
    engine = sa.create_engine(url)

    def columns():
        inspector = sa.inspect(engine)
        return {t: {c["name"]: c["nullable"] for c in inspector.get_columns(t)} for t in TABLES}

    before = columns()
    with engine.begin() as db:
        for statement in (
            "INSERT INTO users (id, email, username, hashed_password) VALUES (1, 'a@b.c', 'a', 'x')",
            "INSERT INTO categories (id, user_id, name, type, is_system) VALUES (1, 1, 'Shopping', 'expense', 1), (2, 1, 'Mine', 'expense', 0)",
            "INSERT INTO categorization_rules (id, user_id, category_id, field, match_type, pattern, priority, is_active, applied_count) VALUES (1, 1, 1, 'description', 'contains', 'x', 100, 1, 4)",
            "INSERT INTO user_preferences (id, user_id, bill_reminders_enabled) VALUES (1, 1, 0)",
        ):
            db.execute(sa.text(statement))

    command.upgrade(config, "20261223_000043")
    with engine.begin() as db:
        assert [tuple(r) for r in db.execute(sa.text("SELECT id, system_key FROM categories ORDER BY id"))] == [(1, "Shopping"), (2, None)]
        assert tuple(db.execute(sa.text("SELECT category_id, applied_count, rename_to FROM categorization_rules")).one()) == (1, 4, None)
        assert tuple(db.execute(sa.text(
            "SELECT bill_reminders_enabled, sync_alerts_enabled, quiet_hours_enabled, quiet_start_hour, quiet_end_hour FROM user_preferences"
        )).one()) in {(0, 1, 1, 22, 8), (0, "true", "true", 22, 8)}
        db.execute(sa.text(
            "INSERT INTO categorization_rules (id, user_id, rename_to, field, match_type, pattern, priority, is_active, applied_count) "
            "VALUES (2, 1, 'Y', 'description', 'contains', 'y', 100, 1, 0)"
        ))

    command.downgrade(config, "20261222_000042")
    assert columns() == before
    with engine.connect() as db:
        assert db.execute(sa.text("SELECT id FROM categorization_rules")).scalars().all() == [1]
    engine.dispose()
