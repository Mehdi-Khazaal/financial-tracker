#!/usr/bin/env python3
"""Create, verify, prune, and restore encrypted Fintrack PostgreSQL backups.

Secrets arrive on stdin from the PowerShell DPAPI wrappers.  Database URLs and
passwords are never command-line arguments, and PostgreSQL receives connection
settings through libpq environment variables rather than a connection string.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import struct
import subprocess
import sys
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable
from urllib.parse import parse_qs, unquote, urlsplit, urlunsplit

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt


MAGIC = b"FTBKUP01"
FORMAT_VERSION = 1
HEADER = struct.Struct(">8sBBBB16s12s")
TAG_SIZE = 16
CHUNK_SIZE = 1024 * 1024
DEFAULT_LOG_N = 15
DEFAULT_R = 8
DEFAULT_P = 1
BACKUP_RE = re.compile(
    r"^fintrack-backup-(?P<stamp>\d{8}T\d{6}(?:\d{6})?Z)\.ftb$"
)
STATUS_NAME = "fintrack-backup-status.json"
DEFAULT_POSTGRES_BIN = Path(r"C:\Program Files\PostgreSQL\18\bin")


class BackupError(RuntimeError):
    """A safe, user-facing backup failure."""


def _derive_key(password: str, salt: bytes, log_n: int, r: int, p: int) -> bytes:
    if not password:
        raise BackupError("backup password must not be empty")
    if not 10 <= log_n <= 20 or not 1 <= r <= 32 or not 1 <= p <= 16:
        raise BackupError("backup header has unsafe key-derivation parameters")
    kdf = Scrypt(salt=salt, length=32, n=1 << log_n, r=r, p=p)
    return kdf.derive(password.encode("utf-8"))


def encrypt_file(
    source: Path | str,
    destination: Path | str,
    password: str,
    *,
    log_n: int = DEFAULT_LOG_N,
    r: int = DEFAULT_R,
    p: int = DEFAULT_P,
) -> None:
    """Stream-encrypt source into a self-contained, authenticated archive."""
    source, destination = Path(source), Path(destination)
    salt, nonce = os.urandom(16), os.urandom(12)
    header = HEADER.pack(MAGIC, FORMAT_VERSION, log_n, r, p, salt, nonce)
    key = _derive_key(password, salt, log_n, r, p)
    encryptor = Cipher(algorithms.AES(key), modes.GCM(nonce)).encryptor()
    encryptor.authenticate_additional_data(header)
    try:
        with source.open("rb") as plain, destination.open("xb") as encrypted:
            encrypted.write(header)
            while chunk := plain.read(CHUNK_SIZE):
                encrypted.write(encryptor.update(chunk))
            encrypted.write(encryptor.finalize())
            encrypted.write(encryptor.tag)
            encrypted.flush()
            os.fsync(encrypted.fileno())
    except Exception:
        destination.unlink(missing_ok=True)
        raise


def decrypt_file(source: Path | str, destination: Path | str, password: str) -> None:
    """Stream-decrypt an archive, deleting unauthenticated output on failure."""
    source, destination = Path(source), Path(destination)
    try:
        size = source.stat().st_size
        if size < HEADER.size + TAG_SIZE:
            raise BackupError("backup file is truncated")
        with source.open("rb") as encrypted:
            header = encrypted.read(HEADER.size)
            try:
                magic, version, log_n, r, p, salt, nonce = HEADER.unpack(header)
            except struct.error as exc:
                raise BackupError("backup header is truncated") from exc
            if magic != MAGIC or version != FORMAT_VERSION:
                raise BackupError("unsupported backup format")
            encrypted.seek(size - TAG_SIZE)
            tag = encrypted.read(TAG_SIZE)
            encrypted.seek(HEADER.size)
            remaining = size - HEADER.size - TAG_SIZE
            key = _derive_key(password, salt, log_n, r, p)
            decryptor = Cipher(algorithms.AES(key), modes.GCM(nonce, tag)).decryptor()
            decryptor.authenticate_additional_data(header)
            with destination.open("xb") as plain:
                while remaining:
                    chunk = encrypted.read(min(CHUNK_SIZE, remaining))
                    if not chunk:
                        raise BackupError("backup file is truncated")
                    remaining -= len(chunk)
                    plain.write(decryptor.update(chunk))
                try:
                    plain.write(decryptor.finalize())
                except InvalidTag as exc:
                    raise BackupError("wrong password or corrupted backup") from exc
                plain.flush()
                os.fsync(plain.fileno())
    except InvalidTag as exc:
        destination.unlink(missing_ok=True)
        raise BackupError("wrong password or corrupted backup") from exc
    except Exception:
        destination.unlink(missing_ok=True)
        raise


def direct_database_url(database_url: str) -> str:
    """Turn a Neon pooled endpoint into its matching direct endpoint."""
    parts = urlsplit(database_url)
    host = parts.hostname
    if not host or "-pooler." not in host.lower():
        return database_url
    direct_host = re.sub(r"-pooler(?=\.)", "", host, count=1, flags=re.IGNORECASE)
    # Search only the host/port portion. A username or password is allowed to
    # contain text resembling the host and must be preserved byte-for-byte.
    authority_start = parts.netloc.rfind("@") + 1
    relative_start = parts.netloc[authority_start:].lower().find(host.lower())
    if relative_start < 0:
        raise BackupError("could not parse database host")
    start = authority_start + relative_start
    netloc = parts.netloc[:start] + direct_host + parts.netloc[start + len(host) :]
    return urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))


def connection_environment(database_url: str, *, direct: bool = False) -> tuple[dict[str, str], str]:
    """Translate a URL to libpq environment values; return env and db name."""
    if direct:
        database_url = direct_database_url(database_url)
    parts = urlsplit(database_url)
    if parts.scheme.split("+")[0] not in {"postgres", "postgresql"} or not parts.hostname:
        raise BackupError("database URL must be a PostgreSQL URL with a host")
    database = unquote(parts.path.lstrip("/"))
    if not database:
        raise BackupError("database URL must include a database name")
    env = os.environ.copy()
    env.update(
        {
            "PGHOST": parts.hostname,
            "PGPORT": str(parts.port or 5432),
            "PGDATABASE": database,
        }
    )
    if parts.username is not None:
        env["PGUSER"] = unquote(parts.username)
    if parts.password is not None:
        env["PGPASSWORD"] = unquote(parts.password)
    query = parse_qs(parts.query)
    for query_name, env_name in {
        "sslmode": "PGSSLMODE",
        "connect_timeout": "PGCONNECT_TIMEOUT",
        "channel_binding": "PGCHANNELBINDING",
    }.items():
        if query.get(query_name):
            env[env_name] = query[query_name][-1]
    return env, database


def require_local_database(database_url: str) -> None:
    host = (urlsplit(database_url).hostname or "").lower().rstrip(".")
    if host not in {"localhost", "127.0.0.1", "::1"}:
        raise BackupError("restore target must be localhost (localhost, 127.0.0.1, or ::1)")


def require_empty_database(
    postgres_bin: Path | str, pg_env: dict[str, str], database: str,
) -> None:
    """Refuse a target where objects absent from an old archive could survive."""
    result = _run_postgres(
        [
            _postgres_tool(postgres_bin, "psql"),
            "--no-psqlrc",
            "--tuples-only",
            "--no-align",
            "--dbname",
            database,
            "--command",
            (
                "SELECT CASE WHEN EXISTS ("
                "SELECT 1 FROM pg_catalog.pg_class c "
                "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace "
                "WHERE c.relkind IN ('r', 'p') "
                "AND n.nspname NOT IN ('pg_catalog', 'information_schema') "
                "AND n.nspname NOT LIKE 'pg_toast%') THEN 1 ELSE 0 END"
            ),
        ],
        pg_env,
        "restore target check",
    )
    if result.stdout.strip() != "0":
        raise BackupError(
            "restore target is not an empty database; create a new empty database and restore into it"
        )


def scrub_secrets(message: str, secrets: Iterable[str] = ()) -> str:
    """Remove known values and PostgreSQL URLs before displaying an error."""
    clean = str(message)
    for secret in sorted({value for value in secrets if value}, key=len, reverse=True):
        clean = clean.replace(secret, "[REDACTED]")
    clean = re.sub(r"postgres(?:ql)?://[^\s'\"<>]+", "[REDACTED_DATABASE_URL]", clean, flags=re.IGNORECASE)
    clean = re.sub(
        r"(?i)(password|passphrase|pgpassword)(\s*[:=]\s*)[^\s,;]+",
        r"\1\2[REDACTED]",
        clean,
    )
    return clean


def _run_postgres(args: list[str], env: dict[str, str], description: str) -> subprocess.CompletedProcess[str]:
    try:
        result = subprocess.run(
            args,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
    except OSError as exc:
        raise BackupError(f"could not start {description}: {scrub_secrets(exc)}") from exc
    if result.returncode:
        detail = scrub_secrets(result.stderr.strip())
        if len(detail) > 1000:
            detail = detail[:1000] + "..."
        raise BackupError(f"{description} failed" + (f": {detail}" if detail else ""))
    return result


def _postgres_tool(postgres_bin: Path | str, name: str) -> str:
    suffix = ".exe" if os.name == "nt" else ""
    path = Path(postgres_bin) / f"{name}{suffix}"
    if not path.is_file():
        raise BackupError(f"PostgreSQL tool was not found: {path}")
    return str(path)


def verify_encrypted_backup(
    backup_file: Path | str,
    password: str,
    postgres_bin: Path | str = DEFAULT_POSTGRES_BIN,
) -> None:
    """Authenticate, decrypt temporarily, and have pg_restore parse the archive."""
    handle = tempfile.NamedTemporaryFile(prefix="fintrack-verify-", suffix=".dump", delete=False)
    plain_path = Path(handle.name)
    handle.close()
    plain_path.unlink(missing_ok=True)
    try:
        decrypt_file(backup_file, plain_path, password)
        _run_postgres(
            [_postgres_tool(postgres_bin, "pg_restore"), "--list", str(plain_path)],
            os.environ.copy(),
            "backup verification",
        )
    finally:
        plain_path.unlink(missing_ok=True)


def parse_backup_timestamp(path: Path | str) -> datetime | None:
    match = BACKUP_RE.fullmatch(Path(path).name)
    if not match:
        return None
    stamp = match.group("stamp")
    pattern = "%Y%m%dT%H%M%S%fZ" if len(stamp) == 22 else "%Y%m%dT%H%M%SZ"
    try:
        return datetime.strptime(stamp, pattern).replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def has_fintrack_header(path: Path | str) -> bool:
    """Recognize archives made by this tool before retention may delete them."""
    try:
        with Path(path).open("rb") as stream:
            prefix = stream.read(HEADER.size)
        if len(prefix) != HEADER.size:
            return False
        magic, version, *_ = HEADER.unpack(prefix)
        return magic == MAGIC and version == FORMAT_VERSION
    except (OSError, struct.error):
        return False


def backup_files(folder: Path | str) -> list[Path]:
    folder = Path(folder)
    return sorted(
        (path for path in folder.iterdir() if path.is_file() and parse_backup_timestamp(path)),
        key=lambda path: parse_backup_timestamp(path),
        reverse=True,
    )


def retained_backups(
    paths: Iterable[Path], *, weekly: int = 8, monthly: int = 12
) -> set[Path]:
    ordered = sorted(paths, key=lambda path: parse_backup_timestamp(path), reverse=True)
    keep = set(ordered[:weekly])
    months: set[tuple[int, int]] = set()
    for path in ordered:
        stamp = parse_backup_timestamp(path)
        assert stamp is not None
        month = stamp.year, stamp.month
        if month not in months and len(months) < monthly:
            months.add(month)
            keep.add(path)
    return keep


def prune_backups(folder: Path | str, *, weekly: int = 8, monthly: int = 12) -> list[Path]:
    """Delete only archives matching Fintrack's exact filename contract."""
    paths = [path for path in backup_files(folder) if has_fintrack_header(path)]
    keep = retained_backups(paths, weekly=weekly, monthly=monthly)
    removed = []
    for path in paths:
        if path not in keep:
            path.unlink()
            removed.append(path)
    return removed


