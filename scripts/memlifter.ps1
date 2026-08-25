[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidateSet('preflight', 'run-l0', 'replay', 'verify-l0')]
    [string]$Command,

    [Parameter(Position = 1)]
    [string]$Run
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($Command -eq 'replay') {
    if ([string]::IsNullOrWhiteSpace($Run)) {
        throw 'replay requires a run ID: .\scripts\memlifter.ps1 replay <run>'
    }
    if ($Run -notmatch '^[A-Za-z0-9._-]+$') {
        throw 'run ID may contain only letters, digits, dot, underscore, and hyphen'
    }
} elseif (-not [string]::IsNullOrWhiteSpace($Run)) {
    throw "$Command does not accept a run argument"
}

$distro = 'Ubuntu-24.04'
$rootWindows = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$forward = @(
    'MEMLIFTER_UPSTREAM_BASE_URL',
    'MEMLIFTER_UPSTREAM_API_KEY',
    'MEMLIFTER_MODEL_ID',
    'MEMLIFTER_MODEL_CONTEXT_WINDOW',
    'MEMLIFTER_MODEL_MAX_OUTPUT_TOKENS',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NO_PROXY'
)

$dotEnvValues = @{}
$dotEnvPath = Join-Path $rootWindows '.env'
if (Test-Path -LiteralPath $dotEnvPath) {
    $lineNumber = 0
    foreach ($line in Get-Content -LiteralPath $dotEnvPath) {
        $lineNumber++
        $entry = $line.Trim()
        if ([string]::IsNullOrWhiteSpace($entry) -or $entry.StartsWith('#')) {
            continue
        }
        if ($entry.StartsWith('export ')) {
            $entry = $entry.Substring(7).TrimStart()
        }
        $separator = $entry.IndexOf('=')
        if ($separator -le 0) {
            throw "Invalid .env entry at line $lineNumber"
        }
        $name = $entry.Substring(0, $separator).Trim()
        if ($name -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') {
            throw "Invalid .env variable name at line $lineNumber"
        }
        if ($forward -notcontains $name) {
            continue
        }
        if ($dotEnvValues.ContainsKey($name)) {
            throw "Duplicate .env variable $name"
        }
        $value = $entry.Substring($separator + 1).Trim()
        $doubleQuoted = $value.Length -ge 2 -and $value.StartsWith('"') -and $value.EndsWith('"')
        $singleQuoted = $value.Length -ge 2 -and $value.StartsWith("'") -and $value.EndsWith("'")
        if ($doubleQuoted -or $singleQuoted) {
            $value = $value.Substring(1, $value.Length - 2)
        }
        $dotEnvValues[$name] = $value
    }
}

$rootWindowsForWsl = $rootWindows.Replace('\', '/')
$rootWsl = (& wsl.exe -d $distro -- wslpath -a $rootWindowsForWsl).Trim()
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($rootWsl)) {
    throw "Unable to resolve the repository in WSL distro $distro"
}

$oldWslEnv = $env:WSLENV
$dotEnvOriginals = @{}
try {
    foreach ($name in $forward) {
        $current = [Environment]::GetEnvironmentVariable($name, 'Process')
        if ($dotEnvValues.ContainsKey($name) -and [string]::IsNullOrWhiteSpace($current)) {
            $dotEnvOriginals[$name] = $current
            [Environment]::SetEnvironmentVariable($name, [string]$dotEnvValues[$name], 'Process')
        }
    }
    $existing = @()
    if (-not [string]::IsNullOrWhiteSpace($oldWslEnv)) {
        $existing = $oldWslEnv.Split(':', [System.StringSplitOptions]::RemoveEmptyEntries)
    }
    $env:WSLENV = (@($existing) + $forward | Select-Object -Unique) -join ':'
    $arguments = @('-d', $distro, '--cd', $rootWsl, '--', 'bash', 'scripts/memlifter-wsl.sh', $Command)
    if ($Command -eq 'replay') {
        $arguments += $Run
    }
    & wsl.exe @arguments
    if ($LASTEXITCODE -ne 0) {
        throw "MemLifter $Command failed with exit code $LASTEXITCODE"
    }
} finally {
    $env:WSLENV = $oldWslEnv
    foreach ($name in $dotEnvOriginals.Keys) {
        [Environment]::SetEnvironmentVariable($name, $dotEnvOriginals[$name], 'Process')
    }
}
