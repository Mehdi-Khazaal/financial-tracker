"""The day of the month a recurring bill falls on.

Revision ID: 20261222_000038
Revises: 20261222_000037

Stepping a due date one month at a time forgot the real day once a short month
clamped it: a bill on the 31st became Feb 28 and stayed on the 28th.
`recurring_transactions.anchor_day` keeps the day.

Additive only. Existing monthly, quarterly and yearly bills take the day of
their `next_date`, except where that is the last day of a short month (Feb 28
or 29, or a 30th in April, June, September or November): the real day may be
later, so it stays null and the bill keeps stepping as it did before.

Reversible: downgrading drops the column.
"""

import calendar
from datetime import date

from alembic import op
import sqlalchemy as sa


revision = "20261222_000038"
down_revision = "20261222_000037"
branch_labels = None
depends_on = None

MONTH_BASED = ("monthly", "quarterly", "yearly")


def _columns(bind) -> set[str]:
    return {column["name"] for column in sa.inspect(bind).get_columns("recurring_transactions")}


def _maybe_clamped(on: date) -> bool:
    length = calendar.monthrange(on.year, on.month)[1]
    return on.day == length and length < 31


def upgrade() -> None:
    bind = op.get_bind()
    if "anchor_day" not in _columns(bind):
        with op.batch_alter_table("recurring_transactions") as batch:
            batch.add_column(sa.Column("anchor_day", sa.Integer(), nullable=True))

    bills = sa.table(
        "recurring_transactions",
        sa.column("id", sa.Integer),
        sa.column("period", sa.String),
        sa.column("next_date", sa.Date),
        sa.column("anchor_day", sa.Integer),
    )
    rows = bind.execute(
        sa.select(bills.c.id, bills.c.next_date).where(
            bills.c.anchor_day.is_(None), bills.c.period.in_(MONTH_BASED), bills.c.next_date.isnot(None),
        )
    ).all()
    for bill_id, next_date in rows:
        if not _maybe_clamped(next_date):
            bind.execute(bills.update().where(bills.c.id == bill_id).values(anchor_day=next_date.day))


def downgrade() -> None:
    bind = op.get_bind()
    if "anchor_day" in _columns(bind):
        with op.batch_alter_table("recurring_transactions") as batch:
            batch.drop_column("anchor_day")
