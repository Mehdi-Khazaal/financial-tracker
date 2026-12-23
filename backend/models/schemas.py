import re

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from typing import Annotated, Optional, Literal, List
from decimal import Decimal
from datetime import datetime, date


# The one definition of a recurring cadence. Create and update must share it —
# when update accepted a bare `str`, a PATCH could set a period no scheduler
# understood, `_next_date` returned the date unchanged, and `process-due`
# re-materialized the same transaction (and re-adjusted the balance) on every
# run. Anything that widens this set must widen `services.recurring_schedule`
# in the same change.
RecurringPeriod = Literal["weekly", "biweekly", "monthly", "quarterly", "yearly"]
# Must stay in step with `services.recurring_groups.GROUPS`.
RecurringGroupKey = Literal[
    "housing", "utilities", "phone_internet", "insurance", "subscriptions",
    "loans_cards", "transport", "healthcare", "other", "income",
]


# ─── Account ─────────────────────────────────────────────────────────────────
# `capital`: a Roth IRA, 401(k) or similar, tracked by what was put in rather
# than what it is worth. Counted in net worth, never spendable; see
# `services.investment_accounts`. `investment` is the older brokerage-cash type
# whose holdings live on Portfolio, and is left out of net worth.
AccountType = Literal["checking", "savings", "credit_card", "cash", "investment", "capital"]
# Must stay in step with `services.investment_accounts.KIND_LABELS`.
InvestmentKind = Literal["roth_ira", "traditional_ira", "401k", "brokerage"]


class AccountBase(BaseModel):
    name: str
    type: AccountType
    balance: Decimal = Decimal("0")
    credit_limit: Optional[Decimal] = None
    currency: str = "USD"
    investment_kind: Optional[InvestmentKind] = None

    @model_validator(mode="after")
    def _kind_belongs_to_capital(self):
        # Response models validate stored rows too, so a capital row missing
        # its kind still serializes; the create schema below insists on one.
        if self.type != "capital" and self.investment_kind is not None:
            raise ValueError("Only an investment account has an account kind")
        return self

class AccountCreate(AccountBase):
    @model_validator(mode="after")
    def _capital_needs_a_kind(self):
        if self.type == "capital" and self.investment_kind is None:
            raise ValueError("Choose what kind of investment account this is")
        return self

class AccountUpdate(BaseModel):
    name: Optional[str] = None
    type: Optional[str] = None
    credit_limit: Optional[Decimal] = None
    currency: Optional[str] = None
    investment_kind: Optional[InvestmentKind] = None

class AccountResponse(AccountBase):
    model_config = ConfigDict(from_attributes=True)

    id: int
    user_id: int
    # Cash in this account that a card is owed for something a goal paid for.
    # It is not free: available to spend and emergency cash leave it out.
    held_for_cards: Decimal = Decimal("0")
    # A connection feeds this account, so purchases arrive on their own.
    bank_linked: bool = False
    created_at: datetime
    updated_at: datetime


# ─── Category ─────────────────────────────────────────────────────────────────
# `investment` is the third type, for a purchase that bought something the user
# still holds — gold, a stock. The frontend's `classifyTransaction` reads it and
# keeps such transactions out of spending entirely, so the money is not counted
# as consumed.
#
# This alias is shared by every category schema on purpose. `CategoryResponse`
# extends `CategoryBase`, so a type accepted on write but missing here would not
# merely reject the write — it would make an existing row unserializable and
# take down `GET /categories` for the whole account.
# `transfer`: money moving between the user's own accounts (a card payment from
# checking, a move to savings). Never income or spending; see
# `services.classification`.
CategoryType = Literal["income", "expense", "investment", "transfer"]

