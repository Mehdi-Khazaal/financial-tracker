"""What the user keeps in each year's tax folder, and which papers arrived.

Revision ID: 20261222_000041
Revises: 20261222_000038

One new table, one row per answer. The folder itself is worked out from the
ledger each time; only the person's own choices are stored. Dropping the table
puts every folder back to the app's suggestions.
"""

from alembic import op
import sqlalchemy as sa


revision = "20261222_000041"
down_revision = "20261222_000038"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if "tax_folder_choices" in sa.inspect(op.get_bind()).get_table_names():
        return
    op.create_table(
        "tax_folder_choices",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("user_id", sa.Integer(), nullable=False),
        sa.Column("year", sa.Integer(), nullable=False),
        sa.Column("key", sa.String(200), nullable=False),
        sa.Column("value", sa.Boolean(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=True),
        sa.ForeignKeyConstraint(["user_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("user_id", "year", "key", name="uq_tax_folder_choice"),
    )
    op.create_index("ix_tax_folder_choices_id", "tax_folder_choices", ["id"])


def downgrade() -> None:
    if "tax_folder_choices" in sa.inspect(op.get_bind()).get_table_names():
        op.drop_index("ix_tax_folder_choices_id", table_name="tax_folder_choices")
        op.drop_table("tax_folder_choices")
