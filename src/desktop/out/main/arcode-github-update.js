// Auto-update from GitHub releases (e2sy/arcode-opensource).
//
// Flow: check the latest release on GitHub, pick the platform asset, verify
// its SHA-256 against SHA256SUMS.txt / the release digest, download to
// userData/updates, then install the whole app:
//   - Windows: run the silent NSIS setup in place, then quit.
//   - Linux: extract the portable tar over the app root from a detached
//     helper once this process exits, then relaunch.
//
// IPC surface used by the preload bridge:
//   arcode:update-status, arcode:update-check, arcode:update-install,
//   arcode:update-confirm, arcode:app-version, arcode:update-open-release
// Events: arcode:update-ready, arcode:update-progress

import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  MAX_ASSET_BYTES,
  RELEASES_PAGE,
  UPDATE_REPO,
  assetFileName,
  chooseChecksum,
  compareVersions,
  normalizeSha256,
  parseSums,
  pickReleaseAsset,
  windowsInstallerArgs,
} from './arcode-update-core.js'

const API_BASE = process.env.ARCODE_GITHUB_UPDATE_API || `https://api.github.com/repos/${UPDATE_REPO}`
const RELEASE_API = `${API_BASE.replace(/\/$/, '')}/releases/latest`
const RELEASE_PAGE = process.env.ARCODE_GITHUB_RELEASES_URL || RELEASES_PAGE
const STATE_FILE = 'arcode-github-update.json'
const FETCH_TIMEOUT_MS = 25000
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000
const AUTO_CHECK_DELAY_MS = 8000
const AUTO_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const AUTO_PROMPT = process.env.ARCODE_UPDATE_AUTO_PROMPT !== '0'

let promptWindow = null
let started = false
let checking = null
let downloading = null
let ready = null
let latestVersion = null
let lastError = null
let lastCheckAt = 0
let userPromptedVersion = null
let checkTimer = null
let checkInterval = null
let marker = { pending: null }

function log(...args) {
  try {
    console.log('[github-update]', ...args)
  } catch {}
}

function statePath() {
  return path.join(app.getPath('userData'), STATE_FILE)
}

function readMarker() {
  try {
    const data = JSON.parse(fs.readFileSync(statePath(), 'utf8'))
    if (data && typeof data === 'object') {
      marker = {
        promptedVersion: typeof data.promptedVersion === 'string' ? data.promptedVersion : undefined,
        pending: data.pending && typeof data.pending === 'object' ? data.pending : null,
      }
      userPromptedVersion = marker.promptedVersion || null
    }
  } catch {}
}

function writeMarker() {
  try {
    const file = statePath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ promptedVersion: userPromptedVersion || undefined, pending: marker.pending || undefined }, null, 2), 'utf8')
  } catch (err) {
    log('marker write failed:', err && err.message)
  }
}

// Reconcile a pending install marker with the running version. If we're now
// running the pending version, the installer succeeded; if the app is still
// the old version, drop the stale marker so a retry can be offered.
function reconcilePending() {
  readMarker()
  const pending = marker.pending
  if (!pending || typeof pending.version !== 'string') return
  const current = app.getVersion()
  if (compareVersions(current, pending.version) >= 0) {
    log(`pending install ${pending.version} is now running (${current})`)
    marker.pending = null
    writeMarker()
  } else if (pending.fromVersion && pending.fromVersion !== current) {
    marker.pending = null
    writeMarker()
  } else {
    log(`previous install of ${pending.version} did not complete`)
    marker.pending = null
    writeMarker()
  }
}

function broadcast(channel, payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    try {
      win.webContents.send(channel, payload)
    } catch {}
  }
}

