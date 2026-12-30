// arcode-open-source: stock-engine service shim
//
// The shell's background-service client expects a CLI that implements the
// fork-only contract: `serve --service` plus a `service.json` registration and
// an `/api/info` health endpoint. The published OpenCode CLI (npm
// `opencode-linux-<arch>`, `opencode-ai`) implements none of it — it exits 1
// with the help text when handed `--service`.
//
// This module keeps the shell's exported surface (`Service`, `discover`,
// `ensure`, `stop`, `headers`, `fallback`) and implements it against the stock
// CLI instead: start the local egress bridge in front of the engine, read the
// listening URL off stdout, record it in the same `service.json` shape the
// shell writes, and hand back basic-auth credentials the shell accepts.
//
// The bridge answers /_arcodeapp/egress* (the Usage Shield routes the stock
// engine does not implement) and proxies everything else to the engine. If the
// bridge file is absent, the engine is started directly as before.
//
// Dropped relative to the fork client: service takeover/handoff between
// versions, persistent PTY handoff, and the /api/info health probe. The stock
// CLI has no counterpart for any of the three, so they degrade to "start once,
// reuse while the pid is alive".
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const USERNAME = 'opencode'
const START_TIMEOUT_MS = 120000
const PROBE_TIMEOUT_MS = 2000
const STOP_POLL_INTERVAL_MS = 50
const STOP_POLL_ATTEMPTS = 100
const OUTPUT_TAIL_BYTES = 8192
const LISTEN_PATTERN = /listening on (https?:\/\/[^\s"']+)/i
const BRIDGE_MARKER = 'arcode-open-source: local egress bridge'

function here() {
  return dirname(fileURLToPath(import.meta.url))
}

function findBridge() {
  const self = here()
  const pkgRoot = resolve(self, '..', '..')
  return [
    join(pkgRoot, 'resources', 'egress-bridge.mjs'),
    join(self, 'egress-bridge.mjs'),
    join(pkgRoot, 'packaging', 'egress-bridge.mjs'),
    join(pkgRoot, '..', 'packaging', 'egress-bridge.mjs'),
  ].find((candidate) => existsSync(candidate))
}

// The bridge is hosted by its own minimal Electron app. Spawning
// `electron.exe bridge.mjs` relies on ELECTRON_RUN_AS_NODE, which builds with
// the RunAsNode fuse disabled ignore - the child then boots the full app and
// the service start recurses into a fork bomb.
function findBridgeApp(bridge) {
  const self = here()
  const pkgRoot = resolve(self, '..', '..')
  const roots = [
    join(dirname(bridge), 'bridge-app'),
    join(pkgRoot, 'resources', 'bridge-app'),
    join(pkgRoot, 'packaging', 'bridge-app'),
    join(pkgRoot, '..', 'packaging', 'bridge-app'),
  ]
  return roots.find((candidate) => existsSync(join(candidate, 'package.json')))
}

function fallback() {
  return join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'opencode', 'service.json')
}

function headers(auth) {
  if (!auth || auth.type !== 'basic') return undefined
  const password = auth.password ?? ''
  if (password === '') return undefined
  const token = Buffer.from(`${auth.username ?? USERNAME}:${password}`).toString('base64')
  return { authorization: `Basic ${token}` }
}

async function readState(file) {
  try {
    const raw = await readFile(file, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return undefined
    if (typeof parsed.url !== 'string' || typeof parsed.pid !== 'number') return undefined
    return parsed
  } catch {
    return undefined
  }
}

function isAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function endpointFor(state) {
  if (!state || !isAlive(state.pid)) return undefined
  return { url: state.url, auth: { type: 'basic', username: USERNAME, password: state.password ?? '' } }
}

async function reachable(url) {
  try {
    // /health is answered by the bridge even while its engine child restarts.
    // Probing / instead hit the engine and treated a transient 503 during a
    // provider reload as a dead service, spawning a redundant second bridge.
    const probe = `${url.replace(/\/+$/, '')}/health`
    const res = await fetch(probe, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    return res.status < 500
  } catch {
    return false
  }
}

async function discover(options = {}) {
  const state = await readState(options.file ?? fallback())
  const endpoint = endpointFor(state)
  if (!endpoint) return undefined
  if (!(await reachable(endpoint.url))) return undefined
  return endpoint
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function killTree(pid, force) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref()
    } catch {}
    return
  }
  // POSIX: the bridge is spawned detached, so it leads its own process group
  // and a negative pid reaps the bridge and its engine child together.
  try {
    process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM')
    return
  } catch {
    // not a group leader, or the group is already gone
  }
  try {
    process.kill(pid, force ? 'SIGKILL' : 'SIGTERM')
  } catch {
    // already gone
  }
}

async function writeStateFile(file, data) {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(data), { mode: 0o600 })
}

