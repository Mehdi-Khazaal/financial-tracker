"""Random sequences of everything a person or a bank can do, checked after each step.

The rules that must hold whatever the order:

* a purchase is never paid from goals for more than it cost, a refund never
  comes off more than came in, and a goal never covers more than it paid;
* nothing about a goal moves a balance;
* money is never set aside that an account does not have free: an account can
  end up over-promised only because the bank's figure fell, never by us;
* what the app shows is what the rows add up to.
"""

import random
from collections import defaultdict
from decimal import Decimal

import pytest

from models.database import (
    Account, GoalSpend, GoalSpendRefund, GoalSpendReturn, GoalSpendSource, SavingsGoal, SavingsGoalAllocation, Transaction,
)
from services import goal_spending
from services.goal_spending import money
from tests.goal_world import World

D = Decimal
ZERO = D("0")


STEPS = {
    "set_aside": 2, "buy": 4, "pay": 7, "refund": 5, "undo": 1, "unmatch": 2, "edit": 3, "delete": 1,
    "archive": 1, "restore": 2, "bank": 2, "card_paid": 1, "card_payment": 2, "refile": 2,
}


def total(rows, key, value):
    out = defaultdict(lambda: ZERO)
    for row in rows:
        out[key(row)] += money(value(row))
    return out


class Checker:
    def __init__(self, world):
        self.world = world
        self.promised = {}

    def check(self, balances_before=None):
        db = self.world.db
        db.expire_all()
        spends, sources = db.query(GoalSpend).all(), db.query(GoalSpendSource).all()
        refunds, returns = db.query(GoalSpendRefund).all(), db.query(GoalSpendReturn).all()
        allocations = db.query(SavingsGoalAllocation).all()
        amounts = {tx.id: money(tx.amount) for tx in db.query(Transaction)}

        for row in [*spends, *sources, *refunds, *allocations]:
            assert money(row.amount) > 0 and money(row.amount) == D(str(row.amount))
        for tx_id, paid in total(spends, lambda s: s.transaction_id, lambda s: s.amount).items():
            assert paid <= max(ZERO, -amounts[tx_id]), "more than the purchase cost"
        for tx_id, back in total(refunds, lambda r: r.transaction_id, lambda r: r.amount).items():
            assert back <= max(ZERO, amounts[tx_id]), "more than came back"
        covered = total(sources, lambda s: s.spend_id, lambda s: s.amount)
        refunded = total(refunds, lambda r: r.spend_id, lambda r: r.amount)
        released = total(returns, lambda r: r.source_id, lambda r: r.released)
        by_refund = total(returns, lambda r: r.refund_id, lambda r: r.released)
        for spend in spends:
            assert covered[spend.id] <= money(spend.amount)
            assert refunded[spend.id] <= money(spend.amount)
            net = sum((money(s.amount) - released[s.id] for s in sources if s.spend_id == spend.id), ZERO)
            assert ZERO <= net <= money(spend.amount) - refunded[spend.id]
        for source in sources:
            assert released[source.id] <= money(source.amount)
        for refund in refunds:
            assert by_refund[refund.id] <= money(refund.amount)
        for row in returns:
            assert ZERO <= money(row.restored) <= money(row.released)

        pairs = [(a.goal_id, a.account_id) for a in allocations]
        assert len(pairs) == len(set(pairs))
        archived = {g.id for g in db.query(SavingsGoal) if g.archived_at}
        assert not archived & {a.goal_id for a in allocations}

        balances = {a.id: money(a.balance) for a in db.query(Account)}
        held = goal_spending.held_by_account(db, self.world.user.id)
        promised = total(allocations, lambda a: a.account_id, lambda a: a.amount)
        for account_id, amount in promised.items():
            before = self.promised.get(account_id, ZERO)
            assert amount <= max(before, balances[account_id] - held.get(account_id, ZERO)), "set aside money that is not there"
        self.promised = dict(promised)
        owed = sum((amount for amount in held.values()), ZERO)
        assert owed <= sum((max(ZERO, -money(a.balance)) for a in db.query(Account) if a.type == "credit_card"), ZERO)
        if balances_before is not None:
            assert balances == balances_before, "a goal moved a balance"

        aside = total(allocations, lambda a: a.goal_id, lambda a: a.amount)
        used = total(spends, lambda s: s.goal_id, lambda s: s.amount)
        spend_goal = {s.id: s.goal_id for s in spends}
        for refund in refunds:
            used[spend_goal[refund.spend_id]] -= money(refund.amount)
        for goal in self.world.goals() + self.world.goals(archived=True):
            progress = aside[goal["id"]] + (ZERO if goal["is_emergency_fund"] else used[goal["id"]])
            assert (D(goal["used_amount"]), D(goal["set_aside_amount"])) == (used[goal["id"]], aside[goal["id"]])
            assert D(goal["remaining_amount"]) == max(ZERO, D(goal["target_amount"]) - progress)
        return balances


