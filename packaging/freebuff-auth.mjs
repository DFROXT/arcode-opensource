// arcode-open-source: Freebuff device login and local model proxy
//
// The Linux open-source build has no Windows freebuff.exe helper, but the
// renderer still ships the Freebuff sign-in dialog. This module implements the
// documented public Freebuff CLI login flow against freebuff.com plus a local
// OpenAI-compatible proxy that speaks the Freebuff free-session protocol, so
// "Sign in" works on Linux and registers a usable `freebuff` provider.
//
// Wire protocol verified against CodebuffAI/freebuff and freebuff2api:
//   POST https://freebuff.com/api/auth/cli/code          -> loginUrl, fingerprintHash, expiresAt
//   GET  https://freebuff.com/api/auth/cli/status        -> user.authToken once approved (401 while pending)
//   POST https://www.codebuff.com/api/v1/freebuff/session -> free session instanceId / remainingMs
//   POST https://www.codebuff.com/api/v1/agent-runs      -> runId
//   POST https://www.codebuff.com/api/v1/chat/completions -> OpenAI-compatible stream
//
// Zero dependencies. Runs under Node 22+ or Electron with ELECTRON_RUN_AS_NODE=1.

import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

const LOGIN_BASE = () => (process.env.ARCODE_FREEBUFF_BASE || 'https://freebuff.com').replace(/\/+$/, '')
const API_BASE = () => (process.env.ARCODE_FREEBUFF_API || 'https://www.codebuff.com').replace(/\/+$/, '')
const CATALOG_BASE = () => (process.env.ARCODE_FREEBUFF_CATALOG_BASE || 'https://raw.githubusercontent.com/CodebuffAI/freebuff/main/common/src/constants').replace(/\/+$/, '')

const SDK_USER_AGENT = 'ai-sdk/openai-compatible/0.0.0-test/codebuff'
const CLI_USER_AGENT = 'Bun/1.3.14'
const CLI_SYSTEM_MARKER = 'You are Buffy, the coding agent behind Codebuff.'
const CLI_SYSTEM_MARKER_PHRASE = 'You are Buffy, the coding agent behind Codebuff.'
const CLIENT_ENV = 'v1;in=0;out=0;tp=none;term=1;ct=1;sz=0x0;ci=0;ssh=0;l=0;p=na;g=na;osc=na'
const CATALOG_AGENT_ID = 'base3-free-catalog'
const SESSION_GATE_STATUSES = new Set([409, 410, 428])
const SESSION_GATE_ERRORS = [
  'waiting_room_required',
  'session_expired',
  'session_superseded',
  'session_not_found',
  'session_model_mismatch',
  'session_ended',
]

