#requires -Version 5.1
<#
.SYNOPSIS
    Verifies the Arcode Open Source tree: no license gate, no private keys,
    every required runtime file present.

.DESCRIPTION
    Exit code 0 when the tree is clean. Any failed check prints FAIL and the
    script exits 1.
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
$script:Failures = 0

function Pass([string]$Message) { Write-Host ("  [ok]   " + $Message) }
function Fail([string]$Message) { $script:Failures++; Write-Host ("  [FAIL] " + $Message) }
function Section([string]$Name) { Write-Host ""; Write-Host ("== " + $Name) }

$appMain     = Join-Path $Root 'app\desktop-pkg\out\main\index.js'
$srcMain     = Join-Path $Root 'src\desktop\out\main\index.js'
$launcherExe = Join-Path $Root 'app\arcode.exe'
$cliExe      = Join-Path $Root 'app\desktop-pkg\resources\opencode-cli.exe'

Section 'Bundle gate state'
foreach ($pair in @(@{ Name = 'app bundle'; Path = $appMain }, @{ Name = 'src bundle'; Path = $srcMain })) {
    if (-not (Test-Path $pair.Path)) { Fail ($pair.Name + ' missing: ' + $pair.Path); continue }
    $text = [System.IO.File]::ReadAllText($pair.Path)

    if ($text.Contains('async function Wt(e={}){return;')) { Pass ($pair.Name + ': startup gate returns immediately') }
    else { Fail ($pair.Name + ': startup gate not disabled') }

    if ($text.Contains('arcode-open-source: no license gate')) { Pass ($pair.Name + ': open-source marker present') }
    else { Fail ($pair.Name + ': open-source marker missing') }

    if (-not $text.Contains('startsWith(`2027.`)')) { Pass ($pair.Name + ': no version-locked 2027.x checks') }
    else { Fail ($pair.Name + ': version-locked 2027.x checks remain') }

    if ($text.Contains('async function Wt(e={}){if(')) { Fail ($pair.Name + ': gate body still reachable') }
    else { Pass ($pair.Name + ': gate body unreachable') }

    if ($text.Contains('no license gate */}let')) { Fail ($pair.Name + ': gate replacement closed Wt() early') }
    else { Pass ($pair.Name + ': Wt() body remains scoped') }

    $syntaxPath = Join-Path $env:TEMP ("arcode-syntax-" + [Guid]::NewGuid().ToString('N') + '.mjs')
    try {
        [System.IO.File]::WriteAllText($syntaxPath, $text)
        $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
        if ($nodeCmd) {
            $null = & $nodeCmd.Source --check $syntaxPath 2>&1
            if ($LASTEXITCODE -eq 0) { Pass ($pair.Name + ': node --check passed') }
            else { Fail ($pair.Name + ': node --check failed') }
        } else {
            Write-Host '  [skip] node not found; syntax check skipped'
        }
    } finally {
        Remove-Item -LiteralPath $syntaxPath -Force -ErrorAction SilentlyContinue
    }
}

Section 'No secrets or license-server material'
$forbiddenNames = @('private.pem', 'public.pem', 'licenses.json', 'license.json', 'server-key.pem')
$forbiddenHits = Get-ChildItem -Path $Root -Recurse -File -Force -ErrorAction SilentlyContinue |
    Where-Object { $forbiddenNames -contains $_.Name }
if ($forbiddenHits) {
    $forbiddenHits | ForEach-Object { Fail ('forbidden file present: ' + $_.FullName.Substring($Root.Length + 1)) }
} else {
    Pass 'no private keys, issued licenses, or license caches in tree'
}

$licenseServerDir = Join-Path $Root 'license-server'
if (Test-Path $licenseServerDir) { Fail 'license-server directory must not ship' }
else { Pass 'no license-server directory' }

