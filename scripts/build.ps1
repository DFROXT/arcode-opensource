#requires -Version 5.1
<#
.SYNOPSIS
    Stages src/desktop into app/desktop-pkg, applies the open-source patch,
    refreshes the launcher and default app, verifies the tree, builds the
    installer and packages the portable archive.

.DESCRIPTION
    Order of operations:
      1. robocopy src\desktop -> app\desktop-pkg (keeps node_modules and opencode-cli.exe)
      2. node scripts\apply-opensource-patch.mjs app   (idempotent)
      3. node scripts\make-default-app.mjs --tree app  (Arcode default app, early app-path support)
      4. scripts\build-launcher.ps1                    (native app\arcode.exe)
      5. node scripts\fetch-engine.mjs --platform win32 --version 2.7.0
         (updates the engine unless -SkipEngine)
      6. scripts/verify.ps1
      7. ISCC installer\arcode-opensource.iss          (unless -SkipInstaller)
      8. scripts\package-release.ps1                   (unless -SkipArchive)
#>
[CmdletBinding()]
param(
    [switch]$SkipInstaller,
    [switch]$SkipArchive,
    [switch]$SkipEngine,
    [string]$EngineVersion = '2.7.0',
    [string]$Root = ''
)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($Root)) {
    $scriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
    $Root = Split-Path -Parent $scriptDir
} else {
    $scriptDir = $PSScriptRoot
    if ([string]::IsNullOrWhiteSpace($scriptDir)) { $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path }
}

$src    = Join-Path $Root 'src\desktop'
$appPkg = Join-Path $Root 'app\desktop-pkg'
$node   = (Get-Command node -ErrorAction Stop).Source

if (-not (Test-Path $src))  { throw "source tree missing: $src" }
if (-not (Test-Path $appPkg)) { throw "runtime app tree missing: $appPkg" }

Write-Host '[1/8] Staging src/desktop -> app/desktop-pkg'
# When the runtime already carries an engine binary, keep its matching
# hash/version metadata too; staging the source tree's metadata over it
# would desync the kept binary from its recorded version.
$keepEngine = Test-Path -LiteralPath (Join-Path $appPkg 'resources\opencode-cli.exe')
$excludeFiles = @('opencode-cli.exe')
if ($keepEngine) {
    $excludeFiles += @('opencode-cli.exe.hash', 'opencode-cli.exe.version', 'opencode-cli.version')
}
$rcArgs = @($src, $appPkg, '/E', '/XD', 'node_modules', '/XF') + $excludeFiles + @('/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1')
& robocopy @rcArgs | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed with exit code $LASTEXITCODE" }

Write-Host '[2/8] Applying open-source patch'
& $node (Join-Path $scriptDir 'apply-opensource-patch.mjs') (Join-Path $Root 'app')
if ($LASTEXITCODE -ne 0) { throw 'open-source patch failed' }

Write-Host '[3/8] Installing Arcode default app'
& $node (Join-Path $scriptDir 'make-default-app.mjs') --tree (Join-Path $Root 'app')
if ($LASTEXITCODE -ne 0) { throw 'default app build failed' }

Write-Host '[4/8] Building launcher'
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $scriptDir 'build-launcher.ps1') -Root $Root
if ($LASTEXITCODE -ne 0) { throw 'launcher build failed' }

if (-not $SkipEngine) {
    Write-Host "[5/8] Fetching OpenCode engine v$EngineVersion"
    & $node (Join-Path $scriptDir 'fetch-engine.mjs') --target (Join-Path $appPkg 'resources') --platform win32 --arch x64 --source github --version $EngineVersion --cache (Join-Path $Root 'vendor\engine-cache')
    if ($LASTEXITCODE -ne 0) { throw 'engine fetch failed' }
} else {
    Write-Host '[5/8] Skipping engine fetch'
}

Write-Host '[6/8] Verifying tree'
& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $scriptDir 'verify.ps1') -Root $Root
if ($LASTEXITCODE -ne 0) { throw 'verification failed' }

if (-not $SkipInstaller) {
    Write-Host '[7/8] Building installer'
    $iscc = $null
    $cmd = Get-Command ISCC.exe -ErrorAction SilentlyContinue
    if ($cmd) { $iscc = $cmd.Source }
    if (-not $iscc) {
        $candidate = Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'
        if (Test-Path $candidate) { $iscc = $candidate }
    }
    if (-not $iscc) { throw 'ISCC.exe (Inno Setup 6) not found. Install Inno Setup or pass -SkipInstaller.' }
    & $iscc (Join-Path $Root 'installer\arcode-opensource.iss')
    if ($LASTEXITCODE -ne 0) { throw "ISCC failed with exit code $LASTEXITCODE" }
} else {
    Write-Host '[7/8] Skipping installer'
}

if (-not $SkipArchive) {
    Write-Host '[8/8] Packaging portable archive'
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $scriptDir 'package-release.ps1') -Root $Root
    if ($LASTEXITCODE -ne 0) { throw 'archive failed' }
} else {
    Write-Host '[8/8] Skipping archive'
}

Write-Host 'BUILD: DONE'
