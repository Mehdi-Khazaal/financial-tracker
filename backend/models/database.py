import os
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

from dotenv import load_dotenv
from sqlalchemy import Boolean, CheckConstraint, Column, Date, DateTime, ForeignKey, Index, Integer, Numeric, String, Text, UniqueConstraint, create_engine
from sqlalchemy.orm import declarative_base, relationship, sessionmaker

load_dotenv(Path(__file__).resolve().parents[1] / ".env")

DATABASE_URL = os.getenv("DATABASE_URL")
if not DATABASE_URL:
    raise RuntimeError("DATABASE_URL is not set")


def _int_env(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, "") or default)
    except ValueError:
        return default


def engine_options(url: str) -> dict:
    """Connection-pool settings sized for a small service behind Neon's pooler.

    Neon closes idle connections and its pooler has a per-project cap, so the
    pool is kept small, recycled before Neon's idle timeout, and every
    connection is pinged before use. A statement timeout guards the whole
    service against one runaway query holding a pooled connection. SQLite
    (tests, local scratch databases) gets none of this — it has no pool to
    tune and rejects the Postgres options.

    Overridable per environment: `DB_POOL_SIZE`, `DB_MAX_OVERFLOW`,
    `DB_POOL_RECYCLE_SECONDS`, `DB_POOL_TIMEOUT_SECONDS`,
    `DB_STATEMENT_TIMEOUT_MS`, `DB_CONNECT_TIMEOUT_SECONDS`.
    """
    if url.startswith("sqlite"):
        return {}
    options: dict = {
        "pool_pre_ping": True,
        "pool_size": _int_env("DB_POOL_SIZE", 5),
        "max_overflow": _int_env("DB_MAX_OVERFLOW", 5),
        "pool_recycle": _int_env("DB_POOL_RECYCLE_SECONDS", 300),
        "pool_timeout": _int_env("DB_POOL_TIMEOUT_SECONDS", 10),
    }
    if url.startswith("postgres"):
        statement_timeout_ms = _int_env("DB_STATEMENT_TIMEOUT_MS", 15_000)
        connect_args: dict = {
            "connect_timeout": _int_env("DB_CONNECT_TIMEOUT_SECONDS", 10),
            # Fintrack does its own idle handling; keepalives let a pooled
            # connection survive a NAT/idle window instead of dying silently.
            # (Client-side libpq settings: nothing is sent to the server.)
            "keepalives": 1,
            "keepalives_idle": 30,
            "keepalives_interval": 10,
            "keepalives_count": 3,
        }
        # The timeout travels as a startup parameter. Neon's pooled endpoint
        # (PgBouncer, host `…-pooler…`) refuses the connection outright when
        # it sees one — "unsupported startup parameter in options" — which
        # took the first production deploy of this code down at boot. So it
        # is only sent to direct connections; 0 turns it off everywhere.
        if statement_timeout_ms > 0 and not _is_neon_pooler(url):
            connect_args["options"] = f"-c statement_timeout={statement_timeout_ms}"
        options["connect_args"] = connect_args
    return options


def _is_neon_pooler(url: str) -> bool:
    from urllib.parse import urlsplit

    host = (urlsplit(url).hostname or "").lower()
    return "-pooler." in host


engine = create_engine(DATABASE_URL, **engine_options(DATABASE_URL))


if DATABASE_URL.startswith("sqlite"):
    # SQLite ignores foreign keys unless asked, per connection. Asking makes a
    # local or e2e database cascade and null-out exactly as Postgres does, so
    # deleting an account or a category behaves the same everywhere.
    from sqlalchemy import event as _event

    @_event.listens_for(engine, "connect")
    def _sqlite_foreign_keys(dbapi_connection, _record):  # pragma: no cover - exercised by the e2e backend
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.close()
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()


def utc_now() -> datetime:
    """Return naive UTC for existing TIMESTAMP WITHOUT TIME ZONE columns."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


class Account(Base):
    """A place money sits, and the one number the whole app anchors on.

    **`balance` is an absolute current figure, not a sum of the rows we hold.**
    Two authorities write it, and knowing which is which matters:

    * `plaid_router._sync_item` **overwrites** it wholesale from `/accounts/get`
      — the institution's own number, for accounts with a `plaid_account_id`.
    * `LedgerService._adjust_balance` moves it by a delta on every manual
      transaction, transfer, and savings-goal withdrawal.

    Everything historical is derived from it by walking backwards:
    `services.balance_snapshots` computes each month-end as
    `balance − sum(transactions dated later)`. There is no independent record
    of what the balance used to be.

    KNOWN LIMITATION (Phase 6C-6, deliberately not fixed): because of that,
    a correct balance cannot be *reconstructed* after imported transactions are
    deleted. The imported window is `PLAID_DAYS_REQUESTED`, not the account's
    whole life, so summing survivors is not the balance; there is no opening or
    baseline column to start from; and the snapshots inherit the same anchor
    rather than recording an independent past value. `POST /plaid/reset`
    therefore leaves the balance untouched rather than inventing one — see
    `backend/tests/test_plaid_reset.py`
    ::`test_account_balances_are_left_stale_CURRENT_BEHAVIOUR`, which pins it.

    Fixing it needs data, not logic: an `opening_balance` plus a
    `baseline_date`, written at account creation and when Plaid first adopts an
    account, so the balance becomes `opening_balance + sum(transactions after
    baseline_date)` and external-vs-ledger balances stop sharing one column.
    """

    __tablename__ = "accounts"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    name = Column(String(100), nullable=False)
    type = Column(String(50), nullable=False)
    balance = Column(Numeric(15, 2), nullable=False, default=0)
    credit_limit = Column(Numeric(15, 2), nullable=True)
    currency = Column(String(3), default="USD")
    plaid_account_id = Column(String(200), nullable=True, unique=True)
    # Set while the balance sits below the user's low-balance threshold, so
    # the alert fires once per dip and re-arms when the balance recovers.
    low_balance_notified_on = Column(Date, nullable=True)
    # `capital` accounts only (see `services.investment_accounts`): what kind
    # of account it is — roth_ira, traditional_ira, 401k or brokerage. The
    # IRA kinds share one yearly contribution limit.
    investment_kind = Column(String(20), nullable=True)
    # `capital` accounts only: set when the "cash not invested yet" push goes
    # out, cleared once the cash is invested, so it is sent once per deposit.
    idle_cash_notified_on = Column(Date, nullable=True)
    # ── Bank link (see `routers.plaid_router.account_links`) ─────────────────
    # The connection feeding this account now. Null on a manual account and
    # after a disconnect. No foreign key: the plaid_items model lives with its
    # router, and every path that removes a connection clears this itself.
    plaid_item_id = Column(Integer, nullable=True)
    # The bank and last digits, kept after a disconnect so a reconnect finds
    # this account again instead of adding a second one.
    institution_name = Column(String(200), nullable=True)
    plaid_mask = Column(String(10), nullable=True)
    # When the bank last set `balance`. Rows typed since then are in the
    # balance; older rows and imported rows are not (`services.bank_balance`).
    bank_balance_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    transactions = relationship("Transaction", back_populates="account", cascade="all, delete-orphan")
    trades = relationship("InvestmentTrade", back_populates="account", cascade="all, delete-orphan")
    payroll_contributions = relationship("PayrollContribution", cascade="all, delete-orphan")
    outgoing_transfers = relationship(
        "Transfer",
        foreign_keys="Transfer.from_account_id",
        back_populates="from_account",
        cascade="all, delete-orphan",
    )
    incoming_transfers = relationship(
        "Transfer",
        foreign_keys="Transfer.to_account_id",
        back_populates="to_account",
        cascade="all, delete-orphan",
    )
    savings_goals = relationship("SavingsGoal", back_populates="account")

    # Cash in this account owed to a card for a purchase a goal paid for. Worked
    # out per request (`services.goal_spending.mark_held`), never stored.
    held_for_cards = 0

    @property
    def bank_linked(self) -> bool:
        """A connection feeds this account, so its purchases arrive on their own.

        An account linked before connections were recorded, and not synced
        since, has neither the connection nor the bank's name yet."""
        return self.plaid_account_id is not None and (
            self.plaid_item_id is not None or self.institution_name is None
        )