async function stop(options = {}) {
  const file = options.file ?? fallback()
  const state = await readState(file)
  if (!state || !isAlive(state.pid)) {
    await rm(file, { force: true }).catch(() => undefined)
    return
  }
  killTree(state.pid, false)
  for (let attempt = 0; attempt <= STOP_POLL_ATTEMPTS; attempt += 1) {
    if (!isAlive(state.pid)) break
    if (attempt < STOP_POLL_ATTEMPTS) await sleep(STOP_POLL_INTERVAL_MS)
  }
  if (isAlive(state.pid)) {
    killTree(state.pid, true)
    for (let attempt = 0; attempt <= 20 && isAlive(state.pid); attempt += 1) {
      await sleep(STOP_POLL_INTERVAL_MS)
    }
  }
  // Keep service.json when the process survived: deleting it would hide a
  // still-running bridge from discover()/stop() and let a second one spawn.
  if (!isAlive(state.pid)) await rm(file, { force: true }).catch(() => undefined)
}

function startProcess(binary, args, env) {
  const child = spawn(binary, args, {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  })
  child.unref()

  let tail = ''
  let closed = false
  let spawnError

  const capture = (chunk) => {
    tail = (tail + chunk.toString('utf8')).slice(-OUTPUT_TAIL_BYTES)
  }

  child.stdout?.on('data', capture)
  child.stderr?.on('data', capture)
  child.once('error', (err) => {
    spawnError = err
  })
  child.once('close', () => {
    closed = true
  })

  return {
    child,
    tail: () => tail,
    closed: () => closed,
    error: () => spawnError,
    release: () => {
      child.stdout?.removeAllListeners('data')
      child.stderr?.removeAllListeners('data')
      child.stdout?.resume()
      child.stderr?.resume()
    },
  }
}

function waitForUrl(proc, timeoutMs) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    let matchedAt = 0
    let matchedUrl = ''
    const tick = () => {
      const err = proc.error()
      if (err) {
        reject(new Error(`Failed to start server: ${err.message}`))
        return
      }
      const tail = proc.tail()
      if (!matchedUrl) {
        const match = LISTEN_PATTERN.exec(tail)
        if (match) {
          matchedUrl = match[1].replace(/[.,;]+$/, '')
          matchedAt = Date.now()
        }
      }
      if (matchedUrl) {
        // The "listening on <url> (reused pid N)" suffix can arrive in a
        // later chunk; hold briefly so the reuse marker is captured.
        const end = tail.indexOf('\n', tail.indexOf(matchedUrl))
        const hasReused = /reused pid \d+/.test(tail)
        if (hasReused || end >= 0 || Date.now() - matchedAt >= 200) {
          resolve(matchedUrl)
          return
        }
      }
      if (proc.closed()) {
        const trimmed = tail.trim()
        reject(new Error(`Server process exited before listening${trimmed ? `\n${trimmed}` : ''}`))
        return
      }
      if (Date.now() >= deadline) {
        const trimmed = tail.trim()
        reject(new Error(`Timed out waiting for the server to listen${trimmed ? `\n${trimmed}` : ''}`))
        return
      }
      setTimeout(tick, 25)
    }
    tick()
  })
}

// The stock CLI takes `serve` plus its own flags. Anything fork-only
// (`--service`, `--stdio`) is dropped; hostname/port are always ours so the
// shell gets a loopback URL it can reach.
function stockArgs() {
  return ['serve', '--hostname', '127.0.0.1', '--port', '0']
}

