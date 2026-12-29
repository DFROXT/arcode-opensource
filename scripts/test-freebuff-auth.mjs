#!/usr/bin/env node
// End-to-end check of the Linux Freebuff login and local model proxy.
//
// Spawns a stub Freebuff upstream (login, status, session, agent-runs, chat)
// and drives packaging/freebuff-auth.mjs against it with an isolated config
// directory. No external network and no real credentials.
//
// Usage: node scripts/test-freebuff-auth.mjs [--json]
// Exit codes: 0 pass, 1 failure.

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import { Readable, Writable } from 'node:stream'
import os from 'node:os'
import path from 'node:path'
import { createFreebuffService } from '../packaging/freebuff-auth.mjs'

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

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'arcode-freebuff-test-'))
const xdgConfig = path.join(root, 'config')
process.env.XDG_CONFIG_HOME = xdgConfig
const hits = { code: 0, status: 0, session: 0, run: 0, chat: 0, logout: 0 }
let chatCapture = null
let chatAttempts = []
let chatGateRemaining = 0
let pending = true
let lockedMode = false

const upstream = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/api/auth/cli/code' && req.method === 'POST') {
      hits.code += 1
      const body = JSON.parse(raw || '{}')
      assert(body.fingerprintId, 'fingerprintId missing')
      send(200, {
        fingerprintId: body.fingerprintId,
        fingerprintHash: 'a'.repeat(64),
        loginUrl: 'https://freebuff.com/login?auth_code=stub',
        expiresAt: Date.now() + 3600000,
      })
      return
    }
    if (url.pathname === '/api/auth/cli/status' && req.method === 'GET') {
      hits.status += 1
      if (pending) { send(401, { error: 'Authentication failed' }); return }
      send(200, { user: { id: 'usr_stub', name: 'Stub', email: 'stub@example.com', authToken: 'tok_stub' } })
      return
    }
    if (url.pathname === '/api/v1/freebuff/models' && req.method === 'GET') {
      send(200, {
        protocol: 1,
        version: 'stub',
        fetchId: 'fbf1.stub',
        rows: [
          { key: 'm-deepseek-flash', handle: 'fbm1.stub-flash', displayName: 'DeepSeek V4.1 Flash', access: 'open', contextWindow: 1000000 },
          { key: 'm-solar-mini', handle: 'fbm1.stub-solar', displayName: 'Solar Mini 4.5', access: 'open', contextWindow: 500000 },
          { key: 'm-gpt-luna', handle: 'fbm1.stub-luna', displayName: 'GPT-6 Luna', access: 'locked' },
          { key: 'm-locked', handle: 'fbm1.stub-locked', displayName: 'Locked Model', access: 'locked' },
        ],
      })
      return
    }
    if ((url.pathname === '/api/v1/freebuff/session' || url.pathname === '/api/v1/freebuff/session/admission') && (req.method === 'GET' || req.method === 'POST')) {
      hits.session += 1
      assert(req.headers.authorization === 'Bearer tok_stub', 'session missing bearer token')
      if (lockedMode && req.headers['x-freebuff-model'] !== 'fbm1.stub-flash') {
        send(409, { status: 'model_locked', currentModel: 'm-deepseek-flash', requestedModel: req.headers['x-freebuff-model'] })
        return
      }
      send(200, {
        status: 'active',
        instanceId: `inst_stub_${hits.session}`,
        remainingMs: 1800000,
        freebucks: { daily: { limit: 25, spent: 5, remaining: 20, resetAt: new Date(Date.now() + 3600000).toISOString() } },
        freeWindows: { dayLimit: 3, dayUsed: 1 },
      })
      return
    }
    if (url.pathname === '/api/v1/agent-runs' && req.method === 'POST') {
      hits.run += 1
      const body = JSON.parse(raw || '{}')
      assert(body.agentId === 'base3-free-catalog', `wrong agentId: ${body.agentId}`)
      send(200, { runId: 'run_stub' })
      return
    }
    if (url.pathname === '/api/v1/chat/completions' && req.method === 'POST') {
      hits.chat += 1
      chatCapture = { headers: req.headers, body: JSON.parse(raw) }
      chatAttempts.push(chatCapture)
      if (chatGateRemaining > 0) {
        chatGateRemaining -= 1
        send(428, { error: 'waiting_room_required', message: 'Your free session has ended. Send your message again to start a new one.' })
        return
      }
      send(200, { id: 'chat_stub', object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'ok' } }] })
      return
    }
    if (url.pathname === '/api/auth/cli/logout' && req.method === 'POST') {
      hits.logout += 1
      send(200, { ok: true })
      return
    }
    send(404, { error: `stub: unknown ${req.method} ${url.pathname}` })
  })
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
const stubBase = `http://127.0.0.1:${upstream.address().port}`
process.env.ARCODE_FREEBUFF_BASE = stubBase
process.env.ARCODE_FREEBUFF_API = stubBase
process.env.ARCODE_FREEBUFF_CATALOG_BASE = `${stubBase}/constants`

