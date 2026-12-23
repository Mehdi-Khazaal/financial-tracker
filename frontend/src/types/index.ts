/** What kind of `capital` account it is. The IRA kinds share one yearly limit. */
export type InvestmentKind = 'roth_ira' | 'traditional_ira' | '401k' | 'brokerage';

export interface Account {
  id: number;
  user_id: number;
  name: string;
  /**
   * `capital`: a Roth IRA, 401(k) or similar, tracked by what was put in, not
   * what it is worth. Counted in net worth, never spendable. `investment` is
   * the older brokerage-cash type whose holdings live on Portfolio.
   */
  type: 'checking' | 'savings' | 'credit_card' | 'cash' | 'investment' | 'capital';
  balance: number;
  credit_limit: number | null;
  currency: string;
  /** Set on `capital` accounts only. */
  investment_kind?: InvestmentKind | null;
  /** Cash used from goals that a credit card still has to be paid with. */
  held_for_cards?: number | string;
  /** Purchases on it arrive from the bank by themselves. */
  bank_linked?: boolean;
  created_at: string;
  updated_at: string;
}

// ── Investment (capital) accounts ────────────────────────────────────────────
// See `backend/services/investment_accounts.py`. Money is strings from the API.
export interface InvestmentPosition { symbol: string; amount: number | string; }

export interface InvestmentPace {
  per: 'paycheck' | 'month';
  amount: number | string;
  count: number;
}

/** One tax year's IRA contribution meter. */
export interface InvestmentLimitYear {
  year: number;
  limit: number | string;
  /** The limit for this year is not published in the app yet; the latest known one is used. */
  limit_estimated: boolean;
  contributed: number | string;
  remaining: number | string;
  over: number | string;
  deadline: string;
  days_left: number;
  pace: InvestmentPace | null;
}

/** A deposit (positive) or withdrawal (negative). */
export interface InvestmentMovement {
  transfer_id: number;
  date: string;
  amount: number | string;
  other_account_id: number;
  other_account_name: string;
  /** Deposits only: the tax year it counts for, and the years it may count for. */
  year: number | null;
  years: number[];
  from_bank_row: boolean;
  note: string | null;
}

export interface InvestmentTrade { id: number; symbol: string; amount: number | string; traded_on: string; }

/** 401(k) money straight from a paycheck (`own`) or the employer's match. */
export type PayrollKind = 'own' | 'employer';
export interface PayrollContribution { id: number; date: string; amount: number | string; kind: PayrollKind; }

/** A bank withdrawal that looks like money sent to this account. */
export interface InvestmentDepositCandidate {
  transaction_id: number;
  date: string;
  amount: number | string;
  account_id: number;
  account_name: string;
  description: string;
  years: number[];
}

export interface InvestmentSummary {
  account_id: number;
  name: string;
  kind: InvestmentKind | null;
  kind_label: string;
  put_in: number | string;
  /** Typed in when the account was added: money put in before Fintrack knew. */
  before_tracking: number | string;
  positions: InvestmentPosition[];
  invested: number | string;
  cash: number | string;
  idle_cash_since: string | null;
  limit_years: InvestmentLimitYear[];
  movements: InvestmentMovement[];
  trades: InvestmentTrade[];
  deposits_to_add: InvestmentDepositCandidate[];
  payroll?: PayrollContribution[];
}

export interface Category {
  id: number;
  user_id: number | null;
  name: string;
  /** `transfer`: money moving between your own accounts — never income or spending. */
  type: 'income' | 'expense' | 'investment' | 'transfer';
  color: string;
  is_system: boolean;
  created_at: string;
}

