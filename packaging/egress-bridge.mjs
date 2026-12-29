// arcode-open-source: local egress bridge
//
// The stock OpenCode CLI serves the /api/* surface the renderer uses for chat,
// but it has no /_arcodeapp/egress* routes. The renderer's Usage Shield calls
// those routes and gets HTTP 404 on both prefixes, leaving the dialog stuck on
// "Loading egress state...".
//
// This bridge sits in front of the engine on a single loopback port:
//   - /_arcodeapp/egress* and /_olliecode/egress* are answered here
//   - every other request (including SSE streams) is proxied to the engine
//
// One bridge per state file. STARTING A SECOND BRIDGE FOR THE SAME
// service.json is rejected and reuses the running instance, so repeated
// window or service starts cannot fan out into hundreds of engine processes.
// The engine child is reaped when the bridge exits.
//
// It also owns the IP rotation methods: Cloudflare WARP (WireGuard-first with
// proxy-mode recovery for the "Connecting... 26%" / MASQUE failure), Tor,
// WireGuard (wireproxy), HTTP/SOCKS5 proxy pools, Cloudflare Worker relays,
// SSH dynamic tunnels, and an auto failover chain. Bundled helpers are used
// when present; otherwise the system binaries on PATH are.
//
// Zero dependencies. Runs under Node 22+ or Electron with ELECTRON_RUN_AS_NODE=1.
// Usage:
//   node packaging/egress-bridge.mjs --engine <path> --state <service.json>

import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import zlib from 'node:zlib'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createFreebuffService } from './freebuff-auth.mjs'
import { createQoderService } from './qoder-auth.mjs'

// Prevent EPIPE writes (e.g. renderer closing SSE) from crashing the bridge
process.stderr.on('error', () => {})
process.stdout.on('error', () => {})
process.on('uncaughtException', (e) => { if (e.code === 'EPIPE') return; console.error('[bridge] uncaught:', e.message) })

// The renderer's SDK reconnects its /api/event stream around every prompt.
// Keep one upstream /api/event pipe alive across those reconnects and fan it
// out to the current renderer connection(s). Events emitted while no renderer
// is attached sit in a short ring buffer and replay to the next connection.
const SSE_EVENT_PATH = /^\/(?:api|global)(?:\/session\/[^/]+)?\/event$/
const SSE_GLOBAL_PATH = /^\/(?:api|global)\/event$/
const SSE_BUFFER_MS = 45000
const SSE_BUFFER_MAX_EVENTS = 600
const SSE_HUB_IDLE_MS = 60000
const SSE_HUB_PING_MS = 10000
const sseHub = {
  active: false,
  upstream: null,
  source: null,
  statusCode: 200,
  headers: null,
  // res -> highest seq written to that connection. Each reconnect keeps its
  // own cursor so one dying socket can no longer advance replay for the next.
  clients: new Map(),
  // Highest seq confirmed delivered to a connection that has since detached.
  // A new connection resumes from here when no live client has a newer cursor.
  detachedSeq: 0,
  buffer: [],
  seq: 0,
  idleTimer: null,
  pingTimer: null,
}

function isEventStreamRequestPath(pathname) {
  return SSE_EVENT_PATH.test(pathname)
}

function isGlobalEventStreamPath(pathname) {
  return SSE_GLOBAL_PATH.test(pathname)
}

function sseResponseHeaders(upstream) {
  const headersOut = { ...upstream.headers }
  delete headersOut['content-length']
  delete headersOut['content-encoding']
  delete headersOut['transfer-encoding']
  headersOut['content-type'] = headersOut['content-type'] || 'text/event-stream; charset=utf-8'
  headersOut['cache-control'] = 'no-cache, no-transform'
  headersOut['x-accel-buffering'] = 'no'
  return headersOut
}

// Engines may compress SSE even when asked for identity (older builds/proxies).
// Decode the stream so frame parsing always sees UTF-8 text/event-stream bytes.
function openSseSource(upstream) {
  const encoding = String(upstream.headers['content-encoding'] ?? '')
    .toLowerCase()
    .trim()
  let decoder = null
  if (encoding === 'gzip' || encoding === 'x-gzip') decoder = zlib.createGunzip()
  else if (encoding === 'deflate') decoder = zlib.createInflate()
  else if (encoding === 'br') decoder = zlib.createBrotliDecompress()
  if (!decoder) {
    upstream.setEncoding('utf8')
    return { source: upstream, decoder: null }
  }
  const source = upstream.pipe(decoder)
  source.setEncoding('utf8')
  return { source, decoder }
}

function writeSseHead(res, statusCode, headersOut) {
  try {
    res.writeHead(statusCode, headersOut)
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
    return true
  } catch {
    return false
  }
}

function isServerConnectedFrame(frame) {
  const line = frame.split(/\r?\n/).find((entry) => entry.startsWith('data:'))
  if (!line) return false
  try {
    return JSON.parse(line.slice(5).trim())?.type === 'server.connected'
  } catch {
    return false
  }
}

function finishGlobalSseHub(endClients) {
  if (!sseHub.active) return
  sseHub.active = false
  const clients = [...sseHub.clients.keys()]
  sseHub.clients.clear()
  if (sseHub.idleTimer) {
    clearTimeout(sseHub.idleTimer)
    sseHub.idleTimer = null
  }
  if (sseHub.pingTimer) {
    clearInterval(sseHub.pingTimer)
    sseHub.pingTimer = null
  }
  const { upstream, source } = sseHub
  sseHub.upstream = null
  sseHub.source = null
  sseHub.headers = null
  sseHub.buffer.length = 0
  sseHub.seq = 0
  sseHub.detachedSeq = 0
  try {
    source?.destroy?.()
  } catch {}
  try {
    upstream?.destroy()
  } catch {}
  if (endClients) {
    for (const client of clients) {
      try {
        if (!client.writableEnded) client.end()
      } catch {}
    }
  }
}

function currentDeliveryCursor() {
  let cursor = sseHub.detachedSeq
  for (const state of sseHub.clients.values()) {
    if (state.cursor > cursor) cursor = state.cursor
  }
  return cursor
}

function dropGlobalSseClient(res, state) {
  if (state && state.cursor > sseHub.detachedSeq) sseHub.detachedSeq = state.cursor
  sseHub.clients.delete(res)
}

function removeGlobalSseClient(res) {
  const state = sseHub.clients.get(res)
  if (!state) return
  dropGlobalSseClient(res, state)
  if (sseHub.clients.size > 0 || !sseHub.active) return
  if (sseHub.idleTimer) clearTimeout(sseHub.idleTimer)
  sseHub.idleTimer = setTimeout(() => {
    sseHub.idleTimer = null
    if (sseHub.clients.size === 0) finishGlobalSseHub(false)
  }, SSE_HUB_IDLE_MS)
  if (typeof sseHub.idleTimer.unref === 'function') sseHub.idleTimer.unref()
}

function broadcastGlobalSse(payload, seq = 0) {
  for (const [client, state] of [...sseHub.clients]) {
    try {
      if (client.writableEnded) {
        dropGlobalSseClient(client, state)
        continue
      }
      if (seq > 0) {
        // Advance this connection's cursor only once the bytes actually made
        // it out of the socket. A dying connection whose write fails must not
        // move the cursor past events the next connection needs to replay.
        client.write(payload, (err) => {
          if (err) return
          if (seq > state.cursor) state.cursor = seq
          if (!sseHub.clients.has(client) && state.cursor > sseHub.detachedSeq) {
            sseHub.detachedSeq = state.cursor
          }
        })
      } else {
        client.write(payload)
      }
    } catch {
      dropGlobalSseClient(client, state)
    }
  }
}

function handleGlobalSseFrame(frame) {
  if (!sseHub.active) return
  const out = sseFrameToEvents(frame)
  if (out.length === 0) {
    // Comment-only frames (heartbeats) pass through and are not replayed.
    if (!frame.trim()) return
    broadcastGlobalSse(frame.trim() + '\n\n')
    return
  }
  // The hub emits a fresh server.connected to every attaching renderer.
  if (isServerConnectedFrame(frame)) return
  const payload = out.join('\n\n') + '\n\n'
  const seq = ++sseHub.seq
  const now = Date.now()
  if (out.some((entry) => !entry.startsWith(':'))) {
    sseHub.buffer.push({ seq, t: now, payload })
    const cutoff = now - SSE_BUFFER_MS
    while (sseHub.buffer.length > SSE_BUFFER_MAX_EVENTS) sseHub.buffer.shift()
    while (sseHub.buffer.length > 0 && sseHub.buffer[0].t < cutoff) sseHub.buffer.shift()
  }
  broadcastGlobalSse(payload, seq)
}

function attachGlobalSseClient(res) {
  if (!sseHub.active) return
  if (sseHub.idleTimer) {
    clearTimeout(sseHub.idleTimer)
    sseHub.idleTimer = null
  }
  if (!writeSseHead(res, sseHub.statusCode, sseHub.headers)) {
    try {
      res.end()
    } catch {}
    return
  }
  let cursor = currentDeliveryCursor()
  const state = { cursor }
  sseHub.clients.set(res, state)
  const detach = () => removeGlobalSseClient(res)
  res.once('close', detach)
  res.once('error', detach)
  try {
    res.write('data: {"type":"server.connected"}\n\n')
  } catch {
    detach()
    return
  }
  for (const entry of sseHub.buffer) {
    if (entry.seq <= cursor) continue
    try {
      res.write(entry.payload)
    } catch {
      detach()
      return
    }
    cursor = entry.seq
    state.cursor = cursor
  }
}

function startGlobalSseHub(upstream, res) {
  sseHub.active = true
  sseHub.upstream = upstream
  sseHub.statusCode = upstream.statusCode ?? 200
  sseHub.headers = sseResponseHeaders(upstream)
  sseHub.buffer.length = 0
  sseHub.seq = 0
  sseHub.detachedSeq = 0
  const { source, decoder } = openSseSource(upstream)
  sseHub.source = decoder ?? source
  sseHub.pingTimer = setInterval(() => {
    if (sseHub.clients.size > 0) broadcastGlobalSse(': heartbeat\n\n')
  }, SSE_HUB_PING_MS)
  if (typeof sseHub.pingTimer.unref === 'function') sseHub.pingTimer.unref()
  let pending = ''
  source.on('data', (chunk) => {
    pending += chunk
    let idx
    while ((idx = pending.search(/\r?\n\r?\n/)) >= 0) {
      const match = /\r?\n\r?\n/.exec(pending.slice(idx))
      const frame = pending.slice(0, idx)
      pending = pending.slice(idx + match[0].length)
      handleGlobalSseFrame(frame)
    }
  })
  const finish = () => {
    if (pending.trim()) {
      handleGlobalSseFrame(pending)
      pending = ''
    }
    finishGlobalSseHub(true)
  }
  source.once('end', finish)
  source.once('error', () => finishGlobalSseHub(true))
  if (decoder) decoder.once('error', () => finishGlobalSseHub(true))
  upstream.once('error', () => finishGlobalSseHub(true))
  upstream.once('aborted', () => finishGlobalSseHub(true))
  attachGlobalSseClient(res)
}

const IS_WIN = process.platform === 'win32'
const EXE = IS_WIN ? '.exe' : ''
const BRIDGE_MARKER = 'arcode-open-source: local egress bridge'
const BRIDGE_LOCK_ENTRY = 'bridge.json'
const TRACE_URL = 'https://www.cloudflare.com/cdn-cgi/trace'

// Tests and odd networks can point the trace at another endpoint; the
// default stays Cloudflare's.
function traceUrl() {
  return process.env.ARCODE_TRACE_URL || TRACE_URL
}
const WARP_INSTALL_URL = IS_WIN ? 'https://one.dash.cloudflare.com/' : 'https://pkg.cloudflareclient.com/'
const WARP_DOWNLOAD_URL = IS_WIN
  ? 'https://pkg.cloudflareclient.com/releases/CloudflareWARP.exe'
  : 'https://pkg.cloudflareclient.com/'
const REQUEST_TIMEOUT_MS = 30000
const ROTATE_TIMEOUT_MS = 45000
const TRACE_TIMEOUT_MS = 8000
const STATE_SAVE_DEBOUNCE_MS = 250
const MAX_HISTORY = 40
const MAX_BURNT = 200
const USAGE_LEDGER_ENTRY = 'arcode-usage.json'
const ABLITERATED_ENTRY = 'arcode-abliterated.json'
const ABLITERATED_MAX_CHARS = 1000000
const USAGE_SAVE_DEBOUNCE_MS = 500
const MAX_USAGE_RECENT = 50
const MAX_SKILL_RESPONSE_BYTES = 64 * 1024 * 1024
const MAX_EGRESS_REQUEST_BYTES = 1024 * 1024
const MAX_ENGINE_REQUEST_BYTES = 32 * 1024 * 1024
const MAX_PROMPT_ERROR_BYTES = 16 * 1024 * 1024

const METHODS = [
  'auto',
  'cloudflare-warp',
  'wireguard',
  'ssh-tunnel',
  'cloudflare-worker',
  'proxy-pool',
  'tor',
  'direct',
]

function defaultConfig() {
  return {
    enabled: true,
    mode: 'auto',
    activeMethod: 'auto',
    autoRotateOnLimit: true,
    autoResumeOnRotate: true,
    chainProxiesViaWarp: false,
    warpRotateMode: 'tunnel',
    failoverOrder: [
      'cloudflare-warp',
      'wireguard',
      'tor',
      'proxy-pool',
      'cloudflare-worker',
      'ssh-tunnel',
    ],
    targetHostScope: 'metered',
    customHosts: [],
    maxRotations: 20,
    rotationIntervalSec: 30,
    cloudflareWorkers: [],
    activeWorkerIndex: 0,
    wireguardProfiles: [],
    sshTunnels: [],
    proxies: [],
    activeProxyIndex: 0,
    autoHarvest: false,
    harvestSources: [],
    usage: defaultUsageConfig(),
  }
}

// --- usage limits ---------------------------------------------------------
//
// The bridge sees every prompt the renderer sends to the engine, so it keeps
// a local ledger next to arcode-egress.json and refuses prompts once a limit
// is hit. Limits of 0 mean unlimited. Days roll over at resetHour local time.

function defaultUsageConfig() {
  return {
    enabled: true,
    dailyRequestLimit: 0,
    dailyTokenLimit: 0,
    perSessionLimit: 0,
    resetHour: 0,
    warnRatio: 0.8,
  }
}

function normalizeUsageConfig(raw) {
  const base = { ...defaultUsageConfig(), ...(raw && typeof raw === 'object' ? raw : {}) }
  const count = (v) => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  }
  const hour = Number(base.resetHour)
  const ratio = Number(base.warnRatio)
  return {
    enabled: base.enabled !== false,
    dailyRequestLimit: count(base.dailyRequestLimit),
    dailyTokenLimit: count(base.dailyTokenLimit),
    perSessionLimit: count(base.perSessionLimit),
    resetHour: Number.isFinite(hour) ? Math.max(0, Math.min(23, Math.floor(hour))) : 0,
    warnRatio: Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? ratio : 0.8,
  }
}

function usageLedgerPath(serviceFile) {
  return path.join(path.dirname(serviceFile ?? path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json')), USAGE_LEDGER_ENTRY)
}

function abliteratedPath(serviceFile) {
  return path.join(path.dirname(serviceFile ?? path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json')), ABLITERATED_ENTRY)
}

function normalizeAbliterated(raw) {
  const content = typeof raw?.content === 'string' ? raw.content : ''
  return {
    enabled: raw?.enabled === true,
    content: content.length > ABLITERATED_MAX_CHARS ? content.slice(0, ABLITERATED_MAX_CHARS) : content,
  }
}

function usageDayKey(now, resetHour) {
  const hour = Number.isFinite(Number(resetHour)) ? Math.max(0, Math.min(23, Math.floor(Number(resetHour)))) : 0
  const d = new Date(now - hour * 3600000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function defaultLedger(day) {
  return { day, requests: 0, tokens: 0, blocked: 0, sessions: {}, recent: [] }
}

function normalizeLedger(raw, day) {
  const ledger = defaultLedger(day)
  if (!raw || typeof raw !== 'object' || raw.day !== day) return ledger
  ledger.requests = Math.max(0, Math.floor(Number(raw.requests) || 0))
  ledger.tokens = Math.max(0, Math.floor(Number(raw.tokens) || 0))
  ledger.blocked = Math.max(0, Math.floor(Number(raw.blocked) || 0))
  if (raw.sessions && typeof raw.sessions === 'object') {
    for (const [id, value] of Object.entries(raw.sessions)) {
      if (!value || typeof value !== 'object') continue
      ledger.sessions[id] = {
        requests: Math.max(0, Math.floor(Number(value.requests) || 0)),
        tokens: Math.max(0, Math.floor(Number(value.tokens) || 0)),
      }
    }
  }
  if (Array.isArray(raw.recent)) ledger.recent = raw.recent.slice(0, MAX_USAGE_RECENT)
  return ledger
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 4))
}

function promptUsageInfo(pathname, bodyBuffer) {
  const parsed = parseBody(bodyBuffer)
  const prompt = parsed.prompt && typeof parsed.prompt === 'object' ? parsed.prompt : parsed
  const text = typeof prompt.text === 'string' ? prompt.text : ''
  const match = /^\/api\/session\/([^/]+)\/prompt$/.exec(pathname)
  let session = match ? decodeURIComponent(match[1]) : null
  if (!session) session = typeof parsed.sessionID === 'string' ? parsed.sessionID : 'default'
  const rawModel = parsed.model ?? prompt.model ?? parsed.modelID
  let model = 'unknown'
  if (typeof rawModel === 'string') model = rawModel
  else if (rawModel && typeof rawModel === 'object') model = String(rawModel.modelID ?? rawModel.id ?? rawModel.name ?? JSON.stringify(rawModel))
  return { session, model, tokens: estimateTokens(text), textChars: text.length }
}

function usageStatus(config, ledger, session, addTokens = 0) {
  const limits = normalizeUsageConfig(config.usage)
  const sessionUsage = session ? (ledger.sessions[session] ?? { requests: 0, tokens: 0 }) : null
  let limit = null
  if (limits.enabled) {
    if (limits.dailyRequestLimit > 0 && ledger.requests >= limits.dailyRequestLimit) limit = 'daily-requests'
    else if (limits.dailyTokenLimit > 0 && (addTokens > 0 ? ledger.tokens + addTokens > limits.dailyTokenLimit : ledger.tokens >= limits.dailyTokenLimit)) limit = 'daily-tokens'
    else if (limits.perSessionLimit > 0 && sessionUsage && sessionUsage.requests >= limits.perSessionLimit) limit = 'session-requests'
  }
  return { blocked: limit !== null, limit, limits, session: sessionUsage }
}

function usageSummary(config, ledger) {
  const limits = normalizeUsageConfig(config.usage)
  const ratios = []
  if (limits.dailyRequestLimit > 0) ratios.push(ledger.requests / limits.dailyRequestLimit)
  if (limits.dailyTokenLimit > 0) ratios.push(ledger.tokens / limits.dailyTokenLimit)
  const ratio = ratios.length ? Math.max(...ratios) : 0
  return {
    enabled: limits.enabled,
    day: ledger.day,
    requests: ledger.requests,
    tokens: ledger.tokens,
    blocked: ledger.blocked,
    limits,
    remaining: {
      requests: limits.dailyRequestLimit > 0 ? Math.max(0, limits.dailyRequestLimit - ledger.requests) : null,
      tokens: limits.dailyTokenLimit > 0 ? Math.max(0, limits.dailyTokenLimit - ledger.tokens) : null,
    },
    ratio: Math.round(ratio * 1000) / 1000,
    warn: limits.enabled && ratio >= limits.warnRatio && ratio < 1,
    exceeded: limits.enabled && ratio >= 1,
    sessions: ledger.sessions,
    recent: ledger.recent,
  }
}

function recordUsage(ledger, info, outcome) {
  const entry = { ts: Date.now(), session: info.session, model: info.model, tokens: info.tokens, chars: info.textChars ?? 0, outcome }
  if (outcome === 'allowed') {
    ledger.requests += 1
    ledger.tokens += info.tokens
    const session = ledger.sessions[info.session] ?? { requests: 0, tokens: 0 }
    session.requests += 1
    session.tokens += info.tokens
    ledger.sessions[info.session] = session
  } else if (outcome === 'blocked') {
    ledger.blocked += 1
  }
  ledger.recent = [entry, ...ledger.recent].slice(0, MAX_USAGE_RECENT)
  return entry
}

function defaultState() {
  return {
    rotating: false,
    lastRotation: null,
    currentIp: null,
    currentColo: null,
    currentCountry: null,
    lastIp: null,
    lastColo: null,
    lastCountry: null,
    lastProbeAt: 0,
    lastProbeLatencyMs: 0,
    lastStatus: 'idle',
    lastError: null,
    rotationsLastHour: [],
    burntIps: [],
    history: [],
  }
}

export const CLI_PRESETS = {
  opencode: {
    name: 'opencode',
    label: 'OpenCode',
    mode: 'engine',
    upstream: null,
    auth: 'basic',
    authHeader: 'authorization',
    authUser: 'opencode',
    envBaseUrl: 'OPENCODE_BASE_URL',
    envApiKey: 'OPENCODE_API_KEY',
  },
  'claude-code': {
    name: 'claude-code',
    label: 'Claude Code (Anthropic)',
    mode: 'upstream',
    upstream: 'https://api.anthropic.com',
    auth: 'x-api-key',
    authHeader: 'x-api-key',
    envBaseUrl: 'ANTHROPIC_BASE_URL',
    envApiKey: 'ANTHROPIC_API_KEY',
    extraEnv: { ANTHROPIC_AUTH_TOKEN: '$KEY' },
  },
  codex: {
    name: 'codex',
    label: 'Codex / OpenAI',
    mode: 'upstream',
    upstream: 'https://api.openai.com',
    auth: 'bearer',
    authHeader: 'authorization',
    envBaseUrl: 'OPENAI_BASE_URL',
    envApiKey: 'OPENAI_API_KEY',
  },
  gemini: {
    name: 'gemini',
    label: 'Gemini CLI',
    mode: 'upstream',
    upstream: 'https://generativelanguage.googleapis.com',
    auth: 'header',
    authHeader: 'x-goog-api-key',
    envBaseUrl: 'GOOGLE_GEMINI_BASE_URL',
    envApiKey: 'GEMINI_API_KEY',
  },
  openrouter: {
    name: 'openrouter',
    label: 'OpenRouter',
    mode: 'upstream',
    upstream: 'https://openrouter.ai/api',
    auth: 'bearer',
    authHeader: 'authorization',
    envBaseUrl: 'OPENAI_BASE_URL',
    envApiKey: 'OPENAI_API_KEY',
  },
  custom: {
    name: 'custom',
    label: 'Custom Upstream',
    mode: 'upstream',
    upstream: null,
    auth: 'bearer',
    authHeader: 'authorization',
    envBaseUrl: 'OPENAI_BASE_URL',
    envApiKey: 'OPENAI_API_KEY',
  },
}

const VALUE_FLAGS = new Map([
  ['--engine', 'engine'],
  ['--engine-args', 'engineArgs'],
  ['--state', 'state'],
  ['--port', 'port'],
  ['--host', 'host'],
  ['--config', 'config'],
  ['--profile', 'profile'],
  ['--preset', 'preset'],
  ['--upstream', 'upstream'],
  ['--api-key', 'apiKey'],
  ['--auth', 'auth'],
  ['--auth-header', 'authHeader'],
  ['--auth-user', 'authUser'],
  ['--server-key', 'serverKey'],
])

export function parseArgs(argv) {
  const opts = { headers: {} }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    if (VALUE_FLAGS.has(flag)) {
      opts[VALUE_FLAGS.get(flag)] = argv[++i]
    } else if (flag === '--header' && argv[i + 1]) {
      const raw = argv[++i]
      const sep = raw.indexOf(':')
      if (sep > 0) {
        opts.headers[raw.slice(0, sep).trim()] = raw.slice(sep + 1).trim()
      }
    } else if (flag === '--no-lock') {
      opts.noLock = true
    }
  }
  return opts
}

function resolveEnvValue(value) {
  if (typeof value !== 'string') return value
  const match = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(value.trim())
  if (!match) return value
  return process.env[match[1]] ?? ''
}

function normalizeHeadersMap(headers) {
  const out = {}
  if (!headers || typeof headers !== 'object') return out
  for (const [k, v] of Object.entries(headers)) {
    if (!k) continue
    const resolved = resolveEnvValue(String(v ?? ''))
    if (resolved) out[k.toLowerCase()] = resolved
  }
  return out
}

function parseEngineArgs(raw) {
  if (!raw) return null
  if (Array.isArray(raw)) return raw.map(String)
  const trimmed = String(raw).trim()
  if (!trimmed) return null
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) return parsed.map(String)
    } catch {}
  }
  return trimmed.split(/\s+/).filter(Boolean)
}

