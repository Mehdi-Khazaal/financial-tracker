"""A small household for the goal tests, driven through the real API."""

from datetime import date
from decimal import Decimal

from models.database import Account, Category, Transaction

D = Decimal


class World:
    def __init__(self, client, headers, db, user):
        self.client, self.headers, self.db, self.user = client, headers, db, user
        self.travel = self._add(Category(user_id=user.id, name="Travel", type="expense"))
        self.moves = self._add(Category(user_id=user.id, name="Transfer", type="transfer"))
        self.savings = self.account("Savings", "savings", 2000)
        self.card = self.account("Visa", "credit_card", 0)

    def _add(self, row):
        self.db.add(row)
        self.db.commit()
        return row.id

    def account(self, name, kind, balance, **extra):
        return self._add(Account(user_id=self.user.id, name=name, type=kind, balance=D(str(balance)), **extra))

    def call(self, method, path, body=None, expect=200):
        answer = self.client.request(method, path, json=body, headers=self.headers)
        self.db.expire_all()
        assert answer.status_code == expect, (method, path, answer.status_code, answer.text)
        return answer.json() if answer.content else None

    def goal(self, name="Trip", target=5000, aside=None, **extra):
        goal_id = self.call("POST", "/savings-goals/", {"name": name, "target_amount": target, **extra}, 201)["id"]
        if aside:
            self.set_aside(goal_id, aside)
        return goal_id

    def set_aside(self, goal_id, amounts, expect=200):
        return self.call("PUT", f"/savings-goals/{goal_id}/allocations", {
            "allocations": [{"account_id": a, "amount": str(v)} for a, v in amounts.items()],
        }, expect)

    def buy(self, amount, account=None, category="travel", on="2026-12-05", description="United"):
        """A typed purchase (positive `amount`): it moves the account, as a typed row does."""
        return self.call("POST", "/transactions/", {
            "account_id": account or self.card, "amount": str(-D(str(amount))), "description": description,
            "transaction_date": on, "category_id": getattr(self, category) if category else None,
        }, 201)["id"]

    def pay(self, goal_id, tx_id, amount=None, sources=None, expect=200):
        body = {"transaction_id": tx_id}
        if amount is not None:
            body["amount"] = str(amount)
        if sources is not None:
            body["sources"] = [{"account_id": a, "amount": str(v)} for a, v in sources.items()]
        return self.call("POST", f"/savings-goals/{goal_id}/spends", body, expect)

    def spend_id(self, tx_id, index=0):
        return self.transaction(tx_id)["paid_from"][index]["spend_id"]

    def undo(self, goal_id, spend_id, expect=200):
        return self.call("DELETE", f"/savings-goals/{goal_id}/spends/{spend_id}", expect=expect)

    def refund(self, goal_id, spend_id, tx_id, amount=None, expect=200):
        body = {"transaction_id": tx_id, **({"amount": str(amount)} if amount is not None else {})}
        return self.call("POST", f"/savings-goals/{goal_id}/spends/{spend_id}/refunds", body, expect)

    def transaction(self, tx_id):
        return self.call("GET", f"/transactions/{tx_id}")

    def goals(self, archived=False):
        return self.call("GET", f"/savings-goals/?archived={'true' if archived else 'false'}")

    def state(self, goal_id):
        """(used, set aside, remaining) as the app shows them."""
        for goal in self.goals() + self.goals(archived=True):
            if goal["id"] == goal_id:
                return D(goal["used_amount"]), D(goal["set_aside_amount"]), D(goal["remaining_amount"])
        raise AssertionError("no such goal")

    def balance(self, account_id):
        return D(str(self.db.get(Account, account_id).balance))

    def set_balance(self, account_id, amount):
        """What a bank sync does: the figure is replaced whole."""
        self.db.get(Account, account_id).balance = D(str(amount))
        self.db.commit()

    def accounts(self):
        return {a["id"]: a for a in self.call("GET", "/accounts/")}

    def held(self, account_id):
        return D(self.accounts()[account_id]["held_for_cards"])

    def rows(self):
        return self.db.query(Transaction).order_by(Transaction.id).all()


TODAY = date(2026, 12, 22)
