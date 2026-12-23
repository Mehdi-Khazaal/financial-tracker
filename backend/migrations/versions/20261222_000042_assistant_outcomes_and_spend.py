"""Keep what a confirmed change answered, and one spending total for each UTC day.

Revision ID: 20261222_000042
Revises: 20261222_000041

`assistant_pending_actions.result` is the message of the change that ran, so
confirming the same card again repeats it instead of failing.
`assistant_spend_daily` is what the shared cost cap reads: people's own rows
follow their own calendars, which cannot be added into one day. Both start
empty; dropping them loses at most a day of either.
"""

from alembic import op
import sqlalchemy as sa


revision = "20261222_000042"
down_revision = "20261222_000041"
branch_labels = None
depends_on = None


def _columns(table: str) -> set[str]:
    return {c["name"] for c in sa.inspect(op.get_bind()).get_columns(table)}


def upgrade() -> None:
    if "result" not in _columns("assistant_pending_actions"):
        op.add_column("assistant_pending_actions", sa.Column("result", sa.Text(), nullable=True))
    if "assistant_spend_daily" not in sa.inspect(op.get_bind()).get_table_names():
        op.create_table(
            "assistant_spend_daily",
            sa.Column("day", sa.Date(), nullable=False),
            sa.Column("cost_usd", sa.Numeric(12, 6), nullable=False, server_default="0"),
            sa.PrimaryKeyConstraint("day"),
        )


def downgrade() -> None:
    if "assistant_spend_daily" in sa.inspect(op.get_bind()).get_table_names():
        op.drop_table("assistant_spend_daily")
    if "result" in _columns("assistant_pending_actions"):
        with op.batch_alter_table("assistant_pending_actions") as batch:
            batch.drop_column("result")
