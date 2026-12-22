[CmdletBinding()]
param(
    [string]$ConfigPath = (Join-Path $env:LOCALAPPDATA 'Fintrack\backup-config.json')
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Common.ps1')

$config = Read-FintrackBackupConfig $ConfigPath
$databaseUrl = $null
$backupPassword = $null
try {
    $databaseUrlSecure = ConvertTo-SecureString $config.database_url_dpapi
    $backupPasswordSecure = ConvertTo-SecureString $config.backup_password_dpapi
    $databaseUrl = ConvertFrom-FintrackSecureString $databaseUrlSecure
    $backupPassword = ConvertFrom-FintrackSecureString $backupPasswordSecure
    $payload = @{ database_url = $databaseUrl; password = $backupPassword } | ConvertTo-Json -Compress
    Invoke-FintrackBackupPython $config $payload @('run', '--config', $ConfigPath)
}
catch {
    # The scheduled run has no window, so a failure has to say so itself.
    try {
        Add-Type -AssemblyName System.Windows.Forms, System.Drawing
        $notice = New-Object System.Windows.Forms.NotifyIcon
        $notice.Icon = [System.Drawing.SystemIcons]::Warning
        $notice.Visible = $true
        $notice.ShowBalloonTip(15000, 'Fintrack backup failed', 'Run scripts\backup\run.ps1 to see why.', [System.Windows.Forms.ToolTipIcon]::Warning)
        Start-Sleep -Seconds 15
        $notice.Dispose()
    } catch { }
    throw
}
finally {
    $databaseUrl = $null
    $backupPassword = $null
    $payload = $null
}