# Colour is validated by *shape*, not against a palette.
#
# The frontend offers ten preset swatches, but the eighteen categories seeded
# at signup use six entirely different values — the two sets do not overlap at
# all. An allowlist of the presets would therefore reject every default
# category the moment anything touched it, so the rule is "a real hex colour"
# rather than "one of ours". That still stops the arbitrary strings the column
# used to accept, which reached a `style` attribute unchecked.
HEX_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")

MAX_CATEGORY_NAME = 100


def _validate_category_name(value: str) -> str:
    """Trim, then require something to be left.

    Trimming is normalization, not a rename: " groceries " and "groceries" are
    the same category to a person, and storing the padded form would make the
    duplicate check depend on invisible characters.
    """
    trimmed = value.strip()
    if not trimmed:
        raise ValueError("Category name is required")
    if len(trimmed) > MAX_CATEGORY_NAME:
        raise ValueError(f"Category name must be at most {MAX_CATEGORY_NAME} characters")
    return trimmed


def _validate_category_color(value: str) -> str:
    if not HEX_COLOR.match(value or ""):
        raise ValueError("Color must be a hex value like #5b8fff")
    return value.lower()


class CategoryBase(BaseModel):
    name: str
    type: CategoryType
    color: str = "#5b8fff"

    @field_validator("name")
    @classmethod
    def name_is_present(cls, value: str) -> str:
        return _validate_category_name(value)

    @field_validator("color")
    @classmethod
    def color_is_hex(cls, value: str) -> str:
        return _validate_category_color(value)

class CategoryCreate(CategoryBase):
    pass

class CategoryUpdate(BaseModel):
    name: Optional[str] = None
    # Type is accepted by the schema for backwards compatibility but the UI
    # does not offer it: retyping a category moves it between semantic
    # populations and silently rewrites history — an `investment` category
    # flipped to `expense` reclassifies every past purchase filed under it as
    # spending. See `classifyTransaction`.
    type: Optional[CategoryType] = None
    color: Optional[str] = None

    @field_validator("name")
    @classmethod
    def name_is_present(cls, value: Optional[str]) -> Optional[str]:
        return None if value is None else _validate_category_name(value)

    @field_validator("color")
    @classmethod
    def color_is_hex(cls, value: Optional[str]) -> Optional[str]:
        return None if value is None else _validate_category_color(value)

class CategoryResponse(CategoryBase):
    model_config = ConfigDict(from_attributes=True)

    id: int
    user_id: Optional[int]
    is_system: bool
    created_at: datetime


# ─── Transaction ──────────────────────────────────────────────────────────────
class TransactionBase(BaseModel):
    account_id: int
    category_id: Optional[int] = None
    amount: Decimal
    description: Optional[str] = None
    transaction_date: date
    note: Optional[str] = Field(default=None, max_length=500)

class TransactionCreate(TransactionBase):
    # Collections to put the new transaction in (a trip, a holiday...).
    collection_ids: List[int] = Field(default_factory=list, max_length=50)

class TransactionUpdate(BaseModel):
    account_id: Optional[int] = None
    category_id: Optional[int] = None
    amount: Optional[Decimal] = None
    description: Optional[str] = None
    transaction_date: Optional[date] = None
    # True or false marks it a one-off or routine; null hands it back to the rule.
    one_off: Optional[bool] = None
    # An empty note clears it.
    note: Optional[str] = Field(default=None, max_length=500)

class TransactionSplitOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    category_id: Optional[int] = None
    amount: Decimal
    note: Optional[str] = None


class TransactionSplitIn(BaseModel):
    category_id: int
    amount: Decimal
    note: Optional[str] = Field(default=None, max_length=200)


class TransactionSplitsUpdate(BaseModel):
    splits: List[TransactionSplitIn] = Field(min_length=2, max_length=20)


class PaidFromOut(BaseModel):
    """A goal that paid for (part of) a purchase."""

    spend_id: int
    goal_id: int
    goal_name: str
    amount: Decimal
    refunded: Decimal = Decimal("0")
    needs_review: bool = False


