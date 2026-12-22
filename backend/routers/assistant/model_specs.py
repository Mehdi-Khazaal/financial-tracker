"""What each Claude model costs and which request parameters it takes.

Checked against the Claude API docs in December 2026. A tier's model can be
changed without a deploy (`ASSISTANT_MODEL_QUICK`, `_STANDARD`, `_DEEP`), so a
request is always built from the model's own row here: a parameter one model
needs is an error on another. A model without a row is refused, because Fin
could neither build its request nor price it.
"""

import os
from dataclasses import dataclass
from decimal import Decimal
from typing import Optional

from utils.logging import get_logger, kv

logger = get_logger(__name__)

MILLION = Decimal(1_000_000)
# $10 per 1,000 searches, on every model. Searches that fail are not billed.
WEB_SEARCH_PRICE = Decimal("0.01")


@dataclass(frozen=True)
class ModelSpec:
    """Prices are USD per million tokens."""
    input: Decimal
    output: Decimal
    # Multiples of the input price. Writes are for the 5-minute cache.
    cache_read: Decimal = Decimal("0.1")
    cache_write: Decimal = Decimal("1.25")
    # Requests whose whole prompt (cached parts included) is longer than
    # `long_over` tokens are charged at the long prices, output too.
    long_over: Optional[int] = None
    long_input: Decimal = Decimal("0")
    long_output: Decimal = Decimal("0")
    # `thinking: {"type": "adaptive"}` and `output_config.effort`.
    adaptive_thinking: bool = True
    effort: bool = True
    web_search: str = "web_search_20260209"

    def rates(self, prompt_tokens: int) -> tuple[Decimal, Decimal]:
        if self.long_over is not None and prompt_tokens > self.long_over:
            return self.long_input, self.long_output
        return self.input, self.output


SPECS = {
    # $2/$10 is the standard price: the announced rise to $3/$15 was cancelled.
    "claude-sonnet-5": ModelSpec(Decimal("2.00"), Decimal("10.00")),
    "claude-sonnet-5-6": ModelSpec(Decimal("2.00"), Decimal("10.00"), cache_read=Decimal("0.05")),
    # No effort, no adaptive thinking, and only the basic web search tool.
    "claude-haiku-4-5": ModelSpec(
        Decimal("1.00"), Decimal("5.00"), adaptive_thinking=False, effort=False, web_search="web_search_20250305",
    ),
    "claude-haiku-5-5": ModelSpec(
        Decimal("0.10"), Decimal("0.50"),
        long_over=100_000, long_input=Decimal("0.50"), long_output=Decimal("2.50"),
    ),
}


def model_for(tier: str, default: str) -> str:
    """The model a tier runs on: its environment setting, or the default."""
    chosen = os.getenv(f"ASSISTANT_MODEL_{tier.upper()}", "").strip()
    if not chosen or chosen == default:
        return default
    if chosen not in SPECS:
        logger.warning("assistant_unknown_model %s", kv(tier=tier, model=chosen, using=default))
        return default
    return chosen


def request_options(model: str, effort: Optional[str]) -> dict:
    """The thinking and effort parameters this model accepts, and no others."""
    spec = SPECS[model]
    options: dict = {}
    if spec.adaptive_thinking:
        options["thinking"] = {"type": "adaptive"}
    if spec.effort and effort:
        options["output_config"] = {"effort": effort}
    return options


def price(model: str, *, input_tokens: int, output_tokens: int, cache_read: int, cache_write: int, web_searches: int) -> Decimal:
    """What one API response cost. Long prompts are judged per request, so never price a whole turn at once."""
    spec = SPECS[model]
    rate_in, rate_out = spec.rates(input_tokens + cache_read + cache_write)
    tokens = (
        Decimal(input_tokens) * rate_in
        + Decimal(cache_read) * rate_in * spec.cache_read
        + Decimal(cache_write) * rate_in * spec.cache_write
        + Decimal(output_tokens) * rate_out
    )
    return tokens / MILLION + WEB_SEARCH_PRICE * web_searches