export interface Transaction {
  id: number;
  user_id: number;
  account_id: number;
  category_id: number | null;
  amount: number;
  description: string | null;
  transaction_date: string;
  created_at: string;
  /**
   * Merchant identity resolved by the backend. Null on rows written before
   * the Phase 5A migration and on any row the backfill has not reached, which
   * is why `merchantIdentity` still falls back to local normalization.
   */
  merchant_key?: string | null;
  /** Plaid's stable merchant id. Takes precedence over `merchant_key`. */
  plaid_merchant_entity_id?: string | null;
  /** Plaid's cleaned merchant name, when the bank row was enriched. */
  plaid_merchant_name?: string | null;
  /**
   * How the amount is filed when it spans categories. Empty for most rows.
   * Lines add up to `amount` exactly and carry its sign; the parent's own
   * `category_id` is the largest line's, so split-unaware code still files
   * the whole amount somewhere sensible.
   */
  splits?: TransactionSplit[];
  /** How `category_id` was set: "user" | "merchant_history" | "plaid_pfc". */
  category_source?: string | null;
  /** The user's call: true a big one-off, false routine, null left to the rule. */
  one_off?: boolean | null;
  note?: string | null;
  tags?: string[];
  /** "rule" when one of the user's rules chose the name shown. */
  description_source?: string | null;
  /** The bank's own text for the transaction. */
  original_description?: string | null;
  /** Collections (a trip, a holiday...) this transaction is part of. */
  collection_ids?: number[];
  /** Goals this purchase was paid from. */
  paid_from?: PaidFrom[];
  /** Goal-paid purchases this money back belongs to. */
  refund_of?: RefundOf[];
}

export interface TagCount { name: string; count: number; }

export interface RefundRow {
  id: number;
  description: string | null;
  amount: string;
  transaction_date: string;
  account_id: number | null;
}

/** A refund the user is waiting for. */
export interface ExpectedRefund {
  id: number;
  amount: string;
  expected_by: string | null;
  /** Past `expected_by` with no sign of the money. */
  late: boolean;
  purchase: RefundRow;
  /** The deposit that looks like it, for the user to confirm. */
  arrived: RefundRow | null;
}

export interface PaidFrom {
  spend_id: number;
  goal_id: number;
  goal_name: string;
  amount: number | string;
  refunded: number | string;
  /** The purchase changed after the goal paid for it. */
  needs_review: boolean;
}

export interface RefundOf {
  refund_id: number;
  spend_id: number;
  goal_id: number;
  goal_name: string;
  amount: number | string;
}

export interface Transfer {
  id: number;
  user_id: number;
  from_account_id: number;
  to_account_id: number;
  amount: number;
  note: string | null;
  transfer_date: string;
  created_at: string;
}

export interface Asset {
  id: number;
  user_id: number;
  name: string;
  type: string;
  asset_class: 'investment' | 'physical';
  quantity: number | null;
  value_per_unit: number | null;
  total_value: number;
  currency: string;
  purchase_date: string | null;
  /** With weight and purity set, the piece is valued by its metal at today's price. */
  metal?: 'gold' | 'silver' | null;
  /** Gross weight of one unit, in grams. */
  weight_grams?: number | string | null;
  /** Share of the weight that is the metal, 0–1. */
  purity?: number | string | null;
  created_at: string;
  updated_at: string;
}

// ── Paycheck plan ────────────────────────────────────────────────────────────
// Money arrives from the API as decimal strings.
export type Money = number | string;

export interface PaycheckSource {
  merchant_key: string;
  name: string;
}

/** Goes to a goal or into a retirement account, exactly one of the two. */
export interface PaycheckLine {
  id: number;
  goal_id: number | null;
  investment_account_id?: number | null;
  /** The goal's name, or the retirement account's. */
  goal_name: string;
  amount: Money;
  account_id: number | null;
  account_name: string | null;
}

export interface PaycheckSourceSuggestion extends PaycheckSource {
  count: number;
  typical_amount: Money;
  gap_days: number;
  last_on?: string;
}

/** One open tax year of a retirement account a line can fund. */
export interface PlanTargetYear {
  year: number;
  limit_estimated: boolean;
  remaining: Money;
  over: Money;
  deadline: string;
  /** Per payday, to use the room by the deadline. */
  suggested: Money | null;
  paydays_left: number | null;
}