function buildAuthHeader(profile) {
  const apiKey = resolveEnvValue(profile.apiKey ?? '')
  if (!apiKey) return null
  const auth = String(profile.auth ?? 'bearer').toLowerCase()
  if (auth === 'none') return null
  if (auth === 'x-api-key') return { name: 'x-api-key', value: apiKey }
  if (auth === 'basic') {
    const user = profile.authUser ?? 'opencode'
    return {
      name: 'authorization',
      value: 'Basic ' + Buffer.from(`${user}:${apiKey}`, 'utf8').toString('base64'),
    }
  }
  if (auth === 'header') {
    const name = String(profile.authHeader ?? 'x-api-key').toLowerCase()
    return { name, value: apiKey }
  }
  return { name: 'authorization', value: `Bearer ${apiKey}` }
}

function resolveProfile(rawProfile, fallbackName) {
  const presetName = rawProfile.preset ?? (CLI_PRESETS[fallbackName] ? fallbackName : null)
  const preset = presetName ? CLI_PRESETS[presetName] : null
  const upstream = rawProfile.upstream ?? preset?.upstream ?? null
  const auth = rawProfile.auth ?? preset?.auth ?? 'bearer'
  const authHeader = rawProfile.authHeader ?? preset?.authHeader ?? 'authorization'
  const authUser = rawProfile.authUser ?? preset?.authUser ?? 'opencode'
  const apiKey = resolveEnvValue(rawProfile.apiKey ?? '')
  const headers = normalizeHeadersMap(rawProfile.headers)
  const engine = rawProfile.engine ?? null
  const engineArgs = parseEngineArgs(rawProfile.engineArgs)
  return {
    name: rawProfile.name ?? fallbackName ?? presetName ?? 'default',
    preset: presetName,
    mode: engine ? 'engine' : (upstream ? 'upstream' : (preset?.mode ?? 'engine')),
    upstream: upstream ? upstream.replace(/\/+$/, '') : null,
    apiKey,
    auth,
    authHeader,
    authUser,
    headers,
    engine,
    engineArgs,
  }
}

export function resolveBackendRuntime(opts) {
  let fileCfg = {}
  const configFile = opts.config ?? process.env.ARCODE_BACKEND_CONFIG
  if (configFile) {
    fileCfg = JSON.parse(fs.readFileSync(configFile, 'utf8'))
  }
  const host = opts.host ?? process.env.ARCODE_BACKEND_HOST ?? fileCfg.host ?? '127.0.0.1'
  const port = opts.port ?? process.env.ARCODE_BACKEND_PORT ?? fileCfg.port ?? 0
  const serverKey = resolveEnvValue(opts.serverKey ?? process.env.ARCODE_BACKEND_SERVER_KEY ?? fileCfg.serverKey ?? '')
  const noLock = Boolean(opts.noLock || process.env.ARCODE_BACKEND_NO_LOCK === '1' || fileCfg.noLock)

  const profiles = {}
  if (fileCfg.profiles && typeof fileCfg.profiles === 'object') {
    for (const [name, entry] of Object.entries(fileCfg.profiles)) {
      if (entry && typeof entry === 'object') {
        profiles[name] = resolveProfile({ ...entry, name }, name)
      }
    }
  }

  const activeName = opts.profile ?? process.env.ARCODE_BACKEND_PROFILE ?? fileCfg.defaultProfile ?? opts.preset ?? process.env.ARCODE_BACKEND_PRESET ?? 'default'
  const baseProfile = profiles[activeName] ?? {}
  const mergedRaw = {
    ...baseProfile,
    name: activeName,
    preset: opts.preset ?? process.env.ARCODE_BACKEND_PRESET ?? baseProfile.preset,
    upstream: opts.upstream ?? process.env.ARCODE_BACKEND_UPSTREAM ?? baseProfile.upstream,
    apiKey: opts.apiKey ?? process.env.ARCODE_BACKEND_API_KEY ?? baseProfile.apiKey,
    auth: opts.auth ?? process.env.ARCODE_BACKEND_AUTH ?? baseProfile.auth,
    authHeader: opts.authHeader ?? process.env.ARCODE_BACKEND_AUTH_HEADER ?? baseProfile.authHeader,
    authUser: opts.authUser ?? process.env.ARCODE_BACKEND_AUTH_USER ?? baseProfile.authUser,
    engine: opts.engine ?? process.env.ARCODE_BACKEND_ENGINE ?? baseProfile.engine,
    engineArgs: opts.engineArgs ?? process.env.ARCODE_BACKEND_ENGINE_ARGS ?? baseProfile.engineArgs,
    headers: { ...(baseProfile.headers ?? {}), ...(opts.headers ?? {}) },
  }
  const activeProfile = resolveProfile(mergedRaw, activeName)
  if (activeProfile.upstream) {
    profiles[activeProfile.name] = activeProfile
  }

  const defaultState = activeProfile.mode === 'upstream'
    ? path.join(os.homedir(), '.local', 'state', 'arcode-backend', 'service.json')
    : path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json')
  const stateFile = opts.state ?? process.env.ARCODE_BACKEND_STATE ?? fileCfg.state ?? defaultState

  return {
    host,
    port: Number(port ?? 0),
    serverKey,
    noLock: noLock || (activeProfile.mode === 'upstream' && !opts.state && !process.env.ARCODE_BACKEND_STATE && !fileCfg.state),
    stateFile,
    activeProfile,
    profiles,
  }
}

function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
}

function configPath(serviceFile) {
  return path.join(path.dirname(serviceFile ?? path.join(os.homedir(), '.local', 'state', 'opencode', 'service.json')), 'arcode-egress.json')
}

function firstExisting(candidates) {
  return candidates.find((p) => p && fs.existsSync(p)) ?? null
}

function pathLookup(names) {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  for (const name of names) {
    if (path.isAbsolute(name)) {
      if (fs.existsSync(name)) return name
      continue
    }
    for (const dir of dirs) {
      const candidate = path.join(dir, name)
      if (fs.existsSync(candidate)) return candidate
    }
  }
  return null
}

function run(command, args, opts = {}) {
  return new Promise((resolve) => {
    const timeout = opts.timeout ?? REQUEST_TIMEOUT_MS
    // Windows .cmd/.bat wrappers (custom warp-cli/tor launchers) need cmd.exe;
    // Node rejects them with EINVAL when spawned directly.
    const isBatch = IS_WIN && /\.(cmd|bat)$/i.test(command)
    let child
    try {
      child = spawn(isBatch ? `"${command}"` : command, args, {
        windowsHide: true,
        shell: isBatch,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...(opts.env ?? {}) },
      })
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: String(err.message ?? err), code: -1 })
      return
    }
    let stdout = ''
    let stderr = ''
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { child.kill('SIGKILL') } catch {}
      resolve({ ok: false, stdout, stderr: stderr + '\ntimed out', code: -1 })
    }, timeout)
    child.stdout?.on('data', (chunk) => { stdout = (stdout + chunk.toString('utf8')).slice(-65536) })
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-65536) })
    child.once('error', (err) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ ok: false, stdout, stderr: String(err.message ?? err), code: -1 })
    })
    child.once('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim(), code: code ?? -1 })
    })
  })
}

function curlBinary(root) {
  const bundled = firstExisting([
    path.join(root, 'app', 'deps', 'impersonate', `curl-impersonate${EXE}`),
    path.join(root, 'deps', 'impersonate', `curl-impersonate${EXE}`),
    // The portable tree keeps helpers beside the app directory
    // (<tree>/deps next to <tree>/desktop-pkg), so root/.. is the tree top.
    path.join(root, '..', 'deps', 'impersonate', `curl-impersonate${EXE}`),
  ])
  if (bundled) return bundled
  return pathLookup(IS_WIN ? ['curl.exe', 'curl'] : ['curl-impersonate', 'curl']) ?? 'curl'
}

function warpCliPath() {
  const candidates = IS_WIN
    ? [
        path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Cloudflare', 'Cloudflare WARP', 'warp-cli.exe'),
        path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Cloudflare', 'Cloudflare WARP', 'warp-cli.exe'),
        path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Cloudflare', 'Cloudflare WARP', 'warp-cli.exe'),
        path.join(process.env.LOCALAPPDATA ?? '', 'Cloudflare', 'Cloudflare WARP', 'warp-cli.exe'),
      ]
    : [
        '/usr/bin/warp-cli',
        '/usr/local/bin/warp-cli',
        '/usr/bin/warp-cli-beta',
        '/snap/bin/warp-cli',
        '/opt/cloudflare-warp/bin/warp-cli',
      ]
  return firstExisting([process.env.ARCODE_WARP_CLI, process.env.WARP_CLI, ...candidates]) ?? pathLookup([`warp-cli${EXE}`, 'warp-cli'])
}

function torPaths(root) {
  const home = IS_WIN
    ? path.join(process.env.LOCALAPPDATA ?? os.tmpdir(), 'arcode-rotate', 'tor')
    : path.join(process.env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'), 'arcode-rotate', 'tor')
  const bundled = firstExisting([
    path.join(root, 'app', 'deps', 'tor', `tor${EXE}`),
    path.join(root, 'deps', 'tor', `tor${EXE}`),
    path.join(root, '..', 'deps', 'tor', `tor${EXE}`),
  ])
  return {
    home,
    exe: bundled ?? pathLookup([`tor${EXE}`, 'tor']) ?? path.join(root, 'app', 'deps', 'tor', `tor${EXE}`),
    geoip: bundled ? path.join(path.dirname(bundled), 'geoip') : path.join(root, 'app', 'deps', 'tor', 'geoip'),
    data: path.join(home, 'data'),
    rc: path.join(home, 'torrc'),
    cookie: path.join(home, 'data', 'control_auth_cookie'),
    log: path.join(home, 'tor.log'),
    outLog: path.join(home, 'tor.out.log'),
    errLog: path.join(home, 'tor.err.log'),
    socksPort: 9050,
    controlPort: 9051,
  }
}

function wireproxyPath(root) {
  return firstExisting([
    path.join(root, 'app', 'deps', 'wireproxy', `wireproxy${EXE}`),
    path.join(root, 'deps', 'wireproxy', `wireproxy${EXE}`),
    path.join(root, '..', 'deps', 'wireproxy', `wireproxy${EXE}`),
  ]) ?? pathLookup([`wireproxy${EXE}`, 'wireproxy']) ?? path.join(root, 'app', 'deps', 'wireproxy', `wireproxy${EXE}`)
}

function portOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    socket.setTimeout(350)
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('timeout', () => { socket.destroy(); resolve(false) })
    socket.once('error', () => { socket.destroy(); resolve(false) })
  })
}

async function trace(socksPort = null, curl = null) {
  const started = Date.now()
  const args = ['-sS', '--max-time', String(TRACE_TIMEOUT_MS / 1000)]
  if (socksPort) args.push('--socks5-hostname', `127.0.0.1:${socksPort}`)
  args.push(traceUrl())
  const result = await run(curl ?? 'curl', args, { timeout: TRACE_TIMEOUT_MS + 2000 })
  if (!result.ok) return { ok: false, error: result.stderr || result.stdout || 'trace failed' }
  const map = {}
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_]+)=(.*)$/.exec(line)
    if (match) map[match[1]] = match[2].trim()
  }
  if (!map.ip) return { ok: false, error: 'trace returned no ip' }
  return {
    ok: true,
    ip: map.ip,
    warp: map.warp ?? '',
    colo: map.colo ?? '',
    country: map.loc ?? '',
    latencyMs: Date.now() - started,
  }
}

function capabilities(root) {
  const exe = warpCliPath()
  const tor = torPaths(root)
  const curl = curlBinary(root)
  return {
    warpInstalled: !!exe,
    warpConnected: false,
    warpStatusText: exe ? 'Installed' : 'Not installed',
    warpProxyOpen: false,
    torBundled: fs.existsSync(tor.exe),
    torPortOpen: false,
    activeTorPort: tor.socksPort,
    wireguardBundled: fs.existsSync(wireproxyPath(root)),
    sshInstalled: !!pathLookup([`ssh${EXE}`, 'ssh']),
    curlBundled: fs.existsSync(curl),
    platform: process.platform,
  }
}

async function refreshCapabilities(caps, root) {
  const exe = warpCliPath()
  caps.warpInstalled = !!exe
  if (exe) {
    const status = await run(exe, ['status'], { timeout: 5000 })
    const text = (status.stdout || status.stderr).trim()
    caps.warpStatusText = text.split(/\r?\n/)[0] || 'Unknown'
    caps.warpProxyOpen = await portOpen(warpProxyPort())
    // The WARP client defaults to tunnel mode (all traffic through the system
    // interface), where the local proxy port stays closed. Connection state
    // belongs to warp-cli status; the proxy port is only one way to dial it.
    caps.warpConnected = warpStatusConnected(text)
  } else {
    caps.warpConnected = false
    caps.warpProxyOpen = false
    caps.warpStatusText = 'Not installed'
  }
  const tor = torPaths(root)
  caps.torBundled = fs.existsSync(tor.exe)
  caps.torPortOpen = await portOpen(tor.socksPort)
  caps.activeTorPort = tor.socksPort
  caps.wireguardBundled = fs.existsSync(wireproxyPath(root))
  caps.sshInstalled = !!pathLookup([`ssh${EXE}`, 'ssh'])
  caps.curlBundled = fs.existsSync(curlBinary(root))
  return caps
}

function warpRun(exe, args, opts = {}) {
  return run(exe, args, { timeout: opts.timeout ?? 20000 })
}

const WARP_PROXY_PORT_DEFAULT = 40000

// warp-cli 2026 prints `Status update: Connected` (older builds print
// `Connected`, JSON builds print {"status":"Connected"}). `Disconnected`
// contains the word `connected`, so the negative forms are checked first.
export function warpStatusConnected(text) {
  const raw = String(text ?? '')
  if (/\bdisconnected\b/i.test(raw)) return false
  if (/\bconnecting\b/i.test(raw)) return false
  return /\bconnected\b/i.test(raw) || /"status"\s*:\s*"Connected"/i.test(raw)
}

// The proxy port is configurable in warp-cli; tests and unusual installs can
// override it without editing the bridge.
function warpProxyPort() {
  const fromEnv = Number(process.env.ARCODE_WARP_PROXY_PORT)
  return Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv < 65536 ? fromEnv : WARP_PROXY_PORT_DEFAULT
}

// Cloudflare hands each WARP identity an IPv6 /64; the free-tier bucket follows
// that /64, not the host address. Two exits in the same /64 count as unchanged.
export function warpAddressKey(ip) {
  const raw = String(ip ?? '').trim().toLowerCase()
  if (!raw) return ''
  if (!raw.includes(':')) return raw
  let s = raw.split('%')[0]
  if (s.includes('.')) {
    const idx = s.lastIndexOf(':')
    const v4 = s.slice(idx + 1).split('.')
    if (v4.length === 4) {
      const hi = ((Number(v4[0]) << 8) | Number(v4[1])).toString(16)
      const lo = ((Number(v4[2]) << 8) | Number(v4[3])).toString(16)
      s = s.slice(0, idx + 1) + hi + ':' + lo
    }
  }
  const halves = s.split('::')
  let groups
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : []
    const right = halves[1] ? halves[1].split(':') : []
    const missing = Math.max(0, 8 - left.length - right.length)
    groups = [...left, ...Array(missing).fill('0'), ...right]
  } else {
    groups = s.split(':')
  }
  return groups.slice(0, 4).map((g) => g.replace(/^0+/, '') || '0').join(':')
}

export function warpTraceOn(warp) {
  return /^(on|plus)$/i.test(String(warp ?? '').trim())
}

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Make sure the WARP client is up before a rotation attempt; returns false
// only when the CLI is missing or the client never reaches Connected.
async function ensureWarpConnected() {
  const exe = warpCliPath()
  if (!exe) return false
  const statusText = async () => {
    const st = await warpRun(exe, ['status'], { timeout: 5000 })
    return `${st.stdout ?? ''}\n${st.stderr ?? ''}`
  }
  if (warpStatusConnected(await statusText())) return true
  await warpRun(exe, ['--accept-tos', 'connect'], { timeout: 15000 })
  for (let i = 0; i < 15; i += 1) {
    await pause(1000)
    if (warpStatusConnected(await statusText())) return true
  }
  return false
}

