// arcode-open-source: Qoder device login, usage and local model proxy
//
// The stock OpenCode CLI has no Qoder integration and the Linux open-source
// build has no fork engine, so the renderer's Qoder sign-in dialog gets an
// engine 404. This service adapts the vendored MIT Magpie Qoder plugin
// (qoder-protocol.mjs) to the renderer's integration/credential routes and
// exposes it as a normal OpenAI-compatible provider through the bridge.
//
// Zero dependencies. Runs under Node 22+ or Electron with ELECTRON_RUN_AS_NODE=1.

import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const QODER_ID = 'qoder'
const QODER_CREDENTIAL_ID = 'qoder-cli'
const SIGN_IN_TIMEOUT_MS = 15 * 60 * 1000
const USAGE_TTL_MS = 30000
const USAGE_FAIL_TTL_MS = 10000
const MAX_PROXY_BODY_BYTES = 32 * 1024 * 1024
const HOP_BY_HOP = new Set([
  'content-length',
  'content-encoding',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
])

export function qoderConfigPath(env = process.env) {
  if (env.OPENCODE_CONFIG && path.isAbsolute(env.OPENCODE_CONFIG)) return env.OPENCODE_CONFIG
  const base = env.ARCODE_XDG_CONFIG || env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(base, 'opencode', 'opencode.json')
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

function safeJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function normalizeQoderAuth(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const { type: _type, provider: _provider, ...rest } = raw
  if (!rest.access) return null
  return {
    ...rest,
    type: 'oauth',
    access: String(rest.access),
    refresh: String(rest.refresh ?? ''),
    expires: Number.isFinite(Number(rest.expires)) ? Number(rest.expires) : 0,
    uid: rest.uid != null ? String(rest.uid) : '',
  }
}

function accountLabel(auth) {
  if (!auth) return 'Qoder'
  return String(auth.cardName || auth.email || auth.name || auth.accountId || auth.uid || 'Qoder')
}

function selectSignInMethod(plugin) {
  const methods = Array.isArray(plugin?.auth?.methods) ? plugin.auth.methods : []
  return methods.find((m) => m && m.type === 'oauth' && (!Array.isArray(m.prompts) || m.prompts.length === 0)
    && typeof m.authorize === 'function')
    ?? methods.find((m) => m && typeof m.authorize === 'function' && (!Array.isArray(m.prompts) || m.prompts.length === 0))
    ?? null
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function clampPercent(value) {
  return Math.min(100, Math.max(0, value))
}

function convertUsage(raw) {
  if (!raw || typeof raw !== 'object') return null
  const windows = Array.isArray(raw.windows) ? raw.windows.filter((w) => w && typeof w === 'object') : []
  if (windows.length === 0) return null
  const w = windows.find((entry) => !entry.aside) ?? windows[0]
  const rawPercent = finiteNumber(w.used)
  let total = finiteNumber(w.limit)
  let used = finiteNumber(w.amount)

  if (total === null) {
    if (used !== null) total = used
    else if (rawPercent !== null) {
      total = 100
      used = clampPercent(rawPercent)
    } else total = 0
  }
  if (total < 0) total = 0
  if (used === null) {
    used = rawPercent !== null && total > 0
      ? (total * clampPercent(rawPercent)) / 100
      : 0
  }
  used = Math.min(Math.max(used, 0), total)
  const remaining = Math.max(0, total - used)

  let percentage = null
  if (rawPercent !== null) percentage = Math.round(clampPercent(rawPercent) * 10) / 10
  else if (total > 0) percentage = Math.round((used / total) * 1000) / 10

  const exceeded = raw.isQuotaExceeded === true
    || raw.is_quota_exceeded === true
    || w.isQuotaExceeded === true
    || w.is_quota_exceeded === true
    || w.exceeded === true
    || (percentage !== null && percentage >= 100)
    || total === 0

  return {
    used,
    remaining,
    total,
    percentage,
    isQuotaExceeded: !!exceeded,
  }
}

function toEngineModel(model, fallbackKey) {
  const source = model && typeof model === 'object' ? model : {}
  const caps = source.capabilities && typeof source.capabilities === 'object' ? source.capabilities : {}
  const modalities = source.modalities && typeof source.modalities === 'object' ? source.modalities : {}
  const defaultKinds = ['text', 'image', 'audio', 'video', 'pdf']
  const listFrom = (value, fallback) => {
    if (Array.isArray(value)) {
      const list = value.map((v) => String(v)).filter(Boolean)
      if (list.length) return list
    } else if (value && typeof value === 'object') {
      const list = defaultKinds.filter((kind) => value[kind] === true)
      if (list.length) return list
      const extra = Object.keys(value).filter((kind) => value[kind] === true)
      if (extra.length) return extra
    }
    return fallback
  }
  const input = listFrom(caps.input ?? modalities.input, ['text'])
  const output = listFrom(caps.output ?? modalities.output, ['text'])
  const tools = typeof caps.tools === 'boolean'
    ? caps.tools
    : typeof caps.toolcall === 'boolean'
      ? caps.toolcall
      : typeof source.tool_call === 'boolean'
        ? source.tool_call
        : true
  const context = finiteNumber(source.limit?.context) ?? finiteNumber(source.context) ?? 0
  const outputLimit = finiteNumber(source.limit?.output) ?? 0
  return {
    name: String(source.name ?? source.id ?? fallbackKey),
    capabilities: { tools, input, output },
    limit: {
      context: Math.max(0, Math.trunc(context)),
      output: Math.max(0, Math.trunc(outputLimit)),
    },
  }
}

function sameModels(a, b) {
  const aKeys = Object.keys(a && typeof a === 'object' ? a : {}).sort()
  const bKeys = Object.keys(b && typeof b === 'object' ? b : {}).sort()
  if (aKeys.length !== bKeys.length) return false
  for (let i = 0; i < aKeys.length; i += 1) {
    if (aKeys[i] !== bKeys[i]) return false
    if (JSON.stringify(a[aKeys[i]]) !== JSON.stringify(b[bKeys[i]])) return false
  }
  return true
}

function readBody(req, maxBytes = MAX_PROXY_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let failed = false
    req.on('data', (chunk) => {
      if (failed) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > maxBytes) {
        failed = true
        reject(Object.assign(new Error('request body too large'), { status: 413 }))
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => {
      if (!failed) reject(err)
    })
  })
}

async function relayWebResponse(webRes, res) {
  const headers = {}
  if (webRes?.headers && typeof webRes.headers.forEach === 'function') {
    webRes.headers.forEach((value, name) => {
      if (!HOP_BY_HOP.has(String(name).toLowerCase())) headers[name] = value
    })
  }
  res.writeHead(Number(webRes?.status) || 502, headers)
  if (typeof res.flushHeaders === 'function') res.flushHeaders()
  if (!webRes?.body) {
    res.end()
    return
  }
  const reader = webRes.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (res.destroyed) break
      if (!value || !value.byteLength) continue
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      if (!res.write(chunk)) {
        await new Promise((resolve) => {
          const finished = () => {
            res.off('drain', finished)
            res.off('close', finished)
            resolve()
          }
          res.once('drain', finished)
          res.once('close', finished)
        })
      }
    }
  } finally {
    try { await reader.cancel() } catch {}
  }
  if (!res.writableEnded && !res.destroyed) res.end()
}

