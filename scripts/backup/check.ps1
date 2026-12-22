[CmdletBinding()]
param(
    [string]$ConfigPath = (Join-Path $env:LOCALAPPDATA 'Fintrack\backup-config.json')
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Common.ps1')

$config = Read-FintrackBackupConfig $ConfigPath
$backupPassword = $null
try {
    $backupPasswordSecure = ConvertTo-SecureString $config.backup_password_dpapi
    $backupPassword = ConvertFrom-FintrackSecureString $backupPasswordSecure
    $payload = @{ password = $backupPassword } | ConvertTo-Json -Compress
    Invoke-FintrackBackupPython $config $payload @('check', '--config', $ConfigPath)
}
finally {
    $backupPassword = $null
    $payload = $null
}

