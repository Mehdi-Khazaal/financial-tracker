"""One answer against the clock and the bill: deadline, models, prices, caps.

The model is always a script. A script may take its time: the deadline is what
keeps an answer inside the 120 seconds the proxy in front of the API allows.
"""

import sys
import time
from decimal import Decimal
from types import SimpleNamespace

import anthropic
import pytest
from fastapi import HTTPException

from models.auth import User
from models.database import AssistantConversation, AssistantMessage, AssistantUsageDaily
from routers import assistant
from routers.assistant import model_specs
from services import assistant_usage
from utils import auth as auth_utils


def usage(**counts):
    base = dict(input_tokens=1000, output_tokens=100, cache_read_input_tokens=0, cache_creation_input_tokens=0, server_tool_use=None)
    return SimpleNamespace(**{**base, **counts})


def text(value):
    return SimpleNamespace(type="text", text=value)


def tool_use(name, input_, id_="t1"):
    return SimpleNamespace(type="tool_use", name=name, input=input_, id=id_)


def answer(*content, stop="end_turn", **counts):
    return SimpleNamespace(stop_reason=stop, content=list(content), usage=usage(**counts))


class FakeAPIError(Exception):
    pass


class Slow:
    """A stream that sends `parts` of text, one every `gap` seconds, or only silence."""

    def __init__(self, *parts, gap=0.05, silent_for=5.0, **counts):
        self.parts, self.gap, self.silent_for = parts, gap, silent_for
        self.closed = False
        self.current_message_snapshot = SimpleNamespace(content=[], usage=usage(output_tokens=1, **counts))

    def __iter__(self):
        for part in self.parts:
            time.sleep(self.gap)
            self.current_message_snapshot.content = [
                text("".join(b.text for b in self.current_message_snapshot.content) + part)
            ]
            yield part
        end = time.monotonic() + self.silent_for
        while time.monotonic() < end:
            time.sleep(0.02)
            yield "ping"

    def get_final_message(self):
        return answer(*self.current_message_snapshot.content)


def script(monkeypatch, *steps):
    """Each step answers one request: a message, a Slow stream, or an exception."""
    sent, streams = [], list(steps)

    class Stream:
        def __init__(self, step):
            self.step = step

        def __enter__(self):
            if isinstance(self.step, Slow):
                return self.step
            return SimpleNamespace(get_final_message=lambda: self.step)

        def __exit__(self, *_exc):
            if isinstance(self.step, Slow):
                self.step.closed = True
            return False

    class Messages:
        def stream(self, **kwargs):
            sent.append({**kwargs, "messages": list(kwargs["messages"])})
            step = streams.pop(0)
            if isinstance(step, Exception):
                raise step
            return Stream(step)

    class Client:
        def __init__(self, **_kwargs):
            self.messages = Messages()

    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key")
    monkeypatch.setitem(sys.modules, "anthropic", SimpleNamespace(Anthropic=Client, APIError=FakeAPIError))
    return sent


def hurry(monkeypatch, total=0.6, reserve=0.3):
    monkeypatch.setattr("routers.assistant.chat.TURN_DEADLINE_SECONDS", total)
    monkeypatch.setattr(assistant, "FINISH_RESERVE_SECONDS", reserve)


def ask(client, headers, message="Should I buy gold?"):
    return client.post("/assistant/chat", headers=headers, json={"message": message})


# ─── The deadline ─────────────────────────────────────────────────────────────
def test_the_deadline_leaves_room_inside_the_proxys_limit():
    assert assistant.TURN_DEADLINE_SECONDS <= 105
    assert 15 <= assistant.FINISH_RESERVE_SECONDS < assistant.TURN_DEADLINE_SECONDS / 2


def test_a_model_still_thinking_is_told_to_answer_with_what_it_has(client, db_session, auth_headers, account, monkeypatch):
    hurry(monkeypatch)
    thinking = Slow()
    sent = script(monkeypatch, answer(tool_use("list_accounts", {}), stop="tool_use"), thinking, answer(text("From your balances: yes.")))

    started = time.monotonic()
    body = ask(client, auth_headers).json()

    assert time.monotonic() - started < 2
    assert body["reply"] == "From your balances: yes."
    final = sent[-1]
    assert final["tool_choice"] == {"type": "none"} and final["output_config"] == {"effort": "low"}
    # Append-only: tools, system and everything sent before are untouched.
    assert final["tools"] == sent[0]["tools"] and final["system"] == sent[0]["system"]
    assert final["messages"][: len(sent[1]["messages"])] == sent[1]["messages"]
    assert "Answer now" in final["messages"][-1]["content"][0]["text"]
    # The abandoned request was hung up on, and what it read is on the bill.
    time.sleep(0.1)
    assert thinking.closed
    assert body["usage"]["input_tokens"] == 3000
    assert db_session.query(AssistantConversation).count() == 1