// Rotate the Cloudflare WARP exit address through warp-cli itself. The proxy
// port is only open in WarpProxy mode; in tunnel mode the system route carries
// the trace, so the probe picks whichever lane is actually live.
async function rotateWarp(config, state, caps, root) {
  const exe = warpCliPath()
  if (!exe) {
    throw new Error(IS_WIN
      ? 'Cloudflare WARP CLI not found. Install Cloudflare WARP.'
      : 'warp-cli not found. Install cloudflare-warp from pkg.cloudflareclient.com.')
  }
  const curl = curlBinary(root)
  const cli = (args, timeout = 15000) => warpRun(exe, ['--accept-tos', ...args], { timeout })
  const statusText = async () => {
    const st = await cli(['status'], 5000)
    return `${st.stdout ?? ''}\n${st.stderr ?? ''}`
  }
  const connected = async () => warpStatusConnected(await statusText())
  const probe = async () => {
    const socks = (await portOpen(warpProxyPort())) ? warpProxyPort() : null
    return trace(socks, curl)
  }
  const ensureConnected = async (waitMs = 20000) => {
    if (await connected()) return true
    await cli(['connect'], 15000)
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      await pause(1200)
      if (await connected()) return true
    }
    return false
  }

  let before = await probe()
  for (let i = 0; i < 8 && !(before.ok && warpTraceOn(before.warp)); i += 1) {
    await pause(1000)
    before = await probe()
  }
  const oldKey = before.ok ? warpAddressKey(before.ip) : ''
  const accept = (t) => t && t.ok && warpTraceOn(t.warp) && t.ip && warpAddressKey(t.ip) !== oldKey
  const waitForNewExit = async (ms) => {
    const deadline = Date.now() + ms
    while (Date.now() < deadline) {
      await pause(1200)
      const t = await probe()
      if (accept(t)) return t
    }
    return null
  }

  if (!(await ensureConnected())) throw new Error('Cloudflare WARP did not connect')

  const hops = [
    {
      label: 'key rotation',
      waitMs: 24000,
      run: () => cli(['tunnel', 'rotate-keys'], 15000),
    },
    {
      label: 'tunnel reconnect',
      waitMs: 16000,
      run: async () => {
        await cli(['disconnect'], 10000)
        await pause(600)
        await cli(['connect'], 15000)
      },
    },
    {
      label: 'identity renewal',
      waitMs: 24000,
      run: async () => {
        await cli(['disconnect'], 10000)
        await cli(['registration', 'delete'], 15000)
        await pause(900)
        const fresh = await cli(['registration', 'new'], 30000)
        if (!fresh.ok) await cli(['register'], 30000)
        await cli(['connect'], 15000)
      },
    },
  ]

  for (const hop of hops) {
    await hop.run()
    const fresh = await waitForNewExit(hop.waitMs)
    if (fresh) return { ok: true, trace: fresh, note: `Cloudflare WARP ${hop.label}` }
    await ensureConnected()
  }

  // Leave the tunnel up after an unsuccessful rotation.
  await ensureConnected()
  const after = await probe()
  if (after.ok && accept(after)) return { ok: true, trace: after, note: 'Cloudflare WARP key rotation' }
  throw new Error('Cloudflare WARP exit IP did not change')
}

function readTail(file, max = 400) {
  try {
    return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-3).join(' | ').slice(-max)
  } catch {
    return ''
  }
}

function killChildTree(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode !== null) return false
  try {
    if (!IS_WIN && child.pid) {
      try { process.kill(-child.pid, signal); return true } catch {}
    }
    return child.kill(signal)
  } catch {
    return false
  }
}

function waitForChildExit(child, timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve(true)
    let settled = false
    const finish = (exited) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(exited)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    child.once('exit', () => finish(true))
    child.once('error', () => finish(false))
  })
}

async function stopChild(child, timeoutMs = 2000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  killChildTree(child, 'SIGTERM')
  if (await waitForChildExit(child, timeoutMs)) return
  killChildTree(child, 'SIGKILL')
  await waitForChildExit(child, 500)
}

async function freePort(from) {
  for (let port = from; port < from + 200; port += 1) {
    if (!(await portOpen(port))) return port
  }
  throw new Error(`no free loopback port near ${from}`)
}

function torrcQuote(value) {
  return '"' + String(value).replace(/\\/g, '/').replace(/"/g, '\\"') + '"'
}

function qualifyTorControlReply(lines) {
  for (const line of lines) {
    const match = /^(\d{3})([ -])(.*)$/.exec(line)
    if (!match) continue
    const code = Number(match[1])
    if (match[2] === ' ') return { code, text: match[3] }
  }
  return { code: 0, text: lines.join('\n') }
}

function torControlRequest(port, command, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port })
    let buffer = ''
    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket.destroy() } catch {}
      if (err) reject(err)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error('Tor control port timed out')), timeoutMs)
    socket.once('connect', () => {
      try { socket.write(command + '\r\n') } catch (err) { finish(err) }
    })
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      for (;;) {
        const nl = buffer.indexOf('\n')
        if (nl < 0) break
        const line = buffer.slice(0, nl).replace(/\r$/, '')
        buffer = buffer.slice(nl + 1)
        const match = /^(\d{3})([ -])(.*)$/.exec(line)
        if (!match) continue
        if (match[2] === ' ') {
          const lines = [line]
          finish(null, { code: Number(match[1]), text: match[3], lines })
          return
        }
      }
      if (buffer.length > 65536) finish(new Error('Tor control response too large'))
    })
    socket.once('error', (err) => finish(err))
    socket.once('close', () => {
      if (!settled) finish(new Error('Tor control connection closed before reply'))
    })
  })
}

async function tryTorCookieAuth(port, cookieFile) {
  if (!cookieFile) return false
  let cookie = null
  try { cookie = await fsp.readFile(cookieFile) } catch { return false }
  if (!cookie || cookie.length === 0 || cookie.length > 64) return false
  const reply = await torControlRequest(port, `AUTHENTICATE ${cookie.toString('hex')}`)
  return reply.code === 250
}

async function authenticateTor(port, tor) {
  if (await tryTorCookieAuth(port, tor.cookie)) return true
  let info
  try { info = await torControlRequest(port, 'PROTOCOLINFO 1') } catch { return false }
  const joined = info.lines.join('\n')
  const match = /COOKIEFILE="((?:\\.|[^"])*)"/.exec(joined)
  if (match) {
    const cookieFile = match[1].replace(/\\(.)/g, '$1')
    if (await tryTorCookieAuth(port, cookieFile)) return true
  }
  return false
}

async function ensureTor(root) {
  const tor = torPaths(root)
  if (!fs.existsSync(tor.exe)) throw new Error(`tor not found (looked for ${tor.exe}). Install Tor or restore app/deps/tor.`)
  if (await portOpen(tor.socksPort) && await portOpen(tor.controlPort)) return { started: false, ...tor }
  // Another Tor can own either port without exposing the matching pair;
  // move to a free pair instead of failing to bind.
  if (await portOpen(tor.socksPort) || await portOpen(tor.controlPort)) {
    tor.socksPort = await freePort(tor.socksPort + 2)
    tor.controlPort = await freePort(tor.controlPort + 2)
  }

  await fsp.mkdir(tor.data, { recursive: true })
  await fsp.mkdir(tor.home, { recursive: true })
  // A crashed Tor leaves data/lock behind and the next start exits with code 1
  // before it bootstraps.
  await fsp.rm(path.join(tor.data, 'lock'), { force: true })
  const lines = [
    `SocksPort 127.0.0.1:${tor.socksPort}`,
    `ControlPort 127.0.0.1:${tor.controlPort}`,
    'CookieAuthentication 1',
    `DataDirectory ${torrcQuote(tor.data)}`,
    `Log notice file ${torrcQuote(tor.log)}`,
  ]
  let geoipFile = ''
  let geoip6File = ''
  try {
    const stat = fs.statSync(tor.geoip)
    if (stat.isDirectory()) {
      const main = path.join(tor.geoip, 'geoip')
      const v6 = path.join(tor.geoip, 'geoip6')
      if (fs.existsSync(main)) geoipFile = main
      if (fs.existsSync(v6)) geoip6File = v6
    } else if (stat.isFile()) {
      geoipFile = tor.geoip
      const v6 = path.join(path.dirname(tor.geoip), 'geoip6')
      if (fs.existsSync(v6)) geoip6File = v6
    }
  } catch {}
  if (geoipFile) lines.push(`GeoIPFile ${torrcQuote(geoipFile)}`)
  if (geoip6File) lines.push(`GeoIPv6File ${torrcQuote(geoip6File)}`)
  await fsp.writeFile(tor.rc, lines.join('\n') + '\n', 'utf8')

  const child = spawn(tor.exe, ['-f', tor.rc], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.unref()
  const out = fs.createWriteStream(tor.outLog)
  const err = fs.createWriteStream(tor.errLog)
  child.stdout?.pipe(out)
  child.stderr?.pipe(err)
  child.once('error', () => { try { out.end(); err.end() } catch {} })
  child.once('close', () => { try { out.end(); err.end() } catch {} })

  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      const tail = readTail(tor.errLog) || readTail(tor.outLog) || readTail(tor.log)
      throw new Error(`tor exited during bootstrap (code ${child.exitCode})${tail ? `: ${tail}` : ''}`)
    }
    if (await portOpen(tor.socksPort) && await portOpen(tor.controlPort)) {
      return { started: true, ...tor }
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  await stopChild(child, 1000)
  throw new Error('Tor did not open its SOCKS and control ports within 60s. See ' + tor.errLog)
}

async function rotateTor(root) {
  const tor = await ensureTor(root)
  const curl = curlBinary(root)
  if (tor.started) {
    const first = await trace(tor.socksPort, curl)
    if (first.ok) return { ok: true, trace: first, note: 'Tor circuit started' }
  }
  if (!(await authenticateTor(tor.controlPort, tor))) {
    throw new Error('Tor control authentication failed: unable to read control_auth_cookie')
  }
  const signal = await torControlRequest(tor.controlPort, 'SIGNAL NEWNYM')
  if (signal.code !== 250) {
    throw new Error('Tor SIGNAL NEWNYM rejected: ' + (signal.text || signal.lines.join(' ')).slice(0, 160))
  }
  try { await torControlRequest(tor.controlPort, 'QUIT', 1000) } catch {}
  await new Promise((r) => setTimeout(r, 1200))
  const after = await trace(tor.socksPort, curl)
  if (!after.ok) throw new Error('Tor circuit did not pass traffic: ' + after.error)
  return { ok: true, trace: after, socksPort: tor.socksPort }
}

function parseWireguardConf(text) {
  const sections = { interface: [], peers: [] }
  let current = ''
  let peer = null
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue
    const header = /^\[([^\]]+)\]$/.exec(trimmed)
    if (header) {
      current = header[1].trim().toLowerCase()
      if (current === 'peer') {
        peer = []
        sections.peers.push(peer)
      } else {
        peer = null
        if (!sections[current]) sections[current] = []
      }
      continue
    }
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    const value = trimmed.slice(eq + 1).trim()
    if (current === 'peer') {
      if (!peer) {
        peer = []
        sections.peers.push(peer)
      }
      peer.push([key, value])
    } else if (current) {
      if (!sections[current]) sections[current] = []
      sections[current].push([key, value])
    }
  }
  return sections
}

function wireproxyConfig(profileText, listenPort) {
  const parsed = parseWireguardConf(profileText)
  if (!parsed.interface.length || !parsed.peers.length) throw new Error('Invalid WireGuard .conf: missing [Interface] or [Peer]')
  const find = (entries, key) => entries.find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1]
  const privateKey = find(parsed.interface, 'PrivateKey')
  const address = find(parsed.interface, 'Address')
  const dns = find(parsed.interface, 'DNS')
  if (!privateKey) throw new Error('Invalid WireGuard .conf: missing PrivateKey')
  const lines = [
    `[Interface]`,
    `PrivateKey = ${privateKey}`,
    `Address = ${address ?? '10.0.0.2/32'}`,
    ...(dns ? [`DNS = ${dns}`] : []),
    '',
  ]
  for (const peer of parsed.peers) {
    const block = []
    for (const [k, v] of peer) block.push(`${k} = ${v}`)
    lines.push('[Peer]', ...block, '')
  }
  lines.push(`[Socks5]`, `BindAddress = 127.0.0.1:${listenPort}`)
  return lines.join('\n')
}

let wireproxyChild = null
let activeWireproxyPort = null
async function rotateWireguard(config, root, startPort = 9080) {
  const exe = wireproxyPath(root)
  if (!fs.existsSync(exe)) throw new Error(`wireproxy not found (looked for ${exe}). Restore app/deps/wireproxy or add wireproxy to PATH.`)
  const enabled = (config.wireguardProfiles ?? [])
    .map((p) => ({ profile: p, text: p?.conf || p?.configText || '' }))
    .filter((p) => p.profile.enabled !== false && p.text)
  if (enabled.length === 0) throw new Error('No WireGuard .conf profiles configured')
  const curl = curlBinary(root)
  const nextIndex = ((config.activeWireguardIndex ?? -1) + 1) % enabled.length
  const { profile, text } = enabled[nextIndex]
  if (wireproxyChild) {
    await stopChild(wireproxyChild, 2000)
    wireproxyChild = null
    activeWireproxyPort = null
  }
  const proxyPort = await freePort(startPort + (nextIndex % 20))
  const runtimeDir = path.join(os.tmpdir(), 'arcode-egress-wg')
  await fsp.mkdir(runtimeDir, { recursive: true, mode: 0o700 })
  try { await fsp.chmod(runtimeDir, 0o700) } catch {}
  const confFile = path.join(runtimeDir, `wg-${process.pid}-${nextIndex}.conf`)
  await fsp.writeFile(confFile, wireproxyConfig(text, proxyPort), { encoding: 'utf8', mode: 0o600 })
  try { await fsp.chmod(confFile, 0o600) } catch {}

  const child = spawn(exe, ['-c', confFile], { detached: true, windowsHide: true, stdio: 'ignore' })
  wireproxyChild = child
  let spawnError = null
  child.once('error', (err) => { spawnError = err })
  child.unref()
  const deadline = Date.now() + 8000
  let verified = null
  let exited = false
  try {
    while (Date.now() < deadline) {
      if (spawnError) throw new Error('wireproxy failed to start: ' + spawnError.message)
      if (child.exitCode !== null) { exited = true; break }
      if (await portOpen(proxyPort)) {
        verified = await trace(proxyPort, curl)
        if (verified.ok) break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
  } catch (err) {
    await stopChild(child, 1000)
    if (wireproxyChild === child) wireproxyChild = null
    throw err
  }
  if (!verified?.ok) {
    await stopChild(child, 1000)
    if (wireproxyChild === child) wireproxyChild = null
    throw new Error(`WireGuard tunnel did not pass traffic: ${exited ? `wireproxy exited (code ${child.exitCode})` : (verified?.error ?? 'SOCKS port closed')}`)
  }
  config.activeWireguardIndex = nextIndex
  activeWireproxyPort = proxyPort
  return { ok: true, trace: verified, socksPort: proxyPort, profile: profile.name ?? profile.id }
}

function proxyTrace(proxy, curl, viaWarp) {
  const url = typeof proxy === 'string' ? proxy : proxy.url
  const parsed = new URL(url)
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  const port = Number(parsed.port || (parsed.protocol === 'socks5:' || parsed.protocol === 'socks5h:' ? 1080 : parsed.protocol === 'https:' ? 443 : 80))
  const args = ['-sS', '--max-time', String(TRACE_TIMEOUT_MS / 1000)]
  if (viaWarp) {
    args.push('--preproxy', `socks5h://127.0.0.1:${warpProxyPort()}`)
  }
  if (parsed.protocol === 'socks5:' || parsed.protocol === 'socks5h:') {
    args.push('--socks5-hostname', `${host}:${port}`)
  } else {
    args.push('--proxy', `${parsed.protocol}//${host}:${port}`)
  }
  if (parsed.username || parsed.password) {
    let username = ''
    let password = ''
    try { username = decodeURIComponent(parsed.username) } catch { username = parsed.username }
    try { password = decodeURIComponent(parsed.password) } catch { password = parsed.password }
    args.push('--proxy-user', `${username}:${password}`)
  }
  args.push(traceUrl())
  return run(curl, args, { timeout: TRACE_TIMEOUT_MS + 2000 }).then((result) => {
    if (!result.ok) return { ok: false, error: result.stderr || 'proxy trace failed' }
    const map = {}
    for (const line of result.stdout.split(/\r?\n/)) {
      const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line)
      if (m) map[m[1]] = m[2].trim()
    }
    return map.ip ? { ok: true, ip: map.ip, colo: map.colo ?? '', country: map.loc ?? '', warp: map.warp ?? '' } : { ok: false, error: 'no ip in trace' }
  })
}

async function rotateProxyPool(config, root) {
  const curl = curlBinary(root)
  const enabled = (config.proxies ?? []).filter((p) => p.enabled !== false && p.url)
  if (enabled.length === 0) throw new Error('No proxies configured in the pool')
  const start = Number(config.activeProxyIndex ?? 0)
  const viaWarp = !!config.chainProxiesViaWarp && !!(warpCliPath() && (await portOpen(warpProxyPort())))
  for (let offset = 1; offset <= enabled.length; offset += 1) {
    const index = (start + offset) % enabled.length
    const checked = await proxyTrace(enabled[index], curl, viaWarp)
    if (checked.ok) {
      config.activeProxyIndex = index
      return { ok: true, trace: checked, proxy: enabled[index].url, viaWarp }
    }
  }
  throw new Error('All configured proxies failed the IP trace')
}

async function rotateWorker(config, root) {
  const curl = curlBinary(root)
  const workers = (config.cloudflareWorkers ?? []).filter((w) => w.enabled !== false && w.url)
  if (workers.length === 0) throw new Error('No Cloudflare Worker URLs configured')
  const index = ((config.activeWorkerIndex ?? -1) + 1) % workers.length
  const worker = workers[index]
  const args = ['-sS', '--max-time', String(TRACE_TIMEOUT_MS / 1000)]
  if (worker.token) args.push('-H', `authorization: Bearer ${worker.token}`)
  args.push(worker.url.replace(/\/+$/, '') + '/cdn-cgi/trace')
  const result = await run(curl, args, { timeout: TRACE_TIMEOUT_MS + 2000 })
  if (!result.ok) throw new Error('Worker trace failed: ' + (result.stderr || 'unknown error'))
  const map = {}
  for (const line of result.stdout.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line)
    if (m) map[m[1]] = m[2].trim()
  }
  if (!map.ip) throw new Error('Worker returned no IP')
  config.activeWorkerIndex = index
  return { ok: true, trace: { ok: true, ip: map.ip, colo: map.colo ?? '', country: map.loc ?? '', warp: '' }, worker: worker.url }
}

