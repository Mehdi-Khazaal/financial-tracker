"""Tool schemas sent to Claude, request bodies, and confirmation summaries."""

import json
from typing import Optional

from pydantic import BaseModel, Field, field_validator

from routers.assistant import MAX_MESSAGE_CHARS


def _tool_schemas(only: Optional[tuple] = None) -> list:
    """Every client-side tool schema, or just `only` for the quick tier.

    Order is fixed: the list renders ahead of everything else, so reordering it
    would invalidate the whole cached prefix.
    """
    schemas = _all_tool_schemas()
    if only is None:
        return schemas
    allowed = set(only)
    return [schema for schema in schemas if schema["name"] in allowed]


def _all_tool_schemas() -> list:
    return [
        {
            "name": "get_overview",
            "description": "Get a snapshot of the user's finances: net worth (the same figure the app shows: liquid balance plus holdings at current value, with card debt subtracted), its parts, and money lent to others (reported, not counted in net worth).",
            "input_schema": {"type": "object", "properties": {}},
        },
        {
            "name": "list_accounts",
            "description": "List all of the user's accounts with their balances. Use this to find an account_id before proposing a transaction.",
            "input_schema": {"type": "object", "properties": {}},
        },
        {
            "name": "list_investment_accounts",
            "description": (
                "Retirement and investment accounts (Roth IRA, 401(k)) tracked by the money the user put "
                "in, not market value: total put in, how it is split across funds, cash not invested yet, "
                "and for IRAs the yearly contribution limit, room left, deadline and pace. This money "
                "counts in net worth but is never available to spend or emergency cover."
            ),
            "input_schema": {"type": "object", "properties": {}},
        },
        {
            "name": "list_transactions",
            "description": (
                "Find transactions, newest first, with account and category names. Negative is money out, "
                "positive is money in; counts_as marks refunds, transfers, card payments and investments. "
                "All filters combine. For a total use spending_by_category, not addition."
            ),
            "input_schema": {
                "type": "object",
                "properties": {
                    "date_from": {"type": "string", "description": "ISO date YYYY-MM-DD (inclusive)"},
                    "date_to": {"type": "string", "description": "ISO date YYYY-MM-DD (inclusive)"},
                    "type": {"type": "string", "enum": ["income", "expense"]},
                    "search": {"type": "string", "description": "Text to match in the description or merchant name (case-insensitive)"},
                    "account": {"type": "string", "description": "Account name, or part of it"},
                    "category": {"type": "string", "description": "Exact category name, or 'uncategorized'"},
                    "min_amount": {"type": "number", "description": "Smallest size, ignoring the sign"},
                    "max_amount": {"type": "number", "description": "Largest size, ignoring the sign"},
                    "limit": {"type": "integer", "description": "Max rows (default 25, max 100)"},
                },
            },
        },
        {
            "name": "spending_by_category",
            "description": "Total spending per category, refunds taken off and splits counted line by line. Narrow it by dates, account or merchant text ('how much at Costco this year').",
            "input_schema": {
                "type": "object",
                "properties": {
                    "date_from": {"type": "string"},
                    "date_to": {"type": "string"},
                    "search": {"type": "string", "description": "Merchant or description text"},
                    "account": {"type": "string", "description": "Account name, or part of it"},
                },
            },
        },
        {
            "name": "cashflow_trend",
            "description": "Get monthly income, spending, and net cash flow for a trend comparison.",
            "input_schema": {
                "type": "object",
                "properties": {"months": {"type": "integer", "minimum": 1, "maximum": 24}},
            },
        },
        {"name": "list_recurring", "description": "List active recurring transactions (subscriptions, salary, bills).", "input_schema": {"type": "object", "properties": {}}},
        {"name": "list_savings_goals", "description": "Every savings goal as the Savings page shows it: target, set aside now and in which accounts, used, what it paid for and refunds, its collection (trip), cash kept for a card payment, and archived goals last.", "input_schema": {"type": "object", "properties": {}}},
        {"name": "list_loans", "description": "List money the user has lent out and repayment status.", "input_schema": {"type": "object", "properties": {}}},
        {"name": "list_assets", "description": "List the user's assets (physical and investment).", "input_schema": {"type": "object", "properties": {}}},
        {
            "name": "financial_health",
            "description": (
                "Headline financial ratios computed from every complete month on record: average "
                "income, spending and surplus, the usual month without one-offs, savings rate, emergency-fund runway, "
                "credit card debt, and net worth, plus the month-by-month history. Start here "
                "for any broad question about how the user is doing or whether they can afford "
                "a change in direction."
            ),
            "input_schema": {"type": "object", "properties": {}},
        },
        {
            "name": "project_savings_goals",
            "description": (
                "For every savings goal: amount saved, remaining gap, percent complete, the "
                "monthly contribution actually required to hit the deadline, and a verdict on "
                "whether that is achievable at the user's real surplus. Use this instead of "
                "list_savings_goals whenever the question is about progress or feasibility. With a new "
                "take-home pay from a month, it also says how each goal's finish month moves."
            ),
            "input_schema": {
                "type": "object",
                "properties": {
                    "new_monthly_income": {"type": "number", "description": "New take-home pay a month, all income included."},
                    "income_from": {"type": "string", "description": "First month of the new pay, YYYY-MM (default next month)."},
                },
            },
        },
        {
            "name": "analyze_portfolio",
            "description": (
                "Investment allocation by asset type, concentration risk, and every holding "
                "with quantity, recorded unit value, and purchase date. The recorded values are "
                "ledger entries, NOT live quotes — pair this with web_search to get current "
                "prices before assessing performance or gain/loss."
            ),
            "input_schema": {"type": "object", "properties": {}},
        },
        {
            "name": "simulate_scenario",
            "description": (
                "Compound a monthly contribution forward and check it against the user's real "
                "surplus. Also answers a change in pay ('from June I take home $5,000'): set "
                "new_monthly_income and income_from, and leave monthly_contribution out to save "
                "whatever is left each month. Use for 'what if I invest X per month', retirement or growth "
                "projections, and comparing investment options. Returns the balance schedule, "
                "total contributed, growth from returns, and whether the contribution actually "
                "fits the user's cash flow. Look up a realistic annual_return_pct with "
                "web_search rather than guessing."
            ),
            "input_schema": {
                "type": "object",
                "properties": {
                    "monthly_contribution": {"type": "number", "description": "Amount added each month."},
                    "months": {"type": "integer", "description": "Horizon in months (default 60, max 600)."},
                    "annual_return_pct": {
                        "type": "number",
                        "description": "Expected annual return as a percent, e.g. 7 for 7%. Use 0 for plain saving.",
                    },
                    "initial_amount": {
                        "type": "number",
                        "description": "Starting balance. Omit to use the user's cash that is not set aside for goals.",
                    },
                    "new_monthly_income": {"type": "number", "description": "New take-home pay a month, all income included."},
                    "income_from": {"type": "string", "description": "First month of the new pay, YYYY-MM (default next month)."},
                },
                "required": ["months"],
            },
        },
        {
            "name": "affordability_check",
            "description": (
                "Decide whether a one-off purchase is affordable now or after saving for a "
                "number of months. Says what it would be paid from, in order: what is available to "
                "spend, savings not set aside, the emergency fund, money set aside for goals. Also "
                "the emergency-fund months left and the months of surplus it takes."
            ),
            "input_schema": {
                "type": "object",
                "properties": {
                    "amount": {"type": "number", "description": "Cost of the purchase."},
                    "in_months": {
                        "type": "integer",
                        "description": "Months of saving before buying (default 0, i.e. buy today).",
                    },
                },
                "required": ["amount"],
            },
        },
        {
            "name": "analyze_spending_trends",
            "description": (
                "Per-category spending drift over complete months: last full month versus the "
                "trailing average with percent change, plus individual charges far above their "
                "category's norm. Use to find where spending is creeping up or something looks "
                "wrong."
            ),
            "input_schema": {
                "type": "object",
                "properties": {
                    "months": {"type": "integer", "description": "Complete months to analyze (default 6, max 24)."}
                },
            },
        },
        {
            "name": "find_recurring_waste",
            "description": (
                "Every active recurring charge with its annualised cost, the total annual "
                "subscription burden, and a flag for entries with no matching transaction in 75 "
                "days (possibly cancelled or forgotten). Use for 'what am I wasting money on'."
            ),
            "input_schema": {"type": "object", "properties": {}},
        },
        {
            "name": "list_budgets",
            "description": (
                "Every monthly budget with the amount, what has been spent this month, what is "
                "left, and whether it is over. Use for any question about budgets, allowances, "
                "or whether spending in a category is on track."
            ),
            "input_schema": {
                "type": "object",
                "properties": {"month": {"type": "string", "description": "YYYY-MM; defaults to the current month."}},
            },
        },
        {
            "name": "list_rules",
            "description": (
                "The user's automatic categorization rules — 'anything containing X is filed "
                "under Y' — with priority, whether each is active, and how many transactions "
                "each has filed. Use for questions about why something was categorized a "
                "certain way or what rules exist."
            ),
            "input_schema": {"type": "object", "properties": {}},
        },
        {
            "name": "get_alert_settings",
            "description": (
                "Which alerts are on (bill reminders, budget alerts, low-balance alerts and its "
                "threshold), which accounts are currently below that threshold, and whether "
                "automatic categorization is on. Read-only: alerts are changed in Settings."
            ),
            "input_schema": {"type": "object", "properties": {}},
        },
        {
            "name": "list_collections",
            "description": (
                "The user's collections: named groups of transactions such as a trip, a holiday "
                "or a house move. Each has its dates, budget, what was spent, money that came back "
                "(refunds, paybacks), the net cost and the top categories. Use for any question "
                "like 'how much did the Ohio trip cost' or 'what did I spend on the move'."
            ),
            "input_schema": {
                "type": "object",
                "properties": {"name": {"type": "string", "description": "Part of a collection's name, to narrow the list."}},
            },
        },
        {
            "name": "list_categories",
            "description": "Every category name, by type. Call it before naming a category in a proposal.",
            "input_schema": {"type": "object", "properties": {}},
        },
        {
            "name": "get_paycheck_plan",
            "description": (
                "What the latest paycheck is for: bills until the next payday, the fixed amounts for goals "
                "and retirement accounts and which are done, and what is free. Also payers that look new or "
                "went quiet, and room left in retirement accounts."
            ),
            "input_schema": {"type": "object", "properties": {}},
        },
        {
            "name": "get_bank_status",
            "description": "Whether each connected bank is still sending data, the date its data is from, and what needs doing.",
            "input_schema": {"type": "object", "properties": {}},
        },
        {
            "name": "year_summary",
            "description": "One calendar year so far or complete: income, spending, kept, top categories, biggest one-offs, money into retirement.",
            "input_schema": {
                "type": "object",
                "properties": {"year": {"type": "integer", "description": "Default: this year"}},
            },
        },
        {
            "name": "save_memory",
            "description": "Save a durable fact about the user that should be remembered across all future chats — goals, preferences, habits, rules, recurring context. Use this whenever you learn something lasting. This is your persistent notebook.",
            "input_schema": {
                "type": "object",
                "properties": {"content": {"type": "string", "description": "A single concise fact to remember."}},
                "required": ["content"],
            },
        },
        {
            "name": "add_transaction",
            "description": "Propose recording a transaction. This is NOT executed automatically — it is shown to the user for confirmation. Always call list_accounts first to get a valid account_id.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "account_id": {"type": "integer"},
                    "amount": {"type": "number", "description": "Positive number; use 'direction' to indicate income vs expense."},
                    "direction": {"type": "string", "enum": ["income", "expense"]},
                    "description": {"type": "string"},
                    "transaction_date": {"type": "string", "description": "ISO date YYYY-MM-DD"},
                    "category": {"type": "string", "description": "Exact category name; an unknown one is refused"},
                },
                "required": ["account_id", "amount", "direction", "transaction_date"],
            },
        },
        {
            "name": "recategorize_transactions",
            "description": (
                "Propose filing one or many transactions (at most 100) under a category. Choose them by id or by "
                "filters that combine. For new transactions too, propose add_rule."
            ),
            "input_schema": {
                "type": "object",
                "properties": {
                    "category": {"type": "string", "description": "Exact name of the category to file them under"},
                    "transaction_ids": {"type": "array", "items": {"type": "integer"}, "description": "Ids from list_transactions. Or leave out and use the filters."},
                    "search": {"type": "string", "description": "Every transaction with this merchant or description text"},
                    "in_category": {"type": "string", "description": "Every transaction now in this category, or 'uncategorized'"},
                    "account": {"type": "string"},
                    "date_from": {"type": "string"},
                    "date_to": {"type": "string"},
                },
                "required": ["category"],
            },
        },
        {
            "name": "mark_one_off",
            "description": "Propose leaving purchases out of the usual month (one_off true), or counting them in it (false).",
            "input_schema": {
                "type": "object",
                "properties": {
                    "transaction_ids": {"type": "array", "items": {"type": "integer"}},
                    "one_off": {"type": "boolean"},
                },
                "required": ["transaction_ids", "one_off"],
            },
        },
        {
            "name": "record_transfer",
            "description": (
                "Propose recording money moved between two of the user's own accounts, retirement accounts "
                "included. A record only: Fintrack never moves real money."
            ),
            "input_schema": {
                "type": "object",
                "properties": {
                    "from_account": {"type": "string", "description": "Account name"},
                    "to_account": {"type": "string", "description": "Account name"},
                    "amount": {"type": "number"},
                    "transfer_date": {"type": "string", "description": "YYYY-MM-DD, default today"},
                    "contribution_year": {"type": "integer", "description": "Into an IRA: the tax year it counts for, if not the year it was made"},
                    "note": {"type": "string"},
                },
                "required": ["from_account", "to_account", "amount"],
            },
        },
        {
            "name": "set_aside_for_goal",
            "description": "Propose setting more money aside for a savings goal, out of what an account holds that is not set aside yet.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "goal": {"type": "string", "description": "Goal name"},
                    "account": {"type": "string", "description": "Checking, savings or cash account it is kept in"},
                    "amount": {"type": "number", "description": "How much to add"},
                },
                "required": ["goal", "account", "amount"],
            },
        },
        {
            "name": "pay_from_goal",
            "description": (
                "Propose that a savings goal paid for a purchase already in the ledger, such as a flight from the trip "
                "goal. What the goal has set aside goes down and what it used goes up. For a purchase that is not "
                "recorded yet, record it first. Find its id with list_transactions."
            ),
            "input_schema": {
                "type": "object",
                "properties": {
                    "goal": {"type": "string", "description": "Goal name"},
                    "transaction_id": {"type": "integer"},
                    "amount": {"type": "number", "description": "Part of the purchase to pay. Omit for all of it."},
                },
                "required": ["goal", "transaction_id"],
            },
        },
        {
            "name": "add_recurring_bill",
            "description": "Propose a new recurring bill, subscription or regular income. Check list_recurring first.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "description": {"type": "string"},
                    "amount": {"type": "number", "description": "Positive"},
                    "direction": {"type": "string", "enum": ["expense", "income"], "description": "Default expense"},
                    "period": {"type": "string", "enum": ["weekly", "biweekly", "monthly", "quarterly", "yearly"]},
                    "next_date": {"type": "string", "description": "YYYY-MM-DD it is next due"},
                    "account": {"type": "string", "description": "Account it is paid from"},
                    "category": {"type": "string"},
                    "is_variable": {"type": "boolean", "description": "The amount changes each time"},
                },
                "required": ["description", "amount", "period", "next_date", "account"],
            },
        },
        {
            "name": "pause_recurring_bill",
            "description": "Propose pausing a recurring bill in Fintrack. It does not cancel anything with the company.",
            "input_schema": {
                "type": "object",
                "properties": {"bill": {"type": "string", "description": "Its description in list_recurring"}},
                "required": ["bill"],
            },
        },
        {
            "name": "record_fund_trade",
            "description": "Propose recording a fund bought or sold in a retirement or investment account, in dollars of the user's own money.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "symbol": {"type": "string", "description": "Ticker"},
                    "amount": {"type": "number", "description": "Dollars"},
                    "side": {"type": "string", "enum": ["buy", "sell"]},
                    "traded_on": {"type": "string", "description": "YYYY-MM-DD, default today"},
                    "account": {"type": "string", "description": "Needed when there is more than one"},
                },
                "required": ["symbol", "amount", "side"],
            },
        },
        {
            "name": "add_to_collection",
            "description": "Propose adding transactions to a collection (a trip, a move). Choose them by id or by filters that combine.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "collection": {"type": "string", "description": "Its name in list_collections"},
                    "transaction_ids": {"type": "array", "items": {"type": "integer"}, "description": "Ids from list_transactions. Or leave out and use the filters."},
                    "search": {"type": "string", "description": "Every transaction with this merchant or description text"},
                    "in_category": {"type": "string", "description": "Every transaction now in this category, or 'uncategorized'"},
                    "account": {"type": "string"},
                    "date_from": {"type": "string"},
                    "date_to": {"type": "string"},
                },
                "required": ["collection"],
            },
        },
        {
            "name": "add_account",
            "description": "Propose creating a new account. Shown to the user for confirmation; not executed automatically.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "type": {"type": "string", "enum": ["checking", "savings", "credit_card", "cash", "investment"]},
                    "balance": {"type": "number"},
                },
                "required": ["name", "type"],
            },
        },
        {
            "name": "add_savings_goal",
            "description": "Propose creating a savings goal. Shown to the user for confirmation; not executed automatically.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "target_amount": {"type": "number"},
                    "deadline": {"type": "string", "description": "Optional ISO date YYYY-MM-DD"},
                },
                "required": ["name", "target_amount"],
            },
        },
        {
            "name": "set_budget",
            "description": (
                "Propose a monthly budget for one expense category, or change an existing one. "
                "Shown to the user for confirmation; not executed automatically. Call list_budgets "
                "first to see what exists, and use the category's exact name."
            ),
            "input_schema": {
                "type": "object",
                "properties": {
                    "category": {"type": "string", "description": "Name of an existing expense category"},
                    "amount": {"type": "number", "description": "Monthly allowance, positive"},
                    "rollover": {"type": "boolean", "description": "Carry unspent money into next month (overspending never carries)"},
                },
                "required": ["category", "amount"],
            },
        },
        {
            "name": "add_rule",
            "description": (
                "Propose a categorization rule: transactions whose description (or merchant) contains "
                "the text are filed under the category automatically from now on. Optionally also "
                "files matching past transactions, never ones the user categorized by hand. Shown "
                "for confirmation; not executed automatically. Call list_rules first to avoid duplicates."
            ),
            "input_schema": {
                "type": "object",
                "properties": {
                    "pattern": {"type": "string", "description": "Text to look for, e.g. 'netflix'"},
                    "category": {"type": "string", "description": "Name of an existing category"},
                    "field": {"type": "string", "enum": ["description", "merchant"]},
                    "apply_to_past": {"type": "boolean", "description": "Also file matching past transactions"},
                },
                "required": ["pattern", "category"],
            },
        },
        {
            "name": "add_loan",
            "description": "Propose recording money lent to someone. Shown to the user for confirmation; not executed automatically.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "borrower_name": {"type": "string"},
                    "amount": {"type": "number"},
                    "loan_date": {"type": "string", "description": "ISO date YYYY-MM-DD"},
                    "due_date": {"type": "string", "description": "Optional ISO date YYYY-MM-DD"},
                    "note": {"type": "string"},
                },
                "required": ["borrower_name", "amount", "loan_date"],
            },
        },
    ]