export function createQoderService({
  stateDir,
  log = () => {},
  pluginFactory,
  providerBase,
  onProviderUpdate = () => {},
  configPath,
  stateFile: stateFileOption,
} = {}) {
  const resolvedStateDir = stateDir || path.join(os.homedir(), '.config', 'ai.arcode.desktop.dev', 'opencode')
  const stateFile = stateFileOption || path.join(resolvedStateDir, 'arcode-qoder.json')
  const resolveConfigPath = () => (typeof configPath === 'function' ? configPath() : configPath) || qoderConfigPath()
  const resolveProviderBase = () => {
    const value = typeof providerBase === 'function' ? providerBase() : providerBase
    return typeof value === 'string' ? value.replace(/\/+$/, '') : ''
  }

  let state = { auth: null, syncedAt: 0, syncedBase: '', syncedPath: '' }
  let pending = null
  let generation = 0
  let loaded = false
  let loadPromise = null
  let pluginPromise = null
  let catalog = []
  let usageCache = null
  let usageAt = 0
  let usageOk = false

  async function save() {
    await fsp.mkdir(path.dirname(stateFile), { recursive: true })
    const payload = {
      auth: state.auth ?? null,
      syncedAt: state.syncedAt || 0,
      syncedBase: state.syncedBase || '',
      syncedPath: state.syncedPath || '',
    }
    const tmp = `${stateFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 })
    try { await fsp.chmod(tmp, 0o600) } catch {}
    await fsp.rename(tmp, stateFile)
    try { await fsp.chmod(stateFile, 0o600) } catch {}
  }

  function load() {
    if (loaded) return Promise.resolve(state)
    if (loadPromise) return loadPromise
    loadPromise = (async () => {
      try {
        const saved = JSON.parse(await fsp.readFile(stateFile, 'utf8'))
        const auth = normalizeQoderAuth(saved?.auth)
        state = {
          auth,
          syncedAt: Number.isFinite(Number(saved?.syncedAt)) ? Number(saved.syncedAt) : 0,
          syncedBase: typeof saved?.syncedBase === 'string' ? saved.syncedBase : '',
          syncedPath: typeof saved?.syncedPath === 'string' ? saved.syncedPath : '',
        }
        if (auth) {
          // A persisted sign-in is not a pending sign-in; pollers from an
          // earlier bridge process cannot be resumed.
          pending = null
        }
      } catch {}
      loaded = true
      return state
    })().finally(() => { loadPromise = null })
    return loadPromise
  }

  async function getPlugin() {
    if (!pluginPromise) {
      pluginPromise = (async () => {
        const client = {
          auth: {
            async set(arg) {
              const id = arg?.path?.id
              if (id && id !== QODER_ID) return { data: true }
              const body = arg?.body
              if (!body || typeof body !== 'object' || Array.isArray(body)) return { data: true }
              // Ignore late renewals after logout or after a different account
              // signed in, so an old callback cannot resurrect a stale token.
              if (!state.auth?.access) return { data: true }
              if (body.uid != null && state.auth.uid != null && String(body.uid) !== String(state.auth.uid)) {
                return { data: true }
              }
              const next = normalizeQoderAuth({ ...state.auth, ...body })
              if (!next) return { data: true }
              state.auth = next
              await save()
              return { data: true }
            },
          },
          app: {
            async log(arg) {
              const body = arg?.body && typeof arg.body === 'object' ? arg.body : {}
              const message = body.message ?? (typeof arg === 'string' ? arg : '')
              if (message) log(`${body.level ? `${body.level}: ` : ''}${message}`)
            },
          },
        }
        if (typeof pluginFactory === 'function') {
          return await pluginFactory({ client, QODER_ID })
        }
        const { QoderAuthPlugin } = await import('./qoder-protocol.mjs')
        return await QoderAuthPlugin({ client })
      })().catch((err) => {
        pluginPromise = null
        throw err
      })
    }
    return pluginPromise
  }

  const getAuth = async () => {
    await load()
    return state.auth ? { ...state.auth } : undefined
  }

  function resetUsage() {
    usageCache = null
    usageAt = 0
    usageOk = false
  }

  async function buildProviderData() {
    const plugin = await getPlugin()
    const configOut = {}
    try {
      if (typeof plugin?.config === 'function') await plugin.config(configOut)
    } catch (err) {
      log(`default provider config failed: ${err?.message ?? err}`)
    }
    const defaultProvider = configOut?.provider?.[QODER_ID] ?? configOut?.providers?.[QODER_ID] ?? {}
    let source = defaultProvider?.models && typeof defaultProvider.models === 'object'
      ? defaultProvider.models
      : {}
    if (state.auth?.access && typeof plugin?.provider?.models === 'function') {
      try {
        const accountModels = await plugin.provider.models(defaultProvider, { auth: { ...state.auth } })
        if (accountModels && typeof accountModels === 'object' && !Array.isArray(accountModels)
          && Object.keys(accountModels).length > 0) {
          source = accountModels
        }
      } catch (err) {
        log(`account model list failed, using defaults: ${err?.message ?? err}`)
      }
    }
    const models = {}
    for (const [key, model] of Object.entries(source)) {
      if (!key || !model || typeof model !== 'object') continue
      models[key] = toEngineModel(model, key)
    }
    return { name: defaultProvider?.name || 'Qoder', models }
  }

  async function atomicWriteCfg(cfgPath, cfg) {
    await fsp.mkdir(path.dirname(cfgPath), { recursive: true })
    const tmp = `${cfgPath}.arcode-${process.pid}-${Date.now()}.tmp`
    await fsp.writeFile(tmp, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
    await fsp.rename(tmp, cfgPath)
  }

  async function syncProvider(baseURL = resolveProviderBase()) {
    await load()
    if (!state.auth?.access) return false
    const base = typeof baseURL === 'string' ? baseURL.replace(/\/+$/, '') : ''
    if (!base) {
      log('provider sync skipped: no local proxy base URL yet')
      return false
    }
    const cfgPath = resolveConfigPath()
    try {
      const { name, models } = await buildProviderData()
      catalog = Object.keys(models)
      if (catalog.length === 0) {
        log('provider sync skipped: no models available')
        return false
      }
      let cfg = {}
      try { cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8')) } catch {}
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {}
      if (!cfg.providers || typeof cfg.providers !== 'object' || Array.isArray(cfg.providers)) cfg.providers = {}
      const desiredBase = `${base}/qoder/v1`
      const existing = cfg.providers.qoder
      const same = existing?.name === name
        && existing?.package === '@opencode/ai/providers/openai-compatible'
        && existing?.settings?.baseURL === desiredBase
        && existing?.settings?.apiKey === 'arcode-local'
        && sameModels(existing?.models, models)
      if (same) {
        const metaChanged = state.syncedBase !== base || state.syncedPath !== cfgPath
        state.syncedAt = state.syncedAt || Date.now()
        state.syncedBase = base
        state.syncedPath = cfgPath
        if (metaChanged) await save()
        return true
      }
      cfg.providers.qoder = {
        name,
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: desiredBase, apiKey: 'arcode-local' },
        models,
      }
      await atomicWriteCfg(cfgPath, cfg)
      state.syncedAt = Date.now()
      state.syncedBase = base
      state.syncedPath = cfgPath
      await save()
      onProviderUpdate(cfgPath)
      return true
    } catch (err) {
      log(`failed to sync provider config ${cfgPath}: ${err?.message ?? err}`)
      return false
    }
  }

  async function removeProvider() {
    const cfgPath = resolveConfigPath()
    let removed = false
    try {
      const cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8'))
      if (cfg?.providers?.qoder) {
        delete cfg.providers.qoder
        await atomicWriteCfg(cfgPath, cfg)
        removed = true
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') log(`failed to remove provider: ${err?.message ?? err}`)
    }
    const hadMeta = !!(state.syncedAt || state.syncedBase || state.syncedPath)
    if (hadMeta) {
      state.syncedAt = 0
      state.syncedBase = ''
      state.syncedPath = ''
      await save().catch((err) => log(`failed to save state: ${err?.message ?? err}`))
    }
    if (removed) onProviderUpdate(cfgPath)
    return true
  }

  async function start() {
    await load()
    if (state.auth?.access) return { ok: true, status: 'connected' }
    if (pending && Date.now() < pending.expiresAt) {
      return { ok: true, status: 'pending', url: pending.url, message: pending.message }
    }
    if (pending) pending = null
    let plugin
    try {
      plugin = await getPlugin()
    } catch (err) {
      log(`plugin load failed: ${err?.message ?? err}`)
      return { ok: false, error: `Qoder sign-in failed: ${err?.message ?? err}` }
    }
    const method = selectSignInMethod(plugin)
    if (!method) return { ok: false, error: 'Qoder sign-in is not available in this build' }
    let auth
    try {
      auth = await method.authorize({})
    } catch (err) {
      log(`sign-in start failed: ${err?.message ?? err}`)
      return { ok: false, error: `Qoder sign-in failed: ${err?.message ?? err}` }
    }
    if (!auth?.url || typeof auth.callback !== 'function') {
      return { ok: false, error: 'Qoder sign-in did not return a sign-in URL' }
    }
    const gen = ++generation
    const message = String(auth.instructions || 'Sign in with the Qoder app to continue.')
    pending = { url: String(auth.url), message, expiresAt: Date.now() + SIGN_IN_TIMEOUT_MS }
    ;(async () => {
      try {
        const result = await auth.callback()
        if (generation !== gen) return
        if (!result || result.type !== 'success') {
          throw new Error(result?.error || result?.message || 'Qoder sign-in was not approved')
        }
        const normalized = normalizeQoderAuth(result)
        if (!normalized) throw new Error('Qoder sign-in returned no access token')
        state.auth = normalized
        pending = null
        resetUsage()
        await save()
        const base = resolveProviderBase()
        const providerWritten = base ? await syncProvider(base).catch((err) => {
          log(`provider sync after sign-in failed: ${err?.message ?? err}`)
          return false
        }) : false
        log(`signed in as ${accountLabel(state.auth)} (provider: ${providerWritten ? 'written' : 'failed'})`)
      } catch (err) {
        if (generation !== gen) return
        pending = null
        log(`sign-in failed: ${err?.message ?? err}`)
      }
    })()
    return { ok: true, status: 'pending', url: pending.url, message }
  }

  async function status() {
    await load()
    if (state.auth?.access) {
      return { ok: true, status: 'connected', email: state.auth.email ?? null, account: accountLabel(state.auth) }
    }
    if (pending && Date.now() < pending.expiresAt) {
      return { ok: true, status: 'pending', url: pending.url, message: pending.message }
    }
    if (pending) pending = null
    return { ok: true, status: 'idle' }
  }

  async function integration(directory = process.cwd()) {
    await load()
    const connections = []
    if (state.auth?.access) {
      connections.push({
        type: 'credential',
        id: QODER_CREDENTIAL_ID,
        label: accountLabel(state.auth),
        status: { status: 'connected' },
      })
    } else if (pending && Date.now() < pending.expiresAt) {
      connections.push({
        type: 'credential',
        id: QODER_CREDENTIAL_ID,
        label: 'Qoder',
        status: { status: 'needs_auth', url: pending.url, message: pending.message },
      })
    }
    return {
      location: { directory },
      data: { id: QODER_ID, connections },
    }
  }

  async function usage({ refresh = false } = {}) {
    await load()
    if (!state.auth?.access) return null
    const now = Date.now()
    const ttl = usageOk ? USAGE_TTL_MS : USAGE_FAIL_TTL_MS
    if (!refresh && usageAt > 0 && now - usageAt < ttl) return usageCache
    try {
      const plugin = await getPlugin()
      const raw = typeof plugin?.auth?.usage === 'function' ? await plugin.auth.usage(getAuth) : null
      usageCache = convertUsage(raw)
      usageOk = !!usageCache
      usageAt = Date.now()
      return usageCache
    } catch (err) {
      log(`usage failed: ${err?.message ?? err}`)
      usageCache = null
      usageOk = false
      usageAt = Date.now()
      return null
    }
  }

  async function info({ refresh = false } = {}) {
    await load()
    if (!state.auth?.access) return { connected: false }
    const currentUsage = await usage({ refresh })
    return {
      connected: true,
      account: accountLabel(state.auth),
      email: state.auth.email ?? null,
      ...(currentUsage ? { usage: currentUsage } : {}),
    }
  }

  async function logout() {
    await load()
    generation += 1
    state.auth = null
    pending = null
    resetUsage()
    await save().catch((err) => log(`failed to save logout: ${err?.message ?? err}`))
    await removeProvider()
    return { ok: true }
  }

  async function handleProxy(req, res) {
    await load()
    if (!state.auth?.access) {
      sendJson(res, 401, { error: { message: 'Qoder sign-in required', type: 'authentication_error' } })
      return
    }
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    if (pathname === '/qoder/v1/models' && req.method === 'GET') {
      if (catalog.length === 0) {
        try {
          const data = await buildProviderData()
          catalog = Object.keys(data.models)
        } catch (err) {
          log(`model catalog failed: ${err?.message ?? err}`)
        }
      }
      sendJson(res, 200, {
        object: 'list',
        data: catalog.map((id) => ({
          id,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'qoder',
        })),
      })
      return
    }
    if (pathname !== '/qoder/v1/chat/completions' || req.method !== 'POST') {
      sendJson(res, 404, { error: { message: `Unknown Qoder proxy route: ${pathname}`, type: 'invalid_request_error' } })
      return
    }
    let raw
    try {
      raw = await readBody(req)
    } catch (err) {
      const status = err?.status === 413 ? 413 : 400
      sendJson(res, status, { error: { message: err?.message ?? 'request body could not be read', type: 'invalid_request_error' } })
      return
    }
    const payload = safeJson(raw)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      sendJson(res, 400, { error: { message: 'request body must be JSON', type: 'invalid_request_error' } })
      return
    }
    if (typeof payload.model === 'string' && payload.model.startsWith('qoder/')) {
      payload.model = payload.model.slice('qoder/'.length)
    }

    let loader
    try {
      const plugin = await getPlugin()
      loader = await plugin?.auth?.loader?.(getAuth)
    } catch (err) {
      sendJson(res, 502, { error: { message: `Qoder loader failed: ${err?.message ?? err}`, type: 'server_error' } })
      return
    }
    if (!loader || typeof loader.fetch !== 'function') {
      sendJson(res, 401, { error: { message: 'Qoder sign-in required', type: 'authentication_error' } })
      return
    }
    const loaderBase = typeof loader.baseURL === 'string' ? loader.baseURL.replace(/\/+$/, '') : ''
    if (!loaderBase) {
      sendJson(res, 502, { error: { message: 'Qoder loader has no base URL', type: 'server_error' } })
      return
    }

    const controller = new AbortController()
    const abort = () => {
      if (!res.writableEnded) controller.abort()
    }
    req.once('aborted', abort)
    res.once('close', abort)
    try {
      const webRes = await loader.fetch(`${loaderBase}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream, application/json',
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      if (!webRes || typeof webRes !== 'object') {
        sendJson(res, 502, { error: { message: 'Qoder upstream returned an invalid response', type: 'server_error' } })
        return
      }
      await relayWebResponse(webRes, res)
    } catch (err) {
      if (res.destroyed || controller.signal.aborted) return
      if (!res.headersSent) {
        sendJson(res, 502, { error: { message: `Qoder upstream failed: ${err?.message ?? err}`, type: 'server_error' } })
      } else if (!res.writableEnded) {
        try { res.end() } catch {}
      }
    } finally {
      req.off('aborted', abort)
      res.off('close', abort)
    }
  }

  return {
    load,
    start,
    status,
    integration,
    info,
    usage,
    logout,
    syncProvider,
    removeProvider,
    handleProxy,
    get connected() { return !!state.auth?.access },
    get models() { return catalog },
  }
}
