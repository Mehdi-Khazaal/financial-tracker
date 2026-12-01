"""Capital accounts: a Roth IRA or 401(k) tracked by what was put in.

Revision ID: 20261130_000036
Revises: 20261111_000035

Additive only:

* `accounts.investment_kind` and `accounts.idle_cash_notified_on`, both
  nullable and used only by accounts of the new `capital` type.
* `transfers.contribution_year` (the tax year a deposit counts for) and
  `transfers.source_transaction_id` (the bank row a deposit was made from).
* A new `investment_trades` table: buys and sales in dollars.

Reversible: downgrading drops the trades and the four columns. Capital
accounts themselves stay, as accounts of an unknown type.
"""

from alembic import op
import sqlalchemy as sa


revision = "20261130_000036"
down_revision = "20261111_000035"
branch_labels = None
depends_on = None


def _columns(bind, table: str) -> set[str]:
    return {column["name"] for column in sa.inspect(bind).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()

    accounts = _columns(bind, "accounts")
    with op.batch_alter_table("accounts") as batch:
        if "investment_kind" not in accounts:
            batch.add_column(sa.Column("investment_kind", sa.String(20), nullable=True))
        if "idle_cash_notified_on" not in accounts:
            batch.add_column(sa.Column("idle_cash_notified_on", sa.Date(), nullable=True))

    transfers = _columns(bind, "transfers")
    with op.batch_alter_table("transfers") as batch:
        if "contribution_year" not in transfers:
            batch.add_column(sa.Column("contribution_year", sa.Integer(), nullable=True))
        if "source_transaction_id" not in transfers:
            batch.add_column(sa.Column("source_transaction_id", sa.Integer(), nullable=True))
            batch.create_foreign_key(
                "fk_transfers_source_transaction_id",
                "transactions",
                ["source_transaction_id"],
                ["id"],
                ondelete="SET NULL",
            )
            batch.create_unique_constraint("uq_transfers_source_transaction_id", ["source_transaction_id"])

    if "investment_trades" not in sa.inspect(bind).get_table_names():
        op.create_table(
            "investment_trades",
            sa.Column("id", sa.Integer(), nullable=False),
            sa.Column("user_id", sa.Integer(), nullable=False),
            sa.Column("account_id", sa.Integer(), nullable=False),
            sa.Column("symbol", sa.String(12), nullable=False),
            sa.Column("amount", sa.Numeric(15, 2), nullable=False),
            sa.Column("traded_on", sa.Date(), nullable=False),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["account_id"], ["accounts.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index("ix_investment_trades_id", "investment_trades", ["id"])
        op.create_index("ix_investment_trades_user_id", "investment_trades", ["user_id"])
        op.create_index("ix_investment_trades_account_id", "investment_trades", ["account_id"])


def downgrade() -> None:
    bind = op.get_bind()
    if "investment_trades" in sa.inspect(bind).get_table_names():
        op.drop_table("investment_trades")

    transfers = _columns(bind, "transfers")
    with op.batch_alter_table("transfers") as batch:
        if "source_transaction_id" in transfers:
            batch.drop_constraint("uq_transfers_source_transaction_id", type_="unique")
            batch.drop_constraint("fk_transfers_source_transaction_id", type_="foreignkey")
            batch.drop_column("source_transaction_id")
        if "contribution_year" in transfers:
            batch.drop_column("contribution_year")

    accounts = _columns(bind, "accounts")
    with op.batch_alter_table("accounts") as batch:
        if "idle_cash_notified_on" in accounts:
            batch.drop_column("idle_cash_notified_on")
        if "investment_kind" in accounts:
            batch.drop_column("investment_kind")
