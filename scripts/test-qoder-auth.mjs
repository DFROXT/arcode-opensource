#!/usr/bin/env node
// End-to-end check of the Linux Qoder device sign-in, usage and local model
// proxy. Uses an injected fake Qoder protocol plugin and isolated state/config
// directories. No external network and no real credentials.
//
// Usage: node scripts/test-qoder-auth.mjs [--json]
// Exit codes: 0 pass, 1 failure.

import fsp from 'node:fs/promises'
import { Readable, Writable } from 'node:stream'
import os from 'node:os'
import path from 'node:path'
import { createQoderService } from '../packaging/qoder-auth.mjs'

const json = process.argv.includes('--json')
const results = []
const assert = (cond, msg) => { if (!cond) throw new Error(msg) }
async function check(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail: detail ?? 'ok' })
    if (!json) console.log(`  [ok]   ${name}${detail ? ` (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, ok: false, detail: err.message })
    if (!json) console.log(`  [fail] ${name}: ${err.message}`)
  }
}

async function waitFor(pred, timeoutMs = 5000, label = 'condition') {
  const started = Date.now()
  for (;;) {
    if (await pred()) return
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'arcode-qoder-test-'))
const cfgPath = path.join(root, 'config', 'opencode.json')
const stateDir = path.join(root, 'state')
const stateFile = path.join(stateDir, 'arcode-qoder.json')
const proxyBase = 'http://127.0.0.1:43190'

let fakeClient = null
let authorizeCalls = 0
let resolveCallback = null
let providerUpdates = 0
const usageState = { calls: 0, error: false, raw: null }
const loaderState = { calls: 0, urls: [], bodies: [], authSeen: null }

function makePlugin() {
  return {
    config(out) {
      out.provider = {
        qoder: {
          name: 'Qoder',
          models: {
            'qoder-default': {
              name: 'Qoder Default',
              capabilities: { tools: true, input: ['text'], output: ['text'] },
              limit: { context: 128000, output: 16000 },
            },
          },
        },
      }
    },
    auth: {
      methods: [
        {
          type: 'oauth',
          label: 'Sign in with Qoder',
          async authorize() {
            authorizeCalls += 1
            return {
              url: 'https://qoder.example/device?code=stub-code',
              instructions: 'Open Qoder and approve the sign-in request.',
              method: 'auto',
              callback: () => new Promise((resolve) => { resolveCallback = resolve }),
            }
          },
        },
        {
          type: 'oauth',
          label: 'Use PAT',
          prompts: [{ type: 'text', key: 'token', message: 'PAT' }],
          async authorize() { throw new Error('PAT method must not be selected') },
        },
      ],
      async usage() {
        usageState.calls += 1
        if (usageState.error) throw new Error('usage endpoint unavailable')
        return usageState.raw
      },
      async loader(getAuth) {
        const auth = await getAuth()
        loaderState.authSeen = auth
        return {
          baseURL: 'https://qoder.upstream/v1',
          apiKey: 'qoder',
          async fetch(url, init) {
            loaderState.calls += 1
            loaderState.urls.push(url)
            loaderState.bodies.push(init?.body ? JSON.parse(init.body) : null)
            assert(init?.signal instanceof AbortSignal, 'proxy did not forward an abort signal')
            const encoder = new TextEncoder()
            const stream = new ReadableStream({
              start(controller) {
                controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
                controller.enqueue(encoder.encode('data: [DONE]\n\n'))
                controller.close()
              },
            })
            return new Response(stream, {
              status: 200,
              headers: {
                'content-type': 'text/event-stream',
                'content-length': '999999',
                'x-qoder-upstream': 'yes',
              },
            })
          },
        }
      },
    },
    provider: {
      async models(provider, { auth }) {
        assert(auth?.access, 'provider.models called without auth')
        return {
          'qoder-max': {
            name: 'Qoder Max',
            capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
            limit: { context: 200000, output: 32000 },
          },
          'qoder-fast': {
            name: 'Qoder Fast',
            capabilities: { toolcall: false, input: { text: true }, output: ['text'] },
            limit: { context: 128000 },
          },
        }
      },
    },
  }
}

const service = createQoderService({
  stateDir,
  stateFile,
  configPath: cfgPath,
  providerBase: proxyBase,
  pluginFactory: async ({ client }) => {
    fakeClient = client
    return makePlugin()
  },
  onProviderUpdate: () => { providerUpdates += 1 },
})
await service.load()

