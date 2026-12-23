"""Paying for purchases from a goal.

Revision ID: 20261222_000039
Revises: 20261222_000038

* Four new tables: `goal_spends` (the part of a purchase a goal was for),
  `goal_spend_sources` (which set-aside money it used), `goal_spend_refunds`
  and `goal_spend_returns` (refunds matched to it, what went back, and the
  category a refund had before it was filed with its purchase).
* `savings_goals.archived_at` and `savings_goals.collection_id` (one goal per
  collection).
* One allocation row for each goal and account. Two rows for the same pair are
  added together first, so every goal keeps exactly the amount it had.

Reversible: downgrading drops the tables, the columns and the constraint. A
merged allocation stays merged, with the same total.
"""

from alembic import op
import sqlalchemy as sa


revision = "20261222_000039"
down_revision = "20261222_000038"
branch_labels = None
depends_on = None

ALLOCATIONS = "savings_goal_allocations"
ONE_PER_PAIR = "uq_savings_goal_allocations_goal_account"


def _columns(bind, table: str) -> set[str]:
    return {column["name"] for column in sa.inspect(bind).get_columns(table)}


def _uniques(bind, table: str) -> set[str]:
    return {constraint["name"] for constraint in sa.inspect(bind).get_unique_constraints(table)}


def _merge_duplicate_allocations(bind) -> None:
    rows = sa.table(
        ALLOCATIONS,
        sa.column("id", sa.Integer),
        sa.column("goal_id", sa.Integer),
        sa.column("account_id", sa.Integer),
        sa.column("amount", sa.Numeric(15, 2)),
    )
    pairs = bind.execute(
        sa.select(rows.c.goal_id, rows.c.account_id, sa.func.min(rows.c.id), sa.func.sum(rows.c.amount))
        .group_by(rows.c.goal_id, rows.c.account_id)
        .having(sa.func.count() > 1)
    ).all()
    for goal_id, account_id, keep, total in pairs:
        bind.execute(rows.update().where(rows.c.id == keep).values(amount=total))
        bind.execute(
            rows.delete().where(rows.c.goal_id == goal_id, rows.c.account_id == account_id, rows.c.id != keep)
        )


def _user_id() -> tuple:
    return (
        sa.Column("user_id", sa.Integer(), nullable=False),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
    )