def test_an_answer_being_written_may_use_the_reserve(client, auth_headers, monkeypatch):
    hurry(monkeypatch, total=1.0, reserve=0.7)
    sent = script(monkeypatch, Slow("Buy ", "a ", "little.", gap=0.12, silent_for=0.1))

    assert ask(client, auth_headers).json()["reply"] == "Buy a little."
    assert len(sent) == 1


def test_an_answer_cut_off_is_kept_and_says_so(client, db_session, auth_headers, monkeypatch):
    hurry(monkeypatch)
    script(monkeypatch, Slow("Gold is a hedge."))

    response = ask(client, auth_headers)

    assert response.status_code == 200
    assert response.json()["reply"].startswith("Gold is a hedge.\n\nI ran out of time")
    saved = db_session.query(AssistantMessage).filter(AssistantMessage.role == "assistant").one()
    assert saved.content == response.json()["reply"]


def test_no_answer_at_all_is_said_plainly(client, auth_headers, monkeypatch):
    hurry(monkeypatch)
    script(monkeypatch, Slow(), Slow())
    assert ask(client, auth_headers).json()["reply"].startswith("I ran out of time before I had an answer.")


def test_a_paused_search_is_dropped_before_the_last_call(client, auth_headers, monkeypatch):
    """A call left without its result cannot be followed by the note."""
    hurry(monkeypatch)
    paused = answer(SimpleNamespace(type="server_tool_use", id="s1", name="web_search", input={}), stop="pause_turn")
    sent = script(monkeypatch, paused, Slow(), answer(text("Without the web: wait.")))

    assert ask(client, auth_headers).json()["reply"] == "Without the web: wait."
    assert [m["role"] for m in sent[1]["messages"]] == ["user", "assistant"]
    assert [m["role"] for m in sent[-1]["messages"]] == ["user", "user"]


# ─── Failures are paid for ────────────────────────────────────────────────────
def test_a_turn_that_fails_still_counts(client, db_session, user, auth_headers, monkeypatch):
    script(monkeypatch, answer(tool_use("list_accounts", {}), stop="tool_use"), FakeAPIError("overloaded"))

    assert ask(client, auth_headers).status_code == 502

    row = db_session.query(AssistantUsageDaily).one()
    assert row.turns == 1
    # 1,000 tokens in and 100 out on claude-sonnet-5-6.
    assert Decimal(str(row.cost_usd)) == Decimal("0.003")
    assert db_session.query(AssistantConversation).count() == 0


# ─── Models ───────────────────────────────────────────────────────────────────
def test_defaults_are_the_current_models():
    assert {t: s["model"] for t, s in assistant.TIERS.items()} == {
        "quick": "claude-haiku-5-5", "standard": "claude-sonnet-5-6", "deep": "claude-sonnet-5-6",
    }
    assert all(s["model"] in model_specs.SPECS for s in assistant.TIERS.values())


@pytest.mark.parametrize("model, options, search", [
    ("claude-haiku-4-5", {}, "web_search_20250305"),
    ("claude-haiku-5-5", {"thinking": {"type": "adaptive"}, "output_config": {"effort": "high"}}, "web_search_20260209"),
    ("claude-sonnet-5", {"thinking": {"type": "adaptive"}, "output_config": {"effort": "high"}}, "web_search_20260209"),
    ("claude-sonnet-5-6", {"thinking": {"type": "adaptive"}, "output_config": {"effort": "high"}}, "web_search_20260209"),
])
def test_a_tier_can_be_moved_and_sends_only_what_that_model_takes(client, auth_headers, monkeypatch, model, options, search):
    monkeypatch.setenv("ASSISTANT_MODEL_DEEP", model)
    sent = script(monkeypatch, answer(text("ok")))

    body = ask(client, auth_headers).json()

    assert body["usage"]["model"] == sent[0]["model"] == model
    assert {k: sent[0][k] for k in ("thinking", "output_config") if k in sent[0]} == options
    assert sent[0]["tools"][-1]["type"] == search


def test_an_unknown_model_falls_back_instead_of_failing(monkeypatch):
    monkeypatch.setenv("ASSISTANT_MODEL_QUICK", "claude-something-9")
    assert model_specs.model_for("quick", "claude-haiku-5-5") == "claude-haiku-5-5"