Section 'Runtime payload'
$required = @(
    'app\arcode.exe',
    'app\VERSION',
    'app\desktop-pkg\package.json',
    'app\desktop-pkg\out\main\index.js',
    'app\desktop-pkg\out\preload\index.cjs',
    'app\desktop-pkg\out\renderer\index.html',
    'app\desktop-pkg\resources\opencode-cli.exe',
    'app\desktop-pkg\resources\opencode-cli.exe.hash',
    'app\desktop-pkg\resources\opencode-cli.version',
    'app\electron\electron.exe',
    'app\freebuff\freebuff.exe',
    'app\freebuff\rg.exe',
    'app\deps\tor\tor.exe',
    'app\deps\wireproxy\wireproxy.exe',
    'app\deps\impersonate\curl-impersonate.exe',
    'app\shortcuts\arcode.vbs',
    'src\desktop\package.json',
    'src\desktop\out\main\index.js',
    'src\desktop\out\preload\index.cjs',
    'src\desktop\out\renderer\index.html'
)
foreach ($rel in $required) {
    $full = Join-Path $Root $rel
    if (Test-Path $full) { Pass ('present: ' + $rel) } else { Fail ('missing: ' + $rel) }
}

Section 'CLI integrity hash'
$hashFile = Join-Path $Root 'app\desktop-pkg\resources\opencode-cli.exe.hash'
if ((Test-Path $cliExe) -and (Test-Path $hashFile)) {
    $expected = (Get-Content $hashFile -Raw).Trim().ToLowerInvariant()
    $actual = (Get-FileHash $cliExe -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($expected -eq $actual) { Pass ('opencode-cli.exe sha256 matches .hash (' + $actual.Substring(0, 16) + '...)') }
    else { Fail ('opencode-cli.exe sha256 mismatch: expected ' + $expected + ' got ' + $actual) }
} else {
    Fail 'cannot verify CLI hash (file missing)'
}

Section 'Egress route parity'
# The renderer calls /_arcodeapp/* on the local engine. If a CLI build with a
# different route prefix is staged, every egress action returns HTTP 404.
$egressRoutes = @(
    '/_arcodeapp/egress', '/_arcodeapp/egress/config', '/_arcodeapp/egress/probe',
    '/_arcodeapp/egress/rotate', '/_arcodeapp/egress/test-node',
    '/_arcodeapp/egress/warp', '/_arcodeapp/egress/clear-burnt',
    '/_arcodeapp/egress/clear-history', '/_arcodeapp/egress/harvest',
    '/_arcodeapp/freebuff', '/_arcodeapp/qoder', '/_arcodeapp/reset-limits',
    '/_arcodeapp/abliterated'
)
$rendererDir = Join-Path $Root 'app\desktop-pkg\out\renderer\assets'
$rendererCalls = ''
if (Test-Path -LiteralPath $rendererDir) {
    foreach ($f in Get-ChildItem -LiteralPath $rendererDir -File -Filter '*.js') {
        $rendererCalls += [System.IO.File]::ReadAllText($f.FullName)
    }
}
if ($rendererCalls.Contains('/_arcodeapp/')) { Pass 'renderer calls /_arcodeapp/*' }
else { Fail 'renderer does not call /_arcodeapp/*' }
$prefixFallback = @('p.push(`/_olliecode/`+t.slice(12))', 'p.push(`/_arcodeapp/`+t.slice(12))')
$missingFallback = @($prefixFallback | Where-Object { -not $rendererCalls.Contains($_) })
if ($missingFallback.Count -eq 0) { Pass 'renderer retries alternate egress prefix on 404' }
else { Fail 'renderer missing alternate-prefix 404 fallback' }
$exemptOllie = @('p.push(`/_olliecode/`+t.slice(12))', 'startsWith(`/_olliecode/`)')
$withoutFallback = $rendererCalls
foreach ($anchor in $exemptOllie) { $withoutFallback = $withoutFallback.Replace($anchor, '') }
if ($withoutFallback -match '(?i)/_olliecode/') { Fail 'renderer still calls /_olliecode/* (stale fork prefix)' }
$rotationGuards = @(
    'r?.result&&(c=r.result.id', 't?.capabilities?.torBundled',
    'description:n.result?.toIp?', 'n.capabilities?.warpInstalled?q(null)',
    'description:r?.result?.toIp?'
)
$missingGuards = @($rotationGuards | Where-Object { -not $rendererCalls.Contains($_) })
if ($missingGuards.Count -eq 0) { Pass 'rotation error guards present in renderer' }
else { Fail ('renderer missing rotation guards: ' + ($missingGuards -join ', ')) }

if (Test-Path -LiteralPath $cliExe) {
    $cliText = [System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($cliExe))
    $missingRoutes = @($egressRoutes | Where-Object { -not $cliText.Contains($_) })
    if ($missingRoutes.Count -eq 0) { Pass ('engine serves all ' + $egressRoutes.Count + ' /_arcodeapp/* routes') }
    else { Fail ('engine missing routes: ' + ($missingRoutes -join ', ')) }
    if ($cliText -match '(?i)/_olliecode/') { Fail 'engine serves /_olliecode/* (wrong fork prefix; rotate returns HTTP 404)' }
    else { Pass 'engine has no stale /_olliecode/* routes' }
} else {
    Fail 'cannot check engine routes (opencode-cli.exe missing)'
}

Section 'Reset engine'
$resetEngineSrc = Join-Path $Root 'src\desktop\out\main\arcode-reset-engine.js'
$resetEngineApp = Join-Path $Root 'app\desktop-pkg\out\main\arcode-reset-engine.js'
if ((Test-Path $resetEngineSrc) -and (Test-Path $resetEngineApp)) {
    $engineText = [System.IO.File]::ReadAllText($resetEngineSrc)
    $engineMarkers = @('function executeResetLimit()', 'function _arcRotateWarp()', 'function _arcAutoRestart()', 'function _arcAutoResume()', 'function _arcStuckRescue()', 'registration new', 'opencode:reset-limit', 'opencode-local.db', 'function _arcProxyLive()', 'function _arcLoopbackProxyRe(', 'function _arcKeeperTick()')
    $missingEngine = @($engineMarkers | Where-Object { -not $engineText.Contains($_) })
    if ($missingEngine.Count -eq 0) { Pass 'reset engine carries the full reset flow' }
    else { Fail ('reset engine missing: ' + ($missingEngine -join ', ')) }
    if ($engineText.Contains("'mode', 'proxy'") -or $engineText.Contains("mode proxy")) { Fail 'reset engine switches WARP to proxy mode' }
    else { Pass 'reset engine never sets WARP proxy mode' }
    $h1 = (Get-FileHash $resetEngineSrc -Algorithm SHA256).Hash
    $h2 = (Get-FileHash $resetEngineApp -Algorithm SHA256).Hash
    if ($h1 -eq $h2) { Pass 'app and src reset engines are identical' }
    else { Fail 'app and src reset engines differ; run scripts/build.ps1' }
} else {
    Fail 'reset engine missing (src or app)'
}
$bridgeText = [System.IO.File]::ReadAllText((Join-Path $Root 'packaging\egress-bridge.mjs'))
    $bridgeRotate = @("cli(['tunnel', 'rotate-keys']", "cli(['registration', 'new']", 'function rotateWarp(', 'function ensureWarpConnected(')
    $missingRotate = @($bridgeRotate | Where-Object { -not $bridgeText.Contains($_) })
    if ($missingRotate.Count -eq 0) { Pass 'bridge WARP rotates via warp-cli (tunnel rotate-keys + registration new)' }
    else { Fail ('bridge WARP rotation missing: ' + ($missingRotate -join ', ')) }
    if ($bridgeText.Contains("'mode', 'proxy'") -or $bridgeText.Contains("mode', 'proxy")) { Fail 'bridge switches WARP to proxy mode' }
    else { Pass 'bridge never switches WARP to proxy mode' }
    if ($bridgeText.Contains('WARP is managed by the Arcode reset engine')) { Pass 'bridge /egress/warp mutations stay engine-owned' }
    else { Fail 'bridge /egress/warp engine-owned guard missing' }

Section 'Discord Rich Presence'
$discordIpcSrc = Join-Path $Root 'src\desktop\out\main\arcode-discord-ipc.js'
$discordIpcApp = Join-Path $Root 'app\desktop-pkg\out\main\arcode-discord-ipc.js'
$discordPresSrc = Join-Path $Root 'src\desktop\out\main\arcode-discord-presence.js'
$discordPresApp = Join-Path $Root 'app\desktop-pkg\out\main\arcode-discord-presence.js'
if ((Test-Path $discordIpcSrc) -and (Test-Path $discordPresSrc)) {
    $discordIpcText = [System.IO.File]::ReadAllText($discordIpcSrc)
    $discordPresText = [System.IO.File]::ReadAllText($discordPresSrc)
    $discordToolbarText = [System.IO.File]::ReadAllText((Join-Path $Root 'src\desktop\out\renderer\infinite-toolbar.js'))
    $discordPreloadText = [System.IO.File]::ReadAllText((Join-Path $Root 'src\desktop\out\preload\index.cjs'))
    $discordIpcMarkers = @('discord-ipc-', 'SET_ACTIVITY', 'OP_HANDSHAKE', 'OP_PING', 'encodeFrame', 'decodeFrames', 'normalizeUser', 'avatarUrl')
    $missingIpc = @($discordIpcMarkers | Where-Object { -not $discordIpcText.Contains($_) })
    if ($missingIpc.Count -eq 0) { Pass 'discord IPC client carries handshake, frames, ping' }
    else { Fail ('discord IPC client missing: ' + ($missingIpc -join ', ')) }
    $discordPresMarkers = @('arcode:discord-status', 'arcode:discord-config', 'arcode:discord-activity', 'arcode:discord-open-invite', 'arcode:discord-open-portal', 'arcode:discord-status-changed', 'DISCORD_INVITE', 'discordId:', 'lastUser')
    $missingPres = @($discordPresMarkers | Where-Object { -not $discordPresText.Contains($_) })
    if ($missingPres.Count -eq 0) { Pass 'discord presence registers IPC channels + invite' }
    else { Fail ('discord presence missing: ' + ($missingPres -join ', ')) }
    if ($discordIpcText.Contains('https://discord.gg/b3dtm7jNN')) { Pass 'discord invite points at the Arcode server' }
    else { Fail 'discord invite link missing from IPC module' }
    if ($discordToolbarText.Contains('Show my activity in Discord') -and $discordToolbarText.Contains('acd-rpc-client') -and $discordToolbarText.Contains('discordActivity')) {
        Pass 'toolbar carries Discord Activity controls + activity reporter'
    } else { Fail 'toolbar missing Discord Activity controls' }
    if ($discordToolbarText.Contains('acd-rpc-user') -and $discordToolbarText.Contains('acd-rpc-uid') -and $discordToolbarText.Contains('Copy ID') -and $discordToolbarText.Contains('Discord ID ')) {
        Pass 'toolbar auto-fetches + shows Discord user card'
    } else { Fail 'toolbar missing Discord user card' }
    if ($discordToolbarText.Contains('https://x.com/mayankbhaskarrr') -and $discordToolbarText.Contains('@mayankbhaskarrr')) {
        Pass 'community X link points at @mayankbhaskarrr'
    } else { Fail 'community X link is stale' }
    if ($discordPreloadText.Contains('discordStatus') -and $discordPreloadText.Contains('onDiscordStatus') -and $discordPreloadText.Contains('arcode:discord-status-changed')) {
        Pass 'preload exposes Discord bridge under arcode namespace'
    } else { Fail 'preload missing Discord bridge' }
    if (Test-Path $discordIpcApp) {
        $h1 = (Get-FileHash $discordIpcSrc -Algorithm SHA256).Hash
        $h2 = (Get-FileHash $discordIpcApp -Algorithm SHA256).Hash
        if ($h1 -eq $h2) { Pass 'app and src discord IPC client are identical' }
        else { Fail 'app and src discord IPC client differ; run scripts/build.ps1' }
    } else { Fail 'app copy of discord IPC client missing' }
    if (Test-Path $discordPresApp) {
        $h3 = (Get-FileHash $discordPresSrc -Algorithm SHA256).Hash
        $h4 = (Get-FileHash $discordPresApp -Algorithm SHA256).Hash
        if ($h3 -eq $h4) { Pass 'app and src discord presence are identical' }
        else { Fail 'app and src discord presence differ; run scripts/build.ps1' }
    } else { Fail 'app copy of discord presence missing' }
} else {
    Fail 'discord presence modules missing from src tree'
}

Section 'Source tree parity'
if ((Test-Path $appMain) -and (Test-Path $srcMain)) {
    $a = (Get-FileHash $appMain -Algorithm SHA256).Hash
    $s = (Get-FileHash $srcMain -Algorithm SHA256).Hash
    if ($a -eq $s) { Pass ('app and src main bundles are identical (sha256 ' + $a.Substring(0, 16) + '...)') }
    else { Fail 'app and src main bundles differ; run scripts/build.ps1' }
} else {
    Fail 'cannot compare main bundles (file missing)'
}

Write-Host ""
if ($script:Failures -eq 0) {
    Write-Host 'OPEN-SOURCE VERIFY: PASS'
    exit 0
} else {
    Write-Host ("OPEN-SOURCE VERIFY: FAIL (" + $script:Failures + " checks)")
    exit 1
}
