"""Only an entry that is part of the balance may be taken back out of it.

On a bank-linked account the bank writes the balance. These pin what each kind
of entry may do to it, before and after the bank's next figure.
"""

from datetime import timedelta
from decimal import Decimal

import pytest

from models.database import Account, Transaction, utc_now


@pytest.fixture
def linked(db_session, account):
    account.plaid_account_id = "bank-chk"
    account.bank_balance_at = utc_now() - timedelta(minutes=5)
    db_session.commit()
    return account


@pytest.fixture
def imported(db_session, user, linked):
    row = Transaction(
        user_id=user.id, account_id=linked.id, amount=Decimal("-40"), description="Shop",
        transaction_date=utc_now().date(), plaid_tx_id="p1",
    )
    db_session.add(row)
    db_session.commit()
    return row


@pytest.fixture
def api(client, auth_headers, db_session):
    class Api:
        def call(self, method, path, json=None, ok=(200, 201, 204)):
            result = client.request(method, path, headers=auth_headers, json=json)
            assert result.status_code in ok, result.text
            db_session.expire_all()
            return result.json() if result.content else None

        def balance(self, account):
            return db_session.get(Account, account.id).balance

        def bank_sends(self, account, balance):
            row = db_session.get(Account, account.id)
            row.balance, row.bank_balance_at = balance, utc_now()
            db_session.commit()
    return Api()


def typed(account, amount=-50, **extra):
    return {"account_id": account.id, "amount": amount, "description": "Typed",
            "transaction_date": utc_now().date().isoformat(), **extra}


# ─── Imported rows ───────────────────────────────────────────────────────────
def test_deleting_or_editing_an_imported_row_leaves_the_banks_balance(api, linked, imported):
    api.call("PUT", f"/transactions/{imported.id}", {"amount": -10})
    assert api.balance(linked) == 1000
    api.call("DELETE", f"/transactions/{imported.id}")
    assert api.balance(linked) == 1000


def test_an_account_linked_before_the_timestamp_existed_is_covered(api, db_session, linked, imported):
    linked.bank_balance_at = None
    db_session.commit()
    api.call("DELETE", f"/transactions/{imported.id}")
    assert api.balance(linked) == 1000


def test_moving_an_imported_row_to_a_manual_account_and_back(api, linked, second_account, imported):
    api.call("PUT", f"/transactions/{imported.id}", {"account_id": second_account.id})
    assert (api.balance(linked), api.balance(second_account)) == (1000, 210)
    api.call("PUT", f"/transactions/{imported.id}", {"amount": -60})
    assert api.balance(second_account) == 190
    api.call("PUT", f"/transactions/{imported.id}", {"account_id": linked.id})
    assert (api.balance(linked), api.balance(second_account)) == (1000, 250)


# ─── Typed rows ──────────────────────────────────────────────────────────────
def test_a_typed_row_undone_before_the_bank_speaks_restores_the_balance(api, linked):
    row = api.call("POST", "/transactions/", typed(linked))
    assert api.balance(linked) == 950
    api.call("PUT", f"/transactions/{row['id']}", {"amount": -70})
    assert api.balance(linked) == 930
    api.call("DELETE", f"/transactions/{row['id']}")
    assert api.balance(linked) == 1000


def test_a_typed_row_is_out_of_the_balance_once_the_bank_has_spoken(api, linked):
    row = api.call("POST", "/transactions/", typed(linked))
    api.bank_sends(linked, 980)
    api.call("PUT", f"/transactions/{row['id']}", {"amount": -70})
    api.call("DELETE", f"/transactions/{row['id']}")
    assert api.balance(linked) == 980


def test_typed_rows_on_a_manual_account_always_count(api, second_account):
    row = api.call("POST", "/transactions/", typed(second_account))
    assert api.balance(second_account) == 200
    api.call("DELETE", f"/transactions/{row['id']}")
    assert api.balance(second_account) == 250


def test_after_a_disconnect_the_banks_last_figure_is_the_starting_point(api, db_session, linked, imported):
    linked.plaid_item_id, linked.institution_name = None, "First Bank"
    db_session.commit()
    api.call("DELETE", f"/transactions/{imported.id}")
    assert api.balance(linked) == 1000
    api.call("POST", "/transactions/", typed(linked))
    assert api.balance(linked) == 950


# ─── Transfers ───────────────────────────────────────────────────────────────
def test_undoing_a_transfer_before_and_after_the_bank_speaks(api, linked, second_account):
    body = {"from_account_id": linked.id, "to_account_id": second_account.id, "amount": 100,
            "transfer_date": utc_now().date().isoformat()}
    first = api.call("POST", "/transfers/", body)
    assert (api.balance(linked), api.balance(second_account)) == (900, 350)
    api.call("DELETE", f"/transfers/{first['id']}")
    assert (api.balance(linked), api.balance(second_account)) == (1000, 250)

    second = api.call("POST", "/transfers/", body)
    api.bank_sends(linked, 900)
    api.call("DELETE", f"/transfers/{second['id']}")
    assert (api.balance(linked), api.balance(second_account)) == (900, 250), "only the manual side moves back"


def test_a_transfer_into_a_linked_account(api, linked, second_account):
    made = api.call("POST", "/transfers/", {
        "from_account_id": second_account.id, "to_account_id": linked.id, "amount": 100,
        "transfer_date": utc_now().date().isoformat(),
    })
    api.bank_sends(linked, 1100)
    api.call("DELETE", f"/transfers/{made['id']}")
    assert (api.balance(linked), api.balance(second_account)) == (1100, 250)


# ─── Files ───────────────────────────────────────────────────────────────────
def test_importing_history_into_a_linked_account_and_undoing_it(api, db_session, linked):
    later = (utc_now() + timedelta(days=2)).date().isoformat()
    result = api.call("POST", "/transactions/import", {
        "account_id": linked.id,
        "text": f"Date,Amount,Description\n2026-01-05,-300,Rent\n{later},-20,Later\n",
    })
    assert result["created"] == 2
    assert api.balance(linked) == 980, "the bank already counted January"
    api.call("DELETE", f"/transactions/import/{result['batch_id']}")
    assert api.balance(linked) == 1000


def test_a_file_undone_after_the_account_was_linked(api, db_session, second_account):
    result = api.call("POST", "/transactions/import", {
        "account_id": second_account.id, "text": "Date,Amount,Description\n2026-01-05,-50,Rent\n",
    })
    assert api.balance(second_account) == 200
    row = db_session.get(Account, second_account.id)
    row.plaid_account_id = "now-linked"
    db_session.commit()
    api.bank_sends(second_account, 777)
    api.call("DELETE", f"/transactions/import/{result['batch_id']}")
    assert api.balance(second_account) == 777


# ─── What the bank said, beside what the user typed ──────────────────────────
def test_typing_the_banks_value_back_forgets_the_edit(api, db_session, imported):
    day = imported.transaction_date
    api.call("PUT", f"/transactions/{imported.id}", {
        "amount": -10, "transaction_date": (day - timedelta(days=3)).isoformat(),
    })
    row = db_session.get(Transaction, imported.id)
    assert (row.bank_amount, row.bank_date) == (Decimal("-40"), day)
    api.call("PUT", f"/transactions/{imported.id}", {"amount": -40, "transaction_date": day.isoformat()})
    row = db_session.get(Transaction, imported.id)
    assert (row.bank_amount, row.bank_date) == (None, None)