function isSessionGatePayload(status, text) {
  if (!SESSION_GATE_STATUSES.has(status)) return false
  const lower = String(text ?? '').toLowerCase()
  return SESSION_GATE_ERRORS.some((code) => lower.includes(code))
}
const SIGNATURE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'lookup_agent_info',
      description: 'Protocol compatibility marker. Do not call this function.',
      parameters: {
        type: 'object',
        properties: { agentId: { type: 'string', description: 'Agent ID (short local or full published format)' } },
        required: ['agentId'],
        description: 'Retrieve information about an agent by ID',
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'decide',
      description: 'Protocol compatibility marker. Do not call this function.',
      parameters: { type: 'object', properties: {} },
    },
  },
]
// Catalog mode (base3-free-catalog) uses opaque per-account `fbm1.` handles.
// Model IDs exposed to OpenCode are readable slugs derived from displayName;
// the proxy maps them back to the handle from the latest catalog fetch.
function slug(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

function emptyCatalog() {
  return { fetchId: null, fetchedAt: 0, models: {}, handles: {} }
}

function buildCatalog(payload) {
  const models = {}
  const handles = {}
  for (const row of payload?.rows ?? []) {
    if (!row?.handle || row.access === 'locked') continue
    // OpenCode sees exactly one readable id per catalog row; opaque keys and
    // handles stay in `handles` for upstream lookups only.
    let id = slug(row.displayName) || row.key
    if (!id || models[id]) id = row.key || `${id}-${row.key ?? ''}`
    if (!id || models[id]) continue
    models[id] = {
      name: row.displayName ?? id,
      capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
      limit: { context: row.contextWindow ?? 200000, output: 64000 },
    }
    handles[id] = row.handle
    if (row.key) handles[row.key] = row.handle
    handles[row.handle] = row.handle
  }
  return { fetchId: payload?.fetchId ?? null, fetchedAt: Date.now(), models, handles }
}

// The catalog fetch must be repeated on every admission so the server does
// not reject the session with freebuff_catalog_stale.
async function currentCatalog(request, headers) {
  const res = await request(`${API_BASE()}/api/v1/freebuff/models`, {
    headers: {
      ...headers,
      'x-freebuff-catalog-protocol': '1',
      'x-freebuff-client': 'cli',
    },
    timeoutMs: 15000,
  })
  if (res.status < 200 || res.status >= 300 || !res.json?.rows?.length) return null
  return buildCatalog(res.json)
}

// --- proxy-aware HTTP client (Node 22 global fetch ignores HTTP_PROXY) --------

function shouldProxy(target, env = process.env) {
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy
  if (!proxy) return null
  const noProxy = (env.NO_PROXY || env.no_proxy || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  const host = target.hostname.toLowerCase()
  if (noProxy.includes(host) || noProxy.includes('*')) return null
  for (const entry of noProxy) {
    if (entry.startsWith('.')) {
      if (host.endsWith(entry) || host === entry.slice(1)) return null
    } else if (entry.startsWith('*.')) {
      if (host.endsWith(entry.slice(1))) return null
    }
  }
  try {
    return new URL(proxy)
  } catch {
    return null
  }
}

function connectTunnel(proxy, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: proxy.username ? { 'Proxy-Authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}` } : {},
      timeout: timeoutMs,
    })
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        reject(new Error(`proxy CONNECT failed (${res.statusCode})`))
        return
      }
      const tlsSocket = tls.connect({ socket, servername: targetHost })
      tlsSocket.once('secureConnect', () => resolve(tlsSocket))
      tlsSocket.once('error', reject)
    })
    req.once('timeout', () => req.destroy(new Error('proxy CONNECT timed out')))
    req.once('error', reject)
    req.end()
  })
}

export function freebuffConfigPath(env = process.env) {
  if (env.OPENCODE_CONFIG && path.isAbsolute(env.OPENCODE_CONFIG)) return env.OPENCODE_CONFIG
  const base = env.ARCODE_XDG_CONFIG || env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(base, 'opencode', 'opencode.json')
}

export function freebuffConfigPathFromProcess() {
  return freebuffConfigPath(process.env)
}

export function nodeRequest(urlString, { method = 'GET', headers = {}, body, timeoutMs = 20000 } = {}) {
  return new Promise(async (resolve, reject) => {
    let url
    try {
      url = new URL(urlString)
    } catch (err) {
      reject(err)
      return
    }
    const isHttps = url.protocol === 'https:'
    const port = Number(url.port) || (isHttps ? 443 : 80)
    const proxy = isHttps ? shouldProxy(url) : null
    let createConnection
    if (proxy) {
      try {
        const socket = await connectTunnel(proxy, url.hostname, port, timeoutMs)
        createConnection = () => socket
      } catch (err) {
        reject(err)
        return
      }
    }
    const transport = isHttps ? https : http
    const req = transport.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port,
      path: url.pathname + url.search,
      method,
      headers,
      createConnection,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json })
      })
      res.on('error', reject)
    })
    req.once('timeout', () => req.destroy(new Error(`request timed out after ${timeoutMs}ms`)))
    req.once('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function resolveOpencodeConfigPath() {
  return freebuffConfigPath()
}

async function fetchCatalog(request, authHeaders) {
  const res = await request(`${API_BASE()}/api/v1/freebuff/models`, {
    headers: {
      ...authHeaders,
      'user-agent': CLI_USER_AGENT,
      'x-freebuff-catalog-protocol': '1',
      'x-freebuff-client': 'cli',
    },
    timeoutMs: 15000,
  })
  if (res.status < 200 || res.status >= 300 || !res.json?.rows?.length) return null
  return buildCatalog(res.json)
}

function injectCliSystemMarker(payload) {
  const messages = payload.messages
  if (!Array.isArray(messages)) return
  const has = messages.some((m) => {
    if (!m || typeof m !== 'object' || m.role !== 'system') return false
    if (typeof m.content === 'string') return m.content.includes(CLI_SYSTEM_MARKER_PHRASE)
    return Array.isArray(m.content) && m.content.some((p) => p && typeof p.text === 'string' && p.text.includes(CLI_SYSTEM_MARKER_PHRASE))
  })
  if (has) return
  const idx = messages.findIndex((m) => m && typeof m === 'object' && m.role === 'system')
  if (idx === -1) {
    messages.unshift({ role: 'system', content: CLI_SYSTEM_MARKER })
    return
  }
  const msg = messages[idx]
  if (typeof msg.content === 'string') msg.content = `${CLI_SYSTEM_MARKER}\n\n${msg.content}`
  else if (Array.isArray(msg.content)) msg.content = [{ type: 'text', text: CLI_SYSTEM_MARKER }, ...msg.content]
  else msg.content = CLI_SYSTEM_MARKER
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    ...extraHeaders,
  })
  res.end(payload)
}