function isCanonicalUpdateUrl(url) {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return (
      host === 'github.com' ||
      host === 'objects.githubusercontent.com' ||
      host === 'release-assets.githubusercontent.com' ||
      host === 'github-releases.githubusercontent.com' ||
      host === 'raw.githubusercontent.com' ||
      host.endsWith('.githubusercontent.com')
    )
  } catch {
    return false
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'User-Agent': `arcode-desktop/${app.getVersion()}`,
        ...(options.headers || {}),
      },
    })
  } finally {
    clearTimeout(timer)
  }
}

async function fetchJson(url) {
  const res = await fetchWithTimeout(url, { headers: { Accept: 'application/vnd.github+json', 'Cache-Control': 'no-cache' } })
  if (!res.ok) throw new Error(`GitHub release check failed (HTTP ${res.status})`)
  return res.json()
}

async function fetchText(url) {
  const res = await fetchWithTimeout(url, { headers: { Accept: 'text/plain' } })
  if (!res.ok) throw new Error(`checksum file fetch failed (HTTP ${res.status})`)
  const text = await res.text()
  if (text.length > 512 * 1024) throw new Error('checksum file too large')
  return text
}

async function sha256File(file) {
  const hash = createHash('sha256')
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file)
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', resolve)
  })
  return hash.digest('hex')
}

function updatesDir() {
  return path.join(app.getPath('userData'), 'updates')
}

function existingCachedAsset(asset, expectedSha) {
  if (!expectedSha) return null
  const fileName = assetFileName(asset.url, asset.name)
  if (!fileName) return null
  const candidate = path.join(updatesDir(), fileName)
  try {
    return fs.existsSync(candidate) ? candidate : null
  } catch {
    return null
  }
}

function downloadAssetPath(asset) {
  const fileName = assetFileName(asset.url, asset.name) || `arcode-update-${Date.now()}.bin`
  return path.join(updatesDir(), fileName)
}

async function downloadToFile(url, dest, expectedSha, version, sizeHint, attempt = 1) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
  const part = `${dest}.part`
  let handle = null
  let reader = null
  try {
    await fsp.mkdir(path.dirname(dest), { recursive: true })
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': `arcode-desktop/${app.getVersion()}`, Accept: 'application/octet-stream' },
    })
    if (!res.ok || !res.body) throw new Error(`update download failed (HTTP ${res.status})`)
    const total = Number(res.headers.get('content-length')) || sizeHint || 0
    if (total > MAX_ASSET_BYTES) throw new Error('update asset exceeds the size ceiling')
    handle = await fsp.open(part, 'w')
    reader = res.body.getReader()
    const hash = createHash('sha256')
    let received = 0
    let lastSent = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > MAX_ASSET_BYTES) throw new Error('update download exceeded the size ceiling')
      hash.update(value)
      await handle.write(value)
      const now = Date.now()
      if (now - lastSent > 250 || (total && received === total)) {
        lastSent = now
        const percent = total ? Math.min(99, Math.floor((received / total) * 100)) : 0
        downloading = { version, percent, received, total }
        broadcast('arcode:update-progress', { version, percent, received, total })
      }
    }
    await handle.close()
    handle = null
    const digest = hash.digest('hex')
    if (digest !== expectedSha) {
      await fsp.rm(part, { force: true })
      throw new Error(`SHA-256 mismatch for ${path.basename(dest)}`)
    }
    await fsp.rm(dest, { force: true })
    await fsp.rename(part, dest)
    downloading = { version, percent: 100, received, total }
    broadcast('arcode:update-progress', { version, percent: 100, received, total })
    return { file: dest, sha256: digest, bytes: received }
  } catch (err) {
    try {
      if (reader) await reader.cancel()
    } catch {}
    try {
      if (handle) await handle.close()
    } catch {}
    await fsp.rm(part, { force: true }).catch(() => {})
    if (attempt < 2 && !/mismatch|size ceiling/i.test(String(err && err.message))) {
      log('download attempt failed, retrying once:', err && err.message)
      return downloadToFile(url, dest, expectedSha, version, sizeHint, attempt + 1)
    }
    throw err
  } finally {
    clearTimeout(timeout)
    downloading = downloading && downloading.percent < 100 ? null : downloading
  }
}

