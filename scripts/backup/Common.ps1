Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

function Get-FintrackDefaultConfigPath {
    return (Join-Path $env:LOCALAPPDATA 'Fintrack\backup-config.json')
}

function ConvertFrom-FintrackSecureString {
    param([Parameter(Mandatory = $true)][Security.SecureString]$SecureValue)
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureValue)
    try {
        return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    }
}

function Test-FintrackSecureStringEqual {
    param(
        [Parameter(Mandatory = $true)][Security.SecureString]$First,
        [Parameter(Mandatory = $true)][Security.SecureString]$Second
    )
    if ($First.Length -ne $Second.Length) { return $false }
    $firstPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($First)
    $secondPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Second)
    try {
        for ($index = 0; $index -lt $First.Length; $index++) {
            $offset = $index * 2
            if ([Runtime.InteropServices.Marshal]::ReadInt16($firstPointer, $offset) -ne
                [Runtime.InteropServices.Marshal]::ReadInt16($secondPointer, $offset)) {
                return $false
            }
        }
        return $true
    }
    finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($firstPointer)
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($secondPointer)
    }
}

function Read-FintrackBackupConfig {
    param([Parameter(Mandatory = $true)][string]$ConfigPath)
    if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) {
        throw "Backup configuration was not found. Run setup.ps1 first."
    }
    return (Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json)
}

function Invoke-FintrackBackupPython {
    param(
        [Parameter(Mandatory = $true)]$Config,
        [Parameter(Mandatory = $true)][string]$Payload,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )
    if (-not (Test-Path -LiteralPath $Config.python -PathType Leaf)) {
        throw "The configured Python executable was not found."
    }
    # Windows PowerShell pipes text to programs as ASCII, which would turn an
    # accented or Arabic password into question marks. JSON escapes survive.
    $safePayload = [regex]::Replace($Payload, '[^\x00-\x7F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
    $safePayload | & $Config.python $Config.tool @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "Fintrack backup command failed."
    }
}

