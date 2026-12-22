"""Paycheck lines into a retirement account, new and quiet payers, payroll contributions.

Revision ID: 20261222_000040
Revises: 20261222_000038

* `paycheck_lines.investment_account_id`: a line targets a goal or a
  retirement account, exactly one (`ck_paycheck_line_one_target`), so
  `goal_id` may now be null.
* `paycheck_plans.dismissed_payday`: the payday whose Dashboard card was
  dismissed. `paycheck_sources.kept_on`: the day a quiet payer was kept.
* New tables `paycheck_ignored_payers` ("not a paycheck") and
  `payroll_contributions` (money put into a 401(k) that no bank shows).

Nothing existing changes. Reversible: downgrading drops these, and with them
any line that targets an account, since it has no goal. A 401(k) balance keeps
the payroll contributions already counted in it.
"""

from alembic import op
import sqlalchemy as sa


revision = "20261222_000040"
down_revision = "20261222_000038"
branch_labels = None
depends_on = None


def _columns(bind, table: str) -> set[str]:
    return {column["name"] for column in sa.inspect(bind).get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()

    if "investment_account_id" not in _columns(bind, "paycheck_lines"):
        with op.batch_alter_table("paycheck_lines") as batch:
            batch.alter_column("goal_id", existing_type=sa.Integer(), nullable=True)
            batch.add_column(sa.Column("investment_account_id", sa.Integer(), nullable=True))
            batch.create_foreign_key(
                "fk_paycheck_lines_investment_account_id", "accounts",
                ["investment_account_id"], ["id"], ondelete="CASCADE",
            )
            batch.create_unique_constraint("uq_paycheck_line_investment", ["plan_id", "investment_account_id"])
            batch.create_check_constraint(
                "ck_paycheck_line_one_target", "(goal_id IS NULL) <> (investment_account_id IS NULL)",
            )
        op.create_index("ix_paycheck_lines_investment_account_id", "paycheck_lines", ["investment_account_id"])

    if "dismissed_payday" not in _columns(bind, "paycheck_plans"):
        with op.batch_alter_table("paycheck_plans") as batch:
            batch.add_column(sa.Column("dismissed_payday", sa.Date(), nullable=True))
    if "kept_on" not in _columns(bind, "paycheck_sources"):
        with op.batch_alter_table("paycheck_sources") as batch:
            batch.add_column(sa.Column("kept_on", sa.Date(), nullable=True))

    tables = sa.inspect(bind).get_table_names()
    if "paycheck_ignored_payers" not in tables:
        op.create_table(
            "paycheck_ignored_payers",
            sa.Column("id", sa.Integer(), nullable=False),
            sa.Column("user_id", sa.Integer(), nullable=False),
            sa.Column("merchant_key", sa.String(120), nullable=False),
            sa.Column("name", sa.String(120), nullable=False),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
            sa.UniqueConstraint("user_id", "merchant_key", name="uq_paycheck_ignored_payer"),
        )
        op.create_index("ix_paycheck_ignored_payers_id", "paycheck_ignored_payers", ["id"])
        op.create_index("ix_paycheck_ignored_payers_user_id", "paycheck_ignored_payers", ["user_id"])
    if "payroll_contributions" not in tables:
        op.create_table(
            "payroll_contributions",
            sa.Column("id", sa.Integer(), nullable=False),
            sa.Column("user_id", sa.Integer(), nullable=False),
            sa.Column("account_id", sa.Integer(), nullable=False),
            sa.Column("amount", sa.Numeric(15, 2), nullable=False),
            sa.Column("contributed_on", sa.Date(), nullable=False),
            sa.Column("kind", sa.String(10), nullable=False),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["account_id"], ["accounts.id"], ondelete="CASCADE"),
            sa.PrimaryKeyConstraint("id"),
        )
        op.create_index("ix_payroll_contributions_id", "payroll_contributions", ["id"])
        op.create_index("ix_payroll_contributions_user_id", "payroll_contributions", ["user_id"])
        op.create_index("ix_payroll_contributions_account_id", "payroll_contributions", ["account_id"])


def downgrade() -> None:
    bind = op.get_bind()
    tables = sa.inspect(bind).get_table_names()
    for table in ("payroll_contributions", "paycheck_ignored_payers"):
        if table in tables:
            op.drop_table(table)
    if "kept_on" in _columns(bind, "paycheck_sources"):
        with op.batch_alter_table("paycheck_sources") as batch:
            batch.drop_column("kept_on")
    if "dismissed_payday" in _columns(bind, "paycheck_plans"):
        with op.batch_alter_table("paycheck_plans") as batch:
            batch.drop_column("dismissed_payday")
    if "investment_account_id" in _columns(bind, "paycheck_lines"):
        op.execute("DELETE FROM paycheck_lines WHERE goal_id IS NULL")
        # By column, not name: a table built from the models names its own key.
        foreign = [
            key["name"] for key in sa.inspect(bind).get_foreign_keys("paycheck_lines")
            if key["constrained_columns"] == ["investment_account_id"] and key["name"]
        ]
        op.drop_index("ix_paycheck_lines_investment_account_id", table_name="paycheck_lines")
        with op.batch_alter_table("paycheck_lines") as batch:
            batch.drop_constraint("ck_paycheck_line_one_target", type_="check")
            batch.drop_constraint("uq_paycheck_line_investment", type_="unique")
            for name in foreign:
                batch.drop_constraint(name, type_="foreignkey")
            batch.drop_column("investment_account_id")
            batch.alter_column("goal_id", existing_type=sa.Integer(), nullable=False)