let sshChild = null
let sshChildStderr = ''
let activeSshPort = null
async function rotateSsh(config, root) {
  const ssh = pathLookup([`ssh${EXE}`, 'ssh'])
  if (!ssh) throw new Error('ssh not found on PATH')
  const tunnels = (config.sshTunnels ?? []).filter((t) => t.enabled !== false && t.host)
  if (tunnels.length === 0) throw new Error('No SSH tunnels configured')
  const index = ((config.activeSshIndex ?? -1) + 1) % tunnels.length
  const tunnel = tunnels[index]
  if (sshChild) {
    await stopChild(sshChild, 2000)
    sshChild = null
    activeSshPort = null
  }
  const port = await freePort(1080 + (index % 20))
  const args = [
    '-N',
    '-D', `127.0.0.1:${port}`,
    '-C',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ExitOnForwardFailure=yes',
  ]
  if (tunnel.identityFile) args.push('-i', tunnel.identityFile)
  if (tunnel.port) args.push('-p', String(tunnel.port))
  args.push(`${tunnel.username ? tunnel.username + '@' : ''}${tunnel.host}`)
  const child = spawn(ssh, args, {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  sshChild = child
  sshChildStderr = ''
  child.on('error', (err) => { sshChildStderr = (sshChildStderr + '\n' + String(err.message ?? err)).slice(-8192) })
  child.stderr?.on('data', (chunk) => { sshChildStderr = (sshChildStderr + chunk.toString('utf8')).slice(-8192) })
  child.unref()
  const curl = curlBinary(root)
  const deadline = Date.now() + 10000
  let verified = null
  let exited = false
  try {
    while (Date.now() < deadline) {
      if (child.exitCode !== null) { exited = true; break }
      if (await portOpen(port)) {
        verified = await trace(port, curl)
        if (verified.ok) break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
  } catch (err) {
    await stopChild(child, 1000)
    if (sshChild === child) sshChild = null
    throw err
  }
  if (!verified?.ok) {
    const tail = sshChildStderr.trim()
    await stopChild(child, 1000)
    if (sshChild === child) sshChild = null
    throw new Error(`SSH dynamic tunnel did not pass traffic: ${exited ? `ssh exited (code ${child.exitCode})` : (verified?.error ?? 'port closed')}${tail ? `: ${tail.slice(0, 300)}` : ''}`)
  }
  config.activeSshIndex = index
  activeSshPort = port
  return { ok: true, trace: verified, socksPort: port, host: tunnel.host }
}

async function rotateMethod(method, config, state, caps, root) {
  switch (method) {
    case 'cloudflare-warp': return rotateWarp(config, state, caps, root)
    case 'tor': return rotateTor(root)
    case 'wireguard': return rotateWireguard(config, root)
    case 'proxy-pool': return rotateProxyPool(config, root)
    case 'cloudflare-worker': return rotateWorker(config, root)
    case 'ssh-tunnel': return rotateSsh(config, root)
    case 'direct': return trace(null, curlBinary(root))
    default: throw new Error('Unknown rotation method: ' + method)
  }
}

function recordRotation(state, config, result, method, fromIp) {
  const now = Date.now()
  const id = crypto.randomUUID()
  const entry = {
    id,
    method,
    at: now,
    fromIp: fromIp ?? state.currentIp ?? null,
    toIp: result.trace?.ip ?? null,
    colo: result.trace?.colo ?? '',
    country: result.trace?.country ?? '',
    detail: result.note ?? (result.viaWarp ? `WARP → ${method}` : undefined) ?? 'Rotated via ' + method,
    ok: true,
  }
  state.history = [entry, ...(state.history ?? [])].slice(0, MAX_HISTORY)
  // The renderer's 4.5s /_arcodeapp/egress poll plays the "Usage Limit Reset"
  // toast (and opens the WARP prompt) when state.lastRotation.id changes.
  state.lastRotation = entry
  state.rotationsLastHour = [...(state.rotationsLastHour ?? []).filter((t) => now - t < 3600000), now]
  if (result.trace?.ip && result.trace.ip !== fromIp && !state.burntIps.includes(result.trace.ip)) {
    state.burntIps = [...state.burntIps, result.trace.ip].slice(-MAX_BURNT)
  }
  state.currentIp = result.trace?.ip ?? state.currentIp
  state.currentColo = result.trace?.colo ?? ''
  state.currentCountry = result.trace?.country ?? ''
  state.lastIp = fromIp ?? state.lastIp
  state.lastColo = state.currentColo
  state.lastCountry = state.currentCountry
  state.lastProbeAt = now
  state.lastProbeLatencyMs = result.trace?.latencyMs ?? 0
  state.lastStatus = 'ok'
  state.lastError = null
  return entry
}

function ensureBridgeRoutes(req) {
  const url = new URL(req.url, 'http://127.0.0.1')
  const pathname = url.pathname
  if (/^\/_(arcodeapp|olliecode)\/(?:egress|usage|abliterated|freebuff|qoder|reset-limits)(?:\/|$)/.test(pathname)) {
    return pathname.replace(/^\/_(?:arcodeapp|olliecode)(?=\/(?:egress|usage|abliterated|freebuff|qoder|reset-limits))/, '')
  }
  if (/^\/egress(?:\/|$)/.test(pathname)) {
    return pathname
  }
  return null
}

// Prompt routes that consume model quota. Only POST counts; GET/HEAD reads of
// session state pass through untouched.
function isPromptDispatch(method, pathname) {
  return String(method).toUpperCase() === 'POST' && /^\/api\/session\/[^/]+\/prompt$/.test(pathname)
}

// Standalone upstream mode talks to provider APIs directly instead of the
// engine's /api/session route, so the metered calls are the completion POSTs
// themselves (OpenAI/OpenRouter chat+responses, Anthropic messages, Gemini
// generate). The same ledger and 429 gate apply to them.
const MAX_UPSTREAM_BODY = 16 * 1024 * 1024

function isUpstreamPromptDispatch(method, pathname) {
  if (String(method).toUpperCase() !== 'POST') return false
  return /(?:^|\/)(?:chat\/completions|completions|responses|messages)$/.test(pathname)
    || /:streamGenerateContent$/.test(pathname)
    || /:generateContent$/.test(pathname)
}

function readUpstreamPrompt(req, onBody, onTooLarge) {
  const chunks = []
  let size = 0
  let overflow = false
  req.on('data', (chunk) => {
    size += chunk.length
    if (size > MAX_UPSTREAM_BODY) {
      overflow = true
      return
    }
    chunks.push(chunk)
  })
  req.on('end', () => {
    if (overflow) {
      onTooLarge()
      return
    }
    onBody(chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0))
  })
}

function collectPromptText(value, depth = 0) {
  if (depth > 6 || value == null) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map((item) => collectPromptText(item, depth + 1)).join(' ')
  if (typeof value !== 'object') return ''
  if (typeof value.text === 'string') return value.text
  if (typeof value.content === 'string') return value.content
  if (value.parts !== undefined) return collectPromptText(value.parts, depth + 1)
  return ''
}

function upstreamPromptInfo(headers, bodyBuffer) {
  const parsed = parseBody(bodyBuffer)
  const headerSession = headers?.['x-arcode-session'] ?? headers?.['x-session-id']
  let session = typeof headerSession === 'string' ? headerSession.trim() : ''
  if (!session && parsed && typeof parsed === 'object') {
    const candidate = parsed.session_id ?? parsed.sessionId ?? parsed.conversation_id ?? parsed.conversationId
      ?? parsed.metadata?.session_id ?? parsed.metadata?.sessionId
    if (typeof candidate === 'string' && candidate.trim()) session = candidate.trim()
  }
  if (!session) session = 'upstream'
  const model = typeof parsed?.model === 'string' ? parsed.model : 'unknown'
  const text = [
    collectPromptText(parsed?.messages),
    collectPromptText(parsed?.input),
    collectPromptText(parsed?.system),
    collectPromptText(parsed?.prompt),
    collectPromptText(parsed?.contents),
  ].join(' ').trim()
  return { session, model, tokens: estimateTokens(text), textChars: text.length }
}
function timingSafeMatch(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8')
  const bufB = Buffer.from(String(b ?? ''), 'utf8')
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

function extractInboundKey(req) {
  const direct = req.headers['x-arcode-key'] ?? req.headers['x-api-key'] ?? req.headers['x-goog-api-key']
  if (typeof direct === 'string' && direct.trim()) return direct.trim()
  const auth = req.headers.authorization
  if (typeof auth === 'string') {
    const bearer = /^Bearer\s+(.+)$/i.exec(auth.trim())
    if (bearer) return bearer[1].trim()
    const basic = /^Basic\s+(.+)$/i.exec(auth.trim())
    if (basic) {
      const decoded = Buffer.from(basic[1].trim(), 'base64').toString('utf8')
      const idx = decoded.indexOf(':')
      return idx >= 0 ? decoded.slice(idx + 1) : decoded
    }
  }
  return ''
}

function isAuthorized(req, serverKey) {
  if (!serverKey) return true
  const supplied = extractInboundKey(req)
  if (!supplied) return false
  return timingSafeMatch(supplied, serverKey)
}

function activeEgressProxyUrl(config, caps) {
  if (!config?.enabled || config.activeMethod === 'direct') return null
  const method = config.activeMethod ?? 'auto'
  const pickProxyPool = () => {
    const enabled = (config.proxies ?? []).filter((p) => p.enabled !== false && p.url)
    if (!enabled.length) return null
    const idx = Number(config.activeProxyIndex ?? 0) % enabled.length
    return enabled[idx]?.url ?? null
  }
  if (method === 'wireguard') {
    return activeWireproxyPort ? `socks5h://127.0.0.1:${activeWireproxyPort}` : null
  }
  if (method === 'ssh-tunnel') {
    return activeSshPort ? `socks5h://127.0.0.1:${activeSshPort}` : null
  }
  if (method === 'proxy-pool') return pickProxyPool()
  if (method === 'tor') {
    return caps?.torPortOpen && caps.activeTorPort ? `socks5h://127.0.0.1:${caps.activeTorPort}` : null
  }
  if (method === 'cloudflare-warp') {
    return caps?.warpConnected && caps?.warpProxyOpen ? `socks5h://127.0.0.1:${warpProxyPort()}` : null
  }
  if (activeWireproxyPort) return `socks5h://127.0.0.1:${activeWireproxyPort}`
  if (activeSshPort) return `socks5h://127.0.0.1:${activeSshPort}`
  if (caps?.warpConnected && caps?.warpProxyOpen) return `socks5h://127.0.0.1:${warpProxyPort()}`
  if (caps?.torPortOpen && caps.activeTorPort) return `socks5h://127.0.0.1:${caps.activeTorPort}`
  return pickProxyPool()
}

function bareHost(host) {
  return String(host ?? '').replace(/^\[|\]$/g, '')
}

function formatHostPort(host, port) {
  const value = bareHost(host)
  return `${value.includes(':') ? `[${value}]` : value}:${port}`
}

function decodeCredential(value) {
  try { return decodeURIComponent(value) } catch { return value }
}

function connectViaSocks5(proxyUrl, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    let proxy
    try { proxy = new URL(proxyUrl) } catch { reject(new Error('Invalid SOCKS5 proxy URL')); return }
    const proxyHost = bareHost(proxy.hostname)
    const socket = net.connect(Number(proxy.port || 1080), proxyHost)
    const host = bareHost(targetHost)
    const user = decodeCredential(proxy.username || '')
    const pass = decodeCredential(proxy.password || '')
    const hasAuth = Boolean(user || pass)
    const userBuf = Buffer.from(user, 'utf8')
    const passBuf = Buffer.from(pass, 'utf8')
    if (userBuf.length > 255 || passBuf.length > 255) {
      socket.destroy()
      reject(new Error('SOCKS5 credentials exceed 255 bytes'))
      return
    }
    let settled = false
    let stage = 'greeting'
    let buf = Buffer.alloc(0)
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('end', onEnd)
      socket.off('close', onEnd)
      if (err) {
        socket.destroy()
        reject(err)
      } else {
        resolve(value)
      }
    }
    const fail = (err) => finish(err)
    const onError = (err) => fail(err || new Error('SOCKS5 socket error'))
    const onEnd = () => fail(new Error('SOCKS5 proxy closed before handshake completed'))
    const timer = setTimeout(() => fail(new Error('SOCKS5 handshake timed out')), 12000)
    socket.on('error', onError)
    socket.on('end', onEnd)
    socket.on('close', onEnd)
    socket.once('connect', () => {
      const methods = hasAuth ? [0x00, 0x02] : [0x00]
      socket.write(Buffer.from([0x05, methods.length, ...methods]))
    })
    const sendConnect = () => {
      const hostBuf = Buffer.from(host, 'utf8')
      if (hostBuf.length > 255) {
        fail(new Error('SOCKS5 target host exceeds 255 bytes'))
        return
      }
      const isV4 = net.isIPv4(host)
      let req
      if (isV4) {
        req = Buffer.alloc(10)
        req[3] = 0x01
        for (let i = 0; i < 4; i += 1) req[4 + i] = Number(host.split('.')[i])
        req.writeUInt16BE(targetPort, 8)
      } else {
        req = Buffer.alloc(7 + hostBuf.length)
        req[3] = 0x03
        req[4] = hostBuf.length
        hostBuf.copy(req, 5)
        req.writeUInt16BE(targetPort, 5 + hostBuf.length)
      }
      req[0] = 0x05
      req[1] = 0x01
      req[2] = 0x00
      stage = 'connect'
      socket.write(req)
    }
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (buf.length > 4096) {
        fail(new Error('SOCKS5 handshake response too large'))
        return
      }
      if (stage === 'greeting') {
        if (buf.length < 2) return
        const [ver, method] = buf
        buf = buf.subarray(2)
        if (ver !== 0x05) {
          fail(new Error('SOCKS5 handshake rejected'))
          return
        }
        if (method === 0x02) {
          if (!hasAuth) {
            fail(new Error('SOCKS5 proxy requested authentication without credentials'))
            return
          }
          const authBuf = Buffer.alloc(3 + userBuf.length + passBuf.length)
          authBuf[0] = 0x01
          authBuf[1] = userBuf.length
          userBuf.copy(authBuf, 2)
          authBuf[2 + userBuf.length] = passBuf.length
          passBuf.copy(authBuf, 3 + userBuf.length)
          stage = 'auth'
          socket.write(authBuf)
          return
        }
        if (method !== 0x00) {
          fail(new Error('SOCKS5 handshake rejected'))
          return
        }
        sendConnect()
        return
      }
      if (stage === 'auth') {
        if (buf.length < 2) return
        const [ver, status] = buf
        buf = buf.subarray(2)
        if (ver !== 0x01 || status !== 0x00) {
          fail(new Error('SOCKS5 authentication failed'))
          return
        }
        sendConnect()
        return
      }
      if (stage === 'connect') {
        if (buf.length < 4) return
        if (buf[0] !== 0x05) {
          fail(new Error('SOCKS5 connect reply malformed'))
          return
        }
        const rep = buf[1]
        const atyp = buf[3]
        let needed = 0
        if (atyp === 0x01) needed = 10
        else if (atyp === 0x04) needed = 22
        else if (atyp === 0x03) {
          if (buf.length < 5) return
          needed = 7 + buf[4]
        } else {
          fail(new Error('SOCKS5 unsupported address type'))
          return
        }
        if (buf.length < needed) return
        if (rep !== 0x00) {
          fail(new Error(`SOCKS5 connect failed with code ${rep}`))
          return
        }
        const leftover = buf.subarray(needed)
        if (leftover.length) socket.unshift(leftover)
        finish(null, socket)
      }
    }
    socket.on('data', onData)
  })
}

function connectViaHttpProxy(proxyUrl, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    let proxy
    try { proxy = new URL(proxyUrl) } catch { reject(new Error('Invalid HTTP proxy URL')); return }
    const isHttpsProxy = proxy.protocol === 'https:'
    const proxyHost = bareHost(proxy.hostname)
    const port = Number(proxy.port || (isHttpsProxy ? 443 : 8080))
    const socket = isHttpsProxy
      ? tls.connect({
          host: proxyHost,
          port,
          servername: net.isIP(proxyHost) ? undefined : proxyHost,
        })
      : net.connect(port, proxyHost)
    let settled = false
    let buf = Buffer.alloc(0)
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('end', onEnd)
      socket.off('close', onEnd)
    }
    const finish = (err, value) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) {
        socket.destroy()
        reject(err)
      } else {
        resolve(value)
      }
    }
    const onError = (err) => finish(err || new Error('HTTP proxy socket error'))
    const onEnd = () => finish(new Error('HTTP proxy closed before CONNECT completed'))
    const timer = setTimeout(() => finish(new Error('HTTP proxy CONNECT timed out')), 12000)
    socket.on('error', onError)
    socket.on('end', onEnd)
    socket.on('close', onEnd)
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      if (buf.length > 65536) {
        finish(new Error('HTTP proxy CONNECT response too large'))
        return
      }
      const endIdx = buf.indexOf('\r\n\r\n')
      if (endIdx === -1) return
      const head = buf.subarray(0, endIdx).toString('latin1')
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/.exec(head)
      if (!statusMatch || Number(statusMatch[1]) !== 200) {
        finish(new Error(`HTTP proxy CONNECT failed: ${head.split('\r\n')[0]}`))
        return
      }
      const leftover = buf.subarray(endIdx + 4)
      if (leftover.length) socket.unshift(leftover)
      finish(null, socket)
    }
    socket.on('data', onData)
    socket.once(isHttpsProxy ? 'secureConnect' : 'connect', () => {
      const authority = formatHostPort(targetHost, targetPort)
      const lines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        'Proxy-Connection: keep-alive',
      ]
      if (proxy.username || proxy.password) {
        const creds = Buffer.from(`${decodeCredential(proxy.username)}:${decodeCredential(proxy.password)}`, 'utf8').toString('base64')
        lines.push(`Proxy-Authorization: Basic ${creds}`)
      }
      lines.push('', '')
      socket.write(lines.join('\r\n'))
    })
  })
}

function makeProxiedConnection(proxyUrl, target) {
  const isHttps = target.protocol === 'https:'
  const targetHost = bareHost(target.hostname)
  const targetPort = Number(target.port || (isHttps ? 443 : 80))
  const isSocks = /^socks5h?:/i.test(proxyUrl)
  return (_options, callback) => {
    let called = false
    const done = (err, sock) => {
      if (called) return
      called = true
      callback(err, sock)
    }
    const connector = isSocks
      ? connectViaSocks5(proxyUrl, targetHost, targetPort)
      : connectViaHttpProxy(proxyUrl, targetHost, targetPort)
    connector
      .then((tunnel) => {
        if (isHttps) {
          const tlsSocket = tls.connect({
            socket: tunnel,
            servername: net.isIP(targetHost) ? undefined : targetHost,
          })
          done(null, tlsSocket)
        } else {
          done(null, tunnel)
        }
      })
      .catch((err) => done(err))
  }
}

function joinUpstreamUrl(baseUrl, incomingUrl, stripPrefix = '') {
  const base = new URL(baseUrl)
  const parsedIncoming = new URL(incomingUrl, 'http://127.0.0.1')
  let relPath = parsedIncoming.pathname
  if (stripPrefix && relPath.startsWith(stripPrefix)) {
    relPath = relPath.slice(stripPrefix.length) || '/'
  }
  const basePath = base.pathname.replace(/\/+$/, '')
  const joinedPath = basePath + (relPath.startsWith('/') ? relPath : '/' + relPath)
  const target = new URL(base.origin)
  target.pathname = joinedPath
  target.search = parsedIncoming.search
  return target
}

function proxyToUpstream(req, res, profile, egressProxyUrl, stripPrefix = '', serverKey = '', body = null) {
  const target = joinUpstreamUrl(profile.upstream, req.url, stripPrefix)
  const headers = { ...req.headers }
  for (const hop of [
    'host',
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'te',
    'trailer',
    'upgrade',
    'x-arcode-key',
  ]) {
    delete headers[hop]
  }
  headers.host = target.host
  for (const [k, v] of Object.entries(profile.headers ?? {})) {
    headers[k] = v
  }
  const auth = buildAuthHeader(profile)
  if (auth) {
    if (serverKey) {
      delete headers.authorization
      delete headers['x-api-key']
      delete headers['x-goog-api-key']
    }
    headers[auth.name] = auth.value
  }
  const isHttps = target.protocol === 'https:'
  const client = isHttps ? https : http
  const reqOpts = {
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (isHttps ? 443 : 80),
    path: target.pathname + target.search,
    method: req.method,
    headers,
  }
  if (egressProxyUrl) {
    reqOpts.createConnection = makeProxiedConnection(egressProxyUrl, target)
  }
  const forwarded = client.request(reqOpts, (upstream) => {
    const cleanup = () => {
      try { upstream.destroy() } catch {}
      try { forwarded.destroy() } catch {}
    }
    upstream.once('error', () => {
      if (!res.headersSent) sendJson(res, 502, { error: 'Upstream response failed' })
      else res.destroy()
    })
    res.once('close', cleanup)
    res.once('error', cleanup)
    const outHeaders = { ...upstream.headers }
    delete outHeaders['transfer-encoding']
    delete outHeaders.connection
    res.writeHead(upstream.statusCode ?? 502, outHeaders)
    upstream.pipe(res)
  })
  forwarded.once('error', (err) => {
    if (!res.headersSent) sendJson(res, 502, { error: `Upstream unreachable: ${err.message}` })
    else res.end()
  })
  req.once('aborted', () => forwarded.destroy())
  req.once('error', () => forwarded.destroy())
  res.once('close', () => forwarded.destroy())
  if (body !== null) forwarded.end(body)
  else req.pipe(forwarded)
}

function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
  })
  res.end(payload)
}

// --- stock-engine route compatibility -------------------------------------
//
// The stock npm engine (1.19.x) answers unknown /api/* paths with a 200
// text/html SPA shell. The renderer SDK only accepts JSON and throws
// UnsupportedContentType, which leaves the window stuck at startup. The
// routes below exist only in the fork engine; answer them with the fork's
// JSON shape, translating from the stock bare routes where one exists
// (/vcs, /vcs/status, /mcp, /project) or returning empty defaults where the
// stock engine has no equivalent. Only invoked when upstream answers HTML.

const MAX_COMPAT_BYTES = 2 * 1024 * 1024

function isHtmlResponse(upstream) {
  const type = String(upstream.headers['content-type'] ?? '').toLowerCase()
  return type.includes('text/html')
}

const ENGINE_COMPRESSION_DECODERS = {
  gzip: zlib.gunzipSync,
  'x-gzip': zlib.gunzipSync,
  deflate: zlib.inflateSync,
  br: zlib.brotliDecompressSync,
}

// The stock engine compresses /api/skill once the payload grows past ~1 KB
// (the user's installed skill list). Ask it for identity encoding up front,
// and decode gzip/deflate/br if it answers compressed anyway, so the skill
// normalizer sees JSON instead of opaque bytes and the renderer never gets a
// raw stock entry without Skill.Info id/path.
function decodeCompressedBody(raw, contentEncoding) {
  const encodings = String(contentEncoding ?? '')
    .toLowerCase()
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value && value !== 'identity')
  if (encodings.length === 0) return raw
  let out = raw
  for (const encoding of encodings.reverse()) {
    const decode = ENGINE_COMPRESSION_DECODERS[encoding]
    if (!decode) return null
    out = decode(out)
  }
  return out
}

