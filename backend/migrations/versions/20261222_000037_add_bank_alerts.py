"""Bank alerts, cron heartbeats, and what a reconnect needs to keep history.

Revision ID: 20261222_000037
Revises: 20261130_000036

Additive only:

* `plaid_items`: when the bank last synced, whether the connection needs the
  user (reason, since, notified), whether it offers a new account, and the
  empty accounts the user deleted (so a sync does not bring them back).
* `accounts`: which connection feeds the account, its bank and last digits
  (how a reconnect finds it again), and when the bank last set the balance.
* `transactions`: the bank's own date and amount when the user changed them,
  whether the user wrote the description, and whether the row is waiting to be
  matched after a reconnect.
* A new `cron_runs` table: one row per scheduled job.

Backfills two timestamps. `last_success_at` takes the last sync where it
succeeded. `bank_balance_at` is set to now for bank-linked accounts: their
balance is the bank's figure, so rows typed before this moment are not in it.

Reversible: downgrading drops the columns and the table, and nothing else.
"""

from datetime import datetime, timezone

from alembic import op
import sqlalchemy as sa


revision = "20261222_000037"
down_revision = "20261130_000036"
branch_labels = None
depends_on = None

COLUMNS = {
    "plaid_items": (
        ("last_success_at", sa.DateTime),
        ("attention_reason", lambda: sa.String(60)),
        ("attention_since", sa.DateTime),
        ("attention_notified_at", sa.DateTime),
        ("new_accounts_at", sa.DateTime),
        ("ignored_account_ids", sa.Text),
    ),
    "accounts": (
        ("plaid_item_id", sa.Integer),
        ("institution_name", lambda: sa.String(200)),
        ("plaid_mask", lambda: sa.String(10)),
        ("bank_balance_at", sa.DateTime),
    ),
    "transactions": (
        ("bank_date", sa.Date),
        ("bank_amount", lambda: sa.Numeric(15, 2)),
        ("description_edited", sa.Boolean),
        ("relink_pending", sa.Boolean),
    ),
}


def _columns(bind, table: str) -> set[str]:
    return {column["name"] for column in sa.inspect(bind).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    for table, columns in COLUMNS.items():
        have = _columns(bind, table)
        with op.batch_alter_table(table) as batch:
            for name, kind in columns:
                if name not in have:
                    batch.add_column(sa.Column(name, kind(), nullable=True))

    bind.execute(sa.text(
        "UPDATE plaid_items SET last_success_at = last_sync_at "
        "WHERE last_success_at IS NULL AND last_sync_ok"
    ))
    accounts = sa.table(
        "accounts",
        sa.column("plaid_account_id", sa.String),
        sa.column("bank_balance_at", sa.DateTime),
    )
    bind.execute(
        accounts.update()
        .where(accounts.c.plaid_account_id.isnot(None), accounts.c.bank_balance_at.is_(None))
        .values(bank_balance_at=datetime.now(timezone.utc).replace(tzinfo=None))
    )

    if "cron_runs" not in sa.inspect(bind).get_table_names():
        op.create_table(
            "cron_runs",
            sa.Column("job", sa.String(60), nullable=False),
            sa.Column("last_started_at", sa.DateTime(), nullable=True),
            sa.Column("last_ok_at", sa.DateTime(), nullable=True),
            sa.Column("last_error_at", sa.DateTime(), nullable=True),
            sa.Column("last_error", sa.String(120), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.PrimaryKeyConstraint("job"),
        )


def downgrade() -> None:
    bind = op.get_bind()
    if "cron_runs" in sa.inspect(bind).get_table_names():
        op.drop_table("cron_runs")
    for table, columns in COLUMNS.items():
        have = _columns(bind, table)
        with op.batch_alter_table(table) as batch:
            for name, _ in columns:
                if name in have:
                    batch.drop_column(name)
