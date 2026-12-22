"""A bank at the HTTP layer: `requests.post` is replaced, nothing above it is.

So `_plaid_post` runs for real, including how it reads Plaid's error bodies,
which arrive as HTTP 400 with JSON.
"""

import json

import requests

from routers import plaid_router


def response(status: int, body) -> requests.Response:
    result = requests.Response()
    result.status_code = status
    result._content = body if isinstance(body, bytes) else json.dumps(body).encode()
    return result


def error(code: str, status: int = 400) -> requests.Response:
    return response(status, {
        "error_type": "ITEM_ERROR", "error_code": code, "display_message": None,
        "error_message": f"message with access-sandbox-1234-abcd for {code}", "request_id": "r",
    })


def bank_account(account_id, name="Everyday Checking", mask="1111", subtype="checking", current=1000):
    return {
        "account_id": account_id, "name": name, "official_name": name, "mask": mask,
        "subtype": subtype, "balances": {"current": current, "available": current},
    }


def bank_tx(tx_id, account_id, amount=15.99, day="2026-11-02", name="COFFEE SHOP 12", **extra):
    return {
        "transaction_id": tx_id, "account_id": account_id, "amount": amount, "date": day,
        "name": name, "merchant_name": None, "pending": False, **extra,
    }


class FakePlaid:
    """Serves whatever `accounts` and `pages` hold when a call arrives."""

    def __init__(self, monkeypatch):
        self.accounts: list[dict] = []
        self.pages: list[dict] = []
        self.item_error = None
        self.overrides: dict[str, requests.Response] = {}
        self.exchange = {"access_token": "access-sandbox-new", "item_id": "item-new"}
        self.calls: list[tuple[str, dict]] = []
        monkeypatch.setattr(plaid_router.requests, "post", self.post)

    def post(self, url, json=None, timeout=None):
        path = url.split("plaid.com", 1)[1]
        self.calls.append((path, json))
        if path in self.overrides:
            answer = self.overrides[path]
            return answer(json) if callable(answer) else answer
        if path == "/accounts/get":
            return response(200, {"accounts": self.accounts, "item": {"error": self.item_error}})
        if path == "/transactions/sync":
            page = self.pages.pop(0) if self.pages else {}
            if isinstance(page, requests.Response):
                return page
            return response(200, {
                "added": [], "modified": [], "removed": [],
                "next_cursor": f"cursor-{len(self.calls)}", "has_more": bool(self.pages), **page,
            })
        if path == "/item/public_token/exchange":
            return response(200, self.exchange)
        if path == "/link/token/create":
            return response(200, {"link_token": "link-1"})
        return response(200, {})

    def paths(self):
        return [path for path, _ in self.calls]