def _atomic_json(path: Path, value: dict) -> None:
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with temporary.open("x", encoding="utf-8", newline="\n") as stream:
            json.dump(value, stream, indent=2, sort_keys=True)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def remove_stale_plaintext(folder: Path | str | None = None, *, older_than_hours: float = 12) -> None:
    """Delete plaintext dumps a crash or power cut left behind on an earlier run."""
    cutoff = datetime.now(timezone.utc).timestamp() - older_than_hours * 3600
    for prefix in ("dump", "verify", "restore"):
        for path in Path(folder or tempfile.gettempdir()).glob(f"fintrack-{prefix}-*.dump"):
            try:
                if path.stat().st_mtime < cutoff:
                    path.unlink()
            except OSError:
                continue


def create_backup(
    database_url: str,
    password: str,
    backup_dir: Path | str,
    postgres_bin: Path | str = DEFAULT_POSTGRES_BIN,
    *,
    now: datetime | None = None,
) -> Path:
    remove_stale_plaintext()
    backup_dir = Path(backup_dir).expanduser().resolve()
    backup_dir.mkdir(parents=True, exist_ok=True)
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    stamp = now.strftime("%Y%m%dT%H%M%S%fZ")
    final_path = backup_dir / f"fintrack-backup-{stamp}.ftb"
    if final_path.exists():
        raise BackupError("a backup with this timestamp already exists")
    partial_path = backup_dir / f".{final_path.name}.{uuid.uuid4().hex}.partial"
    handle = tempfile.NamedTemporaryFile(prefix="fintrack-dump-", suffix=".dump", delete=False)
    plain_path = Path(handle.name)
    handle.close()
    plain_path.unlink(missing_ok=True)
    try:
        pg_env, _ = connection_environment(database_url, direct=True)
        _run_postgres(
            [
                _postgres_tool(postgres_bin, "pg_dump"),
                "--format=custom",
                "--no-owner",
                "--no-privileges",
                f"--file={plain_path}",
            ],
            pg_env,
            "database dump",
        )
        encrypt_file(plain_path, partial_path, password)
        verify_encrypted_backup(partial_path, password, postgres_bin)
        os.replace(partial_path, final_path)
        _atomic_json(
            backup_dir / STATUS_NAME,
            {
                "filename": final_path.name,
                "last_success_utc": now.isoformat().replace("+00:00", "Z"),
                "size_bytes": final_path.stat().st_size,
                "verified": True,
            },
        )
        prune_backups(backup_dir)
        return final_path
    finally:
        plain_path.unlink(missing_ok=True)
        partial_path.unlink(missing_ok=True)