function childEnv(extra) {
  const env = { ...process.env, ...(extra ?? {}) }
  // Never inherit a password the stock CLI would enforce: the shell only sends
  // credentials it was handed, and it is handed none.
  delete env.OPENCODE_SERVER_PASSWORD
  delete env.OPENCODE_SERVER_USERNAME
  return env
}

async function ensureOnce(options = {}) {
  const file = options.file ?? fallback()
  const existing = await discover({ file })
  if (existing) return existing

  const command = Array.isArray(options.command) && options.command.length > 0 ? options.command : undefined
  if (!command) throw new Error('Missing service command')
  const [binary] = command
  if (typeof binary !== 'string' || binary === '') throw new Error('Missing service command')

  const version = typeof options.version === 'string' ? options.version : 'unknown'

  // Another bridge may already own this state file (a second window, or a
  // stale service.json that discover() rejected because its pid died). Adopt
  // its lock before spawning anything: every spawn here is a full Electron
  // binary load, and a retry loop without this check forks hundreds of them.
  const lock = await readState(join(dirname(file), 'bridge.json'))
  if (lock && isAlive(lock.pid) && (await reachable(lock.url))) {
    const adopted = { id: randomUUID(), pid: lock.pid, url: lock.url, version, password: '' }
    await writeStateFile(file, adopted).catch(() => undefined)
    options.onStart?.('running')
    return { url: lock.url, auth: { type: 'basic', username: USERNAME, password: '' } }
  }

  options.onStart?.('missing')

  const bridge = options.bridge ?? findBridge()
  let launchBinary = binary
  let launchArgs = stockArgs()
  let launchEnv = childEnv(options.env)
  if (bridge && !options.command?.includes('--no-bridge')) {
    // The bridge owns the advertised URL and spawns the engine behind it.
    // service.json's pid is the bridge host, so stop() takes the engine with it.
    // The Electron host app can only be booted by Electron itself: under plain
    // Node (tests, CLI) process.execPath is not Electron and importing the
    // `electron` module fails, so run the bridge script directly instead.
    const bridgeApp = process.versions.electron ? findBridgeApp(bridge) : undefined
    launchBinary = process.execPath
    launchArgs = bridgeApp
      ? [bridgeApp, '--engine', binary, '--state', file]
      : [bridge, '--engine', binary, '--state', file]
    launchEnv = bridgeApp
      ? childEnv({ ...options.env, ARCODE_BRIDGE: '1' })
      : childEnv({ ...options.env, ELECTRON_RUN_AS_NODE: '1', ARCODE_BRIDGE: '1' })
  }

  const proc = startProcess(launchBinary, launchArgs, launchEnv)
  let url
  let reusedPid
  try {
    url = await waitForUrl(proc, START_TIMEOUT_MS)
    // A second bridge for the same state file prints the running instance and
    // exits; adopt that pid instead of recording the short-lived child.
    const reused = /reused pid (\d+)/.exec(proc.tail())
    if (reused) reusedPid = Number(reused[1])
  } catch (err) {
    if (!proc.closed() && proc.child.pid) killTree(proc.child.pid, true)
    proc.release()
    throw err
  }

  const state = {
    id: randomUUID(),
    pid: reusedPid ?? proc.child.pid,
    url,
    version,
    password: '',
  }

  try {
    await writeStateFile(file, state)
  } catch (err) {
    if (!proc.closed() && proc.child.pid) killTree(proc.child.pid, true)
    proc.release()
    throw new Error(`Failed to record the background service: ${err.message}`)
  }

  proc.release()
  return { url, auth: { type: 'basic', username: USERNAME, password: '' } }
}

// One ensure() at a time per state file: concurrent window starts for the
// same service share one spawn, while distinct test roots stay independent.
const ensureInFlight = new Map()
function ensure(options = {}) {
  const key = resolve(options.file ?? fallback())
  const running = ensureInFlight.get(key)
  if (running) return running
  const pending = ensureOnce(options).finally(() => {
    if (ensureInFlight.get(key) === pending) ensureInFlight.delete(key)
  })
  ensureInFlight.set(key, pending)
  return pending
}

export const Service = { discover, ensure, stop, headers }
export { discover, ensure, stop, headers }