@pytest.fixture
def world(client, auth_headers, db_session, user):
    return World(client, auth_headers, db_session, user)


def request(world, method, path, body=None):
    """Any answer is fine except a crash: a refusal is a rule at work."""
    answer = world.client.request(method, path, json=body, headers=world.headers)
    assert answer.status_code < 500, answer.text
    world.db.expire_all()
    return answer


@pytest.mark.parametrize("seed", range(10))
def test_any_order_of_events_keeps_the_rules(world, seed):
    rng = random.Random(seed)
    cents = lambda low, high: D(rng.randint(low * 100, high * 100)) / 100  # noqa: E731
    checking = world.account("Checking", "checking", 1500)
    amex = world.account("Amex", "credit_card", -200)
    cash = [world.savings, checking]
    goals = [world.goal("Trip", 3000), world.goal("Emergency", 2000, is_emergency_fund=True), world.goal("Bike", 800)]
    world.set_aside(goals[0], {world.savings: 900, checking: 400})
    for amount in (310, 95.5):
        world.buy(amount)
    checker = Checker(world)
    counts = defaultdict(int)

    def pick(rows):
        return rng.choice(rows) if rows else None

    for _ in range(60):
        before = checker.check()
        purchases = [t.id for t in world.db.query(Transaction).filter(Transaction.amount < 0)]
        deposits = [t.id for t in world.db.query(Transaction).filter(Transaction.amount > 0)]
        spend, refund = pick(world.db.query(GoalSpend).all()), pick(world.db.query(GoalSpendRefund).all())
        goal, on = rng.choice(goals), f"2026-12-{rng.randint(1, 22):02d}"
        step = rng.choices(list(STEPS), weights=list(STEPS.values()))[0]
        only_goal = False
        answer = None
        if step == "set_aside":
            only_goal = True
            answer = request(world, "PUT", f"/savings-goals/{goal}/allocations", {
                "allocations": [{"account_id": a, "amount": str(cents(0, 900))} for a in cash]})
        elif step == "buy":
            sign = rng.choice([-1, -1, 1])
            answer = request(world, "POST", "/transactions/", {
                "account_id": rng.choice([world.card, amex, checking]), "amount": str(sign * cents(5, 700)),
                "description": rng.choice(["United", "Hotel", "Food"]), "transaction_date": on, "category_id": world.travel})
        elif step == "pay" and purchases:
            only_goal = True
            body = {"transaction_id": rng.choice(purchases)}
            if rng.random() < 0.4:
                body["amount"] = str(cents(1, 200))
            if rng.random() < 0.3:
                body["sources"] = [{"account_id": rng.choice(cash), "amount": str(cents(1, 60))}]
            answer = request(world, "POST", f"/savings-goals/{goal}/spends", body)
        elif step == "refund" and spend and deposits:
            only_goal = True
            answer = request(world, "POST", f"/savings-goals/{spend.goal_id}/spends/{spend.id}/refunds",
                             {"transaction_id": rng.choice(deposits)})
        elif step == "undo" and spend:
            only_goal = True
            answer = request(world, "DELETE", f"/savings-goals/{spend.goal_id}/spends/{spend.id}")
        elif step == "unmatch" and refund:
            only_goal = True
            goal_id = world.db.get(GoalSpend, refund.spend_id).goal_id
            answer = request(world, "DELETE", f"/savings-goals/{goal_id}/spends/{refund.spend_id}/refunds/{refund.id}")
        elif step == "edit" and (purchases or deposits):
            tx_id = rng.choice(purchases + deposits)
            sign = -1 if (tx_id in purchases) == (rng.random() < 0.9) else 1
            answer = request(world, "PUT", f"/transactions/{tx_id}", {"amount": str(sign * cents(1, 700))})
        elif step == "delete" and (purchases or deposits):
            answer = request(world, "DELETE", f"/transactions/{rng.choice(purchases + deposits)}")
        elif step in ("archive", "restore"):
            only_goal = True
            answer = request(world, "POST", f"/savings-goals/{goal}/{step}")
        elif step == "bank":
            world.set_balance(rng.choice(cash), cents(0, 3000))
        elif step == "card_paid":
            only_goal = True
            answer = request(world, "POST", f"/savings-goals/{goal}/card-paid",
                             {"card_account_id": rng.choice([world.card, amex]), "paid": rng.random() < 0.7})
        elif step == "card_payment":
            answer = request(world, "POST", "/transfers/", {
                "from_account_id": rng.choice(cash), "to_account_id": rng.choice([world.card, amex]),
                "amount": str(cents(1, 400)), "transfer_date": on})
        elif step == "refile" and purchases:
            answer = request(world, "PUT", f"/transactions/{rng.choice(purchases)}",
                             {"category_id": rng.choice([world.travel, world.travel, world.moves, None])})
        if answer is not None and answer.status_code < 300:
            counts[step] += 1
        checker.check(before if only_goal else None)
    assert counts["pay"] >= 2, "the run did something"