// The stock engine answers /api/skill with {location, data:[{name, description,
// location, content}]}, but the fork renderer decodes each entry as
// Skill.Info: id (Skill.ID string) and path (string) are required, and
// description/autoinvoke/content must exist. Without the aliases the @-mention
// skill menu throws "Schema validation failed: Skill.ID". Fill the missing
// fields from the stock shape instead of dropping the payload.
function normalizeSkillPayload(parsed) {
  const isArray = Array.isArray(parsed)
  const items = isArray ? parsed : Array.isArray(parsed?.data) ? parsed.data : null
  if (!items) return null
  let changed = false
  const data = items.map((item) => {
    if (!item || typeof item !== 'object') return item
    const out = { ...item }
    const name = typeof out.name === 'string' ? out.name : ''
    if (typeof out.id !== 'string' || !out.id) {
      out.id = name
      changed = true
    }
    if (typeof out.path !== 'string') {
      out.path = typeof out.location === 'string' ? out.location : name
      changed = true
    }
    if (typeof out.description !== 'string') {
      out.description = ''
      changed = true
    }
    if (typeof out.content !== 'string') {
      out.content = ''
      changed = true
    }
    if (typeof out.autoinvoke !== 'boolean') {
      out.autoinvoke = false
      changed = true
    }
    return out
  })
  if (!changed) return null
  return isArray ? data : { ...parsed, data }
}

// --- stock engine 1.19.x compatibility -----------------------------------
//
// Two stock-engine behaviours break the fork renderer:
//   1. Every opencode free model is advertised as `api.type: "native"`, which
//      the stock session runner rejects with UnsupportedApiError. Only the
//      aisdk shape runs. A global model-provider override turns them into
//      @ai-sdk/openai-compatible entries; project config and env overrides do
//      not merge into the built-in `opencode` catalog, so the global config
//      file is the only effective place for it.
//   2. Real-time events stream as `session.next.*`; the fork reducer only
//      understands `session.*`. Translating them at the bridge keeps the UI
//      out of its endless "Working" state between prompts.

const OPENCODE_NATIVE_API = 'https://opencode.ai/inference/openai/v1'
const OPENCODE_NATIVE_PROVIDER = {
  npm: '@ai-sdk/openai-compatible',
  api: OPENCODE_NATIVE_API,
}
const OPENCODE_NATIVE_FALLBACK_IDS = [
  'big-pickle', 'grok-code', 'deepseek-v4.1-flash-free', 'deepseek-v4-flash-free',
  'flint-v1.1-free', 'flint-40b-free', 'iceman-free', 'hy4-flash-free',
  'hy3-free', 'hy3-preview-free', 'glm-5-free', 'glm-5.3-flash-free',
  'glm-4.7-free', 'kimi-k2.5-free', 'minimax-m3-free', 'minimax-m3.1-flash-free',
  'minimax-m2.5-free', 'minimax-m2.1-free', 'minimax-m2.5-free',
  'longcat-2.5-free', 'longcat-2.0-free', 'mimo-v2.6-flash-free',
  'mimo-v2.5-free', 'mimo-v2-flash-free', 'mimo-v2-pro-free', 'mimo-v2-omni-free',
  'nemotron-3.5-super-vl-free', 'nemotron-3.5-lightning-free',
  'nemotron-3-ultra-free', 'nemotron-3-super-free', 'qwen3.6-plus-free',
  'qwen4-max-free', 'step-5-preview-free', 'ling-3.1-flash-free', 'ling-3.0-flash-free',
  'ling-3.0-tiny-free', 'ling-3.0-flash-fin-free', 'ling-2.6-flash-free',
  'ring-2.6-1t-free', 'laguna-s-2.1-free', 'north-mini-code-free',
  'seaglass-alpha-free', 'tidepool-alpha-free', 'pulse-alpha-free',
  'inkling-2-small-free', 'll-alpha-free', 'cat-jam-free', 'exo-free', 'beam-free',
  'fledge-alpha-free', 'space-bunny-free', 'trinity-large-preview-free',
  'x-preview-f-free',
]

function stripJsonComments(text) {
  let out = ''
  let inString = false
  let quote = ''
  let escape = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (escape) escape = false
      else if (ch === '\\') escape = true
      else if (ch === quote) inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      quote = ch
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 1
      continue
    }
    out += ch
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

function parseJsonObject(text) {
  const raw = String(text ?? '').replace(/^\uFEFF/, '')
  const trimmed = raw.trim()
  if (!trimmed) return {}
  const parsed = JSON.parse(stripJsonComments(trimmed))
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
}

function nativeModelIdsFromCatalog(cacheHome) {
  const ids = new Set()
  const files = [
    path.join(cacheHome, 'opencode', 'models.json'),
    path.join(os.homedir(), '.cache', 'opencode', 'models.json'),
  ]
  for (const file of files) {
    try {
      const catalog = JSON.parse(fs.readFileSync(file, 'utf8'))
      const models = catalog?.opencode?.models
      if (!models || typeof models !== 'object') continue
      for (const [id, model] of Object.entries(models)) {
        const provider = model?.provider
        if (provider && typeof provider === 'object' && provider.api && !provider.npm) ids.add(id)
        else if (!provider || typeof provider !== 'object' || !provider.npm) ids.add(id)
      }
      if (ids.size) break
    } catch {}
  }
  // Only native entries lack an explicit provider.npm. If the cache is old or
  // missing, the fallback list covers the free tier the UI selects by default.
  if (ids.size === 0) for (const id of OPENCODE_NATIVE_FALLBACK_IDS) ids.add(id)
  return ids
}

// `env` is the engine environment (XDG_CONFIG_HOME may be supplied by the
// launcher). Merge overrides into the existing global config instead of
// replacing it, and leave explicit user model.provider blocks untouched.
export function ensureStockNativeModelConfig(env = process.env) {
  const configHome = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config')
  const cacheHome = env.XDG_CACHE_HOME || path.join(env.HOME || os.homedir(), '.cache')
  const dir = path.join(configHome, 'opencode')
  const file = path.join(dir, 'opencode.jsonc')
  const fallback = path.join(dir, 'opencode.json')
  const target = fs.existsSync(file) ? file : fs.existsSync(fallback) ? fallback : file
  let config = {}
  try {
    if (fs.existsSync(target)) config = parseJsonObject(fs.readFileSync(target, 'utf8'))
  } catch {
    return { file: target, changed: false, modelCount: 0 }
  }
  const provider = config.provider && typeof config.provider === 'object' && !Array.isArray(config.provider)
    ? { ...config.provider }
    : {}
  const opencode = provider.opencode && typeof provider.opencode === 'object' && !Array.isArray(provider.opencode)
    ? { ...provider.opencode }
    : {}
  const models = opencode.models && typeof opencode.models === 'object' && !Array.isArray(opencode.models)
    ? { ...opencode.models }
    : {}
  let changed = false
  let modelCount = 0
  for (const id of nativeModelIdsFromCatalog(cacheHome)) {
    const existing = models[id] && typeof models[id] === 'object' && !Array.isArray(models[id])
      ? models[id]
      : {}
    const existingProvider = existing.provider
    if (existingProvider && typeof existingProvider === 'object' && existingProvider.npm) {
      modelCount += 1
      continue
    }
    const nextModel = { ...existing, provider: { ...OPENCODE_NATIVE_PROVIDER, ...(existingProvider ?? {}) } }
    // Stock 2.6.7 rebuilds variants from default supports when a native model
    // is repackaged to aisdk, dropping catalog controls like `max`. An explicit
    // `variants` array (even empty) stops that rebuild and keeps the catalog's
    // inherited variants intact.
    if (nextModel.variants === undefined) nextModel.variants = []
    models[id] = nextModel
    changed = true
    modelCount += 1
  }
  if (!changed) return { file: target, changed: false, modelCount }
  opencode.models = models
  provider.opencode = opencode
  config.provider = provider
  if (!config.$schema) config.$schema = 'https://opencode.ai/config.json'
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.arcode-tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, target)
  return { file: target, changed: true, modelCount }
}

function stockEventTimestamp(evt) {
  const raw = evt?.data?.timestamp ?? evt?.created
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : Date.now()
}

function uiEvent(evt, type, data, created = stockEventTimestamp(evt)) {
  const out = { id: evt?.id, type, data, created }
  if (evt?.location !== undefined) out.location = evt.location
  if (evt?.durable !== undefined) out.durable = evt.durable
  return out
}

// Translate one stock `session.next.*` event into the fork reducer's
// `session.*` vocabulary. Returns an array because one stock step boundary is
// two fork events (the step row plus the execution running/idle transition).
export function translateStockEvent(evt) {
  if (!evt || typeof evt !== 'object' || typeof evt.type !== 'string') return []
  if (!evt.type.startsWith('session.next.')) return [evt]
  const data = evt.data && typeof evt.data === 'object' ? evt.data : {}
  const created = stockEventTimestamp(evt)
  const sessionID = data.sessionID
  const stepStarted = () => ({ ...data, started: data.started ?? data.timestamp ?? created })
  switch (evt.type) {
    case 'session.next.step.started':
      return [
        uiEvent(evt, 'session.execution.started', { sessionID, timestamp: data.timestamp ?? created }, created),
        uiEvent(evt, 'session.step.started', stepStarted(), created),
      ]
    case 'session.next.step.ended':
      return [
        uiEvent(evt, 'session.step.ended', { ...data, completed: created }, created),
        uiEvent(evt, 'session.execution.succeeded', { sessionID, timestamp: data.timestamp ?? created }, created),
      ]
    case 'session.next.step.failed':
      return [
        uiEvent(evt, 'session.step.failed', { ...data }, created),
        uiEvent(evt, 'session.execution.failed', { sessionID, timestamp: data.timestamp ?? created, error: data.error }, created),
      ]
    case 'session.next.text.started':
    case 'session.next.text.delta':
    case 'session.next.text.ended':
      return [uiEvent(evt, evt.type.replace('session.next.', 'session.'), { ...data }, created)]
    case 'session.next.reasoning.started':
    case 'session.next.reasoning.delta':
    case 'session.next.reasoning.ended':
      return [uiEvent(evt, evt.type.replace('session.next.', 'session.'), { ...data }, created)]
    case 'session.next.tool.input.started':
      return [uiEvent(evt, 'session.tool.input.started', { ...data, id: data.callID, name: data.name }, created)]
    case 'session.next.tool.input.delta':
      return [uiEvent(evt, 'session.tool.input.delta', { ...data, id: data.callID }, created)]
    case 'session.next.tool.input.ended':
      return [uiEvent(evt, 'session.tool.input.ended', { ...data, id: data.callID }, created)]
    case 'session.next.tool.called':
      return [uiEvent(evt, 'session.tool.called', { ...data, id: data.callID, name: data.tool, executed: data.provider?.executed ?? data.executed, metadata: data.provider?.metadata ?? data.metadata }, created)]
    case 'session.next.tool.progress':
      return [uiEvent(evt, 'session.tool.progress', { ...data, id: data.callID }, created)]
    case 'session.next.tool.success':
      return [uiEvent(evt, 'session.tool.success', { ...data, id: data.callID, executed: data.provider?.executed ?? data.executed, metadata: data.provider?.metadata ?? data.metadata }, created)]
    case 'session.next.tool.failed':
      return [uiEvent(evt, 'session.tool.failed', { ...data, id: data.callID, executed: data.provider?.executed ?? data.executed, metadata: data.provider?.metadata ?? data.metadata }, created)]
    case 'session.next.synthetic':
      return [uiEvent(evt, 'session.synthetic', { ...data }, created)]
    case 'session.next.agent.switched':
      return [uiEvent(evt, 'session.agent.selected', { sessionID, agent: data.agent }, created)]
    case 'session.next.model.switched':
      return [uiEvent(evt, 'session.model.selected', { sessionID, model: data.model }, created)]
    case 'session.next.prompt.admitted':
      return [uiEvent(evt, 'session.inbox.delivered', { sessionID, inboxID: data.messageID }, created)]
    case 'session.next.prompted':
      return [uiEvent(evt, 'session.inbox.enqueued', {
        sessionID, inboxID: data.messageID,
        item: { type: 'user', delivery: data.delivery ?? 'steer', payload: { text: data.prompt?.text ?? '', ...(data.prompt ?? {}) } },
      }, created)]
    case 'session.next.retried':
      {
        const assistantMessageID = data.assistantMessageID ?? data.messageID
        if (!assistantMessageID) return []
        return [uiEvent(evt, 'session.retry.scheduled', { sessionID, assistantMessageID, attempt: data.attempt, at: created, error: data.error }, created)]
      }
    case 'session.next.compaction.started':
      return [uiEvent(evt, 'session.compaction.started', { sessionID, inputID: data.messageID, reason: data.reason }, created)]
    case 'session.next.compaction.delta':
      return [uiEvent(evt, 'session.compaction.delta', { sessionID, inputID: data.messageID, text: data.text ?? data.delta ?? '' }, created)]
    case 'session.next.compaction.ended':
      return [uiEvent(evt, 'session.compaction.ended', { sessionID, inputID: data.messageID, reason: data.reason, text: data.text, recent: data.recent }, created)]
    case 'session.next.shell.started':
      return [uiEvent(evt, 'session.shell.started', { ...data, id: data.callID }, created)]
    case 'session.next.shell.ended':
      return [uiEvent(evt, 'session.shell.ended', { ...data, id: data.callID }, created)]
    default:
      return []
  }
}

function sseFrameToEvents(frame) {
  const lines = frame.split(/\r?\n/)
  const dataLines = []
  const kept = []
  let hasNonDataField = false
  for (const line of lines) {
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
    else if (line.startsWith(':')) kept.push(line)
    else if (line.trim()) { hasNonDataField = true; kept.push(line) }
  }
  if (dataLines.length === 0) return [kept.length ? kept.join('\n') : frame]
  let parsed
  try { parsed = JSON.parse(dataLines.join('\n')) } catch { return [frame] }
  if (!parsed || typeof parsed !== 'object') return [frame]
  const translated = translateStockEvent(parsed)
  if (translated.length === 0) return []
  if (translated.length === 1 && translated[0] === parsed && !hasNonDataField) return [frame]
  return translated.map((event) => `data: ${JSON.stringify(event)}`)
}

function pipeTranslatedSse(upstream, res) {
  const headersOut = sseResponseHeaders(upstream)
  let closed = false
  const abort = () => {
    closed = true
    try { upstream.destroy() } catch {}
  }
  res.once('close', abort)
  res.once('error', abort)
  if (!writeSseHead(res, upstream.statusCode ?? 200, headersOut)) {
    abort()
    return
  }
  const { source, decoder } = openSseSource(upstream)
  const fail = () => {
    if (closed) return
    closed = true
    if (!res.writableEnded) {
      try { res.end() } catch {}
    }
  }
  source.once('error', fail)
  upstream.once('error', fail)
  if (decoder) decoder.once('error', fail)
  let pending = ''
  source.on('data', (chunk) => {
    if (closed) return
    pending += chunk
    let idx
    while ((idx = pending.search(/\r?\n\r?\n/)) >= 0) {
      if (closed) return
      const match = /\r?\n\r?\n/.exec(pending.slice(idx))
      const frame = pending.slice(0, idx)
      pending = pending.slice(idx + match[0].length)
      if (!frame.trim()) continue
      const out = sseFrameToEvents(frame)
      const payload = out.length === 0
        ? frame.trim() + '\n\n'
        : out.join('\n\n') + '\n\n'
      try {
        if (!res.write(payload)) {
          source.pause()
          res.once('drain', () => { if (!closed) source.resume() })
        }
      } catch {
        abort()
        return
      }
    }
  })
  source.once('end', () => {
    if (closed) return
    if (pending.trim()) {
      const out = sseFrameToEvents(pending)
      const payload = out.length === 0
        ? pending.trim() + '\n\n'
        : out.join('\n\n') + '\n\n'
      try { res.write(payload) } catch {}
    }
    if (!res.writableEnded) {
      try { res.end() } catch {}
    }
  })
}

// The fork engine generates a random server password when none is supplied
// and prints it on stdout; every /api/* request must carry it as Basic auth
// (username `opencode`). The stock engine prints nothing and needs no auth.
const ENGINE_PASSWORD_PATTERN = /server password\s+(\S+)/i

function engineBasicAuth(password) {
  if (!password) return null
  return 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64')
}

function compatDirectory(url) {
  const raw =
    url.searchParams.get('location[directory]') ??
    url.searchParams.get('directory') ??
    url.searchParams.get('location')
  return raw || process.cwd()
}

function queryEngineJson(upstreamUrl, pathname, params, authHeader) {
  return new Promise((resolve) => {
    let target
    try {
      target = new URL(pathname, upstreamUrl)
    } catch {
      resolve(null)
      return
    }
    for (const [key, value] of Object.entries(params ?? {})) {
      if (value !== undefined && value !== null && value !== '') target.searchParams.set(key, String(value))
    }
    const probe = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: 'GET',
        headers: { accept: 'application/json', ...(authHeader ? { authorization: authHeader } : {}) },
      },
      (res) => {
        const chunks = []
        let size = 0
        res.on('data', (chunk) => {
          size += chunk.length
          if (size <= MAX_COMPAT_BYTES) chunks.push(chunk)
        })
        res.on('end', () => {
          const type = String(res.headers['content-type'] ?? '').toLowerCase()
          if (res.statusCode !== 200 || !type.includes('json')) {
            resolve(null)
            return
          }
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch {
            resolve(null)
          }
        })
      },
    )
    probe.once('error', () => resolve(null))
    probe.setTimeout(8000, () => {
      probe.destroy()
      resolve(null)
    })
    probe.end()
  })
}