# ─── Prices ───────────────────────────────────────────────────────────────────
@pytest.mark.parametrize("model, expected", [
    # A million each of input, output, cache read and cache write, one search.
    ("claude-sonnet-5", "14.71"),      # 2 + 10 + 0.2 + 2.5 + 0.01
    ("claude-sonnet-5-6", "14.61"),    # cache reads at a twentieth
    ("claude-haiku-4-5", "7.36"),
    ("claude-haiku-5-5", "3.685"),     # over 100k tokens: 0.5 + 2.5 + 0.05 + 0.625
])
def test_each_model_has_its_own_prices(model, expected):
    cost = model_specs.price(
        model, input_tokens=10**6, output_tokens=10**6, cache_read=10**6, cache_write=10**6, web_searches=1,
    )
    assert cost == Decimal(expected)


def test_long_prompts_are_judged_one_request_at_a_time():
    """Three requests of 60k are three short ones, not one of 180k."""
    totals = assistant.usage._new_totals()
    for _ in range(3):
        assistant._accumulate_usage(totals, answer(input_tokens=60_000, output_tokens=0), "claude-haiku-5-5")
    assert totals["cost_usd"] == Decimal("0.018")
    assistant._accumulate_usage(totals, answer(input_tokens=1, output_tokens=0, cache_read_input_tokens=100_000), "claude-haiku-5-5")
    assert totals["cost_usd"] == Decimal("0.018") + Decimal("0.0050005")


def test_searches_are_part_of_the_cost(client, db_session, auth_headers, monkeypatch):
    script(monkeypatch, answer(text("ok"), server_tool_use=SimpleNamespace(web_search_requests=3)))
    body = ask(client, auth_headers).json()
    assert body["usage"]["web_searches"] == 3
    assert body["usage"]["estimated_cost_usd"] == 0.033
    assert Decimal(str(db_session.query(AssistantUsageDaily).one().cost_usd)) == Decimal("0.033")


# ─── The cap everyone shares ──────────────────────────────────────────────────
def test_the_shared_cap_counts_everyone_and_zero_turns_it_off(db_session, user, monkeypatch):
    other = User(email="o@example.com", username="other", hashed_password=auth_utils.get_password_hash("Password123"))
    db_session.add(other)
    db_session.commit()
    monkeypatch.setenv("ASSISTANT_GLOBAL_DAILY_COST_CAP_USD", "2")
    assistant_usage.record_turn(db_session, other, Decimal("1.99"))
    assistant_usage.enforce_caps(db_session, user)
    assistant_usage.record_turn(db_session, other, Decimal("0.01"))

    with pytest.raises(HTTPException) as refused:
        assistant_usage.enforce_caps(db_session, user)
    assert refused.value.status_code == 429

    monkeypatch.setenv("ASSISTANT_GLOBAL_DAILY_COST_CAP_USD", "0")
    assistant_usage.enforce_caps(db_session, user)
    monkeypatch.delenv("ASSISTANT_GLOBAL_DAILY_COST_CAP_USD")
    assert assistant_usage.global_cost_cap() == Decimal("10.00")


def test_the_shared_cap_is_one_utc_day_whatever_the_zone(db_session, user, monkeypatch):
    """Two zones whose local dates never agree still fill one cap."""
    other = User(email="z@example.com", username="far", hashed_password=auth_utils.get_password_hash("Password123"), timezone="Pacific/Kiritimati")
    user.timezone = "Pacific/Niue"
    db_session.add(other)
    db_session.commit()
    monkeypatch.setenv("ASSISTANT_GLOBAL_DAILY_COST_CAP_USD", "2")
    assistant_usage.record_turn(db_session, other, Decimal("2"))
    with pytest.raises(HTTPException) as refused:
        assistant_usage.enforce_caps(db_session, user)
    assert "UTC" in refused.value.detail


def test_two_first_answers_of_a_day_both_count(db_session, user, monkeypatch):
    """Both looked before either had written, and found no row for the day."""
    monkeypatch.setattr(assistant_usage, "_row", lambda *_args: None)
    assistant_usage.record_turn(db_session, user, Decimal("0.01"))
    assistant_usage.record_turn(db_session, user, Decimal("0.02"))
    row = db_session.query(AssistantUsageDaily).one()
    assert (row.turns, Decimal(str(row.cost_usd))) == (2, Decimal("0.03"))


