#requires -Version 5.1
<#
.SYNOPSIS
    Packages app/ into a portable zip and writes SHA256SUMS.txt in release/.

.DESCRIPTION
    Uses the Windows built-in bsdtar (tar.exe -a) to create a zip of the
    portable runtime. Existing archives are replaced.
#>
[CmdletBinding()]
param(
    [string]$Root = ''
)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($Root)) {
    $scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
    $Root = Split-Path -Parent $scriptDir
}

$app     = Join-Path $Root 'app'
$release = Join-Path $Root 'release'
$launcher = Join-Path $app 'arcode.exe'
if (-not (Test-Path $launcher)) { throw "runtime missing: $launcher" }

$versionFile = Join-Path $app 'VERSION'
if (-not (Test-Path -LiteralPath $versionFile)) { throw "version file missing: $versionFile" }
$version = (Get-Content -LiteralPath $versionFile -Raw).Trim()
if ([string]::IsNullOrWhiteSpace($version)) { throw "version file is empty: $versionFile" }
New-Item -ItemType Directory -Force -Path $release | Out-Null

# Signing is opt-in. Set ARCODE_SIGN_THUMBPRINT (store cert) or
# ARCODE_SIGN_PFX (+ ARCODE_SIGN_PFX_PASSWORD) and the launcher plus every
# release exe get Authenticode-signed before SHA256SUMS.txt is written.
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$signScript = Join-Path $scriptDir 'sign-windows.ps1'
$signThumb = $env:ARCODE_SIGN_THUMBPRINT
$signPfx = $env:ARCODE_SIGN_PFX
$signPfxPw = $env:ARCODE_SIGN_PFX_PASSWORD
$signing = (-not [string]::IsNullOrWhiteSpace($signThumb)) -or (-not [string]::IsNullOrWhiteSpace($signPfx))

function Invoke-SignOne {
    param([string]$Target)
    if (-not $signing) { return }
    if (-not (Test-Path -LiteralPath $signScript)) { throw "signing configured but script missing: $signScript" }
    $psArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $signScript, '-Path', $Target)
    if (-not [string]::IsNullOrWhiteSpace($signThumb)) { $psArgs += @('-Thumbprint', $signThumb) }
    if (-not [string]::IsNullOrWhiteSpace($signPfx)) { $psArgs += @('-PfxPath', $signPfx) }
    if (-not [string]::IsNullOrWhiteSpace($signPfxPw)) { $psArgs += @('-PfxPassword', $signPfxPw) }
    & powershell @psArgs
    if ($LASTEXITCODE -ne 0) { throw ("signing failed: " + $Target) }
}

if ($signing) {
    Write-Host ("Signing launcher: " + $launcher)
    Invoke-SignOne -Target $launcher
} else {
    Write-Host 'Signing: skipped (set ARCODE_SIGN_THUMBPRINT or ARCODE_SIGN_PFX to sign)'
}

$zipName = "arcode-opensource-$version-win-x64.zip"
$zip     = Join-Path $release $zipName
if (Test-Path $zip) { Remove-Item -LiteralPath $zip -Force }

$tar = Join-Path $env:SystemRoot 'System32\tar.exe'
if (-not (Test-Path $tar)) { $tar = (Get-Command tar.exe -ErrorAction Stop).Source }

Write-Host ("Archiving {0} -> {1}" -f $app, $zip)
Push-Location $app
try {
    & $tar -a -c -f $zip .
    if ($LASTEXITCODE -ne 0) { throw "tar failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

if ($signing) {
    # Sign only the executables this run owns, never stale exes left behind.
    $ownedExes = @()
    $setupExe = Join-Path $release 'arcode-opensource-setup.exe'
    if (Test-Path -LiteralPath $setupExe) { $ownedExes += (Get-Item -LiteralPath $setupExe) }
    foreach ($exe in $ownedExes) {
        Write-Host ("Signing release exe: " + $exe.Name)
        Invoke-SignOne -Target $exe.FullName
    }
}

$sumsPath = Join-Path $release 'SHA256SUMS.txt'
$sums = [ordered]@{}
if (Test-Path -LiteralPath $sumsPath) {
    foreach ($line in (Get-Content -LiteralPath $sumsPath)) {
        if ($line -match '^([0-9a-fA-F]{64})  (.+)$') {
            $name = $Matches[2].Trim()
            # Keep other platform artifacts' entries, but recompute everything
            # this Windows run produced (zip + setup exe) from disk.
            if (Test-Path -LiteralPath (Join-Path $release $name)) {
                $sums[$name] = $Matches[1].ToLowerInvariant()
            }
        }
    }
}

$produced = @($zip)
$setup = Join-Path $release 'arcode-opensource-setup.exe'
if (Test-Path -LiteralPath $setup) { $produced += $setup }
foreach ($f in $produced) {
    if (-not (Test-Path -LiteralPath $f)) { continue }
    $item = Get-Item -LiteralPath $f
    $hash = (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    $sums[$item.Name] = $hash
    Write-Host ("  {0}  {1} ({2:N1} MB)" -f $hash, $item.Name, ($item.Length / 1MB))
}

$lines = @($sums.Keys | Sort-Object | ForEach-Object { "{0}  {1}" -f $sums[$_], $_ })
# Write LF-only so the Linux packager's merge parser sees clean filenames.
[System.IO.File]::WriteAllText($sumsPath, (($lines -join "`n") + "`n"), [System.Text.Encoding]::ASCII)

Write-Host ("ARCHIVE: " + $zip)