class RefundOfOut(BaseModel):
    """A goal-paid purchase this refund belongs to."""

    refund_id: int
    spend_id: int
    goal_id: int
    goal_name: str
    amount: Decimal


class TransactionResponse(TransactionBase):
    model_config = ConfigDict(from_attributes=True)

    id: int
    user_id: int
    created_at: datetime

    # Merchant identity, so the client groups on the same answer the backend
    # computed instead of re-deriving it from the description. Only these
    # three are exposed: the rest of the Plaid metadata is not needed for
    # rendering and would bloat a list response that can carry 1000 rows.
    # Null on rows written before Phase 5A, until the backfill has run — the
    # client falls back to local normalization for those.
    merchant_key: Optional[str] = None
    plaid_merchant_name: Optional[str] = None
    plaid_merchant_entity_id: Optional[str] = None
    category_source: Optional[str] = None
    one_off: Optional[bool] = None
    # Empty unless the amount is filed across several categories.
    splits: List[TransactionSplitOut] = []
    # The collections (trip, holiday...) this transaction is part of.
    collection_ids: List[int] = []
    tags: List[str] = []
    # "rule" when one of the user's rules chose the name shown; the bank's own
    # name is then in `original_description`.
    description_source: Optional[str] = None
    original_description: Optional[str] = None
    paid_from: List[PaidFromOut] = []
    refund_of: List[RefundOfOut] = []


class TransactionTagsUpdate(BaseModel):
    tags: List[str] = Field(default_factory=list, max_length=50)


class TransactionCollectionsUpdate(BaseModel):
    collection_ids: List[int] = Field(default_factory=list, max_length=50)


# ─── Transfer ─────────────────────────────────────────────────────────────────
class TransferBase(BaseModel):
    from_account_id: int
    to_account_id: int
    amount: Decimal
    note: Optional[str] = None
    transfer_date: date

class TransferCreate(TransferBase):
    # Into a capital account only: the tax year the deposit counts for. Left
    # out, it is the year of `transfer_date`.
    contribution_year: Optional[int] = None

class TransferResponse(TransferBase):
    model_config = ConfigDict(from_attributes=True)

    id: int
    user_id: int
    created_at: datetime
    contribution_year: Optional[int] = None
    source_transaction_id: Optional[int] = None



# ─── Transfer suggestions ─────────────────────────────────────────────────────
class TransferSuggestionResponse(BaseModel):
    transaction_ids: List[int]
    # `investment-deposit`: a bank withdrawal that looks like money sent to one
    # of the user's capital accounts; `to_account_id` names that account.
    reason: Literal["pair", "card-payment", "bank-category", "investment-deposit"]
    detail: str
    amount: Decimal
    date: date
    from_account_id: Optional[int] = None
    to_account_id: Optional[int] = None
    descriptions: List[str] = []
    # `investment-deposit` only: the tax years it may count for, newest first.
    years: List[int] = []


class MarkTransferRequest(BaseModel):
    transaction_ids: List[int] = Field(min_length=1, max_length=500)


class MarkTransferResponse(BaseModel):
    updated: int
    category_id: int

# ─── Asset ────────────────────────────────────────────────────────────────────
Metal = Literal["gold", "silver"]
# Gross weight of one unit, in grams. 50 kg is far beyond any bar a person holds.
MetalWeight = Annotated[Decimal, Field(gt=0, le=50000)]
# Share of the weight that is the metal: 0.9999 for 24k, 0.9167 for 22k, 0.75 for 18k.
MetalPurity = Annotated[Decimal, Field(gt=0, le=1)]


