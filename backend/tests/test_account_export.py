import json
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

from models.auth import RecoveryCode, User
from models.database import (
    Account,
    AccountBalanceSnapshot,
    Asset,
    AssistantMemory,
    AssistantPendingAction,
    InvestmentTrade,
    PaycheckCheckoff,
    PaycheckIgnoredPayer,
    PaycheckLine,
    PayrollContribution,
    PaycheckPlan,
    PaycheckSource,
    SavingsGoal,
    Transaction,
    Transfer,
    UserPreferences,
)
from models.push import PushSubscription
from routers.account import (
    COMMON_COLUMN_EXCLUSIONS,
    EXCLUDED_COLUMNS,
    EXCLUDED_TABLES,
    EXPORTED_MODELS,
    exported_columns,
)
from routers.plaid_router.models import PlaidItem


def test_every_model_table_and_column_has_an_export_policy():
    """Schema drift must become portable data or a documented exclusion."""
    from models.database import Base

    model_tables = set(Base.metadata.tables)
    assert model_tables == set(EXPORTED_MODELS) | set(EXCLUDED_TABLES)
    assert not (set(EXPORTED_MODELS) & set(EXCLUDED_TABLES))
    assert all(reason.strip() for reason in EXCLUDED_TABLES.values())

    for table_name, model in EXPORTED_MODELS.items():
        actual = {column.name for column in model.__table__.columns}
        excluded = {
            name
            for name in COMMON_COLUMN_EXCLUSIONS
            if name in actual
        } | set(EXCLUDED_COLUMNS.get(table_name, {}))
        exported = set(exported_columns(model))
        assert actual == exported | excluded, table_name
        assert not (exported & excluded), table_name
        assert set(EXCLUDED_COLUMNS.get(table_name, {})) <= actual
        assert all(reason.strip() for reason in EXCLUDED_COLUMNS.get(table_name, {}).values())


def test_export_includes_new_portable_fields_and_tables(
    client, db_session, user, account, auth_headers
):
    account.investment_kind = "brokerage"
    transaction = Transaction(
        user_id=user.id,
        account_id=account.id,
        amount=Decimal("25.00"),
        description="bonus",
        transaction_date=date(2026, 12, 1),
        one_off=True,
    )
    db_session.add(transaction)
    db_session.flush()
    savings = Account(
        user_id=user.id,
        name="Roth IRA",
        type="investment",
        balance=Decimal("200.00"),
        investment_kind="ira",
    )
    db_session.add(savings)
    db_session.flush()
    trade = InvestmentTrade(
        user_id=user.id,
        account_id=account.id,
        symbol="VTI",
        amount=Decimal("25.00"),
        traded_on=date(2026, 12, 2),
    )
    plan = PaycheckPlan(user_id=user.id, notify=True)
    goal = SavingsGoal(
        user_id=user.id,
        account_id=savings.id,
        name="Emergency",
        target_amount=Decimal("5000.00"),
        is_emergency_fund=True,
        priority=1,
    )
    db_session.add_all([plan, goal])
    db_session.flush()
    line = PaycheckLine(
        user_id=user.id,
        plan_id=plan.id,
        goal_id=goal.id,
        account_id=savings.id,
        amount=Decimal("50.00"),
        position=0,
    )
    db_session.add(line)
    db_session.flush()
    snapshot = AccountBalanceSnapshot(
        user_id=user.id,
        account_id=account.id,
        snapshot_date=date(2026, 11, 30),
        closing_balance=Decimal("1025.00"),
    )
    db_session.add_all(
        [
            trade,
            snapshot,
            Transfer(
                user_id=user.id,
                from_account_id=account.id,
                to_account_id=savings.id,
                amount=Decimal("25.00"),
                transfer_date=date(2026, 12, 2),
                contribution_year=2026,
                source_transaction_id=transaction.id,
            ),
            Asset(
                user_id=user.id,
                name="Gold coin",
                type="metal",
                asset_class="physical",
                total_value=Decimal("300.00"),
                metal="gold",
                weight_grams=Decimal("31.1034768"),
                purity=Decimal("0.9999"),
            ),
            PaycheckSource(
                user_id=user.id,
                plan_id=plan.id,
                merchant_key="employer",
                name="Employer",
            ),
            PaycheckCheckoff(
                user_id=user.id,
                line_id=line.id,
                payday=date(2026, 12, 4),
                amount=Decimal("50.00"),
                set_aside=True,
                account_id=savings.id,
            ),
        ]
    )
    db_session.add_all([
        PaycheckIgnoredPayer(user_id=user.id, merchant_key="roommate", name="Roommate"),
        PaycheckLine(user_id=user.id, plan_id=plan.id, investment_account_id=savings.id, amount=Decimal("30.00"), position=1),
        PayrollContribution(user_id=user.id, account_id=savings.id, amount=Decimal("12.50"),
                            contributed_on=date(2026, 12, 4), kind="employer"),
    ])
    db_session.commit()

    body = client.get("/account/export", headers=auth_headers).json()

    assert body["paycheck_ignored_payers"][0]["merchant_key"] == "roommate"
    assert body["paycheck_lines"][1]["investment_account_id"] == savings.id
    assert (body["payroll_contributions"][0]["amount"], body["payroll_contributions"][0]["kind"]) == ("12.50", "employer")
    assert body["accounts"][0]["investment_kind"] == "brokerage"
    assert body["transactions"][0]["one_off"] is True
    assert body["transfers"][0]["contribution_year"] == 2026
    assert body["transfers"][0]["source_transaction_id"] == transaction.id
    assert body["assets"][0]["metal"] == "gold"
    assert body["assets"][0]["weight_grams"] == "31.1034768"
    assert body["assets"][0]["purity"] == "0.9999"
    assert body["savings_goals"][0]["is_emergency_fund"] is True
    assert body["savings_goals"][0]["priority"] == 1
    assert body["investment_trades"][0]["symbol"] == "VTI"
    assert body["paycheck_plans"][0]["notify"] is True
    assert body["paycheck_sources"][0]["merchant_key"] == "employer"
    assert body["paycheck_lines"][0]["goal_id"] == goal.id
    assert body["paycheck_checkoffs"][0]["set_aside"] is True
    assert body["balance_snapshots"][0]["closing_balance"] == "1025.00"


