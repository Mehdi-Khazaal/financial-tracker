"""Token accounting, pricing, and citation collection for one turn."""

from decimal import Decimal
from typing import Optional

from routers.assistant import MODEL
from routers.assistant.model_specs import SPECS, price
from utils.logging import get_logger, kv

logger = get_logger(__name__)


def _new_totals() -> dict:
    return {
        "input_tokens": 0,
        "output_tokens": 0,
        "cache_read_input_tokens": 0,
        "cache_creation_input_tokens": 0,
        "web_searches": 0,
        "cost_usd": Decimal("0"),
    }


def _accumulate_usage(totals: dict, response, model: Optional[str] = None) -> None:
    """Add one API response to the turn's counters, and its price when `model` is given."""
    usage = getattr(response, "usage", None)
    if usage is None:
        return
    counts = {
        key: getattr(usage, key, 0) or 0
        for key in ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")
    }
    searches = getattr(getattr(usage, "server_tool_use", None), "web_search_requests", 0) or 0
    for key, count in counts.items():
        totals[key] += count
    totals["web_searches"] += searches
    if model is not None:
        totals["cost_usd"] += price(
            model, input_tokens=counts["input_tokens"], output_tokens=counts["output_tokens"],
            cache_read=counts["cache_read_input_tokens"], cache_write=counts["cache_creation_input_tokens"],
            web_searches=searches,
        )


def _price_usage(totals: dict, model: str) -> dict:
    """Cost this turn, split so a cache regression is obvious at a glance.

    `cache_hit_rate` is the number to watch: if it falls toward zero on a
    multi-turn conversation, something has started invalidating the prefix.
    The cost includes web searches. It is the sum of the responses' own prices
    when they were counted one by one; bare totals are priced as one request.
    """
    cost = totals.get("cost_usd")
    if cost is None:
        cost = price(
            model if model in SPECS else MODEL,
            input_tokens=totals["input_tokens"], output_tokens=totals["output_tokens"],
            cache_read=totals["cache_read_input_tokens"], cache_write=totals["cache_creation_input_tokens"],
            web_searches=totals["web_searches"],
        )
    billed_input = totals["input_tokens"] + totals["cache_read_input_tokens"]
    hit_rate = (Decimal(totals["cache_read_input_tokens"]) / Decimal(billed_input) * 100) if billed_input else Decimal(0)

    return {
        "model": model,
        "input_tokens": totals["input_tokens"],
        "output_tokens": totals["output_tokens"],
        "cache_read_tokens": totals["cache_read_input_tokens"],
        "cache_write_tokens": totals["cache_creation_input_tokens"],
        "web_searches": totals["web_searches"],
        "cache_hit_rate_pct": float(hit_rate.quantize(Decimal("0.1"))),
        # Six places: a cheap turn is a fraction of a cent and would round to 0.00.
        "estimated_cost_usd": float(cost.quantize(Decimal("0.000001"))),
    }


def _collect_sources(response, sources: list[dict]) -> None:
    """Pull citations out of web_search results so the UI can show provenance."""
    for block in response.content:
        if getattr(block, "type", None) != "web_search_tool_result":
            continue
        content = getattr(block, "content", None)
        # A successful search returns a list of results; an error returns a
        # single object with an error_code, so guard before iterating.
        if not isinstance(content, list):
            logger.info("assistant_web_search_error %s", kv(error=str(getattr(content, "error_code", "unknown"))))
            continue
        for result in content:
            url = getattr(result, "url", None)
            if not url or any(existing["url"] == url for existing in sources):
                continue
            sources.append(
                {
                    "url": url,
                    "title": getattr(result, "title", None) or url,
                    "page_age": getattr(result, "page_age", None),
                }
            )