let providerUpdates = 0
const service = createFreebuffService({
  stateDir: root,
  onProviderUpdate: () => { providerUpdates += 1 },
})
await service.load()

await check('device login requests a one-time code', async () => {
  const res = await service.start()
  assert(res.ok === true && /auth_code=stub/.test(res.loginUrl ?? ''), `start failed: ${JSON.stringify(res)}`)
  assert(hits.code === 1, 'code endpoint not called')
  return res.loginUrl
})

await check('status polls pending then connects and registers provider', async () => {
  const first = await service.status('http://127.0.0.1:4318')
  assert(first.status === 'pending', `expected pending, got ${JSON.stringify(first)}`)
  pending = false
  const second = await service.status('http://127.0.0.1:4318')
  assert(second.status === 'connected' && second.email === 'stub@example.com', `expected connected, got ${JSON.stringify(second)}`)
  assert(second.providerWritten === true, 'provider not written')
  assert(providerUpdates === 1, `providerUpdate count ${providerUpdates}`)
  const cfg = JSON.parse(await fsp.readFile(path.join(xdgConfig, 'opencode', 'opencode.json'), 'utf8'))
  assert(cfg.providers.freebuff.settings.baseURL === 'http://127.0.0.1:4318/freebuff/v1', 'provider baseURL wrong')
  assert(Object.keys(cfg.providers.freebuff.models).length > 0, 'provider models empty')
  assert(service.models.length > 0, 'catalog empty')
  return `${Object.keys(cfg.providers.freebuff.models).length} models registered`
})

await check('info reports connected account and mapped quota', async () => {
  const info = await service.info()
  assert(info.connected === true && info.email === 'stub@example.com', 'not connected')
  assert(info.quota?.hoursRemaining === 4 && info.quota?.hoursUsed === 1 && info.quota?.hoursLimit === 5, `quota wrong: ${JSON.stringify(info.quota)}`)
  assert(info.quota?.freeWindowsDayLimit === 3 && info.quota?.freeWindowsDayUsed === 1, 'freeWindows missing')
  return `hoursRemaining=${info.quota.hoursRemaining}, freeWindows=${info.quota.freeWindowsDayUsed}/${info.quota.freeWindowsDayLimit}`
})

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

await check('local proxy serves models and forwards a compliant chat request', async () => {
  const modelsRes = mockRes()
  await service.handleProxy({ method: 'GET', url: '/freebuff/v1/models' }, modelsRes)
  assert(modelsRes.statusCode === 200, `models status ${modelsRes.statusCode}`)
  const models = JSON.parse(modelsRes.body)
  assert(models.data.some((m) => m.id === 'deepseek-v4-1-flash'), 'expected catalog model missing')
  assert(!models.data.some((m) => m.id === 'locked-model'), 'locked catalog model should not be advertised')

  const chatRes = mockRes()
  const body = JSON.stringify({
    model: 'freebuff/deepseek-v4-1-flash',
    messages: [{ role: 'user', content: 'hello' }],
    stream: false,
  })
  const chatReq = Readable.from([body])
  chatReq.method = 'POST'
  chatReq.url = '/freebuff/v1/chat/completions'
  await new Promise((resolve, reject) => {
    chatRes.on('finish', resolve)
    chatRes.on('error', reject)
    service.handleProxy(chatReq, chatRes).catch(reject)
  })
  assert(hits.session >= 1 && hits.run >= 1, `session/run not called: ${JSON.stringify(hits)}, response ${chatRes.statusCode} ${chatRes.body}`)
  assert(chatCapture?.headers?.authorization === 'Bearer tok_stub', 'chat missing bearer token')
  assert(chatCapture.headers['x-freebuff-catalog-protocol'] === '1' && chatCapture.headers['x-freebuff-catalog-fetch'] === 'fbf1.stub', 'catalog headers missing')
  assert(chatCapture.headers['x-freebuff-model'] === 'fbm1.stub-flash', `handle header wrong: ${chatCapture.headers['x-freebuff-model']}`)
  assert(chatCapture.body.model === 'fbm1.stub-flash', `model not mapped to handle: ${chatCapture.body.model}`)
  assert(chatCapture.body.codebuff_metadata?.run_id === 'run_stub', 'run_id missing')
  assert(chatCapture.body.tools?.some((t) => t.function?.name === 'lookup_agent_info'), 'signature tools missing')
  assert(/You are Buffy, the coding agent behind Codebuff\./.test(chatCapture.body.messages[0]?.content ?? ''), 'CLI system marker missing')
  assert(safeParse(chatRes.body)?.id === 'chat_stub', `chat response not forwarded: status=${chatRes.statusCode} body=${JSON.stringify(chatRes.body)} hits=${JSON.stringify(hits)}`)
  function safeParse(text) { try { return JSON.parse(text) } catch { return null } }
  return 'session + run + marker + stream'
})

