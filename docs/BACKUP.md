# Encrypted laptop backups

These backups contain the complete PostgreSQL database. They are encrypted
before they are kept, and a backup is accepted only after it decrypts and
`pg_restore` can read it.

## Set up once

Open Windows PowerShell 5.1 in the Fintrack project and run:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\backup\setup.ps1
```

Enter the database URL and backup password in the secure prompts. Enter the
password twice. **If you forget it, the backups cannot be recovered.** Keep it
in a password manager.

Press Enter to use `%USERPROFILE%\FintrackBackups`, or choose another local
folder. Setup stores the URL and password with Windows DPAPI for the current
Windows user, makes the first backup straight away, and registers a weekly task
(Sunday 3 am, on battery too). A missed run starts when Windows can
run it again. Fintrack keeps the newest 8 weekly backups and the newest backup
from each of 12 months. If a backup fails, Windows shows a notification.

The database URL is the one Render uses (Render dashboard, Environment,
`DATABASE_URL`). If that password changes, run setup again.

## Check the newest backup

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\backup\check.ps1
```

This shows its age, decrypts it temporarily, and asks `pg_restore` to verify
the archive. The temporary plaintext is removed afterward.

## Restore

Install PostgreSQL 18 and place the Fintrack project on the destination
computer. Create an empty local database, then run:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\backup\restore.ps1 -BackupFile 'D:\Backups\fintrack-backup-....ftb'
```

Enter the backup password and the destination database URL in the secure
prompts. The destination must use `localhost`, `127.0.0.1`, or `::1`; remote
restores are refused. The destination must be a newly created empty database;
restore refuses one that already contains user tables, because tables absent
from an older backup must not survive. The encrypted file and password are all
that is needed from the original computer.