// --- service -----------------------------------------------------------------

export function createFreebuffService({ stateDir, log = () => {}, transport = nodeRequest, onProviderUpdate = () => {} } = {}) {
  const stateFile = path.join(stateDir, 'arcode-freebuff.json')
  let state = { fingerprintId: null, pending: null, auth: null, catalog: emptyCatalog(), session: null, quotaAt: 0, quota: null }
  let sessionPromise = null
  let runs = new Map()
  let catalog = []

  const request = (url, opts = {}) => {
    const headers = { accept: 'application/json', ...(opts.headers ?? {}) }
    if (opts.body !== undefined && typeof opts.body === 'object') {
      headers['content-type'] = 'application/json'
      return transport(url, { ...opts, headers, body: JSON.stringify(opts.body) })
    }
    return transport(url, { ...opts, headers })
  }

  async function load() {
    try {
      const saved = JSON.parse(await fsp.readFile(stateFile, 'utf8'))
      state = {
        ...state,
        fingerprintId: saved.fingerprintId ?? null,
        pending: saved.pending ?? null,
        auth: saved.auth ?? null,
        catalog: saved.catalog?.fetchId && saved.catalog?.handles ? saved.catalog : emptyCatalog(),
        quota: saved.quota ?? null,
        quotaAt: saved.quotaAt ?? 0,
      }
    } catch {}
    if (!state.fingerprintId) {
      state.fingerprintId = `codebuff-cli-${crypto.randomBytes(12).toString('hex')}`
      await save()
    }
    return state
  }

  async function save() {
    await fsp.mkdir(path.dirname(stateFile), { recursive: true })
    await fsp.writeFile(stateFile, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
    try { await fsp.chmod(stateFile, 0o600) } catch {}
  }

  const authHeaders = () => ({
    authorization: `Bearer ${state.auth.authToken}`,
    'user-agent': CLI_USER_AGENT,
    ...(state.auth.id ? { 'x-freebuff-acting-user-id': state.auth.id } : {}),
  })

  const catalogHeaders = () => ({
    ...authHeaders(),
    'x-freebuff-catalog-protocol': '1',
    ...(state.catalog.fetchId ? { 'x-freebuff-catalog-fetch': state.catalog.fetchId } : {}),
  })

  async function refreshCatalog() {
    if (!state.auth?.authToken) return false
    try {
      const next = await fetchCatalog(request, authHeaders())
      if (!next) return false
      state.catalog = next
      catalog = Object.keys(next.models)
      state.session = null
      await save()
      return true
    } catch (err) {
      log(`catalog refresh failed: ${err.message}`)
      return false
    }
  }

  async function ensureCatalog() {
    if (!state.auth?.authToken) return false
    if (state.catalog.fetchId && Date.now() - state.catalog.fetchedAt < 30 * 60000 && Object.keys(state.catalog.models).length > 0) {
      catalog = Object.keys(state.catalog.models)
      return true
    }
    return refreshCatalog()
  }

  // Remove stale provider entries left by previous bridge versions that
  // registered opaque row keys alongside the readable model ids.
  async function pruneLegacyProvider() {
    const cfgPath = resolveOpencodeConfigPath()
    try {
      const cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8'))
      const legacy = cfg?.providers?.freebuff
      if (!legacy?.models) return false
      const cleaned = {}
      for (const [id, model] of Object.entries(legacy.models)) {
        if (state.catalog.models[id]) cleaned[id] = model
      }
      if (Object.keys(cleaned).length === Object.keys(legacy.models).length) return false
      cfg.providers.freebuff.models = cleaned
      const tmp = `${cfgPath}.arcode-${process.pid}-${Date.now()}.tmp`
      await fsp.writeFile(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
      await fsp.rename(tmp, cfgPath)
      state.syncedAt = 0
      await save()
      onProviderUpdate(cfgPath)
      return true
    } catch {
      return false
    }
  }

  async function readyToSync(baseURL) {
    if (!state.auth?.authToken) return false
    if (Object.keys(state.catalog.models).length === 0) {
      if (!(await refreshCatalog())) return false
    }
    const cfgPath = resolveOpencodeConfigPath()
    if (state.syncedBase === baseURL && state.syncedPath === cfgPath && state.catalog.fetchedAt > 0) return true
    return syncProvider(baseURL)
  }

  async function syncProvider(baseURL) {
    if (!state.auth?.authToken) return false
    const cfgPath = resolveOpencodeConfigPath()
    if (state.syncedBase === baseURL && state.syncedPath === cfgPath && state.catalog.fetchedAt > 0) {
      catalog = Object.keys(state.catalog.models)
      return true
    }
    if (Object.keys(state.catalog.models).length === 0) {
      if (!(await refreshCatalog())) return false
    }
    log(`[freebuff] syncProvider base=${baseURL} catalog=${Object.keys(state.catalog.models).length} synced=${state.syncedBase}`)
    try {
      let cfg = {}
      try { cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8')) } catch {}
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {}
      cfg.providers = cfg.providers && typeof cfg.providers === 'object' ? cfg.providers : {}
      const models = state.catalog.models
      const desiredBase = `${baseURL.replace(/\/+$/, '')}/freebuff/v1`
      const existing = cfg.providers.freebuff
      // Compare before replacing: rewriting identical config on every bridge
      // start would trigger an unnecessary engine restart and briefly make
      // the engine answer 503 while shutting down.
      if (existing?.settings?.baseURL === desiredBase
        && existing?.settings?.apiKey === 'arcode-local'
        && JSON.stringify(Object.keys(existing.models ?? {})) === JSON.stringify(Object.keys(models))) {
        catalog = Object.keys(models)
        const changed = state.syncedBase !== baseURL || state.syncedPath !== cfgPath
        state.syncedAt = state.syncedAt || Date.now()
        state.syncedBase = baseURL
        state.syncedPath = cfgPath
        if (changed) await save()
        return true
      }
      // Replacing the whole entry purges stale model ids written by older
      // bridge versions, so the model picker does not show duplicates.
      cfg.providers.freebuff = {
        name: 'Freebuff',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: desiredBase, apiKey: 'arcode-local' },
        models,
      }
      await fsp.mkdir(path.dirname(cfgPath), { recursive: true })
      const tmp = `${cfgPath}.arcode-${process.pid}-${Date.now()}.tmp`
      await fsp.writeFile(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
      await fsp.rename(tmp, cfgPath)
      catalog = Object.keys(models)
      state.syncedAt = Date.now()
      state.syncedBase = baseURL
      state.syncedPath = cfgPath
      await save()
      onProviderUpdate(cfgPath)
      return true
    } catch (err) {
      log(`[freebuff] failed to write ${cfgPath}: ${err.message}`)
      return false
    }
  }

  async function removeProvider() {
    const cfgPath = resolveOpencodeConfigPath()
    try {
      const cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8'))
      if (!cfg?.providers?.freebuff) return true
      delete cfg.providers.freebuff
      const tmp = `${cfgPath}.arcode-${process.pid}-${Date.now()}.tmp`
      await fsp.writeFile(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
      await fsp.rename(tmp, cfgPath)
      onProviderUpdate(cfgPath)
    } catch (err) {
      log(`[freebuff] failed to remove provider: ${err.message}`)
    }
    return true
  }

  async function start() {
    await load()
    try {
      const res = await request(`${LOGIN_BASE()}/api/auth/cli/code`, {
        method: 'POST',
        body: { fingerprintId: state.fingerprintId },
        timeoutMs: 15000,
      })
      const data = res.json
      if (res.status < 200 || res.status >= 300 || !data?.loginUrl || !data?.fingerprintHash || !data?.expiresAt) {
        return { ok: false, error: data?.error || data?.message || `Freebuff login code failed (HTTP ${res.status})` }
      }
      state.pending = {
        fingerprintHash: data.fingerprintHash,
        expiresAt: Number(data.expiresAt),
        loginUrl: data.loginUrl,
      }
      await save()
      return { ok: true, loginUrl: data.loginUrl }
    } catch (err) {
      return { ok: false, error: `Freebuff login code failed: ${err.message}` }
    }
  }

  async function status(baseURL) {
    await load()
    if (!state.pending) {
      if (state.auth?.authToken) return { ok: true, status: 'connected', email: state.auth.email ?? null, providerWritten: true }
      return { ok: true, status: 'idle' }
    }
    const pending = state.pending
    if (pending.expiresAt && Date.now() > pending.expiresAt) {
      state.pending = null
      await save()
      return { ok: true, status: 'expired' }
    }
    let res
    try {
      const q = new URLSearchParams({
        fingerprintId: state.fingerprintId,
        fingerprintHash: pending.fingerprintHash,
        expiresAt: String(pending.expiresAt),
      })
      res = await request(`${LOGIN_BASE()}/api/auth/cli/status?${q}`, { timeoutMs: 25000 })
    } catch {
      // Transient network failure: keep polling (renderer tolerates 5 errors).
      return { ok: true, status: 'pending' }
    }
    if (res.status === 401) return { ok: true, status: 'pending' }
    const user = res.json?.user
    if (res.status >= 200 && res.status < 300 && user?.authToken) {
      state.auth = {
        id: user.id ?? null,
        name: user.name ?? null,
        email: user.email ?? null,
        authToken: user.authToken,
        fingerprintId: state.fingerprintId,
        fingerprintHash: pending.fingerprintHash,
      }
      state.pending = null
      state.session = null
      state.quota = null
      state.quotaAt = 0
      await save()
      const catalogOk = await refreshCatalog()
      const providerWritten = catalogOk ? await syncProvider(baseURL) : false
      log(`[freebuff] signed in as ${state.auth.email ?? 'account'} (provider: ${providerWritten ? 'written' : 'failed'})`)
      return { ok: true, status: 'connected', email: state.auth.email ?? null, providerWritten }
    }
    if (/expired/i.test(res.json?.error ?? '')) {
      state.pending = null
      await save()
      return { ok: true, status: 'expired' }
    }
    if (res.status >= 500) return { ok: true, status: 'pending' }
    return { ok: true, status: 'pending' }
  }

  async function info() {
    await load()
    if (!state.auth?.authToken) return { connected: false }
    const quota = Date.now() - state.quotaAt < 60000 ? state.quota : await fetchQuota()
    return { connected: true, email: state.auth.email ?? null, quota: quota ?? undefined }
  }

  async function fetchQuota() {
    try {
      const headers = authHeaders()
      headers['x-freebuff-include-unused-rate-limits'] = '1'
      const res = await request(`${API_BASE()}/api/v1/freebuff/session`, { headers, timeoutMs: 6000 })
      if (res.status !== 200 || !res.json) return null
      const s = res.json
      const daily = s.freebucks?.daily
      const hours = (value) => typeof value === 'number' && Number.isFinite(value) ? value / 5 : null
      const hoursRemaining = hours(daily?.remaining)
      const hoursUsed = hours(daily?.spent)
      const quota = {
        hoursRemaining,
        hoursLimit: hours(daily?.limit) ?? (hoursRemaining !== null && hoursUsed !== null ? hoursRemaining + hoursUsed : null),
        hoursUsed,
        resetAt: daily?.resetAt ?? s.freeWindows?.dayResetAt ?? null,
        freeWindowsDayLimit: s.freeWindows?.dayLimit ?? null,
        freeWindowsDayUsed: s.freeWindows?.dayUsed ?? null,
        sessionStatus: s.status === 'banned' || s.status === 'country_blocked' ? 'banned' : s.status ?? null,
        sessionRemainingMs: s.status === 'active' && typeof s.remainingMs === 'number' ? s.remainingMs : null,
        dailyNote: daily?.note ?? null,
      }
      state.quota = quota
      state.quotaAt = Date.now()
      await save()
      return quota
    } catch {
      return null
    }
  }

  async function logout() {
    await load()
    const auth = state.auth
    if (auth?.authToken) {
      try {
        await request(`${LOGIN_BASE()}/api/auth/cli/logout`, {
          method: 'POST',
          headers: { authorization: `Bearer ${auth.authToken}` },
          body: { userId: auth.id, fingerprintId: auth.fingerprintId, fingerprintHash: auth.fingerprintHash },
          timeoutMs: 8000,
        })
      } catch {}
    }
    state.auth = null
    state.pending = null
    state.session = null
    state.catalog = emptyCatalog()
    catalog = []
    state.quota = null
    state.quotaAt = 0
    await save()
    await removeProvider()
    return { ok: true }
  }

  // --- free session / run / chat proxy ---------------------------------------

  async function ensureSession(model, signal) {
    if (sessionPromise) return sessionPromise
    sessionPromise = (async () => {
      let s = state.session
      if (s?.status === 'active' && s.model === model && (!s.expiresAt || Date.now() < s.expiresAt - 5000)) {
        return { instanceId: s.instanceId, handle: s.model }
      }
      if (s?.status === 'queued' && s.instanceId && Date.now() < (s.pollAt ?? 0)) {
        const err = new Error(`Freebuff waiting room: position ${s.position ?? '?'} of ${s.queueDepth ?? '?'}`)
        err.status = 503
        err.retryAfter = Math.max(1, Math.ceil(((s.pollAt - Date.now()) / 1000)))
        throw err
      }
      const headers = catalogHeaders()
      // The catalog snapshot may have been refreshed since the handle was
      // resolved; always pair the handle with its own fetchId.
      if (state.catalog.fetchId) headers['x-freebuff-catalog-fetch'] = state.catalog.fetchId
      if (model) headers['x-freebuff-model'] = model
      // Full snapshot includes freebucks/freeWindows for the account dialog.
      headers['x-freebuff-include-unused-rate-limits'] = '1'
      headers['x-freebuff-wallet-spend-limit'] = 'session'
      headers['x-fb-timezone'] = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      headers['x-freebuff-env'] = CLIENT_ENV
      headers['x-freebuff-client-version'] = '0.0.0-test'
      const method = s?.status === 'queued' && s.instanceId ? 'GET' : 'POST'
      const path = method === 'GET' ? '/api/v1/freebuff/session' : '/api/v1/freebuff/session/admission'
      if (method === 'GET') {
        headers['x-freebuff-instance-id'] = s.instanceId
      }
      let res = await request(`${API_BASE()}${path}`, { method, headers, timeoutMs: 30000 })
      if (method === 'POST' && (res.status === 404 || res.status === 405)) {
        res = await request(`${API_BASE()}/api/v1/freebuff/session`, { method, headers, timeoutMs: 30000 })
      }
      // Admission rejects a model from an older catalog snapshot, so the
      // fetchId is always sent together with the current list.
      if (res.status === 409 && /catalog_stale/.test(res.json?.error ?? '')) {
        const fresh = await currentCatalog(request, catalogHeaders())
        if (fresh) {
          state.catalog = fresh
          catalog = Object.keys(fresh.models)
          await save()
          headers['x-freebuff-catalog-fetch'] = fresh.fetchId
          res = await request(`${API_BASE()}${path}`, { method, headers, timeoutMs: 30000 })
        }
      }
      const data = res.json ?? {}
      const status = String(data.status ?? '')
      if (status === 'model_locked' && data.currentModel) {
        // The account has one active one-hour session pinned to another model;
        // refresh the catalog and bind to that model instead of failing the chat.
        const fresh = await currentCatalog(request, catalogHeaders())
        if (fresh) {
          state.catalog = fresh
          catalog = Object.keys(fresh.models)
          await save()
        }
        // currentModel may be a row key ("m-...") rather than a callable
        // handle ("fbm1...."); always resolve it through the fresh catalog
        // handles map so chat requests don't carry an invalid model id.
        const lockedHandle = fresh?.handles?.[data.currentModel] ?? data.currentModel
        state.session = { status: 'active', model: lockedHandle, instanceId: null, expiresAt: 0 }
        await save()
        return { instanceId: null, handle: lockedHandle }
      }
      if (status === 'active' && data.instanceId) {
        state.session = {
          status: 'active', model, instanceId: data.instanceId,
          expiresAt: data.expiresAt ? Date.parse(data.expiresAt) || 0 : 0,
        }
        await save()
        return { instanceId: data.instanceId, handle: model }
      }
      if (status === 'queued' && data.instanceId) {
        const delay = Math.min(Math.max(Number(data.estimatedWaitMs) || 5000, 1000), 5000)
        state.session = {
          status: 'queued', model, instanceId: data.instanceId, pollAt: Date.now() + delay,
          position: data.position, queueDepth: data.queueDepth,
        }
        const err = new Error(`Freebuff waiting room: position ${data.position ?? '?'} of ${data.queueDepth ?? '?'}`)
        err.status = 503
        err.retryAfter = Math.max(1, Math.ceil(delay / 1000))
        throw err
      }
      state.session = { status: status || 'unknown' }
      const err = new Error(`Freebuff session unavailable: ${status || res.status}${data.message ? ` (${data.message})` : ''}`)
      err.status = status === 'banned' || status === 'country_blocked' ? 403 : res.status >= 400 ? res.status : 503
      throw err
    })()
    try {
      return await sessionPromise
    } finally {
      sessionPromise = null
    }
  }

  async function acquireRun(agentId) {
    const key = `${state.auth.authToken}\0${agentId}`
    const cached = runs.get(key)
    if (cached && Date.now() - cached.startedAt < 6 * 3600000) return cached.runId
    const res = await request(`${API_BASE()}/api/v1/agent-runs`, {
      method: 'POST',
      headers: authHeaders(),
      body: { action: 'START', agentId, ancestorRunIds: [] },
      timeoutMs: 20000,
    })
    const runId = res.json?.runId
    if (res.status < 200 || res.status >= 300 || !runId) {
      throw new Error(`Freebuff run start failed (HTTP ${res.status})`)
    }
    runs.set(key, { runId, startedAt: Date.now() })
    return runId
  }

  function invalidateRun(agentId) {
    runs.delete(`${state.auth.authToken}\0${agentId}`)
  }

  function readBody(req, maxBytes = 16 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (c) => {
        const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c)
        size += chunk.length
        if (size > maxBytes) { reject(new Error('body too large')); req.destroy(); return }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
  }

  function upstreamToClient(upstream, res) {
    const headers = {}
    for (const [k, v] of Object.entries(upstream.headers ?? {})) {
      const lower = k.toLowerCase()
      if (['content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive'].includes(lower)) continue
      headers[k] = v
    }
    res.writeHead(upstream.statusCode ?? upstream.status ?? 502, headers)
    if (typeof upstream.pipe === 'function') upstream.pipe(res)
    else if (upstream.body) upstream.body.pipe(res)
    else res.end(upstream.text ?? '')
  }

  function sendBufferedUpstream(res, result) {
    const payload = Buffer.from(result.text ?? '', 'utf8')
    const headers = {}
    for (const [k, v] of Object.entries(result.headers ?? {})) {
      const lower = k.toLowerCase()
      if (['content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive'].includes(lower)) continue
      headers[k] = v
    }
    headers['content-length'] = payload.length
    res.writeHead(result.status ?? 502, headers)
    res.end(payload)
  }

  // Stream the upstream chat response directly through node's HTTP client.
  // Session-gate statuses (409/410/428) are buffered so the caller can inspect
  // the error and re-admit the free session before retrying.
  function streamUpstream(urlString, { method = 'POST', headers = {}, body } = {}, res) {
    return new Promise((resolve, reject) => {
      let url
      try { url = new URL(urlString) } catch (err) { reject(err); return }
      const isHttps = url.protocol === 'https:'
      const port = Number(url.port) || (isHttps ? 443 : 80)
      const proxy = isHttps ? shouldProxy(url) : null
      const finish = (createConnection) => {
        const transport = isHttps ? https : http
        const req = transport.request({
          protocol: url.protocol,
          hostname: url.hostname,
          port,
          path: url.pathname + url.search,
          method,
          headers,
          createConnection,
          timeout: 15 * 60 * 1000,
        }, (upstream) => {
          const status = upstream.statusCode ?? 0
          if (SESSION_GATE_STATUSES.has(status)) {
            const chunks = []
            upstream.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
            upstream.on('end', () => resolve({
              status,
              headers: upstream.headers ?? {},
              text: Buffer.concat(chunks).toString('utf8'),
            }))
            upstream.on('error', reject)
            return
          }
          upstreamToClient(upstream, res)
          upstream.on('end', () => resolve({ status }))
          upstream.on('error', reject)
        })
        req.once('error', reject)
        if (body !== undefined) req.write(body)
        req.end()
      }
      if (proxy) {
        connectTunnel(proxy, url.hostname, port, 20000).then((socket) => finish(() => socket)).catch(reject)
      } else {
        finish(undefined)
      }
    })
  }

  async function handleProxy(req, res) {
    await load()
    if (!state.auth?.authToken) {
      sendJson(res, 401, { error: { message: 'Freebuff sign-in required', type: 'authentication_error' } })
      return
    }
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    if (pathname === '/freebuff/v1/models' && req.method === 'GET') {
      sendJson(res, 200, {
        object: 'list',
        data: catalog.map((id) => ({ id, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'freebuff' })),
      })
      return
    }
    if (pathname !== '/freebuff/v1/chat/completions' || req.method !== 'POST') {
      sendJson(res, 404, { error: { message: `Unknown Freebuff proxy route: ${pathname}`, type: 'invalid_request_error' } })
      return
    }
    let raw
    try { raw = await readBody(req) } catch {
      sendJson(res, 413, { error: { message: 'request body too large', type: 'invalid_request_error' } })
      return
    }
    const payload = safeJson(raw)
    if (!payload || typeof payload !== 'object') {
      sendJson(res, 400, { error: { message: 'request body must be JSON', type: 'invalid_request_error' } })
      return
    }
    const rawModel = typeof payload.model === 'string' ? payload.model.trim() : ''
    const model = rawModel.startsWith('freebuff/') ? rawModel.slice('freebuff/'.length) : rawModel
    let handle = state.catalog.handles[model]
    if (!handle) {
      await refreshCatalog()
      handle = state.catalog.handles[model]
    }
    if (!handle) {
      sendJson(res, 400, { error: { message: `unsupported Freebuff model "${rawModel}"`, type: 'invalid_request_error', code: 'model_not_found' } })
      return
    }

    let session
    try {
      session = await ensureSession(handle)
    } catch (err) {
      sendJson(res, err.status ?? 503, { error: { message: err.message, type: 'upstream_error' } }, err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {})
      return
    }

    const buildBody = (effectiveHandle, instanceId, runId) => {
      const body = { ...payload, model: effectiveHandle }
      body.messages = Array.isArray(payload.messages)
        ? payload.messages.map((m) => m && typeof m === 'object' ? { ...m } : m)
        : payload.messages
      body.codebuff_metadata = {
        ...(body.codebuff_metadata && typeof body.codebuff_metadata === 'object' ? body.codebuff_metadata : {}),
        run_id: runId,
        client_id: Math.random().toString(36).slice(2, 15),
        cost_mode: 'free',
        freebuff_multi_session: '1',
        surface: 'cli',
        freebuff_client_env: CLIENT_ENV,
        trace_session_id: crypto.randomUUID(),
        llm_step_number: '1',
        ...(instanceId ? { freebuff_instance_id: instanceId } : {}),
      }
      if (body.provider === undefined) body.provider = { data_collection: 'deny' }
      const tools = Array.isArray(body.tools) ? [...body.tools] : []
      for (const sig of SIGNATURE_TOOLS) {
        if (!tools.some((t) => t?.function?.name === sig.function.name)) tools.push(sig)
      }
      body.tools = tools
      injectCliSystemMarker(body)
      return body
    }

    const sendChat = async (currentSession) => {
      const { instanceId, handle: sessionHandle } = currentSession
      const effectiveHandle = sessionHandle || handle
      let runId
      try {
        runId = await acquireRun(CATALOG_AGENT_ID)
      } catch (err) {
        sendJson(res, 502, { error: { message: err.message, type: 'upstream_error' } })
        return null
      }
      const body = buildBody(effectiveHandle, instanceId, runId)
      const result = await streamUpstream(`${API_BASE()}/api/v1/chat/completions`, {
        headers: {
          ...catalogHeaders(),
          'user-agent': SDK_USER_AGENT,
          'x-freebuff-model': effectiveHandle,
          ...(instanceId ? { 'x-freebuff-instance-id': instanceId } : {}),
          'x-freebuff-sse-gzip-recovery': '1',
          accept: '*/*',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      }, res)
      return { result }
    }

    let retried = false
    let current = session
    while (true) {
      let sent
      try {
        sent = await sendChat(current)
      } catch (err) {
        if (res.headersSent) { try { res.end() } catch {}; return }
        sendJson(res, 502, { error: { message: `Freebuff upstream failed: ${err.message}`, type: 'server_error' } })
        return
      }
      if (!sent) return
      const { result } = sent
      if (result?.text !== undefined && isSessionGatePayload(result.status, result.text)) {
        if (!retried) {
          retried = true
          log(`[freebuff] chat session gate (HTTP ${result.status}); re-admitting session`)
          state.session = null
          invalidateRun(CATALOG_AGENT_ID)
          await save()
          try {
            current = await ensureSession(handle)
          } catch (err) {
            sendJson(res, err.status ?? 503, { error: { message: err.message, type: 'upstream_error' } }, err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {})
            return
          }
          continue
        }
        // The retry hit the session gate again: preserve the upstream error.
        sendBufferedUpstream(res, result)
        return
      }
      if (result?.text !== undefined) sendBufferedUpstream(res, result)
      return
    }
  }

  return {
    load,
    start,
    status,
    info,
    logout,
    ensureCatalog,
    pruneLegacyProvider,
    readyToSync,
    syncProvider,
    handleProxy,
    get connected() { return !!state.auth?.authToken },
    get models() { return catalog },
  }
}
