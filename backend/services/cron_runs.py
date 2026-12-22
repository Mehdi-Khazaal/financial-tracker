"""Did the scheduled jobs run? One row per job, written by every /cron route.

The scheduler lives outside Fintrack, so a job that stops being called fails
silently: reminders stop, snapshots go old, nobody notices. Settings → Admin
reads this to say which job is overdue.

Recording must never break the job it records, so a failed write is logged and
dropped.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy.orm import Session

from models.database import CronRun, utc_now
from utils.logging import get_logger, kv

logger = get_logger(__name__)


@dataclass(frozen=True)
class CronJob:
    name: str
    label: str
    schedule: str
    # Longest normal gap between two runs, with room for a late scheduler.
    max_gap: timedelta
    # Off: nothing depends on it yet, so never having seen it is fine.
    expected: bool = True


NIGHTLY = timedelta(hours=30)

JOBS = (
    CronJob("sync-banks", "Bank sync", "Nightly", NIGHTLY),
    CronJob("process-recurring", "Bills and reminders", "Nightly", NIGHTLY),
    CronJob("refresh-balance-snapshots", "Balance history", "Nightly", NIGHTLY),
    CronJob("refresh-merchant-categories", "Merchant categories", "Nightly", NIGHTLY),
    CronJob("check-budgets", "Budget alerts", "Nightly", NIGHTLY),
    CronJob("check-balances", "Balance alerts", "Nightly", NIGHTLY),
    CronJob("weekly-summary", "Weekly summary", "Sundays", timedelta(days=8)),
    CronJob("prune-idempotency-keys", "Cleanup", "Hourly", timedelta(hours=3)),
    CronJob("run-jobs", "Background queue", "Every minute", timedelta(hours=1), expected=False),
)


def _write(db: Session, job: str, **values) -> None:
    try:
        row = db.get(CronRun, job)
        if row is None:
            row = CronRun(job=job)
            db.add(row)
        for field, value in values.items():
            setattr(row, field, value)
        db.commit()
    except Exception:
        db.rollback()
        logger.exception("cron_run_record_failed %s", kv(job=job))


def started(db: Session, job: str) -> None:
    _write(db, job, last_started_at=utc_now())


def succeeded(db: Session, job: str) -> None:
    _write(db, job, last_ok_at=utc_now())


def failed(db: Session, job: str, error: str) -> None:
    """`error` is a count or an exception type, never an exception's text."""
    _write(db, job, last_error_at=utc_now(), last_error=error[:120])


def status(row: Optional[CronRun], job: CronJob, now: datetime, watching_since: Optional[datetime]) -> str:
    """`ok`, `failed`, `overdue`, or `waiting` (not seen yet, and not late)."""
    if row is None or row.last_started_at is None:
        late = job.expected and watching_since is not None and now - watching_since > job.max_gap
        return "overdue" if late else "waiting"
    if now - row.last_started_at > job.max_gap:
        return "overdue"
    if row.last_error_at and (row.last_ok_at is None or row.last_error_at > row.last_ok_at):
        return "failed"
    return "ok" if row.last_ok_at else "waiting"


def overview(db: Session, now: Optional[datetime] = None) -> list[dict]:
    now = now or utc_now()
    rows = {row.job: row for row in db.query(CronRun).all()}
    # The first run ever recorded: from then on, a silent job counts as late.
    watching_since = min((row.created_at for row in rows.values() if row.created_at), default=None)

    def iso(value: Optional[datetime]) -> Optional[str]:
        return value.isoformat() if value else None

    out = []
    for job in JOBS:
        row = rows.get(job.name)
        out.append({
            "job": job.name,
            "label": job.label,
            "schedule": job.schedule,
            "status": status(row, job, now, watching_since),
            "last_started_at": iso(row.last_started_at) if row else None,
            "last_ok_at": iso(row.last_ok_at) if row else None,
            "last_error_at": iso(row.last_error_at) if row else None,
            "last_error": row.last_error if row else None,
        })
    return out
