"""One answer: the model loop, the tools it calls, and the clock it runs against.

The model is read on its own thread so the deadline holds whatever the
provider does. An HTTP timeout cannot do that: it only limits the silence
between two pieces of a stream, and a long answer is never silent. The thread
touches nothing but the API client; every database read stays on this one.
"""

import socket
import threading
import time
from decimal import Decimal
from types import SimpleNamespace
from typing import Optional

from fastapi import HTTPException
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from models.auth import User
from routers import assistant as config
from routers.assistant.helpers import _dump, _visual_block_for_tool
from routers.assistant.model_specs import request_options
from routers.assistant.tools import READ_TOOLS, _untrusted_tool_result
from routers.assistant.usage import _accumulate_usage, _collect_sources, _new_totals
from routers.assistant.writes import WRITE_TOOLS, propose
from utils.logging import get_logger, kv

logger = get_logger(__name__)

# How long to wait for a request that was hung up on to stop.
HANG_UP_SECONDS = 2.0

FINISH_NOTE = (
    "[Fintrack] Time for this answer is almost up. No more tools can run. Answer now from what you "
    "already have, briefly, and say plainly which part you could not check."
)
CUT_SHORT = "I ran out of time, so this answer stops here. Ask me to continue and I will pick it up."
NO_TIME = "I ran out of time before I had an answer. Nothing was changed. A narrower question should fit."


def _text_of(message) -> str:
    content = getattr(message, "content", None) or []
    return "".join(getattr(b, "text", "") or "" for b in content if getattr(b, "type", None) == "text").strip()


class _ModelCall:
    """One streamed request, read on a thread that can be left behind."""

    def __init__(self, client, kwargs: dict):
        self._client, self._kwargs = client, kwargs
        self._stream = None
        self._abandoned = False
        self._done = threading.Event()
        self.message = None
        self.error: Optional[BaseException] = None
        threading.Thread(target=self._read, name="assistant-model", daemon=True).start()

    def _read(self) -> None:
        try:
            with self._client.messages.stream(**self._kwargs) as stream:
                self._stream = stream
                if hasattr(stream, "__iter__"):
                    for _ in stream:
                        # `abandon` came before there was a connection to cut.
                        if self._abandoned:
                            return
                message = stream.get_final_message()
                # A connection we cut can end like a finished one.
                if not self._abandoned or getattr(message, "stop_reason", None):
                    self.message = message
        except BaseException as exc:  # handed to the waiting thread
            self.error = exc
        finally:
            self._done.set()

    def wait(self, until: float) -> bool:
        """True once the answer is complete, False when `until` came first."""
        finished = self._done.wait(max(0.0, until - time.monotonic()))
        if finished and self.error is not None:
            raise self.error
        return finished

    def so_far(self):
        """What has arrived, or None before the first piece."""
        try:
            return self._stream.current_message_snapshot
        except (AttributeError, AssertionError):
            return None

    def abandon(self):
        """Hang up, wait for the reader to stop, and return what had arrived.

        The connection is shut down from here. A flag alone is only read when
        the next piece comes, and a model that is thinking or searching may
        send none for a long time while the provider goes on billing.
        """
        self._abandoned = True
        try:
            self._stream.response.extensions["network_stream"].get_extra_info("socket").shutdown(socket.SHUT_RDWR)
        except (AttributeError, KeyError, OSError):
            pass  # Not connected yet, or closed already.
        if not self._done.wait(HANG_UP_SECONDS):
            logger.warning("assistant_request_still_open")
        # It may have finished in the meantime.
        return self.message or self.so_far()