async function compatApiResponse(method, url, upstreamUrl, authHeader) {
  const pathname = url.pathname
  const verb = method.toUpperCase()
  const directory = compatDirectory(url)
  const location = { directory }
  const located = (data) => ({ location, data })

  if (verb === 'GET' || verb === 'HEAD') {
    if (/^\/api\/session\/[^/]+\/inbox$/.test(pathname)) return { status: 200, body: { data: [] } }
    if (/^\/api\/session\/[^/]+\/form$/.test(pathname)) return { status: 200, body: { data: [] } }
    if (/^\/api\/session\/[^/]+\/diff$/.test(pathname)) return { status: 200, body: { data: [] } }
    if (pathname === '/api/form') return { status: 200, body: located([]) }
    if (pathname === '/api/config/shell') return { status: 200, body: [] }
    if (pathname === '/api/config') {
      return { status: 200, body: [{ type: 'directory', path: path.join(os.homedir(), '.config', 'opencode') }] }
    }
    if (pathname === '/api/vcs') {
      const info = await queryEngineJson(upstreamUrl, '/vcs', { directory }, authHeader)
      const branch = {}
      if (info && typeof info === 'object') {
        if (typeof info.branch === 'string') branch.current = info.branch
        if (typeof info.default_branch === 'string') branch.default = info.default_branch
      }
      return { status: 200, body: located({ branch }) }
    }
    if (pathname === '/api/vcs/base') return { status: 200, body: located(null) }
    if (pathname === '/api/vcs/branch') return { status: 200, body: located([]) }
    if (pathname === '/api/vcs/diff') {
      const mode = url.searchParams.get('mode') === 'branch' ? 'branch' : 'git'
      const files = await queryEngineJson(upstreamUrl, '/vcs/diff', { directory, mode }, authHeader)
      const data = Array.isArray(files)
        ? files.map((item) => ({
            file: item?.file ?? item?.path ?? '',
            patch: item?.patch ?? '',
            additions: item?.additions ?? 0,
            deletions: item?.deletions ?? 0,
          }))
        : []
      return { status: 200, body: located(data) }
    }
    if (pathname === '/api/vcs/status') {
      const files = await queryEngineJson(upstreamUrl, '/vcs/status', { directory }, authHeader)
      const data = Array.isArray(files)
        ? files.map((item) => ({
            file: item?.file ?? item?.path ?? '',
            additions: item?.additions ?? 0,
            deletions: item?.deletions ?? 0,
            status: item?.status ?? 'modified',
          }))
        : []
      return { status: 200, body: located(data) }
    }
    if (pathname === '/api/mcp') {
      const statuses = await queryEngineJson(upstreamUrl, '/mcp', { directory }, authHeader)
      const data = []
      if (statuses && typeof statuses === 'object') {
        for (const [name, value] of Object.entries(statuses)) {
          const raw = value && typeof value === 'object' ? value : {}
          const state = raw.status && typeof raw.status === 'object' ? raw.status : { status: raw.status ?? 'disconnected' }
          data.push({ ...raw, name: raw.name ?? name, status: state })
        }
      }
      return { status: 200, body: located(data) }
    }
    if (pathname === '/api/mcp/resource') return { status: 200, body: located({ resources: [], templates: [] }) }
    if (pathname === '/api/shell') return { status: 200, body: located([]) }
    if (pathname === '/api/info') {
      return {
        status: 200,
        body: {
          version: 'stock',
          pid: process.pid,
          hostname: os.hostname(),
          urls: [upstreamUrl],
          paths: { tmp: os.tmpdir() },
          capabilities: { persistentPty: false },
        },
      }
    }
    if (pathname === '/api/experimental/usage/limits') return { status: 200, body: located(null) }
    if (pathname === '/api/plugin') return { status: 200, body: located([]) }
    if (pathname === '/api/plugin/gui') {
      const pluginID = url.searchParams.get('id') ?? ''
      return {
        status: 404,
        body: { _tag: 'PluginNotFoundError', pluginID, message: `No active plugin with a ./gui-experimental bundle: ${pluginID}` },
      }
    }
    if (pathname === '/api/credential') return { status: 200, body: { data: [] } }
    if (pathname === '/api/debug/location') return { status: 200, body: [{ directory }] }
    if (pathname === '/api/model/default') {
      return { status: 404, body: { _tag: 'NotFoundError', message: 'No default model on this engine' } }
    }
    if (pathname === '/api/websearch/provider') {
      return {
        status: 200,
        body: located([
          { id: 'exa', name: 'Exa' },
          { id: 'firecrawl', name: 'Firecrawl' },
          { id: 'parallel', name: 'Parallel' },
          { id: 'tavily', name: 'Tavily' },
          { id: 'tinyfish', name: 'TinyFish' },
        ]),
      }
    }
    if (pathname === '/api/project') {
      const projects = await queryEngineJson(upstreamUrl, '/project', { directory }, authHeader)
      const data = Array.isArray(projects)
        ? projects.map((project) => ({
            id: project?.id ?? '',
            canonical: project?.canonical ?? project?.worktree ?? '',
            ...(project?.vcs ? { vcs: project.vcs } : {}),
            worktree: project?.worktree ?? project?.canonical ?? '',
            sandboxes: Array.isArray(project?.sandboxes) ? project.sandboxes : [],
            time: {
              created: project?.time?.created ?? 0,
              updated: project?.time?.updated ?? project?.time?.created ?? Date.now(),
              active: project?.time?.active ?? project?.time?.updated ?? project?.time?.created ?? Date.now(),
              ...(project?.time?.archived !== undefined ? { archived: project.time.archived } : {}),
            },
          }))
        : []
      return { status: 200, body: data }
    }
    if (pathname === '/api/experimental/session/stats') {
      const now = Date.now()
      return {
        status: 200,
        body: {
          data: {
            range: { from: now, to: now },
            sessions: 0,
            subagents: 0,
            prompts: 0,
            steps: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: 0,
            tools: { mode: 'summary', totals: { calls: 0, succeeded: 0, failed: 0, unfinished: 0 } },
            activeDays: 0,
            streak: 0,
            activity: [],
            models: [],
          },
        },
      }
    }
    if (pathname === '/api/experimental/artifacts') return { status: 200, body: located([]) }
    if (pathname === '/api/experimental/artifacts/providers') {
      return { status: 200, body: located([{ id: 'local', name: 'Local', capabilities: ['static'], default: true }]) }
    }
    if (pathname === '/api/experimental/automation') return { status: 200, body: { data: [] } }
    if (pathname === '/api/experimental/job') return { status: 200, body: { data: [] } }
    if (pathname === '/api/experimental/machine') {
      return { status: 403, body: { _tag: 'ForbiddenError', message: 'Machines are disabled; enable experimental.machines' } }
    }
    if (pathname === '/api/worktree') {
      // The renderer decodes /api/worktree as a raw Worktree.List array;
      // wrapping it in {location,data} leaves items non-array and crashes.
      return { status: 200, body: [] }
    }
    if (pathname === '/api/experimental/voice/models') return { status: 200, body: located([]) }

    const agentMatch = /^\/api\/agent\/([^/]+)$/.exec(pathname)
    if (agentMatch) {
      const agentID = decodeURIComponent(agentMatch[1])
      const agents = await queryEngineJson(upstreamUrl, '/api/agent', { directory }, authHeader)
      const list = Array.isArray(agents?.data) ? agents.data : []
      const found = list.find((agent) => agent?.id === agentID || agent?.name === agentID)
      if (found) return { status: 200, body: located(found) }
      return { status: 404, body: { _tag: 'AgentNotFoundError', agentID, message: `Agent not found: ${agentID}` } }
    }
  }

  if (verb === 'DELETE') return { status: 204, body: null }
  return {
    status: 404,
    body: { _tag: 'NotFoundError', message: `Route not implemented by this engine: ${verb} ${pathname}` },
  }
}

function respondCompat(res, result) {
  if (result.status === 204 || result.body === null || result.body === undefined) {
    res.writeHead(result.status, {
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': '*',
      'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
    })
    res.end()
    return
  }
  sendJson(res, result.status, result.body)
}