export interface PlanTarget {
  account_id: number;
  name: string;
  kind_label: string;
  /** Oldest first; two between January 1 and April 15; none without a limit. */
  years: PlanTargetYear[];
}

export interface PaydayLine extends PaycheckLine {
  done: boolean;
  set_aside: boolean;
  /** The payday it was ticked for, which is what undoing it names. */
  ticked_on?: string | null;
  /** Retirement lines: recorded into the account since this payday. */
  deposited?: Money;
}

export interface Payday {
  date: string;
  amount: Money;
  deposits: { name: string; amount: Money; account_id: number }[];
  next_payday: string;
  bills: { name: string; amount: Money; date: string; paid: boolean; overdue?: boolean }[];
  bills_total: Money;
  lines: PaydayLine[];
  planned_total: Money;
  free: Money;
}

export interface PaycheckPlan {
  /** True once at least one paycheck source is chosen. */
  configured: boolean;
  notify: boolean;
  sources: PaycheckSource[];
  lines: PaycheckLine[];
  suggested_sources: PaycheckSourceSuggestion[];
  /** Usual days between paydays. */
  gap_days: number;
  paydays_per_month: Money;
  latest: Payday | null;
  /** The payday whose Dashboard card was put away. */
  dismissed_payday?: string | null;
  /** Regular deposits the plan has not heard about: perhaps a new job. */
  new_payers?: PaycheckSourceSuggestion[];
  /** Paycheck sources that have not paid for about 45 days. */
  quiet_payers?: (PaycheckSource & { last_on: string | null })[];
  investment_targets?: PlanTarget[];
}

export type PayerAnswer = 'paycheck' | 'not_paycheck' | 'retire' | 'keep';

export interface PaycheckPlanInput {
  sources: PaycheckSource[];
  lines: (
    | { goal_id: number; amount: number; account_id: number | null }
    | { investment_account_id: number; amount: number }
  )[];
  notify: boolean;
  /** Payers just unticked, so they are not asked about again. */
  not_paychecks?: PaycheckSource[];
}

/** A row or pair the server thinks is a move between the user's own accounts. */
export interface TransferSuggestion {
  transaction_ids: number[];
  /** `investment-deposit`: money sent to a Roth IRA or other capital account, named by `to_account_id`. */
  reason: 'pair' | 'card-payment' | 'bank-category' | 'investment-deposit';
  detail: string;
  amount: number | string;
  date: string;
  from_account_id: number | null;
  to_account_id: number | null;
  descriptions: string[];
  /** `investment-deposit` only: the tax years it may count for, newest first. */
  years?: number[];
}

/** A card payment or transfer a bank has that the ledger does not (see `GET /plaid/missing-transfers`). */
export interface MissingTransfer {
  plaid_transaction_id: string;
  account_id: number;
  account_name: string;
  date: string;
  amount: number | string;
  description: string;
}

export interface MissingTransfers {
  rows: MissingTransfer[];
  /** Banks that could not be asked; their rows are not in `rows`. */
  unavailable: string[];
}

/** One holding as `GET /assets/valuations` values it. Money arrives as decimal strings. */
export interface HoldingValue {
  asset_id: number;
  current_value: number | string;
  recorded_value: number | string;
  /** Null when unpriced: the change is unknown, not zero. */
  change_since_recorded: number | string | null;
  price_per_unit: number | string | null;
  source: 'market' | 'metal' | 'recorded';
  priced_at: string | null;
  /** The metal's price per troy ounce, for a piece priced by its metal. */
  spot_price?: number | string | null;
}

export interface MetalPrice {
  metal: 'gold' | 'silver';
  /** US dollars per troy ounce. */
  price: number | string;
  fetched_at: string;
}

/** A metal's price per troy ounce at a month's end (the latest, for this month). */
export interface MetalHistoryPoint {
  month: string;
  price: number | string;
}