class Category(Base):
    __tablename__ = "categories"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=True)
    name = Column(String(100), nullable=False)
    type = Column(String(20), nullable=False)
    color = Column(String(7), default="#5b8fff")
    is_system = Column(Boolean, default=False)
    # The name a default category shipped with. Kept when the user renames it,
    # so what files by that name (the bank's own categories, transfers) still
    # finds it. Null on categories the user made.
    system_key = Column(String(50), nullable=True)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    transactions = relationship("Transaction", back_populates="category")


class Transaction(Base):
    """A single ledger entry.

    The `plaid_*` columns preserve enrichment that used to be read and thrown
    away during sync. They exist to answer two questions the old schema could
    not: *which merchant is this really* (across every string variant a bank
    might emit), and *does this charge look scheduled*. All are nullable —
    manual entries have none of them, and rows imported before this migration
    have none either.
    """

    __tablename__ = "transactions"
    __table_args__ = (
        # Every merchant lookup is user-scoped: "what has *this user* filed
        # this merchant under before". A composite index serves that directly;
        # a bare index on the key alone would still scan across tenants.
        # The listing query — `WHERE user_id = ? ORDER BY transaction_date DESC`
        # — is the most frequent in the application and had no index that could
        # serve its sort. The merchant indexes below start with `user_id` but
        # carry a different second column, so the database had to read every
        # row for the user and sort them on each request. Ordering by date is
        # what the ledger, the month picker and every analytics range do.
        Index("ix_transactions_user_date", "user_id", "transaction_date"),
        Index("ix_transactions_user_merchant_key", "user_id", "merchant_key"),
        Index("ix_transactions_user_merchant_entity", "user_id", "plaid_merchant_entity_id"),
        # One CSV import is one batch, so it can be undone as a unit.
        Index("ix_transactions_user_import_batch", "user_id", "import_batch_id"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(Integer, ForeignKey("accounts.id", ondelete="CASCADE"))
    category_id = Column(Integer, ForeignKey("categories.id", ondelete="SET NULL"), nullable=True)
    amount = Column(Numeric(15, 2), nullable=False)
    description = Column(Text)
    plaid_tx_id = Column(String(200), nullable=True, unique=True)
    transaction_date = Column(Date, nullable=False)
    import_batch_id = Column(String(32), nullable=True)

    # ── Merchant identity ────────────────────────────────────────────────────
    # Plaid's stable merchant identifier. When present this *is* the merchant;
    # no string matching is attempted. Null for manual entries and for Plaid
    # rows Plaid did not enrich.
    plaid_merchant_entity_id = Column(String(64), nullable=True)
    # Plaid's cleaned merchant name ("Netflix"). Kept separately from
    # `description` so we can tell an enriched name from a raw bank string —
    # `description` collapses both and the distinction is unrecoverable after.
    plaid_merchant_name = Column(String(200), nullable=True)
    # Plaid's raw `name` field, exactly as the bank sent it. Retained so
    # normalization can be improved and re-run over history without needing to
    # re-fetch from Plaid. Null for manual entries, where `description` is
    # already the original.
    original_description = Column(Text, nullable=True)
    # Fallback identity: the normalized merchant string. Populated at write
    # time by `services.merchants.merchant_key` for *both* ingestion paths.
    merchant_key = Column(String(120), nullable=True)

    # ── Categorization signals ───────────────────────────────────────────────
    # Plaid's taxonomy, kept raw. Never written straight into `category_id` —
    # it is a different vocabulary from the user's own categories and is only
    # consulted through an explicit mapping table.
    personal_finance_category_primary = Column(String(60), nullable=True)
    personal_finance_category_detailed = Column(String(100), nullable=True)
    # How `category_id` came to hold its current value: "user",
    # "merchant_history", "plaid_pfc", or null for uncategorized. Makes an
    # automatic assignment explainable and, critically, lets sync tell an
    # inferred category from one the user chose so it never overwrites a
    # deliberate choice.
    category_source = Column(String(20), nullable=True)
    # The user's call on whether this is a big one-off, left out of a usual
    # month: true or false overrides the automatic rule, null leaves it to the
    # rule (`services/one_offs.py`).
    one_off = Column(Boolean, nullable=True)

    # ── Recurrence signals ───────────────────────────────────────────────────
    # "online" / "in store" / "other". A subscription is almost never charged
    # in store, so this cheaply separates a monthly membership from a shop the
    # user happens to visit monthly.
    payment_channel = Column(String(20), nullable=True)
    # "direct debit", "bill payment", "ach"… Near-definitive scheduled-payment
    # markers when a bank populates them.
    transaction_code = Column(String(40), nullable=True)
    # When the charge was initiated, as opposed to when it settled. Posted
    # dates slip across weekends and holidays, which adds noise to interval
    # measurement; the authorized date is the stable one for cadence.
    authorized_date = Column(Date, nullable=True)
    # A foreign-currency charge converts to a slightly different amount every
    # cycle. Recording the currency explains an amount that fails a stability
    # check for a reason other than a price change.
    iso_currency_code = Column(String(8), nullable=True)

    # ── What the user changed on an imported row ─────────────────────────────
    # The bank's own date and amount, kept only while the user's differ. They
    # tell a later bank revision what to leave alone, and let a reconnect
    # recognise the row.
    bank_date = Column(Date, nullable=True)
    bank_amount = Column(Numeric(15, 2), nullable=True)
    description_edited = Column(Boolean, nullable=True)
    # "rule" while the name shown came from one of the user's rename rules.
    description_source = Column(String(10), nullable=True)
    # The user's own words about this row.
    note = Column(String(500), nullable=True)
    # Imported through a connection that no longer exists, so `plaid_tx_id` is
    # dead. Cleared when a reconnect delivers the same transaction again.
    relink_pending = Column(Boolean, nullable=True)

    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    account = relationship("Account", back_populates="transactions")
    category = relationship("Category", back_populates="transactions")
    # How the amount is filed when it spans categories. Never moves money —
    # see `services.splits`.
    splits = relationship(
        "TransactionSplit",
        back_populates="transaction",
        cascade="all, delete-orphan",
        order_by="TransactionSplit.id",
    )
    # Which collections this transaction is part of. The database removes the
    # links when the transaction goes (passive_deletes).
    collection_links = relationship(
        "CollectionTransaction",
        cascade="all, delete",
        passive_deletes=True,
        order_by="CollectionTransaction.collection_id",
    )

    tag_links = relationship(
        "TransactionTag",
        cascade="all, delete-orphan",
        passive_deletes=True,
        order_by="TransactionTag.tag_id",
    )

    # What goals paid of this purchase, and which goal-paid purchases this
    # refund belongs to. Written only by `services.goal_spending`; the database
    # removes the rows with the transaction, after that service has given the
    # money back.
    goal_spends = relationship("GoalSpend", viewonly=True, order_by="GoalSpend.id")
    goal_refunds = relationship("GoalSpendRefund", viewonly=True, order_by="GoalSpendRefund.id")

    @property
    def tags(self) -> list[str]:
        return sorted((link.tag.name for link in self.tag_links), key=str.lower)

    @property
    def collection_ids(self) -> list[int]:
        return [link.collection_id for link in self.collection_links]

    @property
    def paid_from(self) -> list[dict]:
        return [
            {
                "spend_id": spend.id, "goal_id": spend.goal_id, "goal_name": spend.goal.name,
                "amount": spend.amount, "refunded": spend.refunded, "needs_review": bool(spend.needs_review),
            }
            for spend in self.goal_spends
        ]

    @property
    def refund_of(self) -> list[dict]:
        return [
            {
                "refund_id": refund.id, "spend_id": refund.spend_id, "goal_id": refund.spend.goal_id,
                "goal_name": refund.spend.goal.name, "amount": refund.amount,
            }
            for refund in self.goal_refunds
        ]


class Collection(Base):
    """A named group of transactions, like a trip, a holiday or a house move.

    It only groups. A transaction in a collection keeps its account, category
    and amount, and still counts everywhere it did before. Deleting a
    collection deletes the links, never the transactions.

    `start_date`/`end_date` are optional. When set they drive the suggestions
    (transactions in that range that are not in the collection yet) and decide
    whether the collection is "active". `suggestions_reviewed_at` remembers when
    the user last went through the suggestions, so only newer ones come back.
    """

    __tablename__ = "collections"
    __table_args__ = (UniqueConstraint("user_id", "name", name="uq_collections_user_name"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    name = Column(String(60), nullable=False)
    emoji = Column(String(16), nullable=True)
    color = Column(String(7), nullable=True)
    note = Column(String(500), nullable=True)
    start_date = Column(Date, nullable=True)
    end_date = Column(Date, nullable=True)
    budget = Column(Numeric(15, 2), nullable=True)
    is_archived = Column(Boolean, nullable=False, default=False, server_default="false")
    suggestions_reviewed_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    links = relationship(
        "CollectionTransaction",
        cascade="all, delete",
        passive_deletes=True,
    )


class CollectionTransaction(Base):
    """One transaction in one collection. A transaction can be in several."""

    __tablename__ = "collection_transactions"
    __table_args__ = (
        Index("ix_collection_transactions_transaction_id", "transaction_id"),
        Index("ix_collection_transactions_user_id", "user_id"),
    )

    collection_id = Column(Integer, ForeignKey("collections.id", ondelete="CASCADE"), primary_key=True)
    transaction_id = Column(Integer, ForeignKey("transactions.id", ondelete="CASCADE"), primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    created_at = Column(DateTime, default=utc_now)


class Tag(Base):
    """A free label on transactions ("work trip", "reimburse me").

    Names are unique per user whatever their case (`services.tags`). A tag that
    is on nothing is removed, so there is no list to look after.
    """

    __tablename__ = "tags"
    __table_args__ = (UniqueConstraint("user_id", "name", name="uq_tags_user_name"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    name = Column(String(40), nullable=False)
    created_at = Column(DateTime, default=utc_now)


class TransactionTag(Base):
    """One tag on one transaction."""

    __tablename__ = "transaction_tags"
    __table_args__ = (
        Index("ix_transaction_tags_transaction_id", "transaction_id"),
        Index("ix_transaction_tags_user_id", "user_id"),
    )

    tag_id = Column(Integer, ForeignKey("tags.id", ondelete="CASCADE"), primary_key=True)
    transaction_id = Column(Integer, ForeignKey("transactions.id", ondelete="CASCADE"), primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)

    tag = relationship("Tag", lazy="joined")


class ExpectedRefund(Base):
    """Money the user is waiting to get back for one purchase.

    Only a reminder: it moves no money and changes no total. `received_on` is
    set when the user confirms it came; `refund_transaction_id` names the row
    that paid it, when there is one.
    """

    __tablename__ = "expected_refunds"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    transaction_id = Column(Integer, ForeignKey("transactions.id", ondelete="CASCADE"), nullable=False, unique=True)
    amount = Column(Numeric(15, 2), nullable=False)
    expected_by = Column(Date, nullable=True)
    received_on = Column(Date, nullable=True)
    refund_transaction_id = Column(Integer, ForeignKey("transactions.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    transaction = relationship("Transaction", foreign_keys=[transaction_id])
    refund = relationship("Transaction", foreign_keys=[refund_transaction_id])


class TransactionSplit(Base):
    """One line of a split transaction: part of the parent's amount, filed
    under one category. Lines always sum to the parent exactly."""

    __tablename__ = "transaction_splits"
    __table_args__ = (
        Index("ix_transaction_splits_user_category", "user_id", "category_id"),
    )

    id = Column(Integer, primary_key=True, index=True)
    transaction_id = Column(Integer, ForeignKey("transactions.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    category_id = Column(Integer, ForeignKey("categories.id", ondelete="SET NULL"), nullable=True)
    amount = Column(Numeric(15, 2), nullable=False)
    note = Column(String(200), nullable=True)
    created_at = Column(DateTime, default=utc_now)

    transaction = relationship("Transaction", back_populates="splits")


class Transfer(Base):
    __tablename__ = "transfers"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    from_account_id = Column(Integer, ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False)
    to_account_id = Column(Integer, ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False)
    amount = Column(Numeric(15, 2), nullable=False)
    note = Column(Text, nullable=True)
    transfer_date = Column(Date, nullable=False)
    # Into a `capital` account: the tax year this deposit counts for. Null
    # means the year it was made. Between January 1 and April 15 a deposit
    # can count for the year before; see `services.investment_accounts`.
    contribution_year = Column(Integer, nullable=True)
    # The bank's own row for this move, when the transfer was made from one
    # (adding a bank withdrawal to a Roth IRA). That row already moved the
    # bank account's balance, so the transfer moves only the other side.
    source_transaction_id = Column(
        Integer, ForeignKey("transactions.id", ondelete="SET NULL"), nullable=True, unique=True,
    )
    created_at = Column(DateTime, default=utc_now)

    from_account = relationship("Account", foreign_keys=[from_account_id], back_populates="outgoing_transfers")
    to_account = relationship("Account", foreign_keys=[to_account_id], back_populates="incoming_transfers")


class InvestmentTrade(Base):
    """A buy or sale inside a `capital` account, in dollars of what was put in.

    `amount` is positive for a buy and negative for a sale. A position is the
    sum of its trades, and cash is the account's balance less every position:
    money put in that has not gone into a fund yet. Market value is never
    tracked; see `services.investment_accounts`.
    """

    __tablename__ = "investment_trades"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    account_id = Column(Integer, ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False, index=True)
    symbol = Column(String(12), nullable=False)
    amount = Column(Numeric(15, 2), nullable=False)
    traded_on = Column(Date, nullable=False)
    created_at = Column(DateTime, default=utc_now)

    account = relationship("Account", back_populates="trades")


class PayrollContribution(Base):
    """Money put into a 401(k) straight from a paycheck, or by the employer.

    It never passes through a bank account, so it is neither a transaction nor
    a transfer: it raises what was put in (the account's balance) and nothing
    else. See `services.investment_accounts`.
    """

    __tablename__ = "payroll_contributions"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    account_id = Column(Integer, ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False, index=True)
    amount = Column(Numeric(15, 2), nullable=False)
    contributed_on = Column(Date, nullable=False)
    # own (taken from the user's pay) | employer (a match)
    kind = Column(String(10), nullable=False)
    created_at = Column(DateTime, default=utc_now)


class MarketPrice(Base):
    """The last market price fetched for one symbol, shared by every user.

    A quote is public data, so one row per symbol serves everyone. Keys carry
    their source (`stock:GLD`, `crypto:BTC`) so a stock ticker and a coin with
    the same letters never share a price. See `services.market_prices`.
    """

    __tablename__ = "market_prices"

    key = Column(String(40), primary_key=True)
    price = Column(Numeric(18, 6), nullable=False)
    change_pct = Column(Numeric(9, 4), nullable=True)
    fetched_at = Column(DateTime, nullable=False, default=utc_now)


class Asset(Base):
    __tablename__ = "assets"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    name = Column(String(100), nullable=False)
    type = Column(String(50), nullable=False)
    asset_class = Column(String(20), nullable=False, default="physical")
    quantity = Column(Numeric(15, 4), nullable=True)
    value_per_unit = Column(Numeric(15, 2), nullable=True)
    total_value = Column(Numeric(15, 2), nullable=False)
    currency = Column(String(3), default="USD")
    purchase_date = Column(Date, nullable=True)
    # Metal pricing (see `services.valuation`). With all three set, the holding
    # is worth its fine metal at today's price instead of what was recorded:
    # weight_grams × purity / 31.1034768 troy ounces per unit, times the price.
    metal = Column(String(10), nullable=True)
    weight_grams = Column(Numeric(14, 7), nullable=True)
    purity = Column(Numeric(6, 4), nullable=True)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)


class RecurringTransaction(Base):
    __tablename__ = "recurring_transactions"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(Integer, ForeignKey("accounts.id", ondelete="CASCADE"))
    category_id = Column(Integer, ForeignKey("categories.id", ondelete="SET NULL"), nullable=True)
    amount = Column(Numeric(15, 2), nullable=False)
    description = Column(Text, nullable=True)
    period = Column(String(20), nullable=False)
    next_date = Column(Date, nullable=False)
    # The day of the month the bill falls on, kept because a short month clamps
    # `next_date` (the 31st becomes Feb 28). Null for weekly bills and where the
    # day is not known; see `services.recurring_schedule`.
    anchor_day = Column(Integer, nullable=True)
    is_active = Column(Boolean, default=True)
    is_variable = Column(Boolean, default=False)
    created_at = Column(DateTime, default=utc_now)

    # ── Organisation ─────────────────────────────────────────────────────────
    # One of `services.recurring_groups.GROUP_KEYS`. Assigned automatically on
    # create and overwritten only when the user moves the bill, so a deliberate
    # move is never undone by re-classification. Null only on rows that predate
    # this column; readers fall back to deriving it.
    group_key = Column(String(30), nullable=True)
    # "manual" (typed in) or "detected" (confirmed from a suggestion).
    source = Column(String(20), nullable=True)

    # ── Identity, for matching imported bank charges ─────────────────────────
    # The same two-level identity `services.merchants` gives transactions. A
    # bill on a bank-linked account is never posted by the app; it is marked
    # paid when an imported transaction with this identity arrives.
    plaid_merchant_entity_id = Column(String(64), nullable=True)
    merchant_key = Column(String(120), nullable=True)

    # ── Payment history ──────────────────────────────────────────────────────
    last_paid_date = Column(Date, nullable=True)
    last_paid_amount = Column(Numeric(15, 2), nullable=True)
    last_transaction_id = Column(Integer, ForeignKey("transactions.id", ondelete="SET NULL"), nullable=True)
    # The amount before the most recent price change on a fixed bill, and when
    # the change was seen. Null when the price has never moved.
    previous_amount = Column(Numeric(15, 2), nullable=True)
    amount_changed_on = Column(Date, nullable=True)

    # ── Alert bookkeeping ────────────────────────────────────────────────────
    # Each holds the due date an alert was already sent for, so a nightly job
    # can run any number of times and still notify once per cycle.
    reminder_sent_for = Column(Date, nullable=True)
    missed_alert_sent_for = Column(Date, nullable=True)
    price_alert_sent_on = Column(Date, nullable=True)

    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)


class RecurringDismissal(Base):
    """A detected recurring charge the user said is not a bill.

    Keyed on the same identity detection groups by, so the suggestion never
    comes back — not on the next page load and not after the next bank sync.
    """

    __tablename__ = "recurring_dismissals"
    __table_args__ = (UniqueConstraint("user_id", "identity", name="uq_recurring_dismissals_user_identity"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    identity = Column(String(200), nullable=False)
    created_at = Column(DateTime, default=utc_now)


class Budget(Base):
    """A monthly spending limit for one expense category.

    `amount` is the allowance for each calendar month from `starts_on` (always
    the first of a month) onward. With `rollover` set, the unspent part of a
    month carries into the next — overspending never carries, so a bad month
    cannot poison the following one. Progress is never stored: it is computed
    from the ledger on read (`services.budgets`), so a late import or a
    re-categorised transaction is reflected immediately. `notified_month`
    remembers the last month an over-budget push went out, so it is sent once.
    """

    __tablename__ = "budgets"
    __table_args__ = (UniqueConstraint("user_id", "category_id", name="uq_budgets_user_category"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    category_id = Column(Integer, ForeignKey("categories.id", ondelete="CASCADE"), nullable=False)
    amount = Column(Numeric(15, 2), nullable=False)
    rollover = Column(Boolean, nullable=False, default=False, server_default="false")
    starts_on = Column(Date, nullable=False)
    is_active = Column(Boolean, nullable=False, default=True, server_default="true")
    notified_month = Column(String(7), nullable=True)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    category = relationship("Category")


class CategorizationRule(Base):
    """"When a transaction looks like X, file it under Y" — the user's own words.

    Rules outrank every inference (merchant history, Plaid's category) because
    they are an explicit instruction rather than a guess; they never outrank a
    category the user set on a specific transaction. Matching is on the
    description (case-insensitive substring or a regular expression) or on the
    normalised merchant key. Lower `priority` wins; ties break on id.
    """

    __tablename__ = "categorization_rules"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    # What the rule does: file under a category, show another name, or both.
    # At least one is set (`services.categorization_rules`).
    category_id = Column(Integer, ForeignKey("categories.id", ondelete="CASCADE"), nullable=True)
    rename_to = Column(String(100), nullable=True)
    # "description" or "merchant" (the normalised merchant key).
    field = Column(String(20), nullable=False, default="description")
    # "contains" or "regex".
    match_type = Column(String(20), nullable=False, default="contains")
    pattern = Column(String(200), nullable=False)
    priority = Column(Integer, nullable=False, default=100)
    is_active = Column(Boolean, nullable=False, default=True)
    # How many transactions this rule has filed, for the settings list.
    applied_count = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    category = relationship("Category")


class Loan(Base):
    __tablename__ = "loans"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    borrower_name = Column(String(100), nullable=False)
    amount = Column(Numeric(15, 2), nullable=False)
    amount_repaid = Column(Numeric(15, 2), nullable=False, default=0)
    note = Column(Text, nullable=True)
    loan_date = Column(Date, nullable=False)
    due_date = Column(Date, nullable=True)
    status = Column(String(20), nullable=False, default="active")
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)


class SavingsGoal(Base):
    __tablename__ = "savings_goals"
    __table_args__ = (UniqueConstraint("collection_id", name="uq_savings_goals_collection_id"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(Integer, ForeignKey("accounts.id", ondelete="SET NULL"), nullable=True)
    name = Column(String(100), nullable=False)
    target_amount = Column(Numeric(15, 2), nullable=False)
    deadline = Column(Date, nullable=True)
    # The highest milestone (0, 50, 75, 100 — percent of target) the user has
    # been notified about. A push goes out only when a save *crosses* a
    # milestone, never merely because the goal still sits above one.
    milestone_notified = Column(Integer, nullable=False, default=0, server_default="0")
    # Money set aside for this goal is the emergency fund. Every other goal's
    # money is promised to something, so it is left out of "available to
    # spend" and out of the emergency-fund cover; this goal's only of the first.
    is_emergency_fund = Column(Boolean, nullable=False, default=False, server_default="false")
    # 1 is funded first. Money kept each month goes down the list in this
    # order (see `services.goal_plan`); the user reorders it on the Savings tab.
    priority = Column(Integer, nullable=True)
    # A goal that paid for something is put away rather than deleted, so the
    # purchases keep their label and their place outside the usual month.
    archived_at = Column(DateTime, nullable=True)
    # The collection (the trip) this goal is for, one goal each. It only says
    # which purchases to suggest and what to add up beside the goal.
    collection_id = Column(
        Integer,
        ForeignKey("collections.id", ondelete="SET NULL", name="fk_savings_goals_collection_id"),
        nullable=True,
    )
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    account = relationship("Account", back_populates="savings_goals")
    allocations = relationship("SavingsGoalAllocation", back_populates="goal", cascade="all, delete-orphan")


class SavingsGoalAllocation(Base):
    __tablename__ = "savings_goal_allocations"
    __table_args__ = (UniqueConstraint("goal_id", "account_id", name="uq_savings_goal_allocations_goal_account"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    goal_id = Column(Integer, ForeignKey("savings_goals.id", ondelete="CASCADE"), nullable=False)
    account_id = Column(Integer, ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False)
    amount = Column(Numeric(15, 2), nullable=False)

    goal = relationship("SavingsGoal", back_populates="allocations")
    account = relationship("Account")


# ─── Paying from a goal ───────────────────────────────────────────────────────
# Only `services.goal_spending` writes these four tables.
class GoalSpend(Base):
    """The part of one purchase that a goal was for.

    It says what the money was for, not where it came from: `amount` can be
    more than the goal had set aside. The purchase itself, its balance effect
    and its category are never touched.
    """

    __tablename__ = "goal_spends"
    __table_args__ = (
        UniqueConstraint("goal_id", "transaction_id", name="uq_goal_spends_goal_transaction"),
        CheckConstraint("amount > 0", name="ck_goal_spends_amount"),
    )

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    goal_id = Column(Integer, ForeignKey("savings_goals.id", ondelete="CASCADE"), nullable=False)
    transaction_id = Column(Integer, ForeignKey("transactions.id", ondelete="CASCADE"), nullable=False, index=True)
    amount = Column(Numeric(15, 2), nullable=False)
    # The purchase changed after it was paid from the goal, and the user has
    # not looked at it since.
    needs_review = Column(Boolean, nullable=False, default=False, server_default="false")
    # The user said the card this was bought on is already paid, which ends the
    # hold on the cash (see `goal_spending.card_holds`).
    card_paid_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=utc_now)

    goal = relationship("SavingsGoal")
    transaction = relationship("Transaction")
    sources = relationship(
        "GoalSpendSource", back_populates="spend", cascade="all, delete-orphan",
        passive_deletes=True, order_by="GoalSpendSource.id",
    )
    refunds = relationship(
        "GoalSpendRefund", back_populates="spend", cascade="all, delete-orphan",
        passive_deletes=True, order_by="GoalSpendRefund.id",
    )

    @property
    def refunded(self):
        return sum((refund.amount for refund in self.refunds), Decimal("0"))


class GoalSpendSource(Base):
    """Set-aside money a goal gave up for a purchase, by the account it sat in."""

    __tablename__ = "goal_spend_sources"
    __table_args__ = (
        UniqueConstraint("spend_id", "account_id", name="uq_goal_spend_sources_spend_account"),
        CheckConstraint("amount > 0", name="ck_goal_spend_sources_amount"),
    )

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    spend_id = Column(Integer, ForeignKey("goal_spends.id", ondelete="CASCADE"), nullable=False)
    # Null once the account itself is deleted: that money can no longer return.
    account_id = Column(Integer, ForeignKey("accounts.id", ondelete="SET NULL"), nullable=True, index=True)
    amount = Column(Numeric(15, 2), nullable=False)

    spend = relationship("GoalSpend", back_populates="sources")
    account = relationship("Account")
    returns = relationship(
        "GoalSpendReturn", back_populates="source", cascade="all, delete-orphan", passive_deletes=True,
    )


class GoalSpendRefund(Base):
    """A refund the user said belongs to a purchase a goal paid for."""

    __tablename__ = "goal_spend_refunds"
    __table_args__ = (
        UniqueConstraint("spend_id", "transaction_id", name="uq_goal_spend_refunds_spend_transaction"),
        CheckConstraint("amount > 0", name="ck_goal_spend_refunds_amount"),
    )

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    spend_id = Column(Integer, ForeignKey("goal_spends.id", ondelete="CASCADE"), nullable=False)
    transaction_id = Column(Integer, ForeignKey("transactions.id", ondelete="CASCADE"), nullable=False, index=True)
    amount = Column(Numeric(15, 2), nullable=False)
    # Set when matching filed the deposit under the purchase's category, with
    # what it was filed under before, so taking the refund off puts it back.
    filed_category_id = Column(
        Integer, ForeignKey("categories.id", name="fk_goal_spend_refunds_filed_category", ondelete="SET NULL"), nullable=True,
    )
    previous_category_id = Column(
        Integer, ForeignKey("categories.id", name="fk_goal_spend_refunds_previous_category", ondelete="SET NULL"), nullable=True,
    )
    previous_category_source = Column(String(20), nullable=True)
    created_at = Column(DateTime, default=utc_now)

    spend = relationship("GoalSpend", back_populates="refunds")
    transaction = relationship("Transaction")
    returns = relationship(
        "GoalSpendReturn", back_populates="refund", cascade="all, delete-orphan", passive_deletes=True,
    )


class GoalSpendReturn(Base):
    """What one refund did to one source.

    `released` is no longer covered by the source; `restored` of it went back to
    being set aside. The two differ when the account had no free money for it.
    """

    __tablename__ = "goal_spend_returns"
    __table_args__ = (
        UniqueConstraint("refund_id", "source_id", name="uq_goal_spend_returns_refund_source"),
        CheckConstraint("restored >= 0 AND restored <= released", name="ck_goal_spend_returns_restored"),
    )

    id = Column(Integer, primary_key=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    refund_id = Column(Integer, ForeignKey("goal_spend_refunds.id", ondelete="CASCADE"), nullable=False)
    source_id = Column(Integer, ForeignKey("goal_spend_sources.id", ondelete="CASCADE"), nullable=False, index=True)
    released = Column(Numeric(15, 2), nullable=False)
    restored = Column(Numeric(15, 2), nullable=False)

    refund = relationship("GoalSpendRefund", back_populates="returns")
    source = relationship("GoalSpendSource", back_populates="returns")


# ─── AI Assistant ─────────────────────────────────────────────────────────────
class AssistantConversation(Base):
    __tablename__ = "assistant_conversations"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    title = Column(String(200), nullable=False, default="New chat")
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    messages = relationship(
        "AssistantMessage",
        back_populates="conversation",
        cascade="all, delete-orphan",
        order_by="AssistantMessage.id",
    )


class AssistantMessage(Base):
    __tablename__ = "assistant_messages"

    id = Column(Integer, primary_key=True, index=True)
    conversation_id = Column(Integer, ForeignKey("assistant_conversations.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    role = Column(String(20), nullable=False)  # "user" | "assistant"
    content = Column(Text, nullable=False, default="")
    created_at = Column(DateTime, default=utc_now)

    conversation = relationship("AssistantConversation", back_populates="messages")


class AssistantPendingAction(Base):
    """A write the assistant proposed and the user has not yet confirmed.

    Stored rather than held in process memory so a restart, a cold start, or a
    second worker between "propose" and "confirm" does not lose the action.
    The client holds the raw token; only its SHA-256 is stored, so a database
    read cannot be replayed as a confirmation. `consumed_at` makes execution
    exactly-once under concurrent confirms.
    """

    __tablename__ = "assistant_pending_actions"

    id = Column(Integer, primary_key=True, index=True)
    token_hash = Column(String(64), nullable=False, unique=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    conversation_id = Column(Integer, ForeignKey("assistant_conversations.id", ondelete="CASCADE"), nullable=True)
    tool = Column(String(50), nullable=False)
    input = Column(Text, nullable=False, default="{}")
    created_at = Column(DateTime, default=utc_now)
    expires_at = Column(DateTime, nullable=False, index=True)
    consumed_at = Column(DateTime, nullable=True)
    # The message of the change that ran, saved with it. Repeated to a second confirm.
    result = Column(Text, nullable=True)


class AssistantSpendDaily(Base):
    """What everyone's answers cost on one UTC day. The shared cost cap reads it."""

    __tablename__ = "assistant_spend_daily"

    day = Column(Date, primary_key=True)
    cost_usd = Column(Numeric(12, 6), nullable=False, default=0, server_default="0")


class AssistantUsageDaily(Base):
    """One row per user per (their) calendar day: turns and estimated cost.

    Read before every chat turn to enforce the daily caps, and by the admin
    usage view. See `services.assistant_usage`.
    """

    __tablename__ = "assistant_usage_daily"
    __table_args__ = (UniqueConstraint("user_id", "day", name="uq_assistant_usage_user_day"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    day = Column(Date, nullable=False, index=True)
    turns = Column(Integer, nullable=False, default=0, server_default="0")
    cost_usd = Column(Numeric(12, 6), nullable=False, default=0, server_default="0")
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)


class AssistantMemory(Base):
    """Durable facts the assistant has learned about the user — its persistent notebook."""

    __tablename__ = "assistant_memories"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    content = Column(Text, nullable=False)
    created_at = Column(DateTime, default=utc_now)


# ─── Paycheck plan ────────────────────────────────────────────────────────────
class PaycheckPlan(Base):
    """What to do with each paycheck: which deposits are pay, and how to split them.

    One per user. A payday is every date a paycheck source deposited money;
    deposits from several employers on the same day are one payday. See
    `services.paycheck_plan`.
    """

    __tablename__ = "paycheck_plans"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, unique=True)
    notify = Column(Boolean, nullable=False, default=True, server_default="true")
    # The payday the last push went out for, so each payday is announced once.
    last_notified_payday = Column(Date, nullable=True)
    # The payday whose Dashboard card was dismissed.
    dismissed_payday = Column(Date, nullable=True)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    sources = relationship("PaycheckSource", cascade="all, delete-orphan", order_by="PaycheckSource.id")
    lines = relationship("PaycheckLine", cascade="all, delete-orphan", order_by="PaycheckLine.position")


class PaycheckSource(Base):
    """A payer whose deposits are paychecks, by merchant key ("philips")."""

    __tablename__ = "paycheck_sources"
    __table_args__ = (UniqueConstraint("plan_id", "merchant_key", name="uq_paycheck_source_key"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    plan_id = Column(Integer, ForeignKey("paycheck_plans.id", ondelete="CASCADE"), nullable=False, index=True)
    merchant_key = Column(String(120), nullable=False)
    name = Column(String(120), nullable=False)
    # The day the user kept a payer that had gone quiet, so it is not asked
    # about again right away.
    kept_on = Column(Date, nullable=True)


class PaycheckIgnoredPayer(Base):
    """A regular payer the user said is not a paycheck, so it is not asked about again."""

    __tablename__ = "paycheck_ignored_payers"
    __table_args__ = (UniqueConstraint("user_id", "merchant_key", name="uq_paycheck_ignored_payer"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    merchant_key = Column(String(120), nullable=False)
    name = Column(String(120), nullable=False)
    created_at = Column(DateTime, default=utc_now)


class PaycheckLine(Base):
    """Put this much toward one thing from every payday.

    Either a goal, kept in `account_id` and ticked off by the user, or a
    retirement account (`investment_account_id`), which completes by itself
    when a deposit into it is recorded.
    """

    __tablename__ = "paycheck_lines"
    __table_args__ = (
        UniqueConstraint("plan_id", "goal_id", name="uq_paycheck_line_goal"),
        UniqueConstraint("plan_id", "investment_account_id", name="uq_paycheck_line_investment"),
        CheckConstraint("(goal_id IS NULL) <> (investment_account_id IS NULL)", name="ck_paycheck_line_one_target"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    plan_id = Column(Integer, ForeignKey("paycheck_plans.id", ondelete="CASCADE"), nullable=False, index=True)
    goal_id = Column(Integer, ForeignKey("savings_goals.id", ondelete="CASCADE"), nullable=True, index=True)
    investment_account_id = Column(Integer, ForeignKey("accounts.id", ondelete="CASCADE"), nullable=True, index=True)
    account_id = Column(Integer, ForeignKey("accounts.id", ondelete="SET NULL"), nullable=True)
    amount = Column(Numeric(15, 2), nullable=False)
    position = Column(Integer, nullable=False, default=0, server_default="0")

    goal = relationship("SavingsGoal")
    account = relationship("Account", foreign_keys=[account_id])
    investment_account = relationship("Account", foreign_keys=[investment_account_id])


class PaycheckCheckoff(Base):
    """A line ticked off for one payday, and whether its money was set aside."""

    __tablename__ = "paycheck_checkoffs"
    __table_args__ = (UniqueConstraint("line_id", "payday", name="uq_paycheck_checkoff_line_payday"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    line_id = Column(Integer, ForeignKey("paycheck_lines.id", ondelete="CASCADE"), nullable=False, index=True)
    payday = Column(Date, nullable=False)
    amount = Column(Numeric(15, 2), nullable=False)
    # True when ticking also added `amount` to the goal's money set aside in
    # `account_id`; un-ticking takes it back out.
    set_aside = Column(Boolean, nullable=False, default=False, server_default="false")
    account_id = Column(Integer, ForeignKey("accounts.id", ondelete="SET NULL"), nullable=True)
    done_at = Column(DateTime, default=utc_now)


class AccountBalanceSnapshot(Base):
    """Materialized month-end closing balances per account.

    The `/history/net-worth` endpoint used to re-sum every transaction on every
    request in Python — O(months × N) per call, unusable once a user has years
    of history. This table stores one row per (account, month-end) so the
    endpoint becomes an indexed ORDER BY LIMIT scan. Refreshed nightly by the
    cron worker and on-demand via the admin endpoint after bulk imports.

    Deliberately month-granular: daily rows are 30× the volume for no user-
    visible benefit — every chart in the app is monthly. Add a separate table
    if daily granularity is ever needed.
    """

    __tablename__ = "account_balance_snapshots"
    __table_args__ = (
        UniqueConstraint("account_id", "snapshot_date", name="uq_snapshot_account_date"),
        # Per-user range scans (history charts). Created by revision 5 but only
        # declared here in Phase 6, so production gains it at revision 26.
        Index("ix_snapshot_user_date", "user_id", "snapshot_date"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    account_id = Column(Integer, ForeignKey("accounts.id", ondelete="CASCADE"), nullable=False, index=True)
    snapshot_date = Column(Date, nullable=False, index=True)
    closing_balance = Column(Numeric(15, 2), nullable=False)
    computed_at = Column(DateTime, default=utc_now, onupdate=utc_now)


class MerchantCanonical(Base):
    """One row per canonical merchant name.

    Plaid returns wildly inconsistent merchant strings — "AMZN Mktp US*A12BC",
    "Amazon.com*ABC", "AMAZON MKTP" — which explodes the transaction list and
    makes category auto-fill useless. This table stores the human-facing
    canonical name plus the category this merchant is *usually* filed under.
    """

    __tablename__ = "merchants_canonical"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(120), nullable=False, unique=True, index=True)
    default_category_id = Column(Integer, ForeignKey("categories.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)


class MerchantAlias(Base):
    """Maps a raw Plaid/user-typed merchant string → canonical merchant."""

    __tablename__ = "merchant_aliases"

    id = Column(Integer, primary_key=True, index=True)
    raw_name = Column(String(200), nullable=False, unique=True, index=True)
    canonical_id = Column(Integer, ForeignKey("merchants_canonical.id", ondelete="CASCADE"), nullable=False, index=True)
    created_at = Column(DateTime, default=utc_now)

    canonical = relationship("MerchantCanonical")


class IdempotencyKey(Base):
    """Stores request/response fingerprints so retried writes are safe.

    The client picks a UUID for each mutation and sends it as
    `Idempotency-Key`. The middleware records the response the first time and
    replays it on any repeat within `expires_at`. If the client resends the
    same key with a *different* body we return 409 — that signals the client
    generated a fresh operation but forgot to rotate the key.
    """

    __tablename__ = "idempotency_keys"
    __table_args__ = (
        UniqueConstraint("user_id", "key", name="uq_idempotency_user_key"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    key = Column(String(80), nullable=False, index=True)
    method = Column(String(10), nullable=False)
    path = Column(String(300), nullable=False)
    request_hash = Column(String(64), nullable=False)
    response_status = Column(Integer, nullable=False)
    response_body = Column(Text, nullable=False, default="")
    created_at = Column(DateTime, default=utc_now)
    expires_at = Column(DateTime, nullable=False, index=True)


class Job(Base):
    """Postgres-backed background job.

    Chosen over Redis / RQ / Celery because the app already depends on
    Postgres and a single-writer worker is enough for the volume — nightly
    Plaid refresh, snapshot rollup, weekly digest emails. Rows go through
    pending → running → done|failed|dead; retries use exponential backoff
    and cap at `MAX_TRIES` after which the job is marked dead for manual
    review instead of looping forever.
    """

    __tablename__ = "jobs"

    id = Column(Integer, primary_key=True, index=True)
    kind = Column(String(80), nullable=False, index=True)
    payload = Column(Text, nullable=False, default="{}")
    run_at = Column(DateTime, nullable=False, default=utc_now, index=True)
    status = Column(String(20), nullable=False, default="pending", index=True)
    tries = Column(Integer, nullable=False, default=0)
    last_error = Column(Text, nullable=True)
    locked_until = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)


class CronRun(Base):
    """The last run of one scheduled job, for Settings → Admin.

    `last_error` is a count or an exception's type name, never its text.
    """

    __tablename__ = "cron_runs"

    job = Column(String(60), primary_key=True)
    last_started_at = Column(DateTime, nullable=True)
    last_ok_at = Column(DateTime, nullable=True)
    last_error_at = Column(DateTime, nullable=True)
    last_error = Column(String(120), nullable=True)
    created_at = Column(DateTime, default=utc_now)


class UserPreferences(Base):
    """Per-user settings for behaviour the user is allowed to change.

    Deliberately its own table rather than columns on `users`. `users` is the
    authentication model, loaded on every request by `get_current_user`, and
    preferences are product state that will grow; keeping them apart also means
    `create_all` provisions this table on startup with no `ALTER TABLE` against
    a live table and no backfill.

    **A missing row means every default**, which is the whole backward-
    compatibility story: no migration has to write anything for existing users,
    and no deployment can silently turn a behaviour off. Rows are created
    lazily, the first time someone actually changes something.

    Nothing here is a secret or a credential, and nothing here may be edited by
    an admin on another user's behalf — see `routers/preferences.py`.
    """

    __tablename__ = "user_preferences"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(
        Integer,
        ForeignKey("users.id", ondelete="CASCADE"),
        nullable=False,
        unique=True,
        index=True,
    )
    # Whether Fintrack may choose a category when the user did not. The global
    # `AUTO_CATEGORIZE` environment switch outranks this: effective behaviour is
    # `global AND user`, so turning the environment switch off cannot be
    # overridden here. See `services.user_preferences`.
    automatic_categorization_enabled = Column(
        Boolean, nullable=False, default=True, server_default="true"
    )
    # ── Alerts ──────────────────────────────────────────────────────────────
    # Each switch gates a push the server would otherwise send. Bill reminders
    # and budget alerts default on because that is what shipped; low-balance
    # is new and defaults off so deploying it changes nothing for anyone.
    bill_reminders_enabled = Column(Boolean, nullable=False, default=True, server_default="true")
    budget_alerts_enabled = Column(Boolean, nullable=False, default=True, server_default="true")
    low_balance_alerts_enabled = Column(Boolean, nullable=False, default=False, server_default="false")
    low_balance_threshold = Column(Numeric(15, 2), nullable=False, default=100, server_default="100")
    # The Sunday summary. On by default: it only reaches people who turned on
    # notifications, and it is one push a week. `sent_on` keeps it to one.
    weekly_summary_enabled = Column(Boolean, nullable=False, default=True, server_default="true")
    weekly_summary_sent_on = Column(Date, nullable=True)
    # The rest of what Fintrack sends, each with its own switch. All on,
    # because all of it was sent before the switches existed.
    sync_alerts_enabled = Column(Boolean, nullable=False, default=True, server_default="true")
    connection_alerts_enabled = Column(Boolean, nullable=False, default=True, server_default="true")
    goal_alerts_enabled = Column(Boolean, nullable=False, default=True, server_default="true")
    idle_cash_alerts_enabled = Column(Boolean, nullable=False, default=True, server_default="true")
    # Quiet hours, on the user's own clock. What comes up inside them waits and
    # is sent afterwards (`services.quiet_hours`). Equal hours mean all day.
    quiet_hours_enabled = Column(Boolean, nullable=False, default=True, server_default="true")
    quiet_start_hour = Column(Integer, nullable=False, default=22, server_default="22")
    quiet_end_hour = Column(Integer, nullable=False, default=8, server_default="8")
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)


class TaxFolderChoice(Base):
    """One answer in a year's tax folder: keep this line, leave it out, or its paper arrived.

    The folder is worked out from the ledger on the client; `key` names a line
    in it (`g:tuition:penn state`, `i:interest:tx:41`, `d:w2:philips`). No row
    means the app's own suggestion stands. A key may outlive the transaction
    it names, which is harmless: nothing looks it up any more.
    """

    __tablename__ = "tax_folder_choices"
    # The unique index also serves the only read, by user and year.
    __table_args__ = (UniqueConstraint("user_id", "year", "key", name="uq_tax_folder_choice"),)

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    year = Column(Integer, nullable=False)
    key = Column(String(200), nullable=False)
    value = Column(Boolean, nullable=False)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)
