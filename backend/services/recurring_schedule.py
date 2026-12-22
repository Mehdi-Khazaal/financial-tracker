"""Recurring cadence arithmetic — the one implementation.

`period` is validated at the schema boundary (`models.schemas.RecurringPeriod`),
but validation at the edge is not enough on its own: rows predating that
validation, direct DB writes, and future code paths can all present a period
this module has never heard of. So every function here fails loudly on an
unknown value rather than guessing.

That strictness is the actual bug fix. `_next_date` used to end with
`return current` for anything unrecognised, so a recurring row with a bad
period never advanced its `next_date` — and `process-due`, which materializes
every row whose `next_date <= today`, re-created that transaction and
re-adjusted the account balance on every single run. A malformed period was
therefore an unbounded duplicate-transaction and balance-drift bug. Raising
turns that silent corruption into a 4xx the caller can see.

**Anchor day.** Stepping from the previous date alone forgets the real day once
a short month has clamped it: a bill on the 31st went Jan 31, Feb 28, Mar 28 and
stayed on the 28th for good. `RecurringTransaction.anchor_day` remembers the day
the bill is meant to fall on, and every step clamps from that. It is null when
the day is not known (weekly bills, and older rows caught mid-clamp); stepping
then falls back to the date's own day. `frontend/src/features/recurring/schedule.ts`
mirrors this module, and both sides test the same dates.
"""

from __future__ import annotations

import calendar
from datetime import date, timedelta
from typing import Final, Iterable, Optional

# Must stay in step with `models.schemas.RecurringPeriod`. Kept as a plain
# frozenset rather than re-deriving from the Literal so this module has no
# dependency on Pydantic — the job handlers and backfill import it too.
VALID_PERIODS: Final[frozenset[str]] = frozenset(
    {"weekly", "biweekly", "monthly", "quarterly", "yearly"}
)

# How many times each period fires in a year. Used for annualised cost.
# Note there is deliberately no "daily" entry: it is not a period the product
# supports, and the assistant previously carried one in a private lookup table,
# which meant it could annualise a cadence nothing else could schedule.
OCCURRENCES_PER_YEAR: Final[dict[str, int]] = {
    "weekly": 52,
    "biweekly": 26,
    "monthly": 12,
    "quarterly": 4,
    "yearly": 1,
}


class UnsupportedPeriodError(ValueError):
    """Raised when a recurring period is not one this module can schedule."""

    def __init__(self, period: object):
        self.period = period
        super().__init__(
            f"Unsupported recurring period {period!r}. "
            f"Expected one of: {', '.join(sorted(VALID_PERIODS))}."
        )


def ensure_supported(period: object) -> str:
    """Return `period` as a known cadence, or raise `UnsupportedPeriodError`."""
    if not isinstance(period, str) or period not in VALID_PERIODS:
        raise UnsupportedPeriodError(period)
    return period


# Periods that repeat on a day of the month, and so have an anchor day.
MONTH_BASED: Final[frozenset[str]] = frozenset({"monthly", "quarterly", "yearly"})


def _month_length(on: date) -> int:
    return calendar.monthrange(on.year, on.month)[1]


def _fits(anchor_day: int, on: date) -> bool:
    """Would a bill anchored on `anchor_day` fall on `on` in that month?"""
    return 1 <= anchor_day <= 31 and min(anchor_day, _month_length(on)) == on.day


def day_is_ambiguous(on: date) -> bool:
    """The last day of a short month: a later day may have been clamped to it."""
    length = _month_length(on)
    return on.day == length and length < 31


def anchor_for(
    next_date: date, period: str, *, chosen: Optional[int] = None, previous: Optional[int] = None,
) -> Optional[int]:
    """The anchor day to store with a due date the user has just set.

    `chosen` is a day the user picked outright ("the last day of every month")
    and `previous` the one already stored; each counts only if it lands on
    `next_date`. Otherwise the date's own day is the anchor.
    """
    if period not in MONTH_BASED:
        return None
    for candidate in (chosen, previous):
        if candidate is not None and _fits(candidate, next_date):
            return candidate
    return next_date.day


def infer_anchor(dates: Iterable[date]) -> Optional[int]:
    """The day a run of charges repeats on, when every one of them agrees."""
    dates = list(dates)
    if not dates:
        return None
    latest = max(d.day for d in dates)
    return latest if all(_fits(latest, d) for d in dates) else None


def _add_months(current: date, months: int, anchor_day: Optional[int] = None) -> date:
    """Advance by whole months, clamping to the last valid day of the target.

    The 31st of a month lands on the 30th (or 28th/29th) where the target month
    is shorter, matching how banks actually schedule a monthly charge.
    """
    zero_based = current.month - 1 + months
    year = current.year + zero_based // 12
    month = zero_based % 12 + 1
    day = min(anchor_day or current.day, calendar.monthrange(year, month)[1])
    return date(year, month, day)


def next_occurrence(current: date, period: str, anchor_day: Optional[int] = None) -> date:
    """The next firing date after `current`, on `anchor_day` where the month has it.

    Raises `UnsupportedPeriodError` for an unknown period — never returns
    `current` unchanged, which is what allowed repeated materialization.
    """
    period = ensure_supported(period)
    if period == "weekly":
        return current + timedelta(weeks=1)
    if period == "biweekly":
        return current + timedelta(weeks=2)
    if period == "monthly":
        return _add_months(current, 1, anchor_day)
    if period == "quarterly":
        return _add_months(current, 3, anchor_day)
    if period == "yearly":
        # Feb 29 has no counterpart in a common year; clamp to Feb 28. The
        # anchor brings it back to the 29th in the next leap year.
        return _add_months(current, 12, anchor_day)
    # Unreachable: `ensure_supported` covers every branch above. Present so a
    # newly added period cannot silently fall through to an implicit None.
    raise UnsupportedPeriodError(period)


def due_dates(next_date: date, period: str, anchor_day: Optional[int], until: date, limit: int = 60) -> list[date]:
    """Every due date from `next_date` through `until`, for a projection.

    Empty after the first date when the period cannot be scheduled.
    """
    anchor = anchor_day or next_date.day
    out: list[date] = []
    cursor = next_date
    while cursor <= until and len(out) < limit:
        out.append(cursor)
        try:
            cursor = next_occurrence(cursor, period, anchor)
        except UnsupportedPeriodError:
            break
    return out


def advance(bill) -> None:
    """Move a bill's `next_date` on by one cycle.

    Raises before changing anything when the period cannot be scheduled. A row
    without an anchor learns it here, unless its date may already be clamped.
    """
    advanced = next_occurrence(bill.next_date, bill.period, bill.anchor_day)
    if bill.anchor_day is None and bill.period in MONTH_BASED and not day_is_ambiguous(bill.next_date):
        bill.anchor_day = bill.next_date.day
    bill.next_date = advanced


def occurrences_per_year(period: str) -> int:
    """How many times this cadence fires per year."""
    return OCCURRENCES_PER_YEAR[ensure_supported(period)]