function mockRes() {
  const res = new Writable({
    write(chunk, enc, cb) { this.body += chunk.toString('utf8'); cb() },
  })
  res.statusCode = 0
  res.headers = null
  res.body = ''
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers }
  return res
}

async function callProxy(body, url = '/qoder/v1/chat/completions') {
  const res = mockRes()
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.method = 'POST'
  req.url = url
  await new Promise((resolve, reject) => {
    res.on('finish', resolve)
    res.on('error', reject)
    service.handleProxy(req, res).catch(reject)
  })
  return res
}

await check('starts signed out with no provider or proxy access', async () => {
  const status = await service.status()
  assert(status.status === 'idle', `expected idle, got ${JSON.stringify(status)}`)
  assert(service.connected === false, 'service should start disconnected')
  const integration = await service.integration('/tmp/project')
  assert(integration.location.directory === '/tmp/project', 'integration directory not preserved')
  assert(integration.data.id === 'qoder' && integration.data.connections.length === 0, 'integration should be empty')
  const info = await service.info()
  assert(info.connected === false, 'info should be disconnected')
  assert(await service.usage() === null, 'usage should be null when signed out')
  const res = mockRes()
  await service.handleProxy({ method: 'GET', url: '/qoder/v1/models' }, res)
  assert(res.statusCode === 401, `proxy should reject unsigned clients, got ${res.statusCode}`)
  return 'idle + integration + 401'
})

await check('device sign-in returns a pending URL and reuses it', async () => {
  const started = await service.start()
  assert(started.ok === true && started.status === 'pending', `start failed: ${JSON.stringify(started)}`)
  assert(started.url === 'https://qoder.example/device?code=stub-code', `unexpected URL: ${started.url}`)
  assert(started.message === 'Open Qoder and approve the sign-in request.', 'instructions not surfaced')
  assert(authorizeCalls === 1, 'first authorize method was not called once')
  const again = await service.start()
  assert(again.status === 'pending' && again.url === started.url, 'pending URL was not reused')
  assert(authorizeCalls === 1, 'second start should not reauthorize')
  const integration = await service.integration()
  const conn = integration.data.connections[0]
  assert(conn?.type === 'credential' && conn.id === 'qoder-cli', 'pending credential shape wrong')
  assert(conn.status.status === 'needs_auth' && conn.status.url === started.url, 'pending status missing URL')
  return started.url
})

await check('device callback signs in, persists auth and registers provider', async () => {
  const expires = Date.now() + 3600000
  resolveCallback({
    type: 'success',
    access: 'acc_stub_1',
    refresh: 'ref_stub_1',
    expires,
    uid: 'uid_stub_1',
    email: 'qoder@example.com',
    cardName: 'Qoder Stub Card',
    deviceToken: 'device_tok',
    deviceRefresh: 'device_ref',
    accountId: 'acct_stub',
    machineId: 'machine_stub',
  })
  await waitFor(() => service.connected && providerUpdates === 1, 5000, 'sign-in completion')

  const saved = JSON.parse(await fsp.readFile(stateFile, 'utf8'))
  assert(saved.auth?.type === 'oauth' && saved.auth?.access === 'acc_stub_1', 'normalized auth not persisted')
  assert(saved.auth?.refresh === 'ref_stub_1' && saved.auth?.expires === expires, 'refresh/expiry not persisted')
  assert(saved.auth?.uid === 'uid_stub_1', 'uid missing')
  assert(saved.auth?.deviceToken === 'device_tok' && saved.auth?.deviceRefresh === 'device_ref', 'device tokens dropped')
  assert(saved.auth?.cardName === 'Qoder Stub Card' && saved.auth?.accountId === 'acct_stub', 'account fields dropped')
  if (process.platform !== 'win32') {
    const mode = (await fsp.stat(stateFile)).mode & 0o777
    assert(mode === 0o600, `state file mode is ${mode.toString(8)}, expected 600`)
  }

  const cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8'))
  const provider = cfg.providers?.qoder
  assert(provider?.name === 'Qoder', 'provider name wrong')
  assert(provider?.package === '@opencode/ai/providers/openai-compatible', 'provider package wrong')
  assert(provider.settings.baseURL === `${proxyBase}/qoder/v1`, `provider baseURL wrong: ${provider.settings.baseURL}`)
  assert(provider.settings.apiKey === 'arcode-local', 'provider apiKey wrong')
  const max = provider.models?.['qoder-max']
  assert(max?.name === 'Qoder Max', 'account model missing')
  assert(max.capabilities.tools === true && max.capabilities.input.join(',') === 'text,image', 'model capabilities wrong')
  assert(max.limit.context === 200000 && max.limit.output === 32000, 'model limits wrong')
  const fast = provider.models?.['qoder-fast']
  assert(fast?.capabilities.tools === false && fast.capabilities.output.join(',') === 'text', 'toolcall/object modalities wrong')
  assert(fast.limit.context === 128000 && fast.limit.output === 0, 'partial limits wrong')
  assert(!cfg.providers['qoder-default'], 'should write only providers.qoder')

  const integration = await service.integration()
  const conn = integration.data.connections[0]
  assert(conn?.id === 'qoder-cli' && conn.status.status === 'connected', 'connected credential shape wrong')
  return `${Object.keys(provider.models).length} models on ${provider.settings.baseURL}`
})