class AssetBase(BaseModel):
    name: str
    type: str
    asset_class: Literal["investment", "physical"] = "physical"
    quantity: Optional[Decimal] = None
    value_per_unit: Optional[Decimal] = None
    total_value: Decimal
    currency: str = "USD"
    purchase_date: Optional[date] = None
    metal: Optional[Metal] = None
    weight_grams: Optional[MetalWeight] = None
    purity: Optional[MetalPurity] = None

    @model_validator(mode="after")
    def metal_fields_come_together(self):
        given = [self.metal is not None, self.weight_grams is not None, self.purity is not None]
        if any(given) and not all(given):
            raise ValueError("Metal pricing needs the metal, the weight and the purity together.")
        return self

class AssetCreate(AssetBase):
    pass

class AssetUpdate(BaseModel):
    name: Optional[str] = None
    type: Optional[str] = None
    asset_class: Optional[str] = None
    quantity: Optional[Decimal] = None
    value_per_unit: Optional[Decimal] = None
    total_value: Optional[Decimal] = None
    currency: Optional[str] = None
    purchase_date: Optional[date] = None
    # Send null for all three to stop pricing a holding by its metal.
    metal: Optional[Metal] = None
    weight_grams: Optional[MetalWeight] = None
    purity: Optional[MetalPurity] = None

class AssetResponse(AssetBase):
    model_config = ConfigDict(from_attributes=True)

    id: int
    user_id: int
    created_at: datetime
    updated_at: datetime



class HoldingValueResponse(BaseModel):
    """One holding valued with the stored market price, or its recorded value."""

    asset_id: int
    current_value: Decimal
    recorded_value: Decimal
    # Null when the holding has no market price: its change is unknown, not zero.
    change_since_recorded: Optional[Decimal] = None
    price_per_unit: Optional[Decimal] = None
    # "metal": priced from its fine weight at the metal's price.
    source: Literal["market", "metal", "recorded"]
    priced_at: Optional[datetime] = None
    # The metal's price per troy ounce, for a holding priced by its metal.
    spot_price: Optional[Decimal] = None


class HoldingsValuationResponse(BaseModel):
    total: Decimal
    recorded_total: Decimal
    priced_count: int
    # When the oldest price in use was fetched.
    as_of: Optional[datetime] = None
    # True when old prices were served and a refresh is running behind them.
    refreshing: bool = False
    holdings: List[HoldingValueResponse]


class MetalPriceResponse(BaseModel):
    metal: Literal["gold", "silver"]
    # US dollars per troy ounce.
    price: Decimal
    fetched_at: datetime


class MetalHistoryPoint(BaseModel):
    month: str
    # US dollars per troy ounce at the month's end (the latest for this month).
    price: Decimal

# ─── Savings Goal ─────────────────────────────────────────────────────────────
class SavingsGoalBase(BaseModel):
    name: str
    target_amount: Decimal
    account_id: Optional[int] = None
    deadline: Optional[date] = None
    is_emergency_fund: bool = False
    # The trip (or any collection) this goal is for. One goal per collection.
    collection_id: Optional[int] = None

class SavingsGoalCreate(SavingsGoalBase):
    pass

class GoalOrderRequest(BaseModel):
    """Every one of the user's goals, first-funded first."""

    goal_ids: List[int] = Field(min_length=1, max_length=200)


class SavingsGoalUpdate(BaseModel):
    name: Optional[str] = None
    target_amount: Optional[Decimal] = None
    account_id: Optional[int] = None
    deadline: Optional[date] = None
    is_emergency_fund: Optional[bool] = None
    collection_id: Optional[int] = None

# ─── Recurring Transaction ────────────────────────────────────────────────────
class RecurringTransactionBase(BaseModel):
    account_id: int
    category_id: Optional[int] = None
    amount: Decimal
    description: Optional[str] = None
    period: RecurringPeriod
    next_date: date
    # The day of the month it falls on. Left out, it is the day of `next_date`;
    # 31 with a `next_date` of Feb 28 means the last day of every month.
    anchor_day: Optional[int] = Field(default=None, ge=1, le=31)
    is_variable: bool = False