def restore_backup(
    backup_file: Path | str,
    password: str,
    database_url: str,
    postgres_bin: Path | str = DEFAULT_POSTGRES_BIN,
) -> None:
    require_local_database(database_url)
    backup_file = Path(backup_file).expanduser().resolve()
    handle = tempfile.NamedTemporaryFile(prefix="fintrack-restore-", suffix=".dump", delete=False)
    plain_path = Path(handle.name)
    handle.close()
    plain_path.unlink(missing_ok=True)
    try:
        decrypt_file(backup_file, plain_path, password)
        _run_postgres(
            [_postgres_tool(postgres_bin, "pg_restore"), "--list", str(plain_path)],
            os.environ.copy(),
            "backup verification",
        )
        pg_env, database = connection_environment(database_url)
        require_empty_database(postgres_bin, pg_env, database)
        _run_postgres(
            [
                _postgres_tool(postgres_bin, "pg_restore"),
                "--clean",
                "--if-exists",
                "--no-owner",
                "--no-privileges",
                "--exit-on-error",
                "--dbname",
                database,
                str(plain_path),
            ],
            pg_env,
            "database restore",
        )
    finally:
        plain_path.unlink(missing_ok=True)


def check_latest(
    backup_dir: Path | str,
    password: str,
    postgres_bin: Path | str = DEFAULT_POSTGRES_BIN,
    *,
    now: datetime | None = None,
) -> tuple[Path, float]:
    files = backup_files(Path(backup_dir).expanduser().resolve())
    if not files:
        raise BackupError("no Fintrack backups were found")
    latest = files[0]
    verify_encrypted_backup(latest, password, postgres_bin)
    stamp = parse_backup_timestamp(latest)
    assert stamp is not None
    age_hours = ((now or datetime.now(timezone.utc)).astimezone(timezone.utc) - stamp).total_seconds() / 3600
    return latest, max(0.0, age_hours)


