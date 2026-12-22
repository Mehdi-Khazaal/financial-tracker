import importlib.util
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest


PROJECT_ROOT = Path(__file__).resolve().parents[2]

# Loaded from its path: `backend/scripts` is also called `scripts`, and which
# of the two an import finds depends on the tests that ran before.
_spec = importlib.util.spec_from_file_location("fintrack_backup", PROJECT_ROOT / "scripts" / "backup" / "fintrack_backup.py")
backup = importlib.util.module_from_spec(_spec)
sys.modules["fintrack_backup"] = backup
_spec.loader.exec_module(backup)

BackupError = backup.BackupError
FORMAT_VERSION = backup.FORMAT_VERSION
HEADER = backup.HEADER
MAGIC = backup.MAGIC
decrypt_file = backup.decrypt_file
direct_database_url = backup.direct_database_url
encrypt_file = backup.encrypt_file
prune_backups = backup.prune_backups
require_local_database = backup.require_local_database
scrub_secrets = backup.scrub_secrets


def test_crypto_round_trip(tmp_path):
    source = tmp_path / "database.dump"
    encrypted = tmp_path / "backup.ftb"
    restored = tmp_path / "restored.dump"
    source.write_bytes((b"Fintrack custom dump\0" * 100_000) + bytes(range(256)))

    encrypt_file(source, encrypted, "correct horse battery staple", log_n=10)
    decrypt_file(encrypted, restored, "correct horse battery staple")

    assert restored.read_bytes() == source.read_bytes()
    assert source.read_bytes() not in encrypted.read_bytes()


def test_wrong_password_leaves_no_plaintext(tmp_path):
    source = tmp_path / "database.dump"
    encrypted = tmp_path / "backup.ftb"
    output = tmp_path / "should-not-exist.dump"
    source.write_bytes(b"private database contents")
    encrypt_file(source, encrypted, "right password", log_n=10)

    with pytest.raises(BackupError, match="wrong password or corrupted"):
        decrypt_file(encrypted, output, "wrong password")

    assert not output.exists()


