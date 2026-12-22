[CmdletBinding()]
param(
    [string]$ConfigPath = (Join-Path $env:LOCALAPPDATA 'Fintrack\backup-config.json')
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Common.ps1')

Write-Host 'Fintrack backups are encrypted with a password only you know.'
Write-Host 'If you forget this password, the backups are permanently unrecoverable.' -ForegroundColor Yellow
Write-Host 'It is not stored in plaintext and cannot be reset.' -ForegroundColor Yellow

$databaseUrl = Read-Host 'Database URL' -AsSecureString
$backupPassword = Read-Host 'Backup password' -AsSecureString
$backupPasswordAgain = Read-Host 'Backup password again' -AsSecureString
if ($databaseUrl.Length -eq 0) {
    throw 'Database URL must not be empty.'
}
if ($backupPassword.Length -eq 0) {
    throw 'Backup password must not be empty.'
}
if (-not (Test-FintrackSecureStringEqual $backupPassword $backupPasswordAgain)) {
    throw 'The backup passwords did not match.'
}

$defaultFolder = Join-Path $env:USERPROFILE 'FintrackBackups'
$folderInput = Read-Host "Backup folder [$defaultFolder]"
$backupFolder = if ([string]::IsNullOrWhiteSpace($folderInput)) { $defaultFolder } else { $folderInput }
$backupFolder = [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($backupFolder))
New-Item -ItemType Directory -Path $backupFolder -Force | Out-Null

$repositoryRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$pythonPath = Join-Path $repositoryRoot 'backend\venv\Scripts\python.exe'
$toolPath = Join-Path $PSScriptRoot 'fintrack_backup.py'
$postgresBin = 'C:\Program Files\PostgreSQL\18\bin'
if (-not (Test-Path -LiteralPath $pythonPath -PathType Leaf)) {
    throw "Python was not found at $pythonPath"
}
if (-not (Test-Path -LiteralPath (Join-Path $postgresBin 'pg_dump.exe') -PathType Leaf)) {
    throw "PostgreSQL 18 tools were not found at $postgresBin"
}

$configFolder = Split-Path -Parent $ConfigPath
New-Item -ItemType Directory -Path $configFolder -Force | Out-Null
$config = [ordered]@{
    version = 1
    database_url_dpapi = (ConvertFrom-SecureString $databaseUrl)
    backup_password_dpapi = (ConvertFrom-SecureString $backupPassword)
    backup_dir = $backupFolder
    postgres_bin = $postgresBin
    python = $pythonPath
    tool = $toolPath
}
$temporaryConfig = "$ConfigPath.tmp"
try {
    $config | ConvertTo-Json | Set-Content -LiteralPath $temporaryConfig -Encoding UTF8
    Move-Item -LiteralPath $temporaryConfig -Destination $ConfigPath -Force
}
finally {
    Remove-Item -LiteralPath $temporaryConfig -Force -ErrorAction SilentlyContinue
}

# Prove it works now, before scheduling anything that runs unattended.
Write-Host 'Making the first backup...'
$runScript = Join-Path $PSScriptRoot 'run.ps1'
& $runScript -ConfigPath $ConfigPath

$taskArguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -ConfigPath "{1}"' -f $runScript, $ConfigPath
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $taskArguments
$trigger = New-ScheduledTaskTrigger -Weekly -WeeksInterval 1 -DaysOfWeek Sunday -At 3am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 6)
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'Fintrack Weekly Encrypted Backup' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Creates and verifies an encrypted Fintrack database backup.' -Force | Out-Null

Write-Host "Setup complete. Weekly backups will be written to $backupFolder"
Write-Host "Run check.ps1 at any time to verify the newest backup."