class RecurringTransactionCreate(RecurringTransactionBase):
    # Omitted → chosen automatically from the category and merchant.
    group_key: Optional[RecurringGroupKey] = None

class RecurringTransactionUpdate(BaseModel):
    account_id: Optional[int] = None
    category_id: Optional[int] = None
    amount: Optional[Decimal] = None
    description: Optional[str] = None
    period: Optional[RecurringPeriod] = None
    next_date: Optional[date] = None
    anchor_day: Optional[int] = Field(default=None, ge=1, le=31)
    is_active: Optional[bool] = None
    is_variable: Optional[bool] = None
    group_key: Optional[RecurringGroupKey] = None

class RecurringTransactionResponse(RecurringTransactionBase):
    model_config = ConfigDict(from_attributes=True)

    id: int
    user_id: int
    is_active: bool
    is_variable: bool
    created_at: datetime
    group_key: Optional[str] = None
    source: Optional[str] = None
    last_paid_date: Optional[date] = None
    last_paid_amount: Optional[Decimal] = None
    previous_amount: Optional[Decimal] = None
    amount_changed_on: Optional[date] = None


class RecurringBillOut(RecurringTransactionResponse):
    group_label: str
    account_name: Optional[str] = None
    category_name: Optional[str] = None
    # Bank-linked: marked paid from imported charges, never posted by the app.
    linked: bool
    status: str
    status_label: str
    days_until: int
    monthly_amount: Decimal
    paid_this_month: Decimal
    remaining_this_month: Decimal


class RecurringGroupOut(BaseModel):
    key: str
    label: str
    monthly_total: Decimal
    paid_this_month: Decimal
    remaining_this_month: Decimal
    bills: list[RecurringBillOut]


class RecurringUpcomingOut(BaseModel):
    id: int
    name: str
    amount: Decimal
    due_date: date
    days_until: int
    group_key: str
    is_variable: bool
    linked: bool
    account_name: Optional[str] = None


class RecurringSuggestionOut(BaseModel):
    identity: str
    name: str
    amount: Decimal
    period: RecurringPeriod
    next_date: date
    last_date: date
    is_variable: bool
    is_income: bool
    group_key: str
    group_label: str
    account_id: int
    account_name: Optional[str] = None
    category_id: Optional[int] = None
    occurrences: int
    confidence: str
    reasons: list[str]
    min_amount: Decimal
    max_amount: Decimal
    monthly_amount: Decimal


class RecurringGroupOption(BaseModel):
    key: str
    label: str


class RecurringOverviewOut(BaseModel):
    month: str
    today: date
    # Expenses only: paid so far this calendar month plus what is still due.
    expected_this_month: Decimal
    paid_this_month: Decimal
    remaining_this_month: Decimal
    # Every active bill normalised to a month — the steady-state figure.
    typical_monthly: Decimal
    income_expected_this_month: Decimal
    income_typical_monthly: Decimal
    bill_count: int
    groups: list[RecurringGroupOut]
    income: list[RecurringBillOut]
    paused: list[RecurringBillOut]
    upcoming: list[RecurringUpcomingOut]
    suggestions: list[RecurringSuggestionOut]
    group_options: list[RecurringGroupOption]


class ConfirmSuggestionRequest(BaseModel):
    identity: str = Field(min_length=1, max_length=200)
    group_key: Optional[RecurringGroupKey] = None
    name: Optional[str] = Field(default=None, max_length=120)


class DismissSuggestionRequest(BaseModel):
    identity: str = Field(min_length=1, max_length=200)

class LogVariableRecurringRequest(BaseModel):
    amount: Decimal
    transaction_date: Optional[date] = None


class AllocationResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    account_id: int
    account_name: str
    amount: Decimal

class AllocationItem(BaseModel):
    account_id: int
    amount: Decimal

class SetAllocationsRequest(BaseModel):
    allocations: list[AllocationItem]

class SavingsGoalResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    user_id: int
    name: str
    target_amount: Decimal
    deadline: Optional[date] = None
    is_emergency_fund: bool = False
    priority: Optional[int] = None
    created_at: datetime
    allocations: list[AllocationResponse] = []
    # What is set aside now. The same figure as `set_aside_amount`, kept under
    # its first name for older copies of the app.
    current_amount: Decimal = Decimal("0")
    set_aside_amount: Decimal = Decimal("0")
    # Paid from the goal so far, refunds taken off.
    used_amount: Decimal = Decimal("0")
    # What counts toward the target: used and set aside, or for an emergency
    # fund only what is set aside, since money used must be put back.
    progress_amount: Decimal = Decimal("0")
    remaining_amount: Decimal = Decimal("0")
    # How many purchases it has paid for, and how many changed since.
    spend_count: int = 0
    review_count: int = 0
    archived_at: Optional[datetime] = None
    collection_id: Optional[int] = None
    collection_name: Optional[str] = None
    collection_emoji: Optional[str] = None
    # What the linked collection cost in total, refunds taken off.
    collection_total: Optional[Decimal] = None
    card_holds: list["CardHoldOut"] = []
    refund_suggestions: list["RefundSuggestionOut"] = []


class CardHoldOut(BaseModel):
    """Money used from the goal that a card still has to be paid with."""

    card_account_id: int
    card_name: str
    amount: Decimal
    # The part of it sitting in checking or cash, which available to spend
    # already leaves out.
    spendable_amount: Decimal = Decimal("0")


class RefundSuggestionOut(BaseModel):
    """Money back from a shop a goal paid. Nothing changes until it is confirmed."""

    transaction_id: int
    description: str
    date: date
    amount: Decimal
    spend_id: int
    goal_id: int
    goal_name: str
    purchase_description: str
    purchase_date: date
    # Same shop, as opposed to one the user could pick themselves.
    likely: bool = True


class SpendSourceIn(BaseModel):
    account_id: int
    amount: Decimal = Field(gt=0, le=1_000_000_000, decimal_places=2)


class GoalSpendRequest(BaseModel):
    """Pay for a purchase already in the ledger from a goal.

    Left out, `amount` is the whole purchase and `sources` come from what the
    goal has set aside.
    """

    transaction_id: int
    amount: Optional[Decimal] = Field(default=None, gt=0, le=1_000_000_000, decimal_places=2)
    sources: Optional[list[SpendSourceIn]] = Field(default=None, max_length=50)


class GoalRefundRequest(BaseModel):
    transaction_id: int
    amount: Optional[Decimal] = Field(default=None, gt=0, le=1_000_000_000, decimal_places=2)


class CardPaidRequest(BaseModel):
    card_account_id: int
    paid: bool = True


class ReturnedOut(BaseModel):
    """Money going back to being set aside, and what could not."""

    account_id: Optional[int] = None
    account_name: str
    restored: Decimal
    not_restored: Decimal


class GoalSpendResult(BaseModel):
    goal: SavingsGoalResponse
    transaction: Optional[TransactionResponse] = None
    restored: Decimal = Decimal("0")
    not_restored: Decimal = Decimal("0")
    returns: list[ReturnedOut] = []


class SpendSourceOut(BaseModel):
    account_id: Optional[int] = None
    account_name: str
    amount: Decimal


class SpendRefundOut(BaseModel):
    refund_id: int
    transaction_id: int
    description: str
    date: date
    amount: Decimal


class GoalSpendOut(BaseModel):
    """One purchase in a goal's history."""

    spend_id: int
    transaction_id: int
    description: str
    date: date
    account_name: str
    purchase_amount: Decimal
    amount: Decimal
    refunded: Decimal
    sources: list[SpendSourceOut]
    refunds: list[SpendRefundOut]
    card_hold: Decimal
    needs_review: bool