await check('model_locked rebinds to the active session model', async () => {
  lockedMode = true
  const chatRes = mockRes()
  const body = JSON.stringify({ model: 'solar-mini-4-5', messages: [{ role: 'user', content: 'hello' }], stream: false })
  const chatReq = Readable.from([Buffer.from(body)])
  chatReq.method = 'POST'
  chatReq.url = '/freebuff/v1/chat/completions'
  await new Promise((resolve, reject) => {
    chatRes.on('finish', resolve)
    chatRes.on('error', reject)
    service.handleProxy(chatReq, chatRes).catch(reject)
  })
  assert(chatRes.statusCode === 200, `expected 200 after rebinding, got ${chatRes.statusCode}: ${chatRes.body}`)
  assert(chatCapture.headers['x-freebuff-model'] === 'fbm1.stub-flash', `wrong rebound header: ${chatCapture.headers['x-freebuff-model']}`)
  assert(chatCapture.body.model === 'fbm1.stub-flash', `row key not mapped to rebound handle: ${chatCapture.body.model}`)
  lockedMode = false
  return 'model_locked row key -> active handle'
})

async function callChat() {
  const chatRes = mockRes()
  const body = JSON.stringify({ model: 'freebuff/deepseek-v4-1-flash', messages: [{ role: 'user', content: 'hello' }], stream: false })
  const chatReq = Readable.from([Buffer.from(body)])
  chatReq.method = 'POST'
  chatReq.url = '/freebuff/v1/chat/completions'
  await new Promise((resolve, reject) => {
    chatRes.on('finish', resolve)
    chatRes.on('error', reject)
    service.handleProxy(chatReq, chatRes).catch(reject)
  })
  return chatRes
}

await check('waiting_room_required re-admits session and retries once', async () => {
  chatGateRemaining = 1
  chatAttempts = []
  const sessionsBefore = hits.session
  const runsBefore = hits.run
  const chatRes = await callChat()
  assert(chatRes.statusCode === 200, `expected 200 after retry, got ${chatRes.statusCode}: ${chatRes.body}`)
  assert(chatAttempts.length === 2, `expected 2 chat attempts, got ${chatAttempts.length}`)
  const first = chatAttempts[0]
  const second = chatAttempts[1]
  const firstInstance = first.headers['x-freebuff-instance-id']
  const secondInstance = second.headers['x-freebuff-instance-id']
  assert(secondInstance && firstInstance !== secondInstance, `retry did not use a fresh admission: ${firstInstance} -> ${secondInstance}`)
  assert(second.body.codebuff_metadata?.freebuff_instance_id === secondInstance, 'retry body instance id mismatch')
  assert(second.body.codebuff_metadata?.run_id === 'run_stub', 'retry missing run id')
  assert(hits.session === sessionsBefore + 1, `expected one new admission, got ${hits.session - sessionsBefore}`)
  assert(hits.run === runsBefore + 1, `expected one new run, got ${hits.run - runsBefore}`)
  assert(JSON.parse(chatRes.body)?.id === 'chat_stub', 'retry response not forwarded')
  return `admits=${hits.session - sessionsBefore}, runs=${hits.run - runsBefore}`
})

await check('repeated session gate preserves upstream error after one retry', async () => {
  chatGateRemaining = 2
  chatAttempts = []
  const sessionsBefore = hits.session
  const chatRes = await callChat()
  assert(chatRes.statusCode === 428, `expected 428, got ${chatRes.statusCode}: ${chatRes.body}`)
  assert(chatAttempts.length === 2, `expected 2 attempts max, got ${chatAttempts.length}`)
  assert(JSON.parse(chatRes.body)?.error === 'waiting_room_required', `upstream error not preserved: ${chatRes.body}`)
  assert(hits.session === sessionsBefore + 1, `expected one re-admission, got ${hits.session - sessionsBefore}`)
  chatGateRemaining = 0
  return 'upstream 428 forwarded after retry'
})

await check('logout clears credentials and removes provider', async () => {
  const res = await service.logout()
  assert(res.ok === true && hits.logout === 1, 'logout endpoint not called')
  assert(service.connected === false, 'still connected')
  const info = await service.info()
  assert(info.connected === false, 'info still connected')
  const cfg = JSON.parse(await fsp.readFile(path.join(xdgConfig, 'opencode', 'opencode.json'), 'utf8'))
  assert(!cfg.providers.freebuff, 'provider still registered')
  return 'credentials + provider cleared'
})

upstream.close()
await fsp.rm(root, { recursive: true, force: true })
const failed = results.filter((r) => !r.ok).length
if (!json) console.log(`\nFREEBUFF AUTH: ${failed ? `FAIL (${failed})` : 'PASS'}`)
process.exit(failed ? 1 : 0)