async function resolveRelease() {
  const release = await fetchJson(RELEASE_API)
  if (!release || typeof release !== 'object') throw new Error('release metadata missing')
  if (release.draft) throw new Error('latest GitHub release is a draft')
  const tag = typeof release.tag_name === 'string' ? release.tag_name.trim() : ''
  if (!tag) throw new Error('release tag missing')
  const remoteVersion = tag.replace(/^v/i, '')
  if (!/^\d+(?:\.\d+)*/i.test(remoteVersion)) throw new Error(`unrecognized release tag: ${tag}`)
  let sums = new Map()
  const sumsAsset = Array.isArray(release.assets)
    ? release.assets.find((a) => a && a.name === 'SHA256SUMS.txt' && typeof a.browser_download_url === 'string')
    : null
  if (sumsAsset && isCanonicalUpdateUrl(sumsAsset.browser_download_url)) {
    try {
      sums = parseSums(await fetchText(sumsAsset.browser_download_url))
    } catch (err) {
      log('SHA256SUMS.txt fetch failed:', err && err.message)
    }
  }
  const asset = pickReleaseAsset(release.assets, { platform: process.platform, arch: process.arch })
  if (!asset) throw new Error(`no update asset for ${process.platform}-${process.arch} in ${tag}`)
  if (!isCanonicalUpdateUrl(asset.url)) throw new Error('release asset URL is not a GitHub host')
  const checksum = chooseChecksum(asset, sums)
  return {
    version: remoteVersion,
    tag,
    asset,
    sha256: checksum.sha256,
    checksumError: checksum.error,
    page: typeof release.html_url === 'string' && release.html_url.startsWith('https://github.com/') ? release.html_url : RELEASE_PAGE,
  }
}

async function check({ prompt = false } = {}) {
  if (checking) return checking
  checking = (async () => {
    lastError = null
    try {
      const release = await resolveRelease()
      latestVersion = release.version
      lastCheckAt = Date.now()
      const current = app.getVersion()
      const newer = compareVersions(release.version, current) > 0
      if (!newer) {
        // Force only re-queries GitHub; it must never turn the already
        // installed version into an update, which made manual checks and
        // menu checks download/restart the app when no newer release existed.
        if (ready && compareVersions(ready.version, current) <= 0) ready = null
        if (downloading && compareVersions(downloading.version, current) <= 0) downloading = null
        return { status: 'up-to-date', version: current, latest: release.version }
      }

      if (ready && ready.version === release.version && ready.sha256 && fs.existsSync(ready.path)) {
        if (!prompt) return { status: 'ready', version: release.version, latest: release.version }
        promptInstall(ready)
        return { status: 'ready', version: release.version, latest: release.version }
      }

      if (release.checksumError) throw new Error(release.checksumError)
      const expectedSha = normalizeSha256(release.sha256)
      if (!expectedSha) throw new Error('release does not publish a valid SHA-256')

      const cached = existingCachedAsset(release.asset, expectedSha)
      if (cached) {
        try {
          const cachedSha = await sha256File(cached)
          if (cachedSha === expectedSha) {
            ready = {
              version: release.version,
              sha256: expectedSha,
              path: cached,
              assetName: release.asset.name,
              page: release.page,
              bytes: fs.statSync(cached).size,
            }
            broadcast('arcode:update-ready', { version: release.version, sha256: expectedSha })
            if (prompt) promptInstall(ready)
            return { status: 'ready', version: release.version, latest: release.version }
          }
        } catch {}
      }

      const dest = downloadAssetPath(release.asset)
      downloading = { version: release.version, percent: 0, received: 0, total: release.asset.size || 0 }
      broadcast('arcode:update-progress', { version: release.version, percent: 0, received: 0, total: release.asset.size || 0 })
      const result = await downloadToFile(release.asset.url, dest, expectedSha, release.version, release.asset.size || 0)
      downloading = null
      ready = {
        version: release.version,
        sha256: result.sha256,
        path: result.file,
        assetName: release.asset.name,
        page: release.page,
        bytes: result.bytes,
      }
      broadcast('arcode:update-ready', { version: release.version, sha256: result.sha256 })
      log(`update ${release.version} downloaded and verified (${result.bytes} bytes)`)
      if (prompt) promptInstall(ready)
      return { status: 'ready', version: release.version, latest: release.version }
    } catch (err) {
      downloading = null
      lastError = err && err.message ? err.message : String(err)
      log('check failed:', lastError)
      return { status: 'unavailable', message: lastError }
    } finally {
      checking = null
    }
  })()
  return checking
}