def test_export_never_contains_secrets_or_another_users_rows(
    client, db_session, user, account, auth_headers
):
    user.hashed_password = "PASSWORD_SECRET"
    user.totp_secret = "TOTP_SECRET"
    user.totp_pending_secret = "PENDING_TOTP_SECRET"
    db_session.add_all(
        [
            PlaidItem(
                user_id=user.id,
                access_token="PLAID_ACCESS_SECRET",
                item_id="PLAID_ITEM_SECRET",
                cursor="PLAID_CURSOR_SECRET",
                institution_name="My bank",
            ),
            PushSubscription(
                user_id=user.id,
                endpoint="PUSH_ENDPOINT_SECRET",
                p256dh="PUSH_KEY_SECRET",
                auth="PUSH_AUTH_SECRET",
            ),
            RecoveryCode(user_id=user.id, code_hash="RECOVERY_SECRET"),
            AssistantPendingAction(
                user_id=user.id,
                token_hash="PENDING_ACTION_SECRET",
                tool="create_transaction",
                input='{"private": "PENDING_INPUT_SECRET"}',
                expires_at=(datetime.now(timezone.utc) + timedelta(minutes=5)).replace(tzinfo=None),
            ),
        ]
    )
    other = User(
        email="OTHER_EMAIL_SECRET@example.com",
        username="OTHER_USERNAME_SECRET",
        hashed_password="OTHER_PASSWORD_SECRET",
    )
    db_session.add(other)
    db_session.flush()
    other_account = Account(
        user_id=other.id,
        name="OTHER_ACCOUNT_SECRET",
        type="checking",
        balance=Decimal("99.00"),
    )
    db_session.add(other_account)
    db_session.flush()
    db_session.add_all(
        [
            Transaction(
                user_id=other.id,
                account_id=other_account.id,
                amount=Decimal("-1.00"),
                description="OTHER_TRANSACTION_SECRET",
                transaction_date=date(2026, 12, 1),
            ),
            AssistantMemory(user_id=other.id, content="OTHER_MEMORY_SECRET"),
            UserPreferences(user_id=other.id),
            PaycheckPlan(user_id=other.id),
            AccountBalanceSnapshot(
                user_id=other.id,
                account_id=other_account.id,
                snapshot_date=date(2026, 11, 30),
                closing_balance=Decimal("99.00"),
            ),
            PlaidItem(
                user_id=other.id,
                access_token="OTHER_PLAID_SECRET",
                item_id="OTHER_ITEM_SECRET",
                institution_name="OTHER_BANK_SECRET",
            ),
        ]
    )
    db_session.commit()

    response = client.get("/account/export", headers=auth_headers)
    assert response.status_code == 200
    raw = response.text
    body = json.loads(raw)

    assert body["bank_connections"][0]["institution_name"] == "My bank"
    assert "SECRET" not in raw
    assert all("user_id" not in row for row in body["accounts"])