# ─── Loan ─────────────────────────────────────────────────────────────────────
class SpendFromGoalRequest(BaseModel):
    """A purchase typed by hand, on an account no bank feeds."""

    account_id: int
    amount: Decimal = Field(le=1_000_000_000, decimal_places=2)
    description: Optional[str] = Field(default=None, max_length=500)
    transaction_date: date
    category_id: Optional[int] = None
    # Left out, all of it comes from what is set aside in `account_id`.
    sources: Optional[list[SpendSourceIn]] = Field(default=None, max_length=50)


class LoanCreate(BaseModel):
    borrower_name: str
    amount: Decimal
    note: Optional[str] = None
    loan_date: date
    due_date: Optional[date] = None

class LoanUpdate(BaseModel):
    borrower_name: Optional[str] = None
    amount: Optional[Decimal] = None
    amount_repaid: Optional[Decimal] = None
    note: Optional[str] = None
    due_date: Optional[date] = None
    status: Optional[str] = None

class LoanResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    user_id: int
    borrower_name: str
    amount: Decimal
    amount_repaid: Decimal
    note: Optional[str] = None
    loan_date: date
    due_date: Optional[date] = None
    status: str
    created_at: datetime
    updated_at: datetime


# ============ PREFERENCES ============
class PreferencesUpdate(BaseModel):
    """A partial update. Unknown keys are rejected, not ignored.

    `extra="forbid"` is the point of this class. A client sending
    `automatic_categorisation_enabled` — or a field from a newer build — gets a
    422 telling it so, rather than a 200 that silently changed nothing and
    looks exactly like success.

    Every field is optional so a caller can send only what it is changing;
    `exclude_unset=True` in the router is what makes "absent" mean "leave it
    alone" rather than "set it to null".
    """

    model_config = ConfigDict(extra="forbid")

    automatic_categorization_enabled: Optional[bool] = None
    bill_reminders_enabled: Optional[bool] = None
    budget_alerts_enabled: Optional[bool] = None
    low_balance_alerts_enabled: Optional[bool] = None
    weekly_summary_enabled: Optional[bool] = None
    sync_alerts_enabled: Optional[bool] = None
    connection_alerts_enabled: Optional[bool] = None
    goal_alerts_enabled: Optional[bool] = None
    idle_cash_alerts_enabled: Optional[bool] = None
    # Kept on the paycheck plan; refused when there is no plan.
    payday_alerts_enabled: Optional[bool] = None
    quiet_hours_enabled: Optional[bool] = None
    quiet_start_hour: Optional[int] = Field(default=None, ge=0, le=23)
    quiet_end_hour: Optional[int] = Field(default=None, ge=0, le=23)
    # Money: a decimal, never a float. Zero means "only when overdrawn".
    low_balance_threshold: Optional[Decimal] = Field(default=None, ge=0, le=Decimal("9999999999999.99"))


class PreferencesResponse(BaseModel):
    """What the user chose, and what it currently amounts to.

    The two differ only when a deployment-level switch overrides the stored
    value. Exposing both is what lets Settings say "unavailable right now"
    honestly instead of showing a switch that does nothing when pressed.
    """

    automatic_categorization_enabled: bool
    # Read-only: `stored AND AUTO_CATEGORIZE`. Never writable — see
    # `routers/preferences.py`.
    automatic_categorization_effective: bool
    bill_reminders_enabled: bool
    budget_alerts_enabled: bool
    low_balance_alerts_enabled: bool
    low_balance_threshold: Decimal
    weekly_summary_enabled: bool
    sync_alerts_enabled: bool
    connection_alerts_enabled: bool
    goal_alerts_enabled: bool
    idle_cash_alerts_enabled: bool
    # Null without a paycheck plan: there is no payday to announce.
    payday_alerts_enabled: Optional[bool]
    quiet_hours_enabled: bool
    quiet_start_hour: int
    quiet_end_hour: int

    model_config = ConfigDict(from_attributes=True)