def _action_summary(tool: str, inp: dict) -> str:
    """What a change is, in one line. A proposal carries its own; the rest is for one without."""
    if inp.get("summary"):
        return str(inp["summary"])
    if tool == "add_transaction":
        sign = "income" if inp.get("direction") == "income" else "expense"
        return f"Record {sign} of {inp.get('amount')} — \"{inp.get('description') or 'No note'}\" on {inp.get('transaction_date')}"
    if tool == "add_account":
        return f"Create {inp.get('type')} account \"{inp.get('name')}\" with balance {inp.get('balance', 0)}"
    if tool == "add_savings_goal":
        return f"Create savings goal \"{inp.get('name')}\" targeting {inp.get('target_amount')}"
    if tool == "add_loan":
        return f"Record loan of {inp.get('amount')} to {inp.get('borrower_name')}"
    if tool == "set_budget":
        rollover = " with rollover" if inp.get("rollover") else ""
        return f"Budget {inp.get('amount')} a month for \"{inp.get('category')}\"{rollover}"
    if tool == "add_rule":
        past = ", and file matching past transactions" if inp.get("apply_to_past") else ""
        where = "merchant" if inp.get("field") == "merchant" else "description"
        return f"File transactions whose {where} contains \"{inp.get('pattern')}\" under \"{inp.get('category')}\"{past}"
    if tool == "save_memory":
        content = str(inp.get("content") or "").strip()
        return f"Remember: \"{content[:200]}{'…' if len(content) > 200 else ''}\""
    return tool


# Everything in here is byte-stable across requests, so it sits ahead of the
# cache breakpoint. Nothing user-specific or time-varying may go in this string.


class ChatRequest(BaseModel):
    conversation_id: Optional[int] = Field(default=None, gt=0)
    message: str = Field(min_length=1, max_length=MAX_MESSAGE_CHARS)
    # IANA zone from the browser. Persisted on the user so every later turn and
    # the suggestions agree on what "today" means.
    timezone: Optional[str] = Field(default=None, max_length=64)


class ExecuteRequest(BaseModel):
    conversation_id: Optional[int] = Field(default=None, gt=0)
    tool: str = Field(min_length=1, max_length=50)
    input: dict
    action_token: str = Field(min_length=32, max_length=128)

    @field_validator("input")
    @classmethod
    def validate_input_size(cls, value: dict) -> dict:
        try:
            serialized = json.dumps(value, separators=(",", ":"), allow_nan=False)
        except (TypeError, ValueError):
            raise ValueError("input must contain valid JSON values")
        if len(serialized) > 8000:
            raise ValueError("input is too large")
        return value
