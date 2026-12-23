"""Signed-in devices, quiet hours, alert switches, notes, tags, rename rules, expected refunds.

Revision ID: 20261223_000043
Revises: 20261222_000042

Everything is an addition. The one write to existing rows gives each default
category its `system_key`, the name it has today, so it can be renamed without
the bank's categories losing track of it. The one loosened column is
`categorization_rules.category_id`: a rule may now only rename.
"""

from alembic import op
import sqlalchemy as sa


revision = "20261223_000043"
down_revision = "20261222_000042"
branch_labels = None
depends_on = None


SWITCHES = (
    "sync_alerts_enabled", "connection_alerts_enabled", "goal_alerts_enabled",
    "idle_cash_alerts_enabled", "quiet_hours_enabled",
)


def _tables() -> set[str]:
    return set(sa.inspect(op.get_bind()).get_table_names())


def _columns(table: str) -> set[str]:
    return {c["name"] for c in sa.inspect(op.get_bind()).get_columns(table)}


def _add(table: str, *columns: sa.Column) -> None:
    have = _columns(table)
    for column in columns:
        if column.name not in have:
            op.add_column(table, column)


def upgrade() -> None:
    _add("categories", sa.Column("system_key", sa.String(50), nullable=True))
    op.execute(sa.text("UPDATE categories SET system_key = SUBSTR(name, 1, 50) WHERE is_system = true AND system_key IS NULL"))

    _add(
        "transactions",
        sa.Column("description_source", sa.String(10), nullable=True),
        sa.Column("note", sa.String(500), nullable=True),
    )
    _add("categorization_rules", sa.Column("rename_to", sa.String(100), nullable=True))
    with op.batch_alter_table("categorization_rules") as batch:
        batch.alter_column("category_id", existing_type=sa.Integer(), nullable=True)

    _add(
        "user_preferences",
        *(sa.Column(name, sa.Boolean(), nullable=False, server_default="true") for name in SWITCHES),
        sa.Column("quiet_start_hour", sa.Integer(), nullable=False, server_default="22"),
        sa.Column("quiet_end_hour", sa.Integer(), nullable=False, server_default="8"),
    )

    _add("users", sa.Column("old_cookies_ended", sa.Boolean(), nullable=False, server_default="false"))

    tables = _tables()
    if "user_sessions" not in tables:
        op.create_table(
            "user_sessions",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("token_id", sa.String(64), nullable=False),
            sa.Column("device", sa.String(80), nullable=False),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.Column("last_seen_at", sa.DateTime(), nullable=True),
        )
        op.create_index("ix_user_sessions_id", "user_sessions", ["id"])
        op.create_index("ix_user_sessions_user_id", "user_sessions", ["user_id"])
        op.create_index("ix_user_sessions_token_id", "user_sessions", ["token_id"], unique=True)
    if "held_pushes" not in tables:
        op.create_table(
            "held_pushes",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("tag", sa.String(120), nullable=False),
            sa.Column("title", sa.String(300), nullable=False),
            sa.Column("body", sa.String(1000), nullable=False),
            sa.Column("url", sa.String(300), nullable=False),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.UniqueConstraint("user_id", "tag", name="uq_held_push_user_tag"),
        )
        op.create_index("ix_held_pushes_id", "held_pushes", ["id"])
    if "tags" not in tables:
        op.create_table(
            "tags",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("name", sa.String(40), nullable=False),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.UniqueConstraint("user_id", "name", name="uq_tags_user_name"),
        )
        op.create_index("ix_tags_id", "tags", ["id"])
    if "transaction_tags" not in tables:
        op.create_table(
            "transaction_tags",
            sa.Column("tag_id", sa.Integer(), sa.ForeignKey("tags.id", ondelete="CASCADE"), primary_key=True),
            sa.Column("transaction_id", sa.Integer(), sa.ForeignKey("transactions.id", ondelete="CASCADE"), primary_key=True),
            sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        )
        op.create_index("ix_transaction_tags_transaction_id", "transaction_tags", ["transaction_id"])
        op.create_index("ix_transaction_tags_user_id", "transaction_tags", ["user_id"])
    if "expected_refunds" not in tables:
        op.create_table(
            "expected_refunds",
            sa.Column("id", sa.Integer(), primary_key=True),
            sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
            sa.Column("transaction_id", sa.Integer(), sa.ForeignKey("transactions.id", ondelete="CASCADE"), nullable=False, unique=True),
            sa.Column("amount", sa.Numeric(15, 2), nullable=False),
            sa.Column("expected_by", sa.Date(), nullable=True),
            sa.Column("received_on", sa.Date(), nullable=True),
            sa.Column("refund_transaction_id", sa.Integer(), sa.ForeignKey("transactions.id", ondelete="SET NULL"), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=True),
            sa.Column("updated_at", sa.DateTime(), nullable=True),
        )
        op.create_index("ix_expected_refunds_id", "expected_refunds", ["id"])
        op.create_index("ix_expected_refunds_user_id", "expected_refunds", ["user_id"])


def downgrade() -> None:
    tables = _tables()
    for table in ("expected_refunds", "transaction_tags", "tags", "held_pushes", "user_sessions"):
        if table in tables:
            op.drop_table(table)
    # A rule that only renames has no category to go back to.
    op.execute(sa.text("DELETE FROM categorization_rules WHERE category_id IS NULL"))
    for table, names in (
        ("user_preferences", (*SWITCHES, "quiet_start_hour", "quiet_end_hour")),
        ("categorization_rules", ("rename_to",)),
        ("transactions", ("description_source", "note")),
        ("categories", ("system_key",)),
        ("users", ("old_cookies_ended",)),
    ):
        have = _columns(table)
        with op.batch_alter_table(table) as batch:
            if table == "categorization_rules":
                batch.alter_column("category_id", existing_type=sa.Integer(), nullable=False)
            for name in names:
                if name in have:
                    batch.drop_column(name)