export interface HoldingsValuation {
  total: number | string;
  recorded_total: number | string;
  priced_count: number;
  /** When the oldest price in use was fetched. */
  as_of: string | null;
  /** True when stored prices were served and a refresh is running behind them. */
  refreshing: boolean;
  holdings: HoldingValue[];
}

export interface GoalAllocation {
  id: number;
  account_id: number;
  account_name: string;
  amount: number;
}

export interface SavingsGoal {
  id: number;
  user_id: number;
  name: string;
  target_amount: number;
  deadline: string | null;
  /** Its money is emergency cover; every other goal's is promised elsewhere. */
  is_emergency_fund?: boolean;
  /** 1 is funded first. */
  priority?: number | null;
  created_at: string;
  allocations: GoalAllocation[];
  /** What is set aside now; the first name of `set_aside_amount`. */
  current_amount: number;
  // Read these through `goalMoney`: a copy saved on the device before goals
  // could be spent from does not have them.
  set_aside_amount?: number | string;
  /** Paid from the goal so far, refunds taken off. */
  used_amount?: number | string;
  progress_amount?: number | string;
  remaining_amount?: number | string;
  spend_count?: number;
  /** Purchases that changed after the goal paid for them. */
  review_count?: number;
  archived_at?: string | null;
  /** The trip (or any collection) this goal is for. */
  collection_id?: number | null;
  collection_name?: string | null;
  collection_emoji?: string | null;
  collection_total?: number | string | null;
  card_holds?: GoalCardHold[];
  refund_suggestions?: GoalRefundOption[];
}

/** Money used from a goal that a card still has to be paid with. */
export interface GoalCardHold {
  card_account_id: number;
  card_name: string;
  amount: number | string;
  /** The part in checking or cash, already left out of available to spend. */
  spendable_amount?: number | string;
}

/** Money back that could belong to a goal-paid purchase. */
export interface GoalRefundOption {
  transaction_id: number;
  description: string;
  date: string;
  amount: number | string;
  spend_id: number;
  goal_id: number;
  goal_name: string;
  purchase_description: string;
  purchase_date: string;
  /** From the same shop. */
  likely: boolean;
}

export interface GoalSource { account_id: number; amount: number; }

/** One purchase in a goal's history. */
export interface GoalSpend {
  spend_id: number;
  transaction_id: number;
  description: string;
  date: string;
  account_name: string;
  purchase_amount: number | string;
  amount: number | string;
  refunded: number | string;
  sources: { account_id: number | null; account_name: string; amount: number | string }[];
  refunds: { refund_id: number; transaction_id: number; description: string; date: string; amount: number | string }[];
  card_hold: number | string;
  needs_review: boolean;
}

export interface GoalSpendResult {
  goal: SavingsGoal;
  transaction: Transaction | null;
  /** Set aside again, and what could not be. */
  restored: number | string;
  not_restored: number | string;
  returns: { account_id: number | null; account_name: string; restored: number | string; not_restored: number | string }[];
}

export type RecurringPeriod = 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | 'yearly';

export interface RecurringTransaction {
  id: number;
  user_id: number;
  account_id: number;
  category_id: number | null;
  amount: number;
  description: string | null;
  period: RecurringPeriod;
  next_date: string;
  /** The day of the month it falls on; a short month clamps `next_date`, not this. */
  anchor_day?: number | null;
  is_active: boolean;
  is_variable: boolean;
  created_at: string;
  /** One of `RECURRING_GROUPS`; null only on rows the server has not grouped yet. */
  group_key?: RecurringGroupKey | null;
  source?: 'manual' | 'detected' | null;
  last_paid_date?: string | null;
  last_paid_amount?: number | null;
  /** The price before the most recent change on a fixed bill. */
  previous_amount?: number | null;
  amount_changed_on?: string | null;
}