await check('usage windows convert to renderer totals and cache', async () => {
  usageState.raw = {
    plan: 'Stub Pro',
    windows: [
      { name: 'Aside', aside: true, used: 99, amount: 99, limit: 100 },
      { name: 'Primary', used: 25, display: '250 / 1,000', amount: 250, limit: 1000, unit: 'credits' },
    ],
  }
  const info = await service.info({ refresh: true })
  assert(info.connected === true && info.email === 'qoder@example.com', 'account info missing')
  assert(info.account === 'Qoder Stub Card', `account label wrong: ${info.account}`)
  const usage = info.usage
  assert(usage && typeof usage === 'object', 'usage missing')
  assert(usage.used === 250 && usage.remaining === 750 && usage.total === 1000, `usage totals wrong: ${JSON.stringify(usage)}`)
  assert(usage.percentage === 25 && usage.isQuotaExceeded === false, `usage percent/exceeded wrong: ${JSON.stringify(usage)}`)
  const callsAfterFirst = usageState.calls
  await service.info()
  assert(usageState.calls === callsAfterFirst, 'cached usage should not refetch without refresh')

  usageState.raw = {
    windows: [{ name: 'Primary', used: 100, amount: 1000, limit: 1000 }],
  }
  const exhausted = await service.usage({ refresh: true })
  assert(exhausted.used === 1000 && exhausted.remaining === 0 && exhausted.percentage === 100, 'exhausted usage wrong')
  assert(exhausted.isQuotaExceeded === true, 'exhausted window should set isQuotaExceeded')

  usageState.error = true
  const failed = await service.usage({ refresh: true })
  assert(failed === null, 'usage error should return null')
  const noUsage = await service.info({ refresh: true })
  assert(noUsage.connected === true && !('usage' in noUsage), 'info should omit usage when unavailable')
  usageState.error = false
  return 'totals + cache + exceeded + failure omit'
})

await check('local proxy lists models and streams chat completions', async () => {
  const modelsRes = mockRes()
  await service.handleProxy({ method: 'GET', url: '/qoder/v1/models' }, modelsRes)
  assert(modelsRes.statusCode === 200, `models status ${modelsRes.statusCode}`)
  const models = JSON.parse(modelsRes.body)
  const ids = models.data.map((m) => m.id).sort().join(',')
  assert(ids === 'qoder-fast,qoder-max', `unexpected catalog: ${ids}`)

  loaderState.calls = 0
  loaderState.urls = []
  loaderState.bodies = []
  loaderState.authSeen = null
  const res = await callProxy({
    model: 'qoder/qoder-max',
    messages: [{ role: 'user', content: 'hello' }],
    stream: true,
  })
  assert(res.statusCode === 200, `chat status ${res.statusCode}: ${res.body}`)
  assert(loaderState.calls === 1, 'loader.fetch not called once')
  assert(loaderState.urls[0] === 'https://qoder.upstream/v1/chat/completions', `wrong upstream URL: ${loaderState.urls[0]}`)
  assert(loaderState.bodies[0]?.model === 'qoder-max', `qoder/ prefix not stripped: ${loaderState.bodies[0]?.model}`)
  assert(loaderState.authSeen?.access === 'acc_stub_1', 'loader did not receive current auth')
  assert(res.body.includes('"delta":{"content":"hi"}') && res.body.includes('[DONE]'), `SSE body not relayed: ${JSON.stringify(res.body)}`)
  assert(String(res.headers?.['content-type']).startsWith('text/event-stream'), 'SSE content-type lost')
  assert(res.headers?.['content-length'] === undefined, 'upstream content-length should be stripped')
  assert(res.headers?.['x-qoder-upstream'] === 'yes', 'upstream custom header lost')
  return 'models + stripped model + streamed SSE'
})