function canWriteAppRoot(appPath) {
  try {
    const dir = path.dirname(appPath)
    const probe = path.join(dir, `.arcode-write-probe-${process.pid}`)
    fs.writeFileSync(probe, 'ok', 'utf8')
    fs.unlinkSync(probe)
    return true
  } catch {
    return false
  }
}

function appRootDir() {
  const appPath = app.getAppPath()
  if (path.basename(appPath).toLowerCase() === 'desktop-pkg') return path.dirname(appPath)
  return appPath
}

function windowsInstallTarget() {
  try {
    const appPath = app.getAppPath()
    if (path.basename(appPath).toLowerCase() !== 'desktop-pkg') return null
    const root = path.dirname(appPath)
    if (!fs.existsSync(path.join(root, 'electron'))) return null
    return { root, writable: canWriteAppRoot(appPath) }
  } catch {
    return null
  }
}

async function verifyReadyFile(entry) {
  if (!entry || !entry.path || !fs.existsSync(entry.path)) return { ok: false, message: 'downloaded update file is missing' }
  try {
    const stat = fs.statSync(entry.path)
    if (!stat.size || stat.size > MAX_ASSET_BYTES) return { ok: false, message: 'downloaded update file has an invalid size' }
    const digest = await sha256File(entry.path)
    if (digest !== entry.sha256) return { ok: false, message: 'downloaded update file failed SHA-256 verification' }
    return { ok: true }
  } catch (err) {
    return { ok: false, message: err && err.message ? err.message : String(err) }
  }
}

function spawnDetached(command, args, options = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true, ...options })
    } catch (err) {
      resolve({ ok: false, message: err && err.message ? err.message : String(err) })
      return
    }
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    child.once('spawn', () => {
      child.unref()
      finish({ ok: true })
    })
    child.once('error', (err) => {
      finish({ ok: false, message: err && err.message ? err.message : String(err) })
    })
    const guard = setTimeout(() => finish({ ok: false, message: 'installer did not start' }), 1500)
    guard.unref?.()
  })
}