class Turn:
    def __init__(self, db: Session, user: User, *, model: str, effort: Optional[str], deadline: float):
        self.db, self.user = db, user
        self.model, self.effort, self.deadline = model, effort, deadline
        self.pending_actions: list[dict] = []
        self.visual_blocks: list[dict] = []
        self.sources: list[dict] = []
        self.usage = _new_totals()
        self.response = None
        # The clock decided how this answer ended.
        self.out_of_time = False
        self._cut_text: Optional[str] = None

    @property
    def cost(self) -> Decimal:
        return self.usage["cost_usd"]

    # ── The loop ──────────────────────────────────────────────────────────────
    def run(self, anthropic, api_key: str, *, system: list, tools: list, messages: list) -> None:
        """Answer, appending to `messages` and never editing them.

        `system`, `tools` and what was already sent stay as they were for the
        whole turn. The cache depends on it, and newer models refuse thinking
        blocks whose earlier context has changed.
        """
        client = anthropic.Anthropic(api_key=api_key, timeout=float(config.TURN_DEADLINE_SECONDS), max_retries=1)
        request = {
            "model": self.model,
            "max_tokens": config.MAX_TOKENS,
            "system": system,
            "tools": tools,
            "messages": messages,
            # Auto-places the fourth breakpoint on the last cacheable block,
            # so each loop iteration reads the previous iteration's prefix.
            "cache_control": {"type": "ephemeral"},
        }
        answer_from = self.deadline - config.FINISH_RESERVE_SECONDS
        pause_resumes = 0
        for _ in range(config.MAX_TOOL_ITERATIONS):
            if time.monotonic() >= answer_from:
                return self._finish(client, request)
            call = _ModelCall(client, {**request, **request_options(self.model, self.effort)})
            if not self._wait(call, answer_from):
                if not _text_of(call.so_far()):
                    # Still thinking or searching. Start the answer instead.
                    partial = call.abandon()
                    if call.message is None:
                        self._count_partial(partial)
                        return self._finish(client, request)
                # The answer is already being written: let it use the reserve.
                elif not self._wait(call, self.deadline):
                    return self._cut(call)
            response = self._take(call.message)

            if response.stop_reason == "refusal":
                logger.warning("assistant_refusal %s", kv(user_id=self.user.id))
                return

            # Server-side tools run their own loop inside the response. When it
            # hits an iteration cap the turn pauses; re-sending resumes it.
            if response.stop_reason == "pause_turn":
                if pause_resumes >= config.MAX_PAUSE_RESUMES:
                    return
                pause_resumes += 1
                messages.append({"role": "assistant", "content": response.content})
                continue

            if response.stop_reason != "tool_use":
                return

            # The reserve is for writing, not for reading more of the ledger.
            if time.monotonic() >= answer_from:
                written = _text_of(response)
                if not written:
                    return self._finish(client, request)
                self.out_of_time, self._cut_text = True, written
                return

            # Skips thinking, text, and the server_tool_use /
            # web_search_tool_result pairs, which are already resolved.
            results = [
                {"type": "tool_result", "tool_use_id": block.id, "content": self._tool_in_time(block, answer_from)}
                for block in response.content if block.type == "tool_use"
            ]
            # An empty content array is rejected by the API, so only continue
            # the loop when at least one client-side tool actually ran.
            if not results:
                return
            # Echo content back verbatim — thinking blocks must survive intact
            # alongside the tool_use blocks they belong to.
            messages.append({"role": "assistant", "content": response.content})
            messages.append({"role": "user", "content": results})

    def _wait(self, call: _ModelCall, until: float) -> bool:
        try:
            return call.wait(until)
        except Exception:
            # What a broken answer had already used is billed all the same.
            self._count_partial(call.so_far())
            raise

    def _take(self, response):
        self.response = response
        _accumulate_usage(self.usage, response, self.model)
        _collect_sources(response, self.sources)
        return response

    # ── Running out of time ───────────────────────────────────────────────────
    def _finish(self, client, request: dict) -> None:
        """One last call that may only write: no tools, little thinking."""
        self.out_of_time = True
        messages = request["messages"]
        # A paused search may end in a call without its result, which nothing
        # but a plain resume may follow.
        while messages and messages[-1]["role"] == "assistant":
            messages.pop()
        messages.append({"role": "user", "content": [{"type": "text", "text": FINISH_NOTE}]})
        # `tools` stays as it was; only the permission to use them goes.
        call = _ModelCall(client, {
            **request, **request_options(self.model, "low"), "tool_choice": {"type": "none"},
        })
        if not self._wait(call, self.deadline):
            return self._cut(call)
        self._take(call.message)

    def _cut(self, call: _ModelCall) -> None:
        self.out_of_time = True
        partial = call.abandon()
        self._count_partial(partial)
        self._cut_text = _text_of(partial)

    def _count_partial(self, partial) -> None:
        """Price an answer that was cut off.

        Input is known from the first piece. Output is only counted at the end,
        so it is estimated from the text: too low when it was mostly thinking.
        """
        usage = getattr(partial, "usage", None)
        if usage is None:
            return
        written = max(getattr(usage, "output_tokens", 0) or 0, len(_text_of(partial)) // 4)
        _accumulate_usage(self.usage, SimpleNamespace(usage=SimpleNamespace(
            input_tokens=getattr(usage, "input_tokens", 0),
            output_tokens=written,
            cache_read_input_tokens=getattr(usage, "cache_read_input_tokens", 0),
            cache_creation_input_tokens=getattr(usage, "cache_creation_input_tokens", 0),
            server_tool_use=getattr(usage, "server_tool_use", None),
        )), self.model)

    # ── Tools ─────────────────────────────────────────────────────────────────
    def _tool_in_time(self, block, until: float) -> str:
        if time.monotonic() >= until:
            return _dump({"error": "Not run: time for this answer is almost up."})
        return self._run_tool(block.name, dict(block.input or {}))

    def _run_tool(self, name: str, tool_input: dict) -> str:
        if name not in READ_TOOLS and name not in WRITE_TOOLS:
            return _dump({"error": f"Unknown tool {name}"})
        try:
            if name in WRITE_TOOLS:
                return self._propose(name, tool_input)
            result = READ_TOOLS[name](self.db, self.user, **tool_input)
            block = _visual_block_for_tool(name, tool_input, result, as_of=config._user_today(self.user))
            if block:
                self.visual_blocks.append(block)
            return _untrusted_tool_result(name, _dump(result))
        except HTTPException as exc:
            return _untrusted_tool_result(name, _dump({"error": exc.detail}))
        except (SQLAlchemyError, TypeError, ValueError) as exc:
            self.db.rollback()
            logger.exception("assistant_tool_error %s", kv(tool=name, error=str(exc), user_id=self.user.id))
            return _dump({"error": "The requested ledger data could not be read."})

    def _propose(self, name: str, tool_input: dict) -> str:
        card = propose(self.db, self.user, name, tool_input)
        preview = {"summary": card.summary, "details": card.details, "warning": card.warning}
        self.pending_actions.append({"tool": name, "input": card.input, **preview})
        return (
            "Proposed and surfaced to the user for confirmation. It is NOT executed yet — "
            "do not say it is done. Briefly tell the user what you prepared, repeat any warning, "
            "and ask them to confirm. The card shows:\n" + _untrusted_tool_result(name, _dump(preview))
        )

    # ── The reply ─────────────────────────────────────────────────────────────
    def reply(self) -> str:
        if self._cut_text is not None:
            return f"{self._cut_text}\n\n{CUT_SHORT}" if self._cut_text else NO_TIME
        text = _text_of(self.response)
        if text:
            if self.response.stop_reason == "max_tokens":
                return f"{text}\n\nThis answer reached its length limit. Ask me to continue."
            return text
        if self.pending_actions:
            return "I prepared this for you. Nothing changes until you confirm."
        if getattr(self.response, "stop_reason", None) == "refusal":
            return "I can't help with that particular request. Try rephrasing it, or ask me something else."
        if self.out_of_time:
            return NO_TIME
        return "I'm not sure how to help with that — could you rephrase?"
