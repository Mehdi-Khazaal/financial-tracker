[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$BackupFile,
    [string]$ConfigPath = (Join-Path $env:LOCALAPPDATA 'Fintrack\backup-config.json')
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Common.ps1')

if (-not (Test-Path -LiteralPath $BackupFile -PathType Leaf)) {
    throw 'Backup file was not found.'
}
Write-Host 'Restore into a new, empty database. One that already has tables is refused.' -ForegroundColor Yellow
Write-Host 'The target must be a PostgreSQL database on this computer.'
$backupPasswordSecure = Read-Host 'Backup password' -AsSecureString
$databaseUrlSecure = Read-Host 'Local destination database URL' -AsSecureString
$backupPassword = $null
$databaseUrl = $null
try {
    $backupPassword = ConvertFrom-FintrackSecureString $backupPasswordSecure
    $databaseUrl = ConvertFrom-FintrackSecureString $databaseUrlSecure
    $payload = @{ password = $backupPassword; database_url = $databaseUrl } | ConvertTo-Json -Compress
    if (Test-Path -LiteralPath $ConfigPath -PathType Leaf) {
        $config = Read-FintrackBackupConfig $ConfigPath
    }
    else {
        $repositoryRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
        $config = [pscustomobject]@{
            python = (Join-Path $repositoryRoot 'backend\venv\Scripts\python.exe')
            tool = (Join-Path $PSScriptRoot 'fintrack_backup.py')
            postgres_bin = 'C:\Program Files\PostgreSQL\18\bin'
        }
    }
    $arguments = @('restore', '--backup-file', ([IO.Path]::GetFullPath($BackupFile)))
    if (Test-Path -LiteralPath $ConfigPath -PathType Leaf) {
        $arguments += @('--config', $ConfigPath)
    }
    Invoke-FintrackBackupPython $config $payload $arguments
}
finally {
    $backupPassword = $null
    $databaseUrl = $null
    $payload = $null
}