@pytest.mark.parametrize("damage", ["corrupt", "truncate"])
def test_corrupted_or_truncated_backup_is_rejected(tmp_path, damage):
    source = tmp_path / "database.dump"
    encrypted = tmp_path / "backup.ftb"
    output = tmp_path / "should-not-exist.dump"
    source.write_bytes(b"important rows" * 100)
    encrypt_file(source, encrypted, "password", log_n=10)
    contents = bytearray(encrypted.read_bytes())
    if damage == "corrupt":
        contents[HEADER.size + 3] ^= 0x80
    else:
        del contents[len(contents) // 2 :]
    encrypted.write_bytes(contents)

    with pytest.raises(BackupError):
        decrypt_file(encrypted, output, "password")

    assert not output.exists()


def _backup_name(stamp: datetime) -> str:
    return f"fintrack-backup-{stamp.strftime('%Y%m%dT%H%M%S%fZ')}.ftb"


def test_pruning_keeps_eight_weeklies_twelve_monthlies_and_unrelated_files(tmp_path):
    created = []
    # Two archives per month. This makes the weekly and monthly sets overlap
    # only partly and exercises both retention rules.
    for year, month in [
        (2025, 10), (2025, 11), (2025, 12),
        (2026, 1), (2026, 2), (2026, 3), (2026, 4), (2026, 5),
        (2026, 6), (2026, 7), (2026, 8), (2026, 9), (2026, 10),
        (2026, 11), (2026, 12),
    ]:
        for day in (1, 20):
            path = tmp_path / _backup_name(
                datetime(year, month, day, 12, tzinfo=timezone.utc)
            )
            path.write_bytes(
                HEADER.pack(
                    MAGIC,
                    FORMAT_VERSION,
                    10,
                    8,
                    1,
                    b"s" * 16,
                    b"n" * 12,
                )
                + b"not-used-by-pruning"
            )
            created.append(path)
    unrelated = tmp_path / "family-photos.ftb"
    similar = tmp_path / "fintrack-backup-manual.ftb"
    exact_but_not_ours = tmp_path / "fintrack-backup-20240101T120000000000Z.ftb"
    status = tmp_path / "fintrack-backup-status.json"
    for path in (unrelated, similar, exact_but_not_ours, status):
        path.write_text("do not delete", encoding="utf-8")

    removed = prune_backups(tmp_path)
    remaining = {path for path in created if path.exists()}

    newest_eight = set(sorted(created, reverse=True)[:8])
    assert newest_eight <= remaining
    assert len({path.name[16:22] for path in remaining}) == 12
    assert len(remaining) == 16  # eight newest plus one for eight older months
    assert set(removed) == set(created) - remaining
    assert unrelated.exists() and similar.exists() and exact_but_not_ours.exists() and status.exists()


@pytest.mark.parametrize(
    "url",
    [
        "postgresql://u:p@localhost:5432/fintrack",
        "postgresql://u:p@127.0.0.1/fintrack",
        "postgresql://u:p@[::1]/fintrack",
        "postgres://u:p@LOCALHOST./fintrack",
    ],
)
def test_restore_localhost_guard_accepts_only_loopback(url):
    require_local_database(url)


@pytest.mark.parametrize(
    "url",
    [
        "postgresql://u:p@db.example.com/fintrack",
        "postgresql://u:p@192.168.1.5/fintrack",
        "postgresql:///fintrack",
        "sqlite:///fintrack.db",
    ],
)
def test_restore_localhost_guard_rejects_everything_else(url):
    with pytest.raises(BackupError, match="localhost"):
        require_local_database(url)


def test_neon_pooler_url_is_converted_to_direct_host_without_other_changes():
    pooled = (
        "postgresql://owner:p%40ss@ep-green-river-pooler.us-east-2.aws.neon.tech/"
        "fintrack?sslmode=require&channel_binding=require"
    )
    direct = direct_database_url(pooled)

    assert direct == (
        "postgresql://owner:p%40ss@ep-green-river.us-east-2.aws.neon.tech/"
        "fintrack?sslmode=require&channel_binding=require"
    )


def test_error_scrubbing_removes_urls_passwords_and_known_secrets():
    url = "postgresql://owner:db-secret@db.example.com/fintrack?sslmode=require"
    message = f"failed for {url}; password=backup-secret; token backup-secret"

    scrubbed = scrub_secrets(message, [url, "backup-secret"])

    assert "db-secret" not in scrubbed
    assert "backup-secret" not in scrubbed
    assert "postgresql://" not in scrubbed
    assert "[REDACTED]" in scrubbed



def test_stale_plaintext_dumps_are_removed_but_recent_and_foreign_files_stay(tmp_path):
    import os
    import time

    old, fresh, foreign = (tmp_path / n for n in ("fintrack-dump-a.dump", "fintrack-dump-b.dump", "other.dump"))
    for path in (old, fresh, foreign):
        path.write_bytes(b"x")
    yesterday = time.time() - 24 * 3600
    os.utime(old, (yesterday, yesterday))
    os.utime(foreign, (yesterday, yesterday))
    backup.remove_stale_plaintext(tmp_path)
    assert not old.exists() and fresh.exists() and foreign.exists()


def test_sqlalchemy_driver_urls_are_accepted():
    env, name = backup.connection_environment("postgresql+psycopg2://u:p@db.example/app")
    assert (env["PGHOST"], name) == ("db.example", "app")


def test_restore_refuses_a_database_that_already_has_user_tables(tmp_path, monkeypatch):
    archive = tmp_path / 'backup.ftb'
    archive.write_bytes(b'encrypted')
    calls = []

    def decrypt(_source, destination, _password):
        Path(destination).write_bytes(b'dump')

    def run(args, env, description):
        calls.append((args, description))
        if description == 'restore target check':
            return type('Result', (), {'stdout': '1\n'})()
        return type('Result', (), {'stdout': ''})()

    monkeypatch.setattr(backup, 'decrypt_file', decrypt)
    monkeypatch.setattr(backup, '_postgres_tool', lambda _folder, name: name)
    monkeypatch.setattr(backup, '_run_postgres', run)

    with pytest.raises(BackupError, match='empty database'):
        backup.restore_backup(
            archive, 'password', 'postgresql://u:p@localhost/fintrack', tmp_path,
        )

    assert [description for _, description in calls] == ['backup verification', 'restore target check']