export type RecurringGroupKey =
  | 'housing' | 'utilities' | 'phone_internet' | 'insurance' | 'subscriptions'
  | 'loans_cards' | 'transport' | 'healthcare' | 'other' | 'income';

export type RecurringBillStatus = 'paid' | 'due_soon' | 'upcoming' | 'overdue' | 'waiting' | 'missed' | 'paused';

/** A tracked bill as the Recurring page shows it. Money fields arrive as strings. */
export interface RecurringBill extends Omit<RecurringTransaction, 'amount' | 'last_paid_amount' | 'previous_amount'> {
  amount: string;
  last_paid_amount?: string | null;
  previous_amount?: string | null;
  group_key: RecurringGroupKey;
  group_label: string;
  account_name: string | null;
  category_name: string | null;
  /** Bank-linked: marked paid from imported charges, never posted by the app. */
  linked: boolean;
  status: RecurringBillStatus;
  status_label: string;
  days_until: number;
  monthly_amount: string;
  paid_this_month: string;
  remaining_this_month: string;
}

export interface RecurringGroupSummary {
  key: RecurringGroupKey;
  label: string;
  monthly_total: string;
  paid_this_month: string;
  remaining_this_month: string;
  bills: RecurringBill[];
}

export interface RecurringSuggestion {
  identity: string;
  name: string;
  amount: string;
  period: RecurringPeriod;
  next_date: string;
  last_date: string;
  is_variable: boolean;
  is_income: boolean;
  group_key: RecurringGroupKey;
  group_label: string;
  account_id: number;
  account_name: string | null;
  category_id: number | null;
  occurrences: number;
  confidence: 'high' | 'medium';
  reasons: string[];
  min_amount: string;
  max_amount: string;
  monthly_amount: string;
}

export interface RecurringUpcoming {
  id: number;
  name: string;
  amount: string;
  due_date: string;
  days_until: number;
  group_key: RecurringGroupKey;
  is_variable: boolean;
  linked: boolean;
  account_name: string | null;
}

export interface RecurringOverview {
  month: string;
  today: string;
  expected_this_month: string;
  paid_this_month: string;
  remaining_this_month: string;
  typical_monthly: string;
  income_expected_this_month: string;
  income_typical_monthly: string;
  bill_count: number;
  groups: RecurringGroupSummary[];
  income: RecurringBill[];
  paused: RecurringBill[];
  upcoming: RecurringUpcoming[];
  suggestions: RecurringSuggestion[];
  group_options: { key: RecurringGroupKey; label: string }[];
}

export interface MonthSnapshot {
  month: string;
  /** Accounts plus holdings — the one net worth every screen shows. */
  net_worth?: number;
  accounts?: number;
  holdings?: number;
  balance?: number;
}

export interface Loan {
  id: number;
  user_id: number;
  borrower_name: string;
  amount: number;
  amount_repaid: number;
  note: string | null;
  loan_date: string;
  due_date: string | null;
  status: 'active' | 'repaid' | 'written_off';
  created_at: string;
  updated_at: string;
}

export interface User {
  id: number;
  email: string;
  username: string;
  is_verified: boolean;
  is_admin: boolean;
  created_at: string;
  two_factor_enabled?: boolean;
}

// ── Budgets ───────────────────────────────────────────────────────────────────
/** A monthly allowance for one expense category. Money arrives as strings. */
export interface Budget {
  id: number;
  category_id: number;
  amount: string;
  rollover: boolean;
  starts_on: string;
  is_active: boolean;
}

/** One budget's figures for a month, computed by the server from the ledger. */
export interface BudgetProgress {
  id: number;
  category_id: number;
  category_name: string;
  category_color: string;
  month: string;
  amount: string;
  carried: string;
  available: string;
  spent: string;
  remaining: string;
  percent: string;
  over: boolean;
  rollover: boolean;
}

export interface BudgetProgressSummary {
  month: string;
  budgeted: string;
  spent: string;
  remaining: string;
  over_count: number;
  budgets: BudgetProgress[];
}