def upgrade() -> None:
    bind = op.get_bind()

    if ONE_PER_PAIR not in _uniques(bind, ALLOCATIONS):
        _merge_duplicate_allocations(bind)
        with op.batch_alter_table(ALLOCATIONS) as batch:
            batch.create_unique_constraint(ONE_PER_PAIR, ["goal_id", "account_id"])

    goals = _columns(bind, "savings_goals")
    with op.batch_alter_table("savings_goals") as batch:
        if "archived_at" not in goals:
            batch.add_column(sa.Column("archived_at", sa.DateTime(), nullable=True))
        if "collection_id" not in goals:
            batch.add_column(sa.Column("collection_id", sa.Integer(), nullable=True))
            batch.create_foreign_key(
                "fk_savings_goals_collection_id", "collections", ["collection_id"], ["id"], ondelete="SET NULL",
            )
            batch.create_unique_constraint("uq_savings_goals_collection_id", ["collection_id"])

    tables = set(sa.inspect(bind).get_table_names())
    if "goal_spends" not in tables:
        op.create_table(
            "goal_spends",
            sa.Column("id", sa.Integer(), primary_key=True),
            *_user_id(),
            sa.Column("goal_id", sa.Integer(), nullable=False),
            sa.Column("transaction_id", sa.Integer(), nullable=False),
            sa.Column("amount", sa.Numeric(15, 2), nullable=False),
            sa.Column("needs_review", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("card_paid_at", sa.DateTime(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(["goal_id"], ["savings_goals.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["transaction_id"], ["transactions.id"], ondelete="CASCADE"),
            sa.UniqueConstraint("goal_id", "transaction_id", name="uq_goal_spends_goal_transaction"),
            sa.CheckConstraint("amount > 0", name="ck_goal_spends_amount"),
        )
        op.create_index("ix_goal_spends_user_id", "goal_spends", ["user_id"])
        op.create_index("ix_goal_spends_transaction_id", "goal_spends", ["transaction_id"])
    if "goal_spend_sources" not in tables:
        op.create_table(
            "goal_spend_sources",
            sa.Column("id", sa.Integer(), primary_key=True),
            *_user_id(),
            sa.Column("spend_id", sa.Integer(), nullable=False),
            sa.Column("account_id", sa.Integer(), nullable=True),
            sa.Column("amount", sa.Numeric(15, 2), nullable=False),
            sa.ForeignKeyConstraint(["spend_id"], ["goal_spends.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["account_id"], ["accounts.id"], ondelete="SET NULL"),
            sa.UniqueConstraint("spend_id", "account_id", name="uq_goal_spend_sources_spend_account"),
            sa.CheckConstraint("amount > 0", name="ck_goal_spend_sources_amount"),
        )
        op.create_index("ix_goal_spend_sources_user_id", "goal_spend_sources", ["user_id"])
        op.create_index("ix_goal_spend_sources_account_id", "goal_spend_sources", ["account_id"])
    if "goal_spend_refunds" not in tables:
        op.create_table(
            "goal_spend_refunds",
            sa.Column("id", sa.Integer(), primary_key=True),
            *_user_id(),
            sa.Column("spend_id", sa.Integer(), nullable=False),
            sa.Column("transaction_id", sa.Integer(), nullable=False),
            sa.Column("amount", sa.Numeric(15, 2), nullable=False),
            sa.Column("filed_category_id", sa.Integer(), nullable=True),
            sa.Column("previous_category_id", sa.Integer(), nullable=True),
            sa.Column("previous_category_source", sa.String(20), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(["spend_id"], ["goal_spends.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["transaction_id"], ["transactions.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(
                ["filed_category_id"], ["categories.id"],
                name="fk_goal_spend_refunds_filed_category", ondelete="SET NULL",
            ),
            sa.ForeignKeyConstraint(
                ["previous_category_id"], ["categories.id"],
                name="fk_goal_spend_refunds_previous_category", ondelete="SET NULL",
            ),
            sa.UniqueConstraint("spend_id", "transaction_id", name="uq_goal_spend_refunds_spend_transaction"),
            sa.CheckConstraint("amount > 0", name="ck_goal_spend_refunds_amount"),
        )
        op.create_index("ix_goal_spend_refunds_user_id", "goal_spend_refunds", ["user_id"])
        op.create_index("ix_goal_spend_refunds_transaction_id", "goal_spend_refunds", ["transaction_id"])
    if "goal_spend_returns" not in tables:
        op.create_table(
            "goal_spend_returns",
            sa.Column("id", sa.Integer(), primary_key=True),
            *_user_id(),
            sa.Column("refund_id", sa.Integer(), nullable=False),
            sa.Column("source_id", sa.Integer(), nullable=False),
            sa.Column("released", sa.Numeric(15, 2), nullable=False),
            sa.Column("restored", sa.Numeric(15, 2), nullable=False),
            sa.ForeignKeyConstraint(["refund_id"], ["goal_spend_refunds.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["source_id"], ["goal_spend_sources.id"], ondelete="CASCADE"),
            sa.UniqueConstraint("refund_id", "source_id", name="uq_goal_spend_returns_refund_source"),
            sa.CheckConstraint(
                "restored >= 0 AND restored <= released", name="ck_goal_spend_returns_restored",
            ),
        )
        op.create_index("ix_goal_spend_returns_user_id", "goal_spend_returns", ["user_id"])
        op.create_index("ix_goal_spend_returns_source_id", "goal_spend_returns", ["source_id"])


def downgrade() -> None:
    bind = op.get_bind()
    tables = set(sa.inspect(bind).get_table_names())
    for table in ("goal_spend_returns", "goal_spend_refunds", "goal_spend_sources", "goal_spends"):
        if table in tables:
            op.drop_table(table)

    goals = _columns(bind, "savings_goals")
    with op.batch_alter_table("savings_goals") as batch:
        if "collection_id" in goals:
            batch.drop_constraint("uq_savings_goals_collection_id", type_="unique")
            batch.drop_constraint("fk_savings_goals_collection_id", type_="foreignkey")
            batch.drop_column("collection_id")
        if "archived_at" in goals:
            batch.drop_column("archived_at")

    if ONE_PER_PAIR in _uniques(bind, ALLOCATIONS):
        with op.batch_alter_table(ALLOCATIONS) as batch:
            batch.drop_constraint(ONE_PER_PAIR, type_="unique")