function windowsUpdaterArgs(target) {
  const args = windowsInstallerArgs(target ? target.root : null, target ? target.writable : false)
  return args.map((arg) => (/^\/DIR=/.test(arg) && !/^\/DIR="/.test(arg) ? `/DIR="${arg.slice(5)}"` : arg))
}

async function installWindows(entry) {
  const target = windowsInstallTarget()
  const args = windowsUpdaterArgs(target)
  const launchExe = target ? path.join(target.root, 'arcode.exe') : ''
  const relaunch = launchExe && fs.existsSync(launchExe) ? launchExe : app.getPath('exe')
  // A detached PowerShell helper waits for the silent setup to finish, then
  // relaunches the app so the update lands without the user reopening it.
  // Pass installer arguments as a real PowerShell array (not one space-joined
  // string): Start-Process -ArgumentList otherwise receives the whole value as
  // a single argument, which breaks /DIR="C:\Program Files\Arcode".
  const psArgs = args.map((arg) => "'" + String(arg).replace(/'/g, "''") + "'").join(',')
  const command = [
    "$ErrorActionPreference='Stop'",
    '$p = Start-Process -FilePath $env:ARCODE_UPDATE_INSTALLER -ArgumentList ' + psArgs + ' -Wait -PassThru',
    'if ($p.ExitCode -eq 0 -and $env:ARCODE_UPDATE_EXE -and (Test-Path -LiteralPath $env:ARCODE_UPDATE_EXE)) { Start-Process -FilePath $env:ARCODE_UPDATE_EXE }',
  ].join('; ')
  const startedInstall = await spawnDetached(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', command],
    {
      detached: true,
      env: {
        ...process.env,
        ARCODE_UPDATE_INSTALLER: entry.path,
        ARCODE_UPDATE_EXE: relaunch,
      },
    }
  )
  if (!startedInstall.ok) return { ok: false, message: `installer helper failed to start: ${startedInstall.message}` }
  setTimeout(() => {
    try {
      app.quit()
    } catch {}
  }, 900)
  const hardExit = setTimeout(() => {
    try {
      app.exit(0)
    } catch {}
  }, 2600)
  hardExit.unref?.()
  return { ok: true, restarting: true, method: 'nsis' }
}

const LINUX_UPDATE_SCRIPT = `#!/bin/sh
set -eu
archive=$1
root=$2
log=$3
pid=$4
launcher=\${5:-}
exec >"$log" 2>&1
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 240 ]; do
  sleep 0.25
  i=$((i + 1))
done
tmp=$(mktemp -d "\${TMPDIR:-/tmp}/arcode-update.XXXXXX")
cleanup() { rm -rf -- "$tmp"; }
trap cleanup EXIT
tar -xzf "$archive" -C "$tmp"
pkg=$(find "$tmp" -maxdepth 5 -type f -path '*/desktop-pkg/package.json' | head -n 1)
if [ -z "$pkg" ]; then
  echo "update archive missing desktop-pkg/package.json"
  exit 3
fi
src=\${pkg%/desktop-pkg/package.json}
if [ ! -f "$src/desktop-pkg/package.json" ] || [ ! -f "$src/electron/electron" ]; then
  echo "update archive layout is incomplete"
  exit 4
fi
if [ ! -x "$src/arcode" ] && [ ! -x "$src/bin/arcode" ] && [ ! -x "$src/electron/electron" ]; then
  echo "update archive has no executable launcher"
  exit 5
fi
cp -a -- "$src/." "$root/"
if [ -n "$launcher" ] && [ -x "$launcher" ]; then
  exec "$launcher"
fi
if [ -x "$root/arcode" ]; then
  exec "$root/arcode"
elif [ -x "$root/bin/arcode" ]; then
  exec "$root/bin/arcode"
else
  exec "$root/electron/electron" "$root/desktop-pkg"
fi
`

async function installLinux(entry) {
  const root = appRootDir()
  let writable = false
  try {
    const probe = path.join(root, `.arcode-write-probe-${process.pid}`)
    fs.writeFileSync(probe, 'ok', 'utf8')
    fs.unlinkSync(probe)
    writable = true
  } catch {}
  if (!writable) {
    return {
      ok: false,
      message: `Arcode is in a read-only location (${root}). Download the Linux package from ${entry.page || RELEASE_PAGE} and install it with your package manager or installer.`,
    }
  }
  if (!fs.existsSync(path.join(root, 'desktop-pkg', 'package.json'))) {
    return { ok: false, message: `unexpected install layout at ${root}; reinstall from ${RELEASE_PAGE}` }
  }
  const logPath = path.join(app.getPath('userData'), 'github-update-install.log')
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
  } catch {}
  let launcher = ''
  for (const candidate of [path.join(root, 'bin', 'arcode'), path.join(root, 'arcode')]) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      launcher = candidate
      break
    } catch {}
  }
  const electronBin = process.execPath
  const args = [
    '-c',
    LINUX_UPDATE_SCRIPT,
    'arcode-update',
    entry.path,
    root,
    logPath,
    String(process.pid),
    launcher || (electronBin && /electron$/i.test(path.basename(electronBin)) ? path.join(root, 'electron', 'electron') : ''),
  ]
  const startedInstall = await spawnDetached('/bin/sh', args, { detached: true })
  if (!startedInstall.ok) return { ok: false, message: `update helper failed to start: ${startedInstall.message}` }
  setTimeout(() => {
    try {
      app.quit()
    } catch {}
  }, 700)
  const hardExit = setTimeout(() => {
    try {
      app.exit(0)
    } catch {}
  }, 2400)
  hardExit.unref?.()
  return { ok: true, restarting: true, method: 'linux-tar' }
}

async function install() {
  if (!ready) return { ok: false, message: 'No update is ready. Check for updates first.' }
  if (compareVersions(ready.version, app.getVersion()) <= 0) {
    ready = null
    return { ok: false, message: 'Arcode is already up to date.' }
  }
  const verified = await verifyReadyFile(ready)
  if (!verified.ok) {
    ready = null
    return { ok: false, message: verified.message }
  }
  if (process.platform !== 'win32' && process.platform !== 'linux') {
    return { ok: false, message: `Automatic install is not supported on ${process.platform}. Download from ${ready.page || RELEASE_PAGE}.` }
  }
  const expected = ready.version
  marker.pending = {
    version: expected,
    sha256: ready.sha256,
    fromVersion: app.getVersion(),
    at: new Date().toISOString(),
  }
  writeMarker()
  const result = process.platform === 'win32' ? await installWindows(ready) : await installLinux(ready)
  if (!result.ok) {
    marker.pending = null
    writeMarker()
  }
  return result
}

function promptInstall(entry) {
  if (!entry || !AUTO_PROMPT) return
  if (userPromptedVersion === entry.version) return
  userPromptedVersion = entry.version
  writeMarker()
  setTimeout(async () => {
    try {
      const parent = promptWindow && !promptWindow.isDestroyed() ? promptWindow : BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
      const box = {
        type: 'info',
        title: 'Arcode Update Ready',
        message: `Version ${entry.version} is ready to install`,
        detail: 'Click Install & Restart to update Arcode automatically. Your chats and settings are kept.',
        buttons: ['Install & Restart', 'Later'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      }
      const result = parent ? await dialog.showMessageBox(parent, box) : await dialog.showMessageBox(box)
      if (result.response === 0) {
        const outcome = await install()
        if (!outcome.ok) {
          const failed = { type: 'error', title: 'Arcode Update', message: 'Update could not be installed', detail: outcome.message || 'Try again later or download from GitHub.', buttons: ['Open Release Page', 'OK'], defaultId: 1, cancelId: 1, noLink: true }
          const pick = parent ? await dialog.showMessageBox(parent, failed) : await dialog.showMessageBox(failed)
          if (pick.response === 0) shell.openExternal(entry.page || RELEASE_PAGE)
        }
      }
    } catch (err) {
      log('prompt failed:', err && err.message)
    }
  }, 350)
}

function statusPayload() {
  const current = app.getVersion()
  const isNewer = (version) => compareVersions(version, current) > 0
  const stillExists = ready && ready.path && fs.existsSync(ready.path)
  if (ready && (!stillExists || !isNewer(ready.version))) ready = null
  if (downloading && !isNewer(downloading.version)) downloading = null
  if (ready) {
    return {
      ready: true,
      version: ready.version,
      currentVersion: app.getVersion(),
      latest: latestVersion,
      downloading: false,
      percent: 100,
      lastCheck: lastCheckAt,
      error: lastError,
    }
  }
  if (downloading) {
    return {
      ready: false,
      downloading: true,
      version: downloading.version,
      percent: downloading.percent || 0,
      currentVersion: app.getVersion(),
      latest: latestVersion,
      lastCheck: lastCheckAt,
      error: lastError,
    }
  }
  return {
    ready: false,
    downloading: false,
    currentVersion: app.getVersion(),
    latest: latestVersion,
    lastCheck: lastCheckAt,
    error: lastError,
  }
}

function handle(channel, listener) {
  try {
    ipcMain.removeHandler(channel)
  } catch {}
  ipcMain.handle(channel, listener)
}

export function startGithubUpdater(win = null) {
  promptWindow = win
  readMarker()
  reconcilePending()
  if (started) return { statusPayload, check, install }
  started = true

  handle('arcode:update-status', async () => statusPayload())
  handle('arcode:update-check', async (_event, opts) => {
    try {
      return await check({ force: opts?.force === true, prompt: false })
    } catch {
      return { status: 'unavailable' }
    }
  })
  handle('arcode:update-install', async () => {
    try {
      return await install()
    } catch (err) {
      return { ok: false, message: err && err.message ? err.message : String(err) }
    }
  })
  handle('arcode:update-confirm', async (_event, payload) => {
    const entry = ready
    if (!entry) return { ok: false, message: 'No update is ready' }
    if (payload && typeof payload.version === 'string' && payload.version !== entry.version) {
      return { ok: false, message: 'Update version changed; check again' }
    }
    // Validation only: the renderer calls installUpdate() right after this
    // resolves ok, so running install() here too would launch the installer
    // twice and could quit the app before the second reply lands.
    return { ok: true, version: entry.version }
  })
  handle('arcode:update-open-release', async () => {
    const url = (ready && ready.page) || RELEASE_PAGE
    if (/^https:\/\/github\.com\//i.test(url)) await shell.openExternal(url)
    return { ok: true, url }
  })
  handle('arcode:app-version', async () => app.getVersion())

  checkTimer = setTimeout(() => {
    check({ force: false, prompt: AUTO_PROMPT }).catch(() => {})
  }, AUTO_CHECK_DELAY_MS)
  checkTimer.unref?.()
  checkInterval = setInterval(() => {
    check({ force: false, prompt: AUTO_PROMPT }).catch(() => {})
  }, AUTO_CHECK_INTERVAL_MS)
  checkInterval.unref?.()

  const cleanup = () => {
    if (checkTimer) clearTimeout(checkTimer)
    if (checkInterval) clearInterval(checkInterval)
  }
  app.once('will-quit', cleanup)
  log(`ready (current ${app.getVersion()}, platform ${process.platform}-${process.arch})`)
  return { statusPayload, check, install }
}

export async function promptUpdateCheck() {
  const current = app.getVersion()
  const result = await check({ force: true, prompt: false })
  if (result.status === 'ready') {
    promptInstall(ready)
    return { status: 'ready', version: result.version }
  }
  if (result.status === 'up-to-date') {
    const box = {
      type: 'info',
      title: 'Arcode Updates',
      message: 'Arcode is up to date',
      detail: `You are running the latest version (v${current}).`,
      buttons: ['OK'],
      noLink: true,
    }
    const parent = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
    if (parent && !parent.isDestroyed()) await dialog.showMessageBox(parent, box)
    else await dialog.showMessageBox(box)
    return result
  }
  const box = {
    type: 'warning',
    title: 'Arcode Updates',
    message: 'Update check finished',
    detail: result.message || 'No newer update is currently published. Check the release page for the latest build.',
    buttons: ['Open Release Page', 'OK'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  }
  const parent = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
  const response = parent && !parent.isDestroyed() ? await dialog.showMessageBox(parent, box) : await dialog.showMessageBox(box)
  if (response.response === 0) shell.openExternal(RELEASE_PAGE)
  return result
}

export const githubUpdaterTests = { reconcilePending }