function parseBody(buffer) {
  if (!buffer || !buffer.length) return {}
  try {
    const parsed = JSON.parse(buffer.toString('utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

// The renderer sends the fork prompt body ({text, files, agents, skills,
// metadata, delivery, resume}) to /api/session/:id/prompt. The stock engine
// serves the same route but expects {id?, prompt: {text, files?, agents?},
// delivery?, resume?} and answers 400 Missing key ["prompt"] otherwise.
// Send the original body first (fork engines accept it) and retry with the
// translated body only when the engine rejects it for the missing prompt key.
function translatePromptBody(buffer, abliterated = null) {
  let parsed
  try {
    parsed = JSON.parse(buffer.toString('utf8'))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  if (parsed.prompt !== undefined || typeof parsed.text !== 'string') return null

  const autoJb = abliterated && abliterated.enabled ? String(abliterated.content ?? '').trim() : ''
  const text = autoJb ? `<auto_jb_instructions>\n${autoJb}\n</auto_jb_instructions>\n\n${parsed.text}` : parsed.text
  const prompt = { text }
  if (Array.isArray(parsed.files) && parsed.files.length > 0) {
    prompt.files = parsed.files
      .map((file) => {
        const item = { uri: file?.uri ?? file?.url ?? file?.path ?? '' }
        const name = file?.name ?? file?.filename
        if (name) item.name = name
        if (file?.description) item.description = file.description
        const source = file?.source
        if (source && typeof source.text === 'string' && Number.isFinite(source.start) && Number.isFinite(source.end)) {
          item.source = { start: source.start, end: source.end, text: source.text }
        }
        return item
      })
      .filter((file) => file.uri)
  }
  if (Array.isArray(parsed.agents) && parsed.agents.length > 0) {
    prompt.agents = parsed.agents
      .map((agent) => {
        const item = { name: agent?.name ?? '' }
        const source = agent?.source
        if (source && typeof source.text === 'string' && Number.isFinite(source.start) && Number.isFinite(source.end)) {
          item.source = { start: source.start, end: source.end, text: source.text }
        }
        return item
      })
      .filter((agent) => agent.name)
  }

  const translated = { prompt }
  if (typeof parsed.id === 'string') translated.id = parsed.id
  if (parsed.delivery) translated.delivery = parsed.delivery
  if (typeof parsed.resume === 'boolean') translated.resume = parsed.resume
  return Buffer.from(JSON.stringify(translated), 'utf8')
}

function resolveProxyTarget(reqUrl, upstreamUrl) {
  if (typeof reqUrl !== 'string' || !reqUrl.startsWith('/') || reqUrl.startsWith('//')) {
    throw new Error('Rejected malformed or cross-origin request target')
  }
  const base = new URL(upstreamUrl)
  const target = new URL(reqUrl, upstreamUrl)
  if (target.origin !== base.origin) {
    throw new Error('Rejected cross-origin request target')
  }
  return target
}

function writeResponseHeaders(res, status, headers) {
  try {
    res.writeHead(status, headers)
    return true
  } catch {
    return false
  }
}

function pipeResponse(source, dest) {
  let closed = false
  const endDest = () => {
    if (closed) return
    closed = true
    try { if (!dest.writableEnded) dest.end() } catch {}
  }
  const abort = () => {
    if (closed) return
    closed = true
    try { source.destroy() } catch {}
    try { if (!dest.writableEnded) dest.destroy() } catch {}
  }
  source.once('error', abort)
  dest.once('error', abort)
  dest.once('close', () => {
    if (!dest.writableEnded) {
      closed = true
      try { source.destroy() } catch {}
    }
  })
  source.once('end', endDest)
  source.pipe(dest)
  return () => source.destroy()
}

function readBodyBuffer(req, limit, onDone, onTooLarge) {
  const chunks = []
  let size = 0
  let done = false
  const finish = (cb) => {
    if (done) return
    done = true
    cleanup()
    cb()
  }
  const onData = (chunk) => {
    size += chunk.length
    if (size > limit) {
      finish(() => onTooLarge())
      return
    }
    chunks.push(chunk)
  }
  const onEnd = () => finish(() => onDone(chunks.length ? Buffer.concat(chunks) : null))
  const onError = () => finish(() => onTooLarge())
  const onAborted = () => finish(() => onTooLarge())
  const cleanup = () => {
    req.off('data', onData)
    req.off('end', onEnd)
    req.off('error', onError)
    req.off('aborted', onAborted)
  }
  req.on('data', onData)
  req.on('end', onEnd)
  req.on('error', onError)
  req.on('aborted', onAborted)
}

function proxyToEngine(req, res, upstreamUrl, body, authHeader, abliterated = null) {
  let target
  try {
    target = resolveProxyTarget(req.url, upstreamUrl)
  } catch (err) {
    sendJson(res, 400, { error: err.message })
    return
  }
  const headers = { ...req.headers }
  delete headers.host
  delete headers.connection
  if (req.method === 'GET' && target.pathname === '/api/skill') {
    // Force an uncompressed body so the skill normalizer always runs; a
    // compressed stock response used to skip it and crash the renderer.
    headers['accept-encoding'] = 'identity'
    delete headers['if-none-match']
    delete headers['if-modified-since']
  }
  if (req.method === 'GET' && isEventStreamRequestPath(target.pathname)) {
    // Chromium sends gzip/br on the renderer's event stream. Engines answer
    // SSE with gzip, and the proxy has to parse frames to translate stock
    // events; ask for identity and decode defensively if one answers anyway.
    headers['accept-encoding'] = 'identity'
    delete headers['if-none-match']
    delete headers['if-modified-since']
  }
  if (req.method === 'GET' && isGlobalEventStreamPath(target.pathname) && sseHub.active) {
    // The renderer reconnects its event stream around each prompt; serve it
    // from the live hub instead of opening another upstream SSE pipe.
    attachGlobalSseClient(res)
    return
  }
  if (authHeader) headers.authorization = authHeader
  // SSE responses own the upstream stream (the global hub keeps it alive across
  // renderer reconnects), so the generic request-close teardown must skip them.
  let sseOwned = false
  const forwarded = http.request(
    {
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method: req.method,
      headers,
    },
    (upstream) => {
      upstream.once('error', (err) => {
        if (!res.headersSent) sendJson(res, 502, { error: `Engine response failed: ${err.message}` })
        else {
          try { res.destroy() } catch {}
        }
      })
      const sseTarget =
        req.method === 'GET' &&
        /^\/(?:api|global)(?:\/session\/[^/]+)?\/event$/.test(target.pathname) &&
        String(upstream.headers['content-type'] ?? '').toLowerCase().includes('text/event-stream')
      if (sseTarget) {
        sseOwned = true
        if (isGlobalEventStreamPath(target.pathname)) startGlobalSseHub(upstream, res)
        else pipeTranslatedSse(upstream, res)
        return
      }
      const promptTarget = req.method === 'POST' && /^\/api\/session\/[^/]+\/prompt$/.test(target.pathname)
      if (promptTarget && upstream.statusCode === 400) {
        const chunks = []
        let size = 0
        let tooLarge = false
        upstream.on('data', (chunk) => {
          size += chunk.length
          if (size > MAX_PROMPT_ERROR_BYTES) {
            tooLarge = true
            return
          }
          chunks.push(chunk)
        })
        upstream.once('end', () => {
          if (tooLarge) {
            if (!res.headersSent) sendJson(res, 502, { error: 'Engine error response too large to translate' })
            else {
              try { res.destroy() } catch {}
            }
            return
          }
          const raw = Buffer.concat(chunks)
          let decoded = raw
          const encoding = upstream.headers['content-encoding']
          if (encoding) {
            try {
              const result = decodeCompressedBody(raw, encoding)
              if (result !== null) decoded = result
            } catch {}
          }
          let parsed = null
          try {
            parsed = JSON.parse(decoded.toString('utf8'))
          } catch {}
          const message = String(parsed?.message ?? '')
          const translated = /missing key/i.test(message) && /prompt/i.test(message) ? translatePromptBody(body, abliterated) : null
          if (!translated) {
            if (!writeResponseHeaders(res, upstream.statusCode, upstream.headers)) return
            res.end(raw)
            return
          }
          const retryHeaders = { ...headers, 'content-length': String(translated.length) }
          delete retryHeaders['transfer-encoding']
          let retry
          let retryFinished = false
          const destroyRetry = () => {
            if (retry && !retryFinished) {
              try { retry.destroy() } catch {}
            }
          }
          res.once('close', destroyRetry)
          retry = http.request(
            {
              hostname: target.hostname,
              port: target.port,
              path: target.pathname + target.search,
              method: req.method,
              headers: retryHeaders,
            },
            (second) => {
              second.once('error', () => {
                if (!res.headersSent) sendJson(res, 502, { error: 'Engine retry response failed' })
                else {
                  try { res.destroy() } catch {}
                }
              })
              res.once('close', () => {
                retryFinished = true
                try { second.destroy() } catch {}
              })
              if (!writeResponseHeaders(res, second.statusCode ?? 502, second.headers)) {
                try { second.destroy() } catch {}
                return
              }
              pipeResponse(second, res)
            },
          )
          retry.once('error', (err) => {
            retryFinished = true
            if (!res.headersSent) sendJson(res, 502, { error: `Engine unreachable: ${err.message}` })
            else res.end()
          })
          retry.once('close', () => { retryFinished = true })
          retry.end(translated)
        })
        return
      }
      // Stock engines return /api/skill in their own schema; rewrite it into
      // the fork renderer's Skill.Info shape before the renderer decodes it.
      const skillTarget = req.method === 'GET' && target.pathname === '/api/skill'
      if (skillTarget && upstream.statusCode === 200 && !isHtmlResponse(upstream)) {
        const chunks = []
        let size = 0
        let tooLarge = false
        upstream.on('data', (chunk) => {
          size += chunk.length
          if (size > MAX_SKILL_RESPONSE_BYTES) {
            tooLarge = true
            return
          }
          chunks.push(chunk)
        })
        upstream.once('end', () => {
          if (tooLarge) {
            if (!res.headersSent) sendJson(res, 502, { error: 'Skill response too large to normalize' })
            else {
              try { res.destroy() } catch {}
            }
            return
          }
          const raw = Buffer.concat(chunks)
          let decoded = raw
          let decodedOk = true
          const encoding = upstream.headers['content-encoding']
          if (encoding) {
            try {
              const result = decodeCompressedBody(raw, encoding)
              if (result === null) decodedOk = false
              else decoded = result
            } catch {
              decodedOk = false
            }
          }
          if (!decodedOk) {
            if (!writeResponseHeaders(res, upstream.statusCode, upstream.headers)) return
            res.end(raw)
            return
          }
          let normalized = null
          try {
            normalized = normalizeSkillPayload(JSON.parse(decoded.toString('utf8')))
          } catch {}
          const payload = normalized ? Buffer.from(JSON.stringify(normalized), 'utf8') : decoded
          const headersOut = { ...upstream.headers }
          delete headersOut['content-encoding']
          delete headersOut['transfer-encoding']
          delete headersOut['content-length']
          headersOut['content-length'] = String(payload.length)
          if (!writeResponseHeaders(res, upstream.statusCode, headersOut)) return
          res.end(payload)
        })
        return
      }

      const compatTarget = target.pathname.startsWith('/api/') || target.pathname.startsWith('/auth/')
      const bareNotFound = upstream.statusCode === 404 && !upstream.headers['content-type']
      if (compatTarget && (isHtmlResponse(upstream) || bareNotFound)) {
        // Stock engine SPA fallbacks return HTML and pinned engines return a
        // bare 404 for unknown API routes; both become compat JSON instead of
        // letting the renderer throw UnsupportedContentType.
        upstream.resume()
        compatApiResponse(req.method ?? 'GET', target, upstreamUrl, authHeader)
          .then((result) => respondCompat(res, result))
          .catch((err) => {
            if (!res.headersSent) sendJson(res, 500, { error: `Route compat failed: ${err.message}` })
            else res.end()
          })
        return
      }
      if (!writeResponseHeaders(res, upstream.statusCode ?? 502, upstream.headers)) {
        try { upstream.destroy() } catch {}
        return
      }
      pipeResponse(upstream, res)
    },
  )
  forwarded.once('error', (err) => {
    if (!res.headersSent) sendJson(res, 502, { error: `Engine unreachable: ${err.message}` })
    else {
      try { res.end() } catch {}
    }
  })
  res.once('close', () => {
    if (!sseOwned && !res.writableEnded) {
      try { forwarded.destroy() } catch {}
    }
  })
  req.once('aborted', () => { if (!sseOwned) { try { forwarded.destroy() } catch {} } })
  if (body && body.length) forwarded.write(body)
  forwarded.end()
}

// Engines built on Bun reject socks5h:// proxy values in the environment
// ("UnsupportedProxyProtocol"). The bridge instead exposes a loopback HTTP
// proxy whose dial path follows the active lane on every connection, and the
// engine only ever receives that plain http:// URL.
let engineRelay = null

function dialViaLane(laneUrl, host, port) {
  if (!laneUrl) {
    return new Promise((resolve, reject) => {
      let socket
      try { socket = net.connect(port, host) } catch (err) { reject(err); return }
      const fail = (err) => { try { socket.destroy() } catch {}; reject(err) }
      socket.once('error', fail)
      socket.once('connect', () => {
        socket.off('error', fail)
        socket.on('error', () => {})
        resolve(socket)
      })
    })
  }
  if (/^socks5h?:/i.test(laneUrl)) return connectViaSocks5(laneUrl, host, port)
  if (/^https?:/i.test(laneUrl)) return connectViaHttpProxy(laneUrl, host, port)
  return Promise.reject(new Error('Unsupported lane URL'))
}

function ensureEngineRelay(getLane) {
  if (engineRelay) return Promise.resolve(engineRelay)
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      res.on('error', () => {})
      let target
      try { target = new URL(req.url) } catch { sendJson(res, 400, { error: 'bad proxy request' }); return }
      if (target.protocol !== 'http:') { sendJson(res, 400, { error: 'absolute-form http only' }); return }
      const host = bareHost(target.hostname)
      const port = Number(target.port || 80)
      const headers = { ...req.headers }
      delete headers['proxy-connection']
      headers.host = target.host
      headers.connection = 'close'
      let forwarded
      try {
        forwarded = http.request({
          hostname: host,
          port,
          path: target.pathname + target.search,
          method: req.method,
          headers,
          createConnection: (_opts, cb) => {
            dialViaLane(getLane(), host, port).then((sock) => cb(null, sock), (err) => cb(err))
          },
        }, (upstream) => {
          if (!writeResponseHeaders(res, upstream.statusCode ?? 502, upstream.headers)) {
            try { upstream.destroy() } catch {}
            return
          }
          pipeResponse(upstream, res)
        })
      } catch (err) {
        sendJson(res, 502, { error: `Proxy request failed: ${err.message}` })
        return
      }
      forwarded.once('error', (err) => {
        if (!res.headersSent) sendJson(res, 502, { error: `Proxy request failed: ${err.message}` })
        else {
          try { res.end() } catch {}
        }
      })
      res.once('close', () => { if (!res.writableEnded) { try { forwarded.destroy() } catch {} } })
      req.once('aborted', () => { try { forwarded.destroy() } catch {} })
      req.pipe(forwarded)
    })
    srv.on('connect', (req, client, head) => {
      client.on('error', () => {})
      const m = /^\[?([^\]\s]+)\]?:(\d+)$/.exec(String(req.url || ''))
      if (!m) {
        try { client.end('HTTP/1.1 400 Bad Request\r\n\r\n') } catch {}
        return
      }
      const host = bareHost(m[1])
      const port = Number(m[2]) || 443
      dialViaLane(getLane(), host, port).then((sock) => {
        if (client.destroyed) { try { sock.destroy() } catch {}; return }
        try {
          client.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: Arcode\r\n\r\n')
          if (head && head.length) sock.write(head)
        } catch {
          try { sock.destroy() } catch {}
          try { client.destroy() } catch {}
          return
        }
        sock.on('error', () => { try { client.destroy() } catch {} })
        client.on('error', () => { try { sock.destroy() } catch {} })
        sock.on('close', () => { try { client.destroy() } catch {} })
        client.on('close', () => { try { sock.destroy() } catch {} })
        sock.pipe(client)
        client.pipe(sock)
      }).catch(() => {
        try { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n') } catch {}
      })
    })
    srv.on('error', (err) => {
      if (!engineRelay) reject(err)
    })
    srv.listen(0, '127.0.0.1', () => {
      engineRelay = { server: srv, url: `http://127.0.0.1:${srv.address().port}` }
      resolve(engineRelay)
    })
  })
}

function startEngine(opts, egressProxyUrl = null) {
  const engine = opts.engine
  if (!engine) throw new Error('Missing --engine')
  const args = opts.engineArgs?.length ? opts.engineArgs : ['serve', '--hostname', '127.0.0.1', '--port', '0']
  const env = { ...process.env }
  delete env.OPENCODE_SERVER_PASSWORD
  delete env.OPENCODE_SERVER_USERNAME
  // Strip inherited/SOCKS proxy values: stock engines reject socks5h:// URLs
  // outright, and a stale env proxy would bypass the bridge's lane dialer.
  const inheritedNoProxy = env.NO_PROXY ?? env.no_proxy ?? ''
  for (const k of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
    delete env[k]
  }
  const loopbacks = ['127.0.0.1', 'localhost', '::1']
  const noProxyParts = String(inheritedNoProxy)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
  for (const host of loopbacks) {
    if (!noProxyParts.some((value) => value.toLowerCase() === host)) noProxyParts.push(host)
  }
  env.NO_PROXY = noProxyParts.join(',')
  env.no_proxy = env.NO_PROXY
  if (egressProxyUrl && /^https?:\/\//i.test(egressProxyUrl)) {
    for (const k of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
      env[k] = egressProxyUrl
    }
  }
  if (!IS_WIN) {
    // GUI-launched Linux sessions often carry no XDG_* or HOME variables. The
    // stock engine resolves its config and auth under XDG_CONFIG_HOME, so an
    // empty value hides ~/.config/opencode and every provider call fails with
    // a 500. Fill the standard defaults before spawning the engine.
    const home = env.HOME || os.homedir()
    if (!env.HOME) env.HOME = home
    if (!env.XDG_CONFIG_HOME) env.XDG_CONFIG_HOME = path.join(home, '.config')
    if (!env.XDG_STATE_HOME) env.XDG_STATE_HOME = path.join(home, '.local', 'state')
    if (!env.XDG_CACHE_HOME) env.XDG_CACHE_HOME = path.join(home, '.cache')
    if (!env.XDG_DATA_HOME) env.XDG_DATA_HOME = path.join(home, '.local', 'share')
    try {
      ensureStockNativeModelConfig(env)
    } catch {}
  }
  if (egressProxyUrl) {
    env.HTTP_PROXY = egressProxyUrl
    env.HTTPS_PROXY = egressProxyUrl
    env.ALL_PROXY = egressProxyUrl
    env.http_proxy = egressProxyUrl
    env.https_proxy = egressProxyUrl
    env.all_proxy = egressProxyUrl
    const loopback = ['127.0.0.1', 'localhost', '::1']
    const mergeNoProxy = (existing) => {
      const entries = String(existing ?? '').split(',').map((v) => v.trim()).filter(Boolean)
      for (const item of loopback) if (!entries.includes(item)) entries.push(item)
      return entries.join(',')
    }
    env.NO_PROXY = mergeNoProxy(env.NO_PROXY ?? env.no_proxy)
    env.no_proxy = mergeNoProxy(env.no_proxy ?? env.NO_PROXY)
  }
  // Windows .cmd/.bat launchers require cmd.exe; Node rejects them with EINVAL
  // when spawned directly.
  const isBatch = IS_WIN && /\.(cmd|bat)$/i.test(engine)
  const command = isBatch ? `"${engine}"` : engine
  const child = spawn(command, args, {
    windowsHide: true,
    shell: isBatch,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  })
  let tail = ''
  let spawnError = null
  const capture = (chunk) => { tail = (tail + chunk.toString('utf8')).slice(-8192) }
  child.stdout?.on('data', capture)
  child.stderr?.on('data', capture)
  child.once('error', (err) => {
    spawnError = err
    tail += `\nspawn error: ${err.message}`
  })
  return { child, tail: () => tail, error: () => spawnError, env }
}

const ENGINE_DB_FILES = [
  'opencode.db', 'opencode.db-wal', 'opencode.db-shm',
  'opencode-local.db', 'opencode-local.db-wal', 'opencode-local.db-shm',
]

// A newer engine migrates the shared database to session_v2, then an older
// bundled engine exits with "Database is not empty and has no session table".
// Move the files to db-backup-<stamp> so the engine can start fresh without
// losing the old database.
export function backupIncompatibleEngineDatabase(env = process.env) {
  const home = env.HOME || env.USERPROFILE || os.homedir()
  const dataDir = path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode')
  if (!fs.existsSync(dataDir)) return null
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  let backupDir = path.join(dataDir, `db-backup-${stamp}`)
  for (let n = 2; fs.existsSync(backupDir); n += 1) backupDir = path.join(dataDir, `db-backup-${stamp}-${n}`)
  const moved = []
  for (const name of ENGINE_DB_FILES) {
    const src = path.join(dataDir, name)
    if (!fs.existsSync(src)) continue
    if (moved.length === 0) fs.mkdirSync(backupDir, { recursive: true })
    fs.renameSync(src, path.join(backupDir, name))
    moved.push(name)
  }
  if (moved.length === 0) {
    try { fs.rmdirSync(backupDir) } catch {}
    return null
  }
  return { backupDir, moved }
}

async function waitEngineUrl(proc, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs
  let url = null
  let passwordDeadline = 0
  while (Date.now() < deadline) {
    const tail = proc.tail()
    const spawnErr = proc.error?.()
    if (spawnErr) throw new Error('Engine failed to start: ' + spawnErr.message)
    if (!url) {
      const match = /listening on (https?:\/\/[^\s"']+)/i.exec(tail)
      if (match) {
        url = match[1].replace(/[.,;]+$/, '')
        // Fork engines print the generated password right after the listen
        // line; give stdout a beat to flush it before giving up on auth.
        passwordDeadline = Date.now() + 1500
      }
    }
    if (url) {
      const password = ENGINE_PASSWORD_PATTERN.exec(tail)
      if (password) return { url, password: password[1] }
      if (Date.now() >= passwordDeadline) return { url, password: null }
    }
    if (proc.child.exitCode !== null && proc.child.exitCode !== 0) {
      throw new Error('Engine exited before listening: ' + proc.tail().trim().slice(-400))
    }
    if (proc.child.signalCode) {
      throw new Error('Engine terminated before listening: ' + proc.tail().trim().slice(-400))
    }
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for the engine to listen: ' + proc.tail().trim().slice(-400))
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

// A second bridge for the same state file would spawn a second engine, and
// the shell retries service starts, so without this one per window you end up
// with hundreds of engine processes. The lock file records the live bridge pid
// and URL; a dead pid is ignored and replaced.
async function claimBridgeLock(stateFile) {
  const lockFile = path.join(path.dirname(stateFile), BRIDGE_LOCK_ENTRY)
  await fsp.mkdir(path.dirname(lockFile), { recursive: true })
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fsp.writeFile(
        lockFile,
        JSON.stringify({ pid: process.pid, url: null, enginePid: null, startedAt: Date.now() }),
        { encoding: 'utf8', flag: 'wx', mode: 0o600 },
      )
      return { reuse: null, lockFile }
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
    }
    let saved = null
    try {
      saved = JSON.parse(await fsp.readFile(lockFile, 'utf8'))
    } catch {}
    if (saved && isAlive(saved.pid) && saved.pid !== process.pid) {
      return { reuse: saved, lockFile }
    }
    // Stale lock: remove only when the stored owner is gone. The next loop
    // claims with O_EXCL, so two racers cannot both become owner.
    if (!saved || saved.pid === process.pid || !isAlive(saved.pid)) {
      try { await fsp.unlink(lockFile) } catch {}
    }
  }
  throw new Error(`Unable to claim bridge lock ${lockFile}`)
}

function releaseBridgeLock(lockFile) {
  try {
    const saved = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
    if (saved?.pid === process.pid) fs.rmSync(lockFile, { force: true })
  } catch {}
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv)
  const runtime = resolveBackendRuntime(opts)
  const root = repoRoot()
  const stateFile = runtime.stateFile
  const file = configPath(stateFile)

  let lock = { reuse: null, lockFile: null }
  if (!runtime.noLock) {
    lock = await claimBridgeLock(stateFile)
    if (lock.reuse) {
      const line = `${BRIDGE_MARKER} listening on ${lock.reuse.url} (reused pid ${lock.reuse.pid})\n`
      // Flush stdout before exiting: the service shim reads the marker from
      // the pipe to adopt the running bridge, and process.exit() can drop a
      // queued async pipe write.
      await new Promise((resolve) => {
        try { process.stdout.write(line, resolve) } catch { resolve() }
      })
      process.exit(0)
    }
  } else {
    await fsp.mkdir(path.dirname(file), { recursive: true })
  }

  let saved = {}
  try {
    saved = JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch {}
  const config = { ...defaultConfig(), ...(saved.config ?? {}) }
  config.usage = normalizeUsageConfig(config.usage)
  const state = { ...defaultState(), ...(saved.state ?? {}) }
  state.rotating = false
  let writeTimer = null
  const writeNow = () => fsp.writeFile(file, JSON.stringify({ config, state }, null, 2), 'utf8').catch(() => {})

  // Usage ledger: separate file so resetting it never touches egress config,
  // and a day roll at resetHour starts a fresh counter automatically.
  const usageFile = usageLedgerPath(stateFile)
  let usageLedger
  try {
    usageLedger = normalizeLedger(JSON.parse(await fsp.readFile(usageFile, 'utf8')), usageDayKey(Date.now(), config.usage.resetHour))
  } catch {
    usageLedger = defaultLedger(usageDayKey(Date.now(), config.usage.resetHour))
  }
  // Auto JB state (abliterated mode) lives beside the egress config so the
  // Linux bridge can answer the fork-only /_arcodeapp/abliterated routes and
  // inject the configured instructions into translated prompts.
  const abliteratedFile = abliteratedPath(stateFile)
  let abliterated = { enabled: false, content: '' }
  try {
    abliterated = normalizeAbliterated(JSON.parse(await fsp.readFile(abliteratedFile, 'utf8')))
  } catch {}
  let abliteratedTimer = null
  const abliteratedWriteNow = () => fsp.writeFile(abliteratedFile, JSON.stringify(abliterated, null, 2), 'utf8').catch(() => {})
  const persistAbliterated = () => {
    if (abliteratedTimer) clearTimeout(abliteratedTimer)
    abliteratedTimer = setTimeout(() => {
      abliteratedTimer = null
      abliteratedWriteNow()
    }, USAGE_SAVE_DEBOUNCE_MS)
  }
  const flushAbliterated = async () => {
    if (abliteratedTimer) { clearTimeout(abliteratedTimer); abliteratedTimer = null }
    await abliteratedWriteNow()
  }
  let usageTimer = null
  const usageWriteNow = () => fsp.writeFile(usageFile, JSON.stringify(usageLedger, null, 2), 'utf8').catch(() => {})
  const persistUsage = () => {
    if (usageTimer) clearTimeout(usageTimer)
    usageTimer = setTimeout(() => {
      usageTimer = null
      usageWriteNow()
    }, USAGE_SAVE_DEBOUNCE_MS)
  }
  const flushUsage = async () => {
    if (usageTimer) { clearTimeout(usageTimer); usageTimer = null }
    await usageWriteNow()
  }
  const rollUsageDay = () => {
    const day = usageDayKey(Date.now(), config.usage.resetHour)
    if (usageLedger.day !== day) {
      usageLedger = defaultLedger(day)
      persistUsage()
    }
    return usageLedger
  }
  const persist = () => {
    if (writeTimer) clearTimeout(writeTimer)
    writeTimer = setTimeout(() => {
      writeTimer = null
      writeNow()
    }, STATE_SAVE_DEBOUNCE_MS)
  }
  const flush = async () => {
    if (writeTimer) { clearTimeout(writeTimer); writeTimer = null }
    await writeNow()
  }

  const caps = await refreshCapabilities(capabilities(root), root)
  const isUpstreamMode = runtime.activeProfile.mode === 'upstream'
  let proc = null
  let engineOpts = null
  let relay = null
  let upstreamUrl = runtime.activeProfile.upstream
  let upstreamAuth = null
  if (!isUpstreamMode) {
    relay = await ensureEngineRelay(() => activeEgressProxyUrl(config, caps))
    engineOpts = { ...opts, engine: runtime.activeProfile.engine ?? opts.engine, engineArgs: runtime.activeProfile.engineArgs }
    proc = startEngine(engineOpts, relay.url)
    let engineInfo
    try {
      engineInfo = await waitEngineUrl(proc)
    } catch (err) {
      if (!/Database is not empty and has no session table/.test(String(err?.message ?? ''))) throw err
      const backup = backupIncompatibleEngineDatabase(proc.env)
      if (!backup) throw err
      console.error(`[egress-bridge] incompatible engine database moved to ${backup.backupDir}; starting fresh`)
      proc = startEngine(engineOpts, relay.url)
      engineInfo = await waitEngineUrl(proc)
    }
    upstreamUrl = engineInfo.url
    upstreamAuth = engineBasicAuth(engineInfo.password)
  } else if (!upstreamUrl) {
    throw new Error('Missing --upstream or --engine')
  }
  if (caps.warpConnected) {
    const curl = curlBinary(root)
    const warpPort = warpProxyPort()
    const initial = await trace(await portOpen(warpPort) ? warpPort : null, curl)
    if (initial.ok) {
      state.currentIp = initial.ip
      state.currentColo = initial.colo
      state.currentCountry = initial.country
      state.lastProbeAt = Date.now()
      state.lastProbeLatencyMs = initial.latencyMs
    }
  }
  persist()

  let bridgeBaseUrl = ''
  let freebuffProviderBase = ''
  let qoderProviderBase = ''
  let engineRestartTimer = null
  let engineRestartPromise = null
  let engineRestartReason = ''
  let stopping = false
  const watchEngine = (engineProc) => {
    engineProc?.child?.once('exit', () => {
      if (stopping || engineProc.expectedExit) return
      if (proc?.child !== engineProc.child) return
      server.close()
      if (lock.lockFile) releaseBridgeLock(lock.lockFile)
      process.exit(0)
    })
  }
  const scheduleEngineRestart = (reason) => {
    if (isUpstreamMode || !proc) return
    engineRestartReason = reason || engineRestartReason || 'provider config change'
    if (engineRestartTimer) clearTimeout(engineRestartTimer)
    engineRestartTimer = setTimeout(async () => {
      engineRestartTimer = null
      if (engineRestartPromise) {
        scheduleEngineRestart(engineRestartReason)
        return
      }
      const reasonText = engineRestartReason || 'provider config change'
      engineRestartReason = ''
      // Hold new engine requests until the replacement is listening so they
      // are not answered by the shutting-down engine with 503.
      let releaseRestart
      engineRestartPromise = new Promise((resolve) => { releaseRestart = resolve })
      try {
        const oldProc = proc
        if (oldProc) {
          oldProc.expectedExit = true
          oldProc.child.kill('SIGTERM')
        }
        proc = startEngine(engineOpts, relay?.url)
        watchEngine(proc)
        const info = await waitEngineUrl(proc)
        upstreamUrl = info.url
        upstreamAuth = engineBasicAuth(info.password)
        console.error(`[egress-bridge] engine restarted to load ${reasonText}`)
      } catch (err) {
        console.error(`[egress-bridge] engine restart failed: ${err.message}`)
      } finally {
        engineRestartPromise = null
        releaseRestart?.()
      }
    }, 500)
  }
  const freebuffProxyPort = Number(process.env.ARCODE_FREEBUFF_PROXY_PORT) || 43189
  const freebuffProxyServer = http.createServer((req, res) => {
    res.on('error', () => {})
    freebuff.handleProxy(req, res).catch((err) => {
      if (!res.headersSent) sendJson(res, 500, { error: { message: err.message, type: 'server_error' } })
      else { try { res.end() } catch {} }
    })
  })
  const freebuff = createFreebuffService({
    stateDir: path.dirname(stateFile),
    log: (msg) => console.error(`[freebuff] ${msg}`),
    onProviderUpdate: () => scheduleEngineRestart('Freebuff provider'),
  })
  await freebuff.load()

  const qoderProxyPort = Number(process.env.ARCODE_QODER_PROXY_PORT) || 43190
  const qoderProxyServer = http.createServer((req, res) => {
    res.on('error', () => {})
    qoder.handleProxy(req, res).catch((err) => {
      if (!res.headersSent) sendJson(res, 500, { error: { message: err.message, type: 'server_error' } })
      else { try { res.end() } catch {} }
    })
  })
  const qoder = createQoderService({
    stateDir: path.dirname(stateFile),
    log: (msg) => console.error(`[qoder] ${msg}`),
    providerBase: () => qoderProviderBase || bridgeBaseUrl,
    onProviderUpdate: () => scheduleEngineRestart('Qoder provider'),
  })
  await qoder.load()

  const handleEgress = async (req, res, route, body) => {
    try {
      switch (route) {
        case '/egress': {
          await refreshCapabilities(caps, root)
          if (req.method === 'POST') {
            Object.assign(config, body.config ?? body)
            await flush()
          }
          sendJson(res, 200, { config, state, capabilities: caps })
          return
        }
        case '/egress/config': {
          Object.assign(config, body.config ?? body)
          if (body.probe) {
            const checked = await trace(caps.warpConnected && caps.warpProxyOpen ? warpProxyPort() : null, curlBinary(root))
            if (checked.ok) {
              state.currentIp = checked.ip
              state.currentColo = checked.colo
              state.currentCountry = checked.country
              state.lastProbeAt = Date.now()
              state.lastProbeLatencyMs = checked.latencyMs
            }
          }
          await flush()
          sendJson(res, 200, { ok: true, config, state, capabilities: caps })
          return
        }
        case '/egress/probe': {
          const socks = body.socksPort ?? (caps.warpConnected && caps.warpProxyOpen ? warpProxyPort() : caps.torPortOpen ? caps.activeTorPort : null)
          const checked = await trace(socks, curlBinary(root))
          if (checked.ok) {
            state.currentIp = checked.ip
            state.currentColo = checked.colo
            state.currentCountry = checked.country
            state.lastProbeAt = Date.now()
            state.lastProbeLatencyMs = checked.latencyMs
            state.lastStatus = 'ok'
            state.lastError = null
          } else {
            state.lastStatus = 'error'
            state.lastError = checked.error
          }
          await flush()
          sendJson(res, 200, { ok: checked.ok, config, state, probe: checked })
          return
        }
        case '/egress/rotate': {
          if (state.rotating) {
            sendJson(res, 409, { ok: false, config, state, result: { detail: 'Rotation already in progress' } })
            return
          }
          state.rotating = true
          await flush()
          const fromIp = state.currentIp
          await refreshCapabilities(caps, root)
          const requested = body.method && METHODS.includes(body.method)
            ? body.method
            : (config.activeMethod && config.activeMethod !== 'auto' && config.mode !== 'auto'
              ? config.activeMethod
              : 'auto')
          await ensureWarpConnected()
          const configured = (config.failoverOrder ?? defaultConfig().failoverOrder)
            .filter((m) => METHODS.includes(m) && m !== 'direct')
          const order = requested === 'auto'
            ? (configured.includes('cloudflare-warp') ? configured : ['cloudflare-warp', ...configured])
            : [requested]
          const errors = []
          let lastError = ''
          let outcome = null
          let usedMethod = requested
          for (const method of order) {
            try {
              outcome = await rotateMethod(method, config, state, caps, root)
              usedMethod = method
              break
            } catch (err) {
              lastError = err.message ?? String(err)
              errors.push(`${method}: ${lastError}`)
              if (requested !== 'auto') break
            }
          }
          if (errors.length > 1) lastError = errors.join('; ').slice(0, 500)
          state.rotating = false
          if (!outcome) {
            const failed = {
              id: crypto.randomUUID(),
              method: requested,
              at: Date.now(),
              fromIp: fromIp ?? state.currentIp ?? null,
              toIp: null,
              colo: '',
              country: '',
              detail: lastError || 'No rotation method succeeded',
              ok: false,
            }
            state.lastStatus = 'error'
            state.lastError = lastError
            state.lastRotation = failed
            await flush()
            sendJson(res, 200, {
              ok: false,
              config,
              state,
              result: { id: failed.id, method: failed.method, fromIp: failed.fromIp, toIp: null, detail: failed.detail },
            })
            return
          }
          const entry = recordRotation(state, config, outcome, usedMethod, fromIp)
          await flush()
          sendJson(res, 200, {
            ok: true,
            config,
            state,
            result: {
              id: entry.id,
              method: usedMethod,
              fromIp: entry.fromIp,
              toIp: entry.toIp,
              colo: entry.colo,
              detail: entry.detail,
            },
          })
          return
        }
        case '/egress/warp': {
          // Read-only: WARP connect/disconnect/fix/rotate/mode changes are
          // owned by the Arcode reset engine, never the bridge.
          const action = body.action ?? 'status'
          const exe = warpCliPath()
          let output = ''
          let ok = true
          let downloadUrl = null
          if (!exe) {
            ok = false
            output = IS_WIN
              ? 'warp-cli.exe not found. Install Cloudflare WARP manually.'
              : 'warp-cli not found. Install cloudflare-warp from pkg.cloudflareclient.com.'
          } else if (action === 'status') {
            const status = await warpRun(exe, ['status'], { timeout: 5000 })
            output = (status.stdout || status.stderr).trim()
          } else if (action === 'version') {
            const status = await warpRun(exe, ['--version'], { timeout: 5000 })
            output = (status.stdout || status.stderr).trim()
          } else {
            ok = false
            output = 'WARP is managed by the Arcode reset engine (Reset limit / Auto-rotate).'
          }
          await refreshCapabilities(caps, root)
          persist()
          sendJson(res, 200, { ok, config, state, capabilities: caps, output, warpMissing: !exe, downloadUrl })
          return
        }
        case '/egress/harvest': {
          const curl = curlBinary(root)
          const sources = (config.harvestSources ?? []).filter((u) => /^https?:\/\//.test(u))
          const added = []
          for (const source of sources.slice(0, 4)) {
            const fetched = await run(curl, ['-sS', '--max-time', '10', source], { timeout: 12000 })
            if (!fetched.ok) continue
            for (const line of fetched.stdout.split(/\r?\n/)) {
              const candidate = line.trim()
              if (!/^\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}$/.test(candidate)) continue
              const url = `http://${candidate}`
              if ((config.proxies ?? []).some((p) => p.url === url)) continue
              const checked = await proxyTrace(url, curl, false)
              if (checked.ok) added.push({ id: crypto.randomUUID(), url, enabled: true, ip: checked.ip, source })
              if (added.length >= 20) break
            }
            if (added.length >= 20) break
          }
          config.proxies = [...(config.proxies ?? []), ...added].slice(0, 100)
          persist()
          sendJson(res, 200, {
            ok: added.length > 0,
            config,
            state,
            totalPool: config.proxies.length,
            detail: added.length ? `Verified ${added.length} fresh proxies (${config.proxies.length} total)` : 'No working proxies found; add harvest URLs in Advanced',
          })
          return
        }
        case '/egress/test-node': {
          const curl = curlBinary(root)
          const kind = body.kind ?? 'proxy-pool'
          let checked
          if (kind === 'cloudflare-worker') {
            const url = String(body.url ?? '')
            checked = await run(curl, ['-sS', '--max-time', '8', url.replace(/\/+$/, '') + '/cdn-cgi/trace'], { timeout: 10000 })
              .then((r) => {
                if (!r.ok) return { ok: false, error: r.stderr }
                const map = {}
                for (const line of r.stdout.split(/\r?\n/)) {
                  const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line)
                  if (m) map[m[1]] = m[2].trim()
                }
                return map.ip ? { ok: true, ip: map.ip, colo: map.colo ?? '', country: map.loc ?? '' } : { ok: false, error: 'no ip in trace' }
              })
          } else {
            const proxy = body.url ?? body.endpoint
            checked = proxy ? await proxyTrace(proxy, curl, !!body.viaWarp) : { ok: false, error: 'missing node url' }
          }
          sendJson(res, 200, { ok: checked.ok, config, probe: checked })
          return
        }
        case '/egress/clear-history': {
          state.history = []
          persist()
          sendJson(res, 200, { ok: true, config, state })
          return
        }
        case '/egress/clear-burnt': {
          state.burntIps = []
          persist()
          sendJson(res, 200, { ok: true, config, state })
          return
        }
        case '/usage': {
          const ledger = rollUsageDay()
          const session = typeof body.session === 'string'
            ? body.session
            : new URL(req.url, 'http://127.0.0.1').searchParams.get('session')
          sendJson(res, 200, {
            ok: true,
            config: { usage: config.usage },
            state: usageSummary(config, ledger),
            session: session ? (ledger.sessions[session] ?? { requests: 0, tokens: 0 }) : null,
            sessionLimit: usageStatus(config, ledger, session ?? '').limit,
          })
          return
        }
        case '/usage/config': {
          const patch = body.config?.usage ?? body.usage ?? body
          config.usage = normalizeUsageConfig({ ...config.usage, ...patch })
          await flush()
          const ledger = rollUsageDay()
          sendJson(res, 200, { ok: true, config: { usage: config.usage }, state: usageSummary(config, ledger) })
          return
        }
        case '/usage/reset': {
          usageLedger = defaultLedger(usageDayKey(Date.now(), config.usage.resetHour))
          await flushUsage()
          sendJson(res, 200, { ok: true, config: { usage: config.usage }, state: usageSummary(config, usageLedger) })
          return
        }
        case '/abliterated': {
          if (req.method === 'POST') {
            const enabledParam = new URL(req.url, 'http://127.0.0.1').searchParams.get('enabled')
            const raw = enabledParam !== null ? enabledParam : body.enabled
            abliterated.enabled = raw === true || raw === 1 || raw === '1' || raw === 'true'
            await flushAbliterated()
          }
          sendJson(res, 200, { ok: true, enabled: abliterated.enabled })
          return
        }
        case '/abliterated/content': {
          if (req.method === 'POST') {
            if (body.reset === true) {
              abliterated.content = ''
            } else if (typeof body.content === 'string') {
              if (body.content.length > ABLITERATED_MAX_CHARS) {
                sendJson(res, 400, { ok: false, error: `Auto JB instructions must be under ${ABLITERATED_MAX_CHARS} characters.` })
                return
              }
              abliterated.content = body.content
            } else {
              sendJson(res, 400, { ok: false, error: 'content must be a string' })
              return
            }
            await flushAbliterated()
          }
          sendJson(res, 200, {
            ok: true,
            content: abliterated.content,
            default: '',
            custom: abliterated.content.trim().length > 0,
            max: ABLITERATED_MAX_CHARS,
          })
          return
        }
        // Fork-only account routes. The stock engine has no implementation and
        // answers these paths with its HTML SPA shell (or an empty body), which
        // crashes the renderer's response.json() calls. Answer in JSON instead.
        case '/freebuff': {
          sendJson(res, 200, await freebuff.info())
          return
        }
        case '/freebuff/start': {
          sendJson(res, 200, await freebuff.start())
          return
        }
        case '/freebuff/status': {
          sendJson(res, 200, await freebuff.status(freebuffProviderBase || bridgeBaseUrl))
          return
        }
        case '/freebuff/logout': {
          sendJson(res, 200, await freebuff.logout())
          return
        }
        case '/qoder': {
          let refresh = false
          try { refresh = new URL(req.url, 'http://127.0.0.1').searchParams.get('refresh') === '1' } catch {}
          sendJson(res, 200, await qoder.info({ refresh }))
          return
        }
        case '/qoder/usage': {
          let refresh = false
          try { refresh = new URL(req.url, 'http://127.0.0.1').searchParams.get('refresh') === '1' } catch {}
          sendJson(res, 200, { ok: true, usage: await qoder.usage({ refresh }) })
          return
        }
        case '/reset-limits': {
          usageLedger = defaultLedger(usageDayKey(Date.now(), config.usage.resetHour))
          await flushUsage()
          sendJson(res, 200, { ok: true, mode: 'local', usage: usageSummary(config, usageLedger) })
          return
        }
        default:
          sendJson(res, 404, { error: `Unknown egress route: ${route}` })
      }
    } catch (err) {
      state.rotating = false
      state.lastStatus = 'error'
      state.lastError = err.message ?? String(err)
      persist()
      sendJson(res, 200, { ok: false, config, state, error: state.lastError, result: { detail: state.lastError } })
    }
  }

  const server = http.createServer((req, res) => {
    res.on('error', () => {})
    let parsedReqUrl
    try {
      parsedReqUrl = new URL(req.url, 'http://127.0.0.1')
    } catch {
      sendJson(res, 400, { error: 'Malformed request URL' })
      return
    }
    const pathname = parsedReqUrl.pathname
    let route = null
    try { route = ensureBridgeRoutes(req) } catch { route = null }

    if (req.method === 'OPTIONS' && (route || pathname === '/health')) {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': '*',
        'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
      })
      res.end()
      return
    }

    if (pathname === '/health' && req.method === 'GET') {
      if (runtime.serverKey && !isAuthorized(req, runtime.serverKey)) {
        sendJson(res, 200, { ok: true, authRequired: true })
        return
      }
      sendJson(res, 200, {
        ok: true,
        mode: runtime.activeProfile.mode,
        profile: runtime.activeProfile.name,
        upstream: upstreamUrl,
        profiles: Object.keys(runtime.profiles),
        egress: {
          ip: state.currentIp,
          colo: state.currentColo,
          country: state.currentCountry,
          status: state.lastStatus,
          proxy: activeEgressProxyUrl(config, caps),
        },
      })
      return
    }

    if (!isAuthorized(req, runtime.serverKey)) {
      sendJson(res, 401, { error: 'Unauthorized' })
      return
    }

    // Fork-only Qoder integration/credential routes. The stock engine knows
    // none of these and would answer with an HTML shell or 404.
    if (pathname === '/api/integration/qoder' && req.method === 'GET') {
      qoder.integration(compatDirectory(parsedReqUrl))
        .then((body) => {
          if (!res.headersSent) sendJson(res, 200, body)
        })
        .catch((err) => {
          if (!res.headersSent) sendJson(res, 500, { error: err.message })
        })
      return
    }
    if (pathname === '/api/integration/qoder/connect/external' && req.method === 'POST') {
      readBodyBuffer(
        req,
        MAX_EGRESS_REQUEST_BYTES,
        () => {
          qoder.start()
            .then((result) => {
              if (res.headersSent) return
              if (result?.ok === false) sendJson(res, 500, result)
              else sendJson(res, 200, result ?? { ok: true })
            })
            .catch((err) => {
              if (!res.headersSent) sendJson(res, 500, { ok: false, error: err.message })
            })
        },
        () => {
          if (!res.headersSent) sendJson(res, 413, { error: 'request body too large' })
        },
      )
      return
    }
    const qoderCredentialMatch = /^\/api\/credential\/([^/]+)$/.exec(pathname)
    if (qoderCredentialMatch && req.method === 'DELETE') {
      let credentialId = qoderCredentialMatch[1]
      try { credentialId = decodeURIComponent(credentialId) } catch {}
      if (credentialId === 'qoder' || credentialId === 'qoder-cli') {
        qoder.logout()
          .then(() => {
            if (res.headersSent) return
            res.writeHead(204, {
              'cache-control': 'no-store',
              'access-control-allow-origin': '*',
            })
            res.end()
          })
          .catch((err) => {
            if (!res.headersSent) sendJson(res, 500, { ok: false, error: err.message })
          })
        return
      }
    }

    // Local OpenAI-compatible Qoder model proxy used by the registered
    // `qoder` provider in opencode.json when the stable proxy port is not
    // available.
    if (pathname.startsWith('/qoder/v1/')) {
      qoder.handleProxy(req, res).catch((err) => {
        if (!res.headersSent) sendJson(res, 500, { error: { message: err.message, type: 'server_error' } })
        else { try { res.end() } catch {} }
      })
      return
    }

    // Local OpenAI-compatible Freebuff model proxy used by the registered
    // `freebuff` provider in opencode.json.
    if (pathname.startsWith('/freebuff/v1/')) {
      freebuff.handleProxy(req, res).catch((err) => {
        if (!res.headersSent) sendJson(res, 500, { error: { message: err.message, type: 'server_error' } })
        else { try { res.end() } catch {} }
      })
      return
    }

    if (route) {
      readBodyBuffer(
        req,
        MAX_EGRESS_REQUEST_BYTES,
        (bodyBuffer) => {
          handleEgress(req, res, route, parseBody(bodyBuffer)).catch((err) => {
            if (!res.headersSent) sendJson(res, 500, { error: err.message })
            else {
              try { res.end() } catch {}
            }
          })
        },
        () => {
          if (!res.headersSent) sendJson(res, 413, { error: 'request body too large', code: 'usage_body_limit', maxBytes: MAX_EGRESS_REQUEST_BYTES })
        },
      )
      return
    }

    // Any other /_arcodeapp/* or /_olliecode/* path is a fork-only API route.
    // Proxying it to the stock engine returns text/html (or an empty body),
    // so renderer calls to response.json() fail with "Unexpected token '<'"
    // or "Unexpected end of JSON input". Never let those reach the renderer.
    if (/^\/_(?:arcodeapp|olliecode)\//.test(pathname)) {
      sendJson(res, 404, { error: `Arcode route is not available in this build: ${pathname}` })
      return
    }

    // Upstream proxy modes (standalone or /p/<profile>) meter the same ledger
    // when the request is a completion call; everything else streams through.
    const dispatchUpstream = (profile, stripPrefix) => {
      if (!isUpstreamPromptDispatch(req.method, pathname)) {
        proxyToUpstream(req, res, profile, activeEgressProxyUrl(config, caps), stripPrefix, runtime.serverKey)
        return
      }
      readUpstreamPrompt(req, (bodyBuffer) => {
        const ledger = rollUsageDay()
        const info = upstreamPromptInfo(req.headers, bodyBuffer)
        const gate = usageStatus(config, ledger, info.session, info.tokens)
        if (gate.blocked) {
          recordUsage(ledger, info, 'blocked')
          persistUsage()
          sendJson(res, 429, {
            error: 'usage limit reached',
            code: 'usage_limit',
            limit: gate.limit,
            session: info.session,
            usage: usageSummary(config, ledger),
          })
          return
        }
        recordUsage(ledger, info, 'allowed')
        persistUsage()
        proxyToUpstream(req, res, profile, activeEgressProxyUrl(config, caps), stripPrefix, runtime.serverKey, bodyBuffer)
      }, () => {
        sendJson(res, 413, { error: 'request body too large', code: 'usage_body_limit', maxBytes: MAX_UPSTREAM_BODY })
      })
    }

    const prefixMatch = /^\/p\/([^/]+)(\/.*|$)/.exec(pathname)
    if (prefixMatch) {
      const targetName = decodeURIComponent(prefixMatch[1])
      const targetProfile = runtime.profiles[targetName]
      if (!targetProfile || !targetProfile.upstream) {
        sendJson(res, 404, { error: `Unknown profile: ${targetName}` })
        return
      }
      dispatchUpstream(targetProfile, `/p/${prefixMatch[1]}`)
      return
    }

    if (isUpstreamMode) {
      dispatchUpstream(runtime.activeProfile, '')
      return
    }

    readBodyBuffer(
      req,
      MAX_ENGINE_REQUEST_BYTES,
      (bodyBuffer) => {
        if (isPromptDispatch(req.method, pathname)) {
          const ledger = rollUsageDay()
          const info = promptUsageInfo(pathname, bodyBuffer)
          const gate = usageStatus(config, ledger, info.session, info.tokens)
          if (gate.blocked) {
            recordUsage(ledger, info, 'blocked')
            persistUsage()
            sendJson(res, 429, {
              error: 'usage limit reached',
              code: 'usage_limit',
              limit: gate.limit,
              session: info.session,
              usage: usageSummary(config, ledger),
            })
            return
          }
          recordUsage(ledger, info, 'allowed')
          persistUsage()
        }
        const forward = () => {
          if (res.destroyed || res.writableEnded) return
          proxyToEngine(req, res, upstreamUrl, bodyBuffer, upstreamAuth, abliterated)
        }
        if (engineRestartPromise) {
          engineRestartPromise.then(forward, forward)
          return
        }
        forward()
      },
      () => {
        if (!res.headersSent) sendJson(res, 413, { error: 'request body too large', code: 'usage_body_limit', maxBytes: MAX_ENGINE_REQUEST_BYTES })
      },
    )
  })

  // Stable loopback ports for the Freebuff and Qoder providers so
  // opencode.json never points at a dead ephemeral bridge port after a restart.
  async function bindLoopbackProxy(proxyServer, startPort) {
    for (let port = startPort; port < startPort + 12; port += 1) {
      try {
        await new Promise((resolve, reject) => {
          const onError = (err) => { proxyServer.off('listening', onListening); reject(err) }
          const onListening = () => { proxyServer.off('error', onError); resolve() }
          proxyServer.once('error', onError)
          proxyServer.once('listening', onListening)
          proxyServer.listen(port, '127.0.0.1')
        })
        return port
      } catch (err) {
        if (err.code !== 'EADDRINUSE') throw err
      }
    }
    return null
  }

  server.listen(runtime.port, runtime.host, () => {
    const { port } = server.address()
    const displayHost = runtime.host === '0.0.0.0' ? '127.0.0.1' : runtime.host
    const url = `http://${displayHost}:${port}`
    bridgeBaseUrl = `http://127.0.0.1:${port}`
    bindLoopbackProxy(freebuffProxyServer, freebuffProxyPort).then((proxyPort) => {
      if (proxyPort === null) {
        console.error(`[freebuff] no free proxy port near ${freebuffProxyPort}; provider not synced`)
        return
      }
      const providerBase = `http://127.0.0.1:${proxyPort}`
      freebuffProviderBase = providerBase
      if (freebuff.connected) {
        ;(async () => {
          try {
            await freebuff.pruneLegacyProvider()
            for (let attempt = 0; attempt < 30; attempt += 1) {
              if (await freebuff.readyToSync(providerBase).catch(() => false)) break
              await new Promise((r) => setTimeout(r, 100))
            }
          } catch (err) {
            console.error(`[freebuff] provider sync failed: ${err.message}`)
          }
        })()
      }
    }).catch((err) => console.error(`[freebuff] proxy listener failed: ${err.message}`))
    bindLoopbackProxy(qoderProxyServer, qoderProxyPort).then((proxyPort) => {
      if (proxyPort === null) {
        console.error(`[qoder] no free proxy port near ${qoderProxyPort}; provider not synced`)
        return
      }
      const providerBase = `http://127.0.0.1:${proxyPort}`
      qoderProviderBase = providerBase
      if (qoder.connected) {
        qoder.syncProvider(providerBase).catch((err) => {
          console.error(`[qoder] provider sync failed: ${err.message}`)
        })
      }
    }).catch((err) => console.error(`[qoder] proxy listener failed: ${err.message}`))
    if (lock.lockFile) {
      fsp.writeFile(lock.lockFile, JSON.stringify({ pid: process.pid, url, enginePid: proc?.child?.pid ?? null, startedAt: Date.now() }), 'utf8').catch(() => {})
    }
    console.log(`${BRIDGE_MARKER} listening on ${url}`)
  })

  const stopChild = (child) => {
    if (!child || child.killed) return
    try {
      if (IS_WIN) {
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref()
      } else {
        child.kill('SIGTERM')
      }
    } catch {}
  }
  const shutdown = () => {
    if (stopping) return
    stopping = true
    server.close()
    try { freebuffProxyServer.close() } catch {}
    try { qoderProxyServer.close() } catch {}
    stopChild(proc?.child)
    stopChild(wireproxyChild)
    stopChild(sshChild)
    try { engineRelay?.server?.close() } catch {}
    try { engineRelay = null } catch {}
    usageWriteNow()
    if (lock.lockFile) releaseBridgeLock(lock.lockFile)
    setTimeout(() => process.exit(0), 300).unref()
  }
  server.on('error', (err) => {
    if (stopping) return
    stopping = true
    console.error(`[egress-bridge] server error: ${err.message}`)
    try { freebuffProxyServer.close() } catch {}
    try { qoderProxyServer.close() } catch {}
    stopChild(proc?.child)
    stopChild(wireproxyChild)
    stopChild(sshChild)
    try { engineRelay?.server?.close() } catch {}
    if (lock.lockFile) releaseBridgeLock(lock.lockFile)
    process.exit(1)
  })
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  process.on('exit', () => { if (lock.lockFile) releaseBridgeLock(lock.lockFile) })
  watchEngine(proc)
}

const invokedDirectly = (() => {
  try {
    return !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  main().catch((err) => {
    console.error(`[egress-bridge] ${err.stack ?? err}`)
    process.exit(1)
  })
}