await check('auth.set persists immediately and ignores stale uid updates', async () => {
  const nextExpires = Date.now() + 7200000
  await fakeClient.auth.set({
    path: { id: 'qoder' },
    body: { access: 'acc_stub_2', refresh: 'ref_stub_2', expires: nextExpires, uid: 'uid_stub_1' },
  })
  let saved = JSON.parse(await fsp.readFile(stateFile, 'utf8'))
  assert(saved.auth?.access === 'acc_stub_2' && saved.auth?.expires === nextExpires, 'rotated auth not persisted')
  assert(saved.auth?.deviceToken === 'device_tok', 'merge dropped existing fields')

  await fakeClient.auth.set({
    path: { id: 'qoder' },
    body: { access: 'acc_wrong_uid', refresh: 'ref_wrong', expires: nextExpires, uid: 'uid_other' },
  })
  saved = JSON.parse(await fsp.readFile(stateFile, 'utf8'))
  assert(saved.auth?.access === 'acc_stub_2', 'uid mismatch update was not ignored')
  return 'immediate persist + uid guard'
})

await check('state reloads from disk in a fresh service instance', async () => {
  const reloaded = createQoderService({
    stateDir,
    stateFile,
    configPath: cfgPath,
    providerBase: proxyBase,
    pluginFactory: async () => makePlugin(),
  })
  await reloaded.load()
  assert(reloaded.connected === true, 'reloaded service lost auth')
  const info = await reloaded.info({ refresh: true })
  assert(info.connected === true && info.account === 'Qoder Stub Card', 'reloaded info wrong')
  const res = mockRes()
  await reloaded.handleProxy({ method: 'GET', url: '/qoder/v1/models' }, res)
  assert(res.statusCode === 200, 'reloaded proxy rejected auth')
  return 'persisted auth survives restart'
})

await check('logout clears credentials, provider and pending callbacks', async () => {
  const updatesBefore = providerUpdates
  const res = await service.logout()
  assert(res.ok === true, 'logout failed')
  assert(service.connected === false, 'still connected after logout')
  const saved = JSON.parse(await fsp.readFile(stateFile, 'utf8'))
  assert(saved.auth === null, 'auth not cleared from state file')
  const cfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8'))
  assert(!cfg.providers?.qoder, 'provider still registered after logout')
  assert(providerUpdates === updatesBefore + 1, 'provider update not notified on logout')
  const integration = await service.integration()
  assert(integration.data.connections.length === 0, 'integration still lists a connection')
  assert((await service.info()).connected === false, 'info still connected')

  await fakeClient.auth.set({
    path: { id: 'qoder' },
    body: { access: 'acc_late', refresh: 'ref_late', expires: Date.now() + 1000, uid: 'uid_stub_1' },
  })
  const afterLate = JSON.parse(await fsp.readFile(stateFile, 'utf8'))
  assert(afterLate.auth === null, 'late auth.set resurrected a logged-out session')

  const started = await service.start()
  assert(started.status === 'pending', 'could not start a new sign-in after logout')
  const oldResolve = resolveCallback
  assert(typeof oldResolve === 'function', 'new callback not captured')
  await service.logout()
  oldResolve({
    type: 'success',
    access: 'acc_resurrect',
    refresh: 'ref_resurrect',
    expires: Date.now() + 1000,
    uid: 'uid_new',
  })
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert(service.connected === false, 'cancelled sign-in callback resurrected auth')
  return 'cleared + late set ignored + stale callback ignored'
})

await fsp.rm(root, { recursive: true, force: true })
const failed = results.filter((r) => !r.ok).length
if (!json) console.log(`\nQODER AUTH: ${failed ? `FAIL (${failed})` : 'PASS'}`)
process.exit(failed ? 1 : 0)
