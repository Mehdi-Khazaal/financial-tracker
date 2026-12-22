"""Revision 000039 on a database whose goals already hold money."""

from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic import command
from alembic.config import Config

BEFORE, AFTER = "20261222_000038", "20261222_000039"
NEW_TABLES = {"goal_spends", "goal_spend_sources", "goal_spend_refunds", "goal_spend_returns"}


def test_goals_keep_every_dollar_and_the_downgrade_puts_the_schema_back(tmp_path, monkeypatch):
    url = f"sqlite:///{(tmp_path / 'goals.db').as_posix()}"
    monkeypatch.setenv("DATABASE_URL", url)
    backend = Path(__file__).resolve().parents[1]
    config = Config(str(backend / "alembic.ini"))
    config.set_main_option("script_location", str(backend / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, BEFORE)
    engine = sa.create_engine(url)

    def columns():
        inspector = sa.inspect(engine)
        return {t: {c["name"] for c in inspector.get_columns(t)} for t in ("savings_goals", "savings_goal_allocations")}

    def held():
        with engine.connect() as db:
            return {(g, a): round(float(total), 2) for g, a, total in db.execute(sa.text(
                "SELECT goal_id, account_id, SUM(amount) FROM savings_goal_allocations GROUP BY goal_id, account_id"))}

    before = columns()
    with engine.begin() as db:
        db.execute(sa.text("INSERT INTO users (id, email, username, hashed_password) VALUES (1, 'a@b.c', 'a', 'x')"))
        db.execute(sa.text(
            "INSERT INTO accounts (id, user_id, name, type, balance) VALUES (1, 1, 'S', 'savings', 900), (2, 1, 'C', 'checking', 90)"))
        db.execute(sa.text(
            "INSERT INTO savings_goals (id, user_id, name, target_amount) VALUES (1, 1, 'Trip', 5000), (2, 1, 'Bike', 800)"))
        # The same goal and account twice, as two quick saves could leave it.
        db.execute(sa.text(
            "INSERT INTO savings_goal_allocations (id, user_id, goal_id, account_id, amount) VALUES "
            "(1, 1, 1, 1, 100.10), (2, 1, 1, 1, 200.25), (3, 1, 1, 2, 50), (4, 1, 2, 1, 75.5)"))
    amounts = held()
    assert amounts == {(1, 1): 300.35, (1, 2): 50, (2, 1): 75.5}

    command.upgrade(config, AFTER)
    assert held() == amounts
    with engine.connect() as db:
        assert db.execute(sa.text("SELECT COUNT(*) FROM savings_goal_allocations")).scalar() == 3
        assert db.execute(sa.text("SELECT COUNT(*) FROM savings_goals WHERE archived_at IS NOT NULL")).scalar() == 0
    with pytest.raises(sa.exc.IntegrityError), engine.begin() as db:
        db.execute(sa.text(
            "INSERT INTO savings_goal_allocations (user_id, goal_id, account_id, amount) VALUES (1, 1, 1, 5)"))
    assert NEW_TABLES <= set(sa.inspect(engine).get_table_names())

    command.downgrade(config, BEFORE)
    assert columns() == before and held() == amounts
    assert not NEW_TABLES & set(sa.inspect(engine).get_table_names())
    command.upgrade(config, AFTER)
    assert held() == amounts
    engine.dispose()