// ── Categorization rules ──────────────────────────────────────────────────────
export type RuleField = 'description' | 'merchant';
export type RuleMatchType = 'contains' | 'regex';

/** "When the description contains X, file it under Y", show it as Z, or both. */
export interface CategorizationRule {
  id: number;
  category_id: number | null;
  /** The name to show instead of the bank's. */
  rename_to?: string | null;
  field: RuleField;
  match_type: RuleMatchType;
  pattern: string;
  priority: number;
  is_active: boolean;
  applied_count: number;
}

export interface RuleDraft {
  category_id: number | null;
  rename_to?: string | null;
  field: RuleField;
  match_type: RuleMatchType;
  pattern: string;
  priority?: number;
  is_active?: boolean;
}

export interface RulePreviewRow {
  id: number;
  description: string | null;
  amount: string;
  transaction_date: string;
  category_id: number | null;
  category_source: string | null;
  would_change: boolean;
  would_rename?: boolean;
}

export interface RulePreview {
  matched: number;
  would_rename?: number;
  would_change: number;
  protected: number;
  sample: RulePreviewRow[];
}

// ── CSV import ────────────────────────────────────────────────────────────────
export interface ImportRequest {
  account_id: number;
  /** The file's text; sent inside JSON so the write goes through the usual queue. */
  text: string;
  mapping?: Partial<Record<'date' | 'amount' | 'debit' | 'credit' | 'description' | 'category', string | null>>;
  date_format: 'auto' | 'ymd' | 'mdy' | 'dmy';
  flip_sign: boolean;
  include_duplicates: boolean;
}

export interface ImportPreviewRow {
  row_number: number;
  date: string | null;
  amount: string | null;
  description: string;
  category_name: string;
  category_id: number | null;
  errors: string[];
  duplicate: boolean;
}

export interface ImportPreview {
  headers: string[];
  mapping: Record<'date' | 'amount' | 'debit' | 'credit' | 'description' | 'category', string | null>;
  total: number;
  valid: number;
  invalid: number;
  duplicates: number;
  sample: ImportPreviewRow[];
}

export interface ImportResult {
  batch_id: string;
  created: number;
  skipped_duplicates: number;
  skipped_invalid: number;
}

// ── Split transactions ────────────────────────────────────────────────────────
export interface TransactionSplit {
  id: number;
  category_id: number | null;
  /** Signed decimal string, same direction as the parent. */
  amount: string;
  note: string | null;
}

/**
 * A named group of transactions: a trip, a holiday, a house move.
 *
 * It only groups. Every transaction in it still counts in its category and in
 * every total. `totals` come from the server and use the same money rules as
 * Analytics: `net` is what was spent minus what came back (refunds, paybacks).
 */
export interface Collection {
  id: number;
  name: string;
  emoji: string | null;
  color: string | null;
  note: string | null;
  start_date: string | null;
  end_date: string | null;
  /** Decimal string. */
  budget: string | null;
  is_archived: boolean;
  created_at: string | null;
  /** Has started, has not ended, not archived. */
  active: boolean;
  /** Transactions in its dates that look like they belong and are not in it yet. */
  suggestion_count: number;
  totals: {
    spent: string;
    returned: string;
    net: string;
    count: number;
    first_date: string | null;
    last_date: string | null;
  };
}

export interface CollectionDraft {
  name: string;
  emoji?: string | null;
  color?: string | null;
  note?: string | null;
  start_date?: string | null;
  end_date?: string | null;
  budget?: string | null;
  is_archived?: boolean;
}

export interface CollectionSuggestion {
  transaction: Transaction;
  /** False for things that don't look like part of it (regular bills, pay...). */
  recommended: boolean;
  reason: string | null;
}

export interface CollectionAddResult {
  added: number;
  already: number;
  skipped_card_payments: number;
  collection: Collection;
}