@pytest.mark.parametrize("seed", range(4))
def test_undoing_everything_puts_every_goal_back_where_it_was(world, seed):
    """With money to spare in every account, nothing is lost on the way."""
    rng = random.Random(100 + seed)
    world.set_balance(world.savings, 100000)
    checking = world.account("Checking", "checking", 100000)
    goals = [world.goal("Trip", 9000), world.goal("Bike", 9000)]
    for goal in goals:
        world.set_aside(goal, {world.savings: D("812.37"), checking: D("455.03")})
    start = {goal: world.state(goal) for goal in goals}
    rows = [world.buy(D(rng.randint(100, 60000)) / 100, account=rng.choice([world.card, checking])) for _ in range(6)]
    backs = [world.buy(-D(rng.randint(100, 20000)) / 100, account=rng.choice([world.card, checking]), on="2026-12-15")
             for _ in range(4)]
    for _ in range(25):
        spend = rng.choice(world.db.query(GoalSpend).all() or [None])
        if spend is None or rng.random() < 0.4:
            request(world, "POST", f"/savings-goals/{rng.choice(goals)}/spends",
                    {"transaction_id": rng.choice(rows), "amount": str(D(rng.randint(100, 30000)) / 100)})
        elif rng.random() < 0.4:
            request(world, "POST", f"/savings-goals/{spend.goal_id}/spends/{spend.id}/refunds",
                    {"transaction_id": rng.choice(backs)})
        else:
            tx_id = rng.choice(rows)
            request(world, "PUT", f"/transactions/{tx_id}", {"amount": str(-D(rng.randint(100, 60000)) / 100)})
    assert world.db.query(GoalSpend).count()
    for spend_id, goal_id in world.db.query(GoalSpend.id, GoalSpend.goal_id).all():
        world.undo(goal_id, spend_id)
    assert {goal: world.state(goal) for goal in goals} == start