# ─── Saving ───────────────────────────────────────────────────────────────────
def test_an_answer_whose_cards_cannot_be_saved_leaves_nothing_but_its_cost(client, db_session, auth_headers, account, monkeypatch):
    from routers.assistant import chat

    card = tool_use("add_loan", {"borrower_name": "Sam", "amount": 5})

    def once():
        return script(monkeypatch, answer(card, stop="tool_use"), answer(text("Ready.")))

    def broken(*_args):
        raise RuntimeError("no room")

    once()
    with monkeypatch.context() as patch:
        patch.setattr(chat, "_stage_pending_action", broken)
        with pytest.raises(RuntimeError):
            ask(client, auth_headers)
    assert db_session.query(AssistantConversation).count() == db_session.query(AssistantMessage).count() == 0
    assert db_session.query(AssistantUsageDaily).one().turns == 1

    once()
    assert len(ask(client, auth_headers).json()["pending_actions"]) == 1
    assert db_session.query(AssistantMessage).count() == 2


# ─── Hanging up ───────────────────────────────────────────────────────────────
@pytest.fixture
def silent_provider():
    """A real server: it starts an answer, then only thinks. Records who is connected."""
    import json
    import socketserver
    import threading
    from http.server import BaseHTTPRequestHandler

    state = SimpleNamespace(requests=[], hung_up=threading.Event(), open_at_request=[], open=0)
    lock = threading.Lock()

    def event(name, data):
        return f"event: {name}\ndata: {json.dumps({'type': name, **data})}\n\n".encode()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["content-length"])))
            with lock:
                state.requests.append(body)
                state.open_at_request.append(state.open)
                state.open += 1
            self.send_response(200)
            self.send_header("content-type", "text/event-stream")
            self.end_headers()
            start = {"id": "m", "type": "message", "role": "assistant", "model": "m", "content": [], "stop_reason": None,
                     "stop_sequence": None, "usage": {"input_tokens": 1000, "output_tokens": 1}}
            self.wfile.write(event("message_start", {"message": start}))
            self.wfile.flush()
            if len(state.requests) == 1:
                self.connection.settimeout(20)
                try:
                    self.connection.recv(1)  # Returns when the other side hangs up.
                except OSError:
                    pass
                state.hung_up.set()
            else:
                self.wfile.write(event("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}}))
                self.wfile.write(event("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": "Yes."}}))
                self.wfile.write(event("content_block_stop", {"index": 0}))
                self.wfile.write(event("message_delta", {"delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 5}}))
                self.wfile.write(event("message_stop", {}))
            with lock:
                state.open -= 1

    server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    state.url = f"http://127.0.0.1:{server.server_address[1]}"
    yield state
    server.shutdown()
    server.server_close()


def test_a_silent_request_is_cut_before_the_next_one_starts(client, auth_headers, monkeypatch, silent_provider):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", silent_provider.url)
    # The first real client loads certificates, seconds on a busy machine: not on the clock.
    anthropic.Anthropic(api_key="test-key").close()
    hurry(monkeypatch, total=18, reserve=12)

    started = time.monotonic()
    body = ask(client, auth_headers).json()

    assert body["reply"] == "Yes." and time.monotonic() - started < 11
    assert silent_provider.hung_up.is_set()
    # Never two at once, and what the first had read is on the bill.
    assert silent_provider.open_at_request[-1] == 0 and len(silent_provider.requests) == 2
    assert body["usage"]["input_tokens"] == 2000


def test_no_tool_runs_in_the_time_kept_for_writing(client, auth_headers, monkeypatch):
    hurry(monkeypatch, total=1.0, reserve=0.8)
    ran = []
    monkeypatch.setitem(assistant.READ_TOOLS, "list_accounts", lambda *_a, **_k: ran.append(1) or [])

    class Late(Slow):
        def get_final_message(self):
            return answer(text("Let me look."), tool_use("list_accounts", {}), stop="tool_use")

    script(monkeypatch, Late("Let ", "me ", "look.", gap=0.12, silent_for=0))
    assert ask(client, auth_headers).json()["reply"].startswith("Let me look.\n\nI ran out of time")
    assert not ran


def test_the_second_tool_of_a_slow_pair_is_not_started(client, auth_headers, monkeypatch):
    hurry(monkeypatch, total=1.0, reserve=0.8)
    ran = []

    def slow_tool(*_args, **_kwargs):
        ran.append(1)
        time.sleep(0.3)
        return []

    monkeypatch.setitem(assistant.READ_TOOLS, "list_accounts", slow_tool)
    sent = script(
        monkeypatch, answer(tool_use("list_accounts", {}, "a"), tool_use("list_accounts", {}, "b"), stop="tool_use"), answer(text("Done.")),
    )
    assert ask(client, auth_headers).json()["reply"] == "Done."
    assert len(ran) == 1
    results = sent[-1]["messages"][-2]["content"]
    assert "Not run" in results[1]["content"] and results[1]["tool_use_id"] == "b"