def _load_config(path: Path | str) -> dict:
    try:
        with Path(path).open(encoding="utf-8-sig") as stream:
            value = json.load(stream)
    except (OSError, ValueError) as exc:
        raise BackupError("backup configuration could not be read") from exc
    if not isinstance(value, dict) or not value.get("backup_dir"):
        raise BackupError("backup configuration is invalid")
    return value


def _stdin_payload() -> dict:
    try:
        value = json.load(sys.stdin)
    except (ValueError, OSError) as exc:
        raise BackupError("secure input could not be read") from exc
    if not isinstance(value, dict):
        raise BackupError("secure input is invalid")
    return value


def _required(payload: dict, key: str) -> str:
    value = payload.get(key)
    if not isinstance(value, str) or not value:
        raise BackupError(f"secure input is missing {key.replace('_', ' ')}")
    return value


def _postgres_bin(config: dict) -> Path:
    return Path(config.get("postgres_bin") or DEFAULT_POSTGRES_BIN)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Fintrack encrypted backup utility")
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("run", "check"):
        command = commands.add_parser(name)
        command.add_argument("--config", required=True)
    restore = commands.add_parser("restore")
    restore.add_argument("--backup-file", required=True)
    restore.add_argument("--config")
    args = parser.parse_args(argv)

    secrets: list[str] = []
    try:
        payload = _stdin_payload()
        password = _required(payload, "password")
        secrets.append(password)
        if args.command in {"run", "check"}:
            config = _load_config(args.config)
            postgres_bin = _postgres_bin(config)
            if args.command == "run":
                database_url = _required(payload, "database_url")
                secrets.append(database_url)
                path = create_backup(
                    database_url, password, config["backup_dir"], postgres_bin
                )
                print(f"Backup created and verified: {path}")
            else:
                path, age_hours = check_latest(
                    config["backup_dir"], password, postgres_bin
                )
                print(f"Latest backup: {path}")
                print(f"Age: {age_hours:.1f} hours")
                print("Verification: OK")
        else:
            database_url = _required(payload, "database_url")
            secrets.append(database_url)
            config = _load_config(args.config) if args.config else {}
            restore_backup(
                args.backup_file,
                password,
                database_url,
                _postgres_bin(config),
            )
            print("Restore completed and verified.")
        return 0
    except Exception as exc:
        message = str(exc) if isinstance(exc, BackupError) else "unexpected backup failure"
        print(f"Error: {scrub_secrets(message, secrets)}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

