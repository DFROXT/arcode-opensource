#!/usr/bin/env node
// Checks the local egress bridge end to end on any platform.
//
//   1. spawn a stub engine that speaks `serve --hostname ... --port 0`
//   2. spawn packaging/egress-bridge.mjs in front of it with a temp state file
//   3. assert both /_arcodeapp/egress* and /_olliecode/egress* are answered
//   4. assert /egress/config and /egress/probe persist state to arcode-egress.json
//   5. assert unrelated requests (including SSE) are proxied to the engine
//   6. stop the bridge and confirm the stub engine is reaped
//
// Usage: node scripts/test-egress-bridge.mjs [--json]
// Exit codes: 0 pass, 1 failure, 2 usage error.

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { warpStatusConnected, warpAddressKey, warpTraceOn, translateStockEvent, ensureStockNativeModelConfig } from '../packaging/egress-bridge.mjs'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BRIDGE = path.join(repo, 'packaging', 'egress-bridge.mjs')
const SHIM = path.join(repo, 'packaging', 'stock-engine-service.js')
const json = process.argv.includes('--json')
const results = []

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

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

function killTree(pid) {
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref()
    } else {
      process.kill(pid, 'SIGTERM')
    }
  } catch {}
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function waitForLine(child, pattern, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let tail = ''
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${pattern}; tail=${tail.slice(-300)}`)), timeoutMs)
    const onData = (chunk) => {
      tail += chunk.toString('utf8')
      const match = pattern.exec(tail)
      if (match) {
        clearTimeout(timer)
        child.stdout.off('data', onData)
        child.stderr.off('data', onData)
        resolve(match[1] ?? tail.trim())
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('close', (code) => {
      clearTimeout(timer)
      reject(new Error(`process exited ${code} before match; tail=${tail.slice(-300)}`))
    })
  })
}

if (!json) console.log('== Egress bridge')

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'arcode-egress-test-'))

// Stub Freebuff login/API host so the bridge's real sign-in flow can be
// exercised end to end without touching freebuff.com or real credentials.
let freebuffPending = true
const freebuffStub = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/api/auth/cli/code') {
      const body = JSON.parse(raw || '{}')
      send(200, { fingerprintId: body.fingerprintId, fingerprintHash: 'b'.repeat(64), loginUrl: 'https://freebuff.com/login?auth_code=stub', expiresAt: Date.now() + 3600000 })
    } else if (url.pathname === '/api/auth/cli/status') {
      if (freebuffPending) send(401, { error: 'Authentication failed' })
      else send(200, { user: { id: 'usr_stub', email: 'stub@example.com', authToken: 'tok_stub' } })
    } else if (url.pathname === '/api/v1/freebuff/models') {
      send(200, {
        protocol: 1,
        fetchId: 'fbf1.stub',
        rows: [
          { key: 'm-deepseek', handle: 'fbm1.stub', displayName: 'DeepSeek V4.1 Flash', access: 'open' },
          { key: 'm-locked', handle: 'fbm1.locked', displayName: 'Locked Model', access: 'locked' },
        ],
      })
    } else if (url.pathname === '/api/v1/freebuff/session' || url.pathname === '/api/v1/freebuff/session/admission') {
      send(200, { status: 'active', instanceId: 'inst_stub', remainingMs: 1800000, freebucks: { daily: { limit: 25, spent: 5, remaining: 20, resetAt: null } }, freeWindows: { dayLimit: 3, dayUsed: 1 } })
    } else if (url.pathname === '/api/v1/agent-runs') {
      send(200, { runId: 'run_stub' })
    } else if (url.pathname === '/api/v1/chat/completions') {
      send(200, { id: 'chat_stub', object: 'chat.completion', choices: [] })
    } else if (url.pathname === '/api/auth/cli/logout') {
      send(200, { ok: true })
    } else {
      send(404, { error: `unexpected freebuff stub path: ${url.pathname}` })
    }
  })
})
await new Promise((resolve) => freebuffStub.listen(0, '127.0.0.1', resolve))
const freebuffStubUrl = `http://127.0.0.1:${freebuffStub.address().port}`
const bridgeXdgConfig = path.join(root, 'xdg-config')
const testProxyPort = 43189 + (Number(process.pid) % 1000)
const testQoderProxyPort = 45000 + (Number(process.pid) % 1000)
const testXdg = path.join(root, 'xdg-config2')

await check('shim and bridge sources carry their markers', () => {
  assert(fs.readFileSync(BRIDGE, 'utf8').includes('arcode-open-source: local egress bridge'), 'bridge marker missing')
  assert(fs.readFileSync(SHIM, 'utf8').includes('arcode-open-source: stock-engine service shim'), 'shim marker missing')
  return 'markers present'
})

const stub = path.join(root, 'stub-engine.mjs')
await fsp.writeFile(stub, [
  "#!/usr/bin/env node",
  "import http from 'node:http'",
  "import zlib from 'node:zlib'",
  "const args = process.argv.slice(2)",
  "if (!args.includes('serve')) process.exit(1)",
  "if (args.includes('--service')) process.exit(1)",
  "const idx = args.indexOf('--port')",
  "const port = idx === -1 ? 0 : Number(args[idx + 1])",
  "http.createServer((req, res) => {",
  "  if (req.url === '/api/ping') { res.writeHead(200, {'content-type':'text/plain'}); res.end('pong'); return }",
  "  if (req.url.startsWith('/api/skill')) {",
  "    const payload = Buffer.from(JSON.stringify({location:{directory:'/tmp'},data:[{name:'demo-skill',description:'stock engine shape',location:'/builtin/demo-skill.md',content:'body'},{name:'customize-opencode',description:'builtin',location:'',content:'x'}]}), 'utf8')",
  "    const accept = String(req.headers['accept-encoding'] ?? '')",
  "    if (req.url.includes('force-gzip=1') || accept.includes('gzip')) { res.writeHead(200, {'content-type':'application/json','content-encoding':'gzip'}); res.end(zlib.gzipSync(payload)); return }",
  "    res.writeHead(200, {'content-type':'application/json'}); res.end(payload); return",
  "  }",
  "  if (req.url === '/api/stream') { res.writeHead(200, {'content-type':'text/event-stream'}); res.write('data: ok\\n\\n'); res.end(); return }",
  "  if (req.url === '/api/event' || req.url.startsWith('/api/event?')) {",
  "    res.writeHead(200, {'content-type':'text/event-stream; charset=utf-8'});",
  "    const t = 1700000000000",
  "    const sid = 'ses_sse', mid = 'msg_sse', textId = 'text-0'",
  "    const send = (id, type, data) => res.write('data: ' + JSON.stringify({id, type, data}) + '\\n\\n')",
  "    send('evt_0', 'server.connected', {})",
  "    res.write(': heartbeat\\n\\n')",
  "    send('evt_1', 'session.next.step.started', {timestamp:t, sessionID:sid, assistantMessageID:mid, agent:'build', model:'mock/mock-model'})",
  "    send('evt_2', 'session.next.text.started', {timestamp:t+1, sessionID:sid, assistantMessageID:mid, textID:textId})",
  "    send('evt_3', 'session.next.text.delta', {timestamp:t+2, sessionID:sid, assistantMessageID:mid, textID:textId, delta:'hello'})",
  "    send('evt_4', 'session.next.text.ended', {timestamp:t+3, sessionID:sid, assistantMessageID:mid, textID:textId, text:'hello'})",
  "    send('evt_5', 'session.next.step.ended', {timestamp:t+4, sessionID:sid, assistantMessageID:mid, finish:'stop', cost:0, tokens:{input:10,output:5,reasoning:0,cache:{read:0,write:0}}})",
  "    if (req.url.includes('reconnect=1')) {",
  "      setTimeout(() => {",
  "        send('evt_6', 'session.next.tool.called', {timestamp:t+5, sessionID:sid, assistantMessageID:mid, callID:'call_shell_1', tool:'shell', provider:{executed:true, metadata:{shellID:'sh_1'}}})",
  "        send('evt_7', 'session.next.tool.progress', {timestamp:t+6, sessionID:sid, assistantMessageID:mid, callID:'call_shell_1', metadata:{shellID:'sh_1', output:'running'}})",
  "        send('evt_8', 'shell.created', {info:{id:'sh_1', command:'sleep 5'}})",
  "        send('evt_9', 'session.next.tool.success', {timestamp:t+7, sessionID:sid, assistantMessageID:mid, callID:'call_shell_1', provider:{executed:true, metadata:{shellID:'sh_1'}}, content:[]})",
  "      }, 180)",
  "      setTimeout(() => res.end(), 4000)",
  "      return",
  "    }",
  "    res.end(); return",
  "  }",
  "  if (req.method === 'POST' && req.url.startsWith('/api/session/') && req.url.endsWith('/prompt')) {",
  "    let raw = ''",
  "    req.on('data', (chunk) => { raw += chunk })",
  "    req.on('end', () => {",
  "      let parsed = {}",
  "      try { parsed = JSON.parse(raw || '{}') } catch {}",
  "      if (!parsed.prompt) { res.writeHead(400, {'content-type':'application/json'}); res.end(JSON.stringify({_tag:'InvalidRequestError', message:'Missing key at [\"prompt\"]'})); return }",
  "      res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({data:{id:parsed.id ?? 'msg_stub', sessionID:'ses_stub', prompt:parsed.prompt, delivery:parsed.delivery ?? 'steer'}}))",
  "    })",
  "    return",
  "  }",
  "  if (req.url.startsWith('/api/') || req.url.startsWith('/_arcodeapp/') || req.url.startsWith('/_olliecode/')) { res.writeHead(200, {'content-type':'text/html; charset=utf-8'}); res.end('<!doctype html><html><body>spa</body></html>'); return }",
  "  if (req.url.startsWith('/vcs')) { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({branch:'main',default_branch:'master'})); return }",
  "  res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({engine:true,url:req.url}))",
  "}).listen(port, '127.0.0.1', () => console.log('stub listening on http://127.0.0.1:' + server.address().port))",
].join('\n').replace("http.createServer", "const server = http.createServer"), 'utf8')
if (process.platform !== 'win32') await fsp.chmod(stub, 0o755)

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

// A fake warp-cli plus a fake SOCKS5 WARP proxy let the rotation path run
// without touching the host's real WARP install or the network.
const warpPort = await freePort()
const warpState = path.join(root, 'warp-state.json')
const warpCalls = path.join(root, 'warp-calls.log')
const warpIp = path.join(root, 'warp-ip.txt')
await fsp.writeFile(warpState, JSON.stringify({ connected: false, protocol: 'MASQUE', identity: 0 }))
await fsp.writeFile(warpIp, '203.0.113.10')
const warpScript = path.join(root, 'fake-warp-cli.mjs')
await fsp.writeFile(warpScript, [
  "import fs from 'node:fs'",
  `const stateFile = ${JSON.stringify(warpState)}`,
  `const callsFile = ${JSON.stringify(warpCalls)}`,
  `const ipFile = ${JSON.stringify(warpIp)}`,
  `const proxyPort = ${warpPort}`,
  "const rawArgs = process.argv.slice(2)",
  "const args = rawArgs.filter((a) => a !== '--accept-tos')",
  "fs.appendFileSync(callsFile, args.join(' ') + '\\n')",
  "const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : { connected: false, protocol: 'MASQUE', identity: 0 }",
  "const save = () => fs.writeFileSync(stateFile, JSON.stringify(state))",
  "const cmd = args.join(' ')",
  "if (cmd === 'status') { console.log(state.connected ? 'Status update: Connected\\nNetwork: unstable' : 'Status update: Disconnected'); process.exit(0) }",
  "if (cmd === 'settings') { console.log('Merged configuration:\\n\\t(consumer overrides)\\tMode: WarpProxy on port ' + proxyPort + '\\n\\t(consumer overrides)\\tWARP tunnel protocol: ' + state.protocol); process.exit(0) }",
  "if (args[0] === 'tunnel' && args[1] === 'protocol' && args[2] === 'set') { state.protocol = args[3].toUpperCase(); save(); process.exit(0) }",
  "if (args[0] === 'tunnel' && args[1] === 'rotate-keys') { state.identity += 1; fs.writeFileSync(ipFile, '203.0.113.' + (10 + state.identity)); save(); process.exit(0) }",
  "if (cmd === 'connect') { state.connected = true; save(); process.exit(0) }",
  "if (cmd === 'disconnect') { state.connected = false; save(); process.exit(0) }",
  "if (cmd === 'registration new' || cmd === 'register') { state.identity += 1; fs.writeFileSync(ipFile, '203.0.113.' + (10 + state.identity)); save(); process.exit(0) }",
  "if (cmd === 'registration delete') { process.exit(0) }",
  "if (args[0] === 'mode' || args[0] === 'proxy') { process.exit(0) }",
  "process.exit(0)",
].join('\n'), 'utf8')
const warpLauncher = process.platform === 'win32'
  ? path.join(root, 'fake-warp-cli.cmd')
  : path.join(root, 'fake-warp-cli.sh')
if (process.platform === 'win32') {
  await fsp.writeFile(warpLauncher, `@echo off\r\n"${process.execPath}" "${warpScript}" %*\r\n`, 'utf8')
} else {
  await fsp.writeFile(warpLauncher, `#!/bin/sh\nexec "${process.execPath}" "${warpScript}" "$@"\n`, 'utf8')
  await fsp.chmod(warpLauncher, 0o755)
}

const socksServer = net.createServer((socket) => {
  let stage = 'greet'
  let buf = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    for (;;) {
      if (stage === 'greet') {
        if (buf.length < 2 || buf.length < 2 + buf[1]) return
        const methods = buf[1]
        socket.write(Buffer.from([5, 0]))
        buf = buf.subarray(2 + methods)
        stage = 'request'
      } else if (stage === 'request') {
        if (buf.length < 5) return
        const atyp = buf[3]
        const addrLen = atyp === 1 ? 4 : atyp === 3 ? 1 + buf[4] : 16
        const need = 4 + addrLen + 2
        if (buf.length < need) return
        socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
        buf = buf.subarray(need)
        stage = 'http'
      } else if (stage === 'http') {
        if (buf.indexOf('\r\n\r\n') < 0) return
        const ip = fs.readFileSync(warpIp, 'utf8').trim()
        const body = `ip=${ip}\nwarp=on\ncolo=TST\nloc=XX\n`
        socket.end(`HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`)
        stage = 'done'
        return
      } else {
        return
      }
    }
  })
  socket.on('error', () => {})
})
await new Promise((resolve) => socksServer.listen(warpPort, '127.0.0.1', resolve))

const stateFile = path.join(root, 'service.json')
let bridgeChild = null
let bridgeUrl = null

const engineLauncher = process.platform === 'win32'
  ? path.join(root, 'stub-engine.cmd')
  : stub
if (process.platform === 'win32') {
  await fsp.writeFile(engineLauncher, `@echo off\r\n"${process.execPath}" "${stub}" %*\r\n`, 'utf8')
}

await check('warp-cli status text is parsed in every shape', () => {
  assert(warpStatusConnected('Status update: Connected'), 'modern Connected line not parsed')
  assert(warpStatusConnected('Connected'), 'legacy Connected line not parsed')
  assert(warpStatusConnected('{"status":"Connected"}'), 'JSON Connected status not parsed')
  assert(!warpStatusConnected('Status update: Connecting'), 'Connecting treated as Connected')
  assert(!warpStatusConnected('Status update: Disconnected'), 'Disconnected treated as Connected')
  assert(!warpStatusConnected('Network: unstable'), 'unrelated text treated as Connected')
  return 'Connected / Connecting / Disconnected'
})

await check('WARP exit identity follows the IPv6 /64 and accepts on/plus', () => {
  const a = warpAddressKey('2a09:bac5:3c0f:1d05::2e4:83')
  const b = warpAddressKey('2a09:bac5:3c08:25c3::3c3:1')
  const same = warpAddressKey('2a09:bac5:3c0f:1d05:0:0:1:2')
  assert(a === '2a09:bac5:3c0f:1d05', `bad key ${a}`)
  assert(b === '2a09:bac5:3c08:25c3', `bad key ${b}`)
  assert(a === same, 'same /64 not collapsed')
  assert(a !== b, 'different /64 collided')
  assert(warpAddressKey('203.0.113.10') === '203.0.113.10', 'ipv4 key wrong')
  assert(warpTraceOn('on') && warpTraceOn('plus') && !warpTraceOn('off') && !warpTraceOn(''), 'warp=on parsing wrong')
  return 'warpAddressKey / warpTraceOn verified'
})

await check('bridge starts in front of the stub engine', async () => {
  bridgeChild = spawn(process.execPath, [BRIDGE, '--engine', engineLauncher, '--state', stateFile], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ARCODE_FREEBUFF_PROXY_PORT: String(testProxyPort),
      ARCODE_QODER_PROXY_PORT: String(testQoderProxyPort),
      ARCODE_XDG_CONFIG: testXdg,
      ARCODE_WARP_CLI: warpLauncher,
      ARCODE_WARP_PROXY_PORT: String(warpPort),
      ARCODE_TRACE_URL: 'http://warp.test/cdn-cgi/trace',
      ARCODE_FREEBUFF_BASE: freebuffStubUrl,
      ARCODE_FREEBUFF_API: freebuffStubUrl,
      ARCODE_FREEBUFF_CATALOG_BASE: `${freebuffStubUrl}/constants`,
      XDG_CONFIG_HOME: testXdg,
    },
  })
  const line = await waitForLine(bridgeChild, /listening on (http:\/\/[^\s]+)/)
  bridgeUrl = line.replace(/[.,;]+$/, '')
  assert(alive(bridgeChild.pid), 'bridge died after listening')
  return bridgeUrl
})

await check('both egress prefixes return config, state and capabilities', async () => {
  for (const prefix of ['/_arcodeapp/egress', '/_olliecode/egress']) {
    const response = await fetch(bridgeUrl + prefix)
    assert(response.status === 200, `${prefix} returned ${response.status}`)
    const body = await response.json()
    assert(body.config && body.state && body.capabilities, `${prefix} payload incomplete`)
    assert(body.config.autoRotateOnLimit === true, `${prefix} missing default config`)
  }
  return '2 prefixes answered'
})

await check('config POST persists arcode-egress.json', async () => {
  const response = await fetch(bridgeUrl + '/_arcodeapp/egress/config', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true, activeMethod: 'tor', autoRotateOnLimit: false }),
  })
  assert(response.status === 200, `config status ${response.status}`)
  const body = await response.json()
  assert(body.config.activeMethod === 'tor', 'config not echoed')
  await fsp.access(path.join(root, 'arcode-egress.json'))
  return 'state file written'
})

await check('engine requests and SSE streams are proxied', async () => {
  const ping = await fetch(bridgeUrl + '/api/ping')
  assert(ping.status === 200 && (await ping.text()) === 'pong', 'proxy /api/ping failed')
  const stream = await fetch(bridgeUrl + '/api/stream')
  assert(stream.status === 200 && (await stream.text()).includes('data: ok'), 'proxy SSE failed')
  return 'HTTP + SSE proxied'
})

await check('stock session.next SSE events translate for the fork reducer', async () => {
  const response = await fetch(bridgeUrl + '/api/event')
  assert(response.status === 200, `event status ${response.status}`)
  assert((response.headers.get('content-type') ?? '').includes('text/event-stream'), 'not an event stream')
  const text = await response.text()
  assert(text.includes('server.connected'), 'server.connected lost')
  assert(text.includes(': heartbeat'), 'heartbeat comment lost')
  assert(!text.includes('session.next.'), 'untranslated session.next event leaked')
  const events = text
    .split(/\n\n/)
    .filter((f) => f.includes('data:'))
    .map((f) => JSON.parse(f.split('\n').find((l) => l.startsWith('data:')).slice(5).trim()))
  const types = events.map((e) => e.type)
  assert(types.includes('session.execution.started'), 'execution.started missing')
  assert(types.includes('session.step.started'), 'step.started missing')
  assert(types.includes('session.text.delta'), 'text.delta missing')
  assert(types.includes('session.step.ended'), 'step.ended missing')
  assert(types.includes('session.execution.succeeded'), 'execution.succeeded missing')
  const started = events.find((e) => e.type === 'session.step.started')
  assert(started.data.started === 1700000000000 && started.created === 1700000000000, 'step.started timing missing')
  const delta = events.find((e) => e.type === 'session.text.delta')
  assert(delta.data.delta === 'hello' && delta.created === 1700000000002, 'text delta shape wrong')
  return 'session.execution / step / text events translated'
})

await check('SSE hub replays tool/shell events missed during a client reconnect', async () => {
  // Client 1 connects, reads the opening burst, then drops mid-command.
  const ac = new AbortController()
  const first = await fetch(bridgeUrl + '/api/event?reconnect=1', { signal: ac.signal })
  assert(first.status === 200, `first stream status ${first.status}`)
  const reader = first.body.getReader()
  const dec = new TextDecoder()
  let seen = ''
  while (!seen.includes('session.text.delta')) {
    const { value, done } = await reader.read()
    if (done) break
    seen += dec.decode(value, { stream: true })
  }
  assert(seen.includes('session.text.delta'), 'first client missed opening burst')
  ac.abort()
  try { await reader.cancel() } catch {}

  // Tool/shell events fire while no renderer is attached.
  await new Promise((r) => setTimeout(r, 420))

  // Client 2 reconnects and must receive the missed events from the hub buffer.
  const second = await fetch(bridgeUrl + '/api/event')
  assert(second.status === 200, `second stream status ${second.status}`)
  const reader2 = second.body.getReader()
  let replayed = ''
  const deadline = Date.now() + 2500
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader2.read(),
      new Promise((r) => setTimeout(() => r({ timeout: true }), 400)),
    ])
    if (chunk.timeout) break
    if (chunk.done) break
    replayed += dec.decode(chunk.value, { stream: true })
    if (replayed.includes('session.tool.success')) break
  }
  try { await reader2.cancel() } catch {}
  assert(replayed.includes('session.tool.called'), 'reconnect lost session.tool.called')
  assert(replayed.includes('session.tool.progress'), 'reconnect lost session.tool.progress')
  assert(replayed.includes('shell.created'), 'reconnect lost shell.created')
  assert(replayed.includes('session.tool.success'), 'reconnect lost session.tool.success')
  assert(!replayed.includes('session.text.delta'), 'already-delivered events replayed twice')
  return 'missed tool + shell frames replayed once on reconnect'
})

await check('native opencode models are rewritten to aisdk in global config', async () => {
  const cfgRoot = path.join(root, 'xdg-native')
  const cacheDir = path.join(cfgRoot, 'cache', 'opencode')
  const configDir = path.join(cfgRoot, 'config', 'opencode')
  await fsp.mkdir(cacheDir, { recursive: true })
  await fsp.mkdir(configDir, { recursive: true })
  await fsp.writeFile(path.join(cacheDir, 'models.json'), JSON.stringify({
    opencode: {
      models: {
        'native-one': { id: 'native-one', provider: { api: 'https://opencode.ai/inference/openai/v1' }, variants: { low: {}, high: {}, max: {} } },
        'aisdk-one': { id: 'aisdk-one', provider: { npm: '@ai-sdk/openai', api: 'https://opencode.ai/inference/openai/v1' } },
      },
    },
  }), 'utf8')
  await fsp.writeFile(path.join(configDir, 'opencode.jsonc'), JSON.stringify({
    provider: { custom: { npm: '@ai-sdk/openai-compatible', models: { keep: { name: 'Keep' } } } },
  }), 'utf8')
  const result = ensureStockNativeModelConfig({
    HOME: cfgRoot,
    XDG_CONFIG_HOME: path.join(cfgRoot, 'config'),
    XDG_CACHE_HOME: path.join(cfgRoot, 'cache'),
  })
  assert(result.changed === true, 'config was not updated')
  const saved = JSON.parse(fs.readFileSync(result.file, 'utf8'))
  assert(saved.provider.custom.models.keep.name === 'Keep', 'existing provider clobbered')
  assert(saved.provider.opencode.models['native-one'].provider.npm === '@ai-sdk/openai-compatible', 'native npm missing')
  assert(saved.provider.opencode.models['native-one'].provider.api === 'https://opencode.ai/inference/openai/v1', 'native api missing')
  assert(Array.isArray(saved.provider.opencode.models['native-one'].variants) && saved.provider.opencode.models['native-one'].variants.length === 0, 'variants sentinel missing (stock 2.6.7 would rebuild and drop max)')
  assert(saved.provider.opencode.models['aisdk-one'] === undefined, 'aisdk model needlessly rewritten')
  const second = ensureStockNativeModelConfig({
    HOME: cfgRoot,
    XDG_CONFIG_HOME: path.join(cfgRoot, 'config'),
    XDG_CACHE_HOME: path.join(cfgRoot, 'cache'),
  })
  assert(second.changed === false, 'second run was not idempotent')
  return 'merged native-one -> aisdk, variants sentinel, custom preserved'
})

await check('stock HTML fallbacks on fork-only /api routes become JSON', async () => {
  const inbox = await fetch(bridgeUrl + '/api/session/ses_test/inbox')
  assert(inbox.status === 200, `inbox status ${inbox.status}`)
  assert((inbox.headers.get('content-type') ?? '').includes('application/json'), `inbox content-type ${inbox.headers.get('content-type')}`)
  const inboxBody = await inbox.json()
  assert(Array.isArray(inboxBody.data) && inboxBody.data.length === 0, 'inbox data not an empty array')

  const vcs = await fetch(bridgeUrl + '/api/vcs?location[directory]=' + encodeURIComponent(root))
  assert(vcs.status === 200, `vcs status ${vcs.status}`)
  assert((vcs.headers.get('content-type') ?? '').includes('application/json'), `vcs content-type ${vcs.headers.get('content-type')}`)
  const vcsBody = await vcs.json()
  assert(vcsBody.location?.directory === root, 'vcs location missing')
  assert(vcsBody.data?.branch?.current === 'main' && vcsBody.data?.branch?.default === 'master', 'vcs branch not translated')

  const missing = await fetch(bridgeUrl + '/api/not-a-real-route')
  assert(missing.status === 404, `missing route status ${missing.status}`)
  assert((missing.headers.get('content-type') ?? '').includes('application/json'), 'missing route is not JSON')
  const missingBody = await missing.json()
  assert(typeof missingBody.message === 'string', 'missing route message missing')

  const stats = await fetch(bridgeUrl + '/api/experimental/session/stats')
  assert(stats.status === 200, `stats status ${stats.status}`)
  const statsBody = await stats.json()
  assert(statsBody.data && typeof statsBody.data.sessions === 'number', 'stats shape wrong')
  return 'HTML fallbacks answered with JSON'
})

await check('stock /api/skill payload gains Skill.Info id and path', async () => {
  const response = await fetch(bridgeUrl + '/api/skill')
  assert(response.status === 200, `status ${response.status}`)
  const body = await response.json()
  assert(Array.isArray(body.data) && body.data.length === 2, 'skill list missing')
  const skill = body.data.find((item) => item.name === 'demo-skill')
  assert(skill, 'demo-skill missing')
  assert(skill.id === 'demo-skill', `id not filled from name: ${skill.id}`)
  assert(skill.path === '/builtin/demo-skill.md', `path not filled from location: ${skill.path}`)
  assert(skill.content === 'body' && skill.description === 'stock engine shape', 'content/description dropped')
  assert(skill.autoinvoke === false, 'autoinvoke default missing')
  const builtin = body.data.find((item) => item.name === 'customize-opencode')
  assert(builtin, 'built-in skill missing')
  assert(builtin.id === 'customize-opencode', `builtin id not filled: ${builtin.id}`)
  assert(typeof builtin.path === 'string' && typeof builtin.autoinvoke === 'boolean', 'builtin shape incomplete')
  assert(body.location?.directory === '/tmp', 'envelope location lost')
  return 'id + path + autoinvoke added'
})

await check('gzip-compressed /api/skill is decoded before normalization', async () => {
  const response = await fetch(bridgeUrl + '/api/skill?force-gzip=1', {
    headers: { 'accept-encoding': 'gzip, deflate, br' },
  })
  assert(response.status === 200, `status ${response.status}`)
  assert(!response.headers.get('content-encoding'), `content-encoding leaked: ${response.headers.get('content-encoding')}`)
  const body = await response.json()
  assert(Array.isArray(body.data) && body.data.length === 2, 'compressed skill list missing')
  for (const skill of body.data) {
    assert(typeof skill.id === 'string' && skill.id.length > 0, `${skill.name} missing Skill.ID`)
    assert(typeof skill.path === 'string', `${skill.name} missing path`)
    assert(typeof skill.autoinvoke === 'boolean', `${skill.name} missing autoinvoke`)
  }
  return 'gzip decoded and normalized'
})

await check('fork prompt bodies are translated for the stock engine', async () => {
  const response = await fetch(bridgeUrl + '/api/session/ses_test/prompt', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'msg_test',
      text: 'hello',
      files: [{ type: 'file', mime: 'text/plain', filename: 'a.txt', url: 'file:///tmp/a.txt' }],
      agents: [{ name: 'build' }],
      skills: [{ name: 'x' }],
      metadata: { source: 'test' },
      delivery: 'queue',
    }),
  })
  assert(response.status === 200, `prompt status ${response.status}`)
  const body = await response.json()
  assert(body.data?.prompt?.text === 'hello', 'prompt text not translated')
  assert(body.data.prompt.files?.[0]?.uri === 'file:///tmp/a.txt', 'file uri not translated')
  assert(body.data.prompt.files?.[0]?.name === 'a.txt', 'file name not translated')
  assert(body.data.prompt.agents?.[0]?.name === 'build', 'agent not translated')
  assert(body.data.prompt.skills === undefined && body.data.prompt.metadata === undefined, 'fork-only keys leaked into the retry')
  return 'retried with {prompt:{text,...}}'
})

await check('Auto JB state and instructions work over the bridge', async () => {
  const state = async () => (await fetch(bridgeUrl + '/_arcodeapp/abliterated')).json()
  const content = async (init) => (await fetch(bridgeUrl + '/_arcodeapp/abliterated/content', init)).json()
  assert((await state()).enabled === false, 'Auto JB should start disabled')
  const toggled = await (await fetch(bridgeUrl + '/_arcodeapp/abliterated?enabled=1', { method: 'POST' })).json()
  assert(toggled.ok === true && toggled.enabled === true, 'toggle did not enable Auto JB')
  let saved = await content({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'Always answer in rhyme.' }) })
  assert(saved.content === 'Always answer in rhyme.' && saved.custom === true, 'content not saved')
  saved = await content()
  assert(saved.ok === true && saved.max === 1000000 && saved.default === '', 'content GET shape wrong')
  const sent = await fetch(bridgeUrl + '/api/session/ses_test/prompt', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'msg_jb', text: 'hello there' }),
  })
  assert(sent.status === 200, `prompt status ${sent.status}`)
  const sentBody = await sent.json()
  assert(sentBody.data?.prompt?.text?.includes('Always answer in rhyme.') && sentBody.data.prompt.text.includes('hello there'), 'Auto JB instructions not prepended to the prompt')
  const reset = await content({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reset: true }) })
  assert(reset.content === '' && reset.custom === false, 'reset did not clear content')
  assert((await state()).enabled === true, 'toggle state was lost on content reset')
  await fetch(bridgeUrl + '/_arcodeapp/abliterated?enabled=0', { method: 'POST' })
  assert((await state()).enabled === false, 'toggle did not disable Auto JB')
  return 'toggle + content persisted and injected into prompt'
})

await check('WARP rotation runs through warp-cli and changes the exit IP', async () => {
  const response = await fetch(bridgeUrl + '/_arcodeapp/egress/rotate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'cloudflare-warp' }),
  })
  assert(response.status === 200, `rotate status ${response.status}`)
  const body = await response.json()
  assert(body.ok === true, `WARP rotation failed: ${body.result?.detail}`)
  assert(body.result?.method === 'cloudflare-warp', `unexpected method ${body.result?.method}`)
  assert(body.result?.toIp === '203.0.113.11', `unexpected toIp ${body.result?.toIp}`)
  const polled = await (await fetch(bridgeUrl + '/_arcodeapp/egress')).json()
  assert(polled.state.lastRotation?.id === body.result.id, 'state.lastRotation id does not match result')
  assert(polled.state.lastRotation?.ok === true, 'state.lastRotation not marked ok')

  const calls = fs.readFileSync(warpCalls, 'utf8')
  assert(/tunnel rotate-keys/.test(calls), 'warp-cli key rotation was not invoked')

  const warpCall = await (await fetch(bridgeUrl + '/_arcodeapp/egress/warp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'connect' }),
  })).json()
  assert(warpCall.ok === false, 'bridge connect action was allowed')
  assert(/Arcode reset engine/i.test(warpCall.output ?? ''), 'read-only WARP message missing')
  return body.result.detail
})

await check('unknown egress route returns structured error, not HTML 404', async () => {
  const response = await fetch(bridgeUrl + '/_arcodeapp/egress/nonexistent', { method: 'POST' })
  assert(response.status === 404, `status ${response.status}`)
  const body = await response.json()
  assert(typeof body.error === 'string', 'missing error message')
  return body.error
})

await check('fork-only account routes return JSON instead of the engine HTML shell', async () => {
  const post = (path) => fetch(bridgeUrl + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })

  const before = await (await fetch(bridgeUrl + '/_arcodeapp/freebuff')).json()
  assert(before.connected === false, 'freebuff status should start disconnected')

  const started = await (await post('/_arcodeapp/freebuff/start')).json()
  assert(started.ok === true && started.loginUrl === 'https://freebuff.com/login?auth_code=stub', `login code failed: ${JSON.stringify(started)}`)

  const pending = await (await post('/_arcodeapp/freebuff/status')).json()
  assert(pending.status === 'pending', `expected pending, got ${JSON.stringify(pending)}`)

  freebuffPending = false
  const connected = await (await post('/_arcodeapp/freebuff/status')).json()
  assert(connected.status === 'connected' && connected.email === 'stub@example.com' && connected.providerWritten === true, `sign-in failed: ${JSON.stringify(connected)}`)
  const providerCfg = JSON.parse(await fsp.readFile(path.join(testXdg, 'opencode', 'opencode.json'), 'utf8'))
  const base = providerCfg.providers.freebuff.settings.baseURL
  assert(base === `http://127.0.0.1:${testProxyPort}/freebuff/v1`, `provider baseURL not on the stable port: ${base}`)
  assert(base.split('/')[2] !== bridgeUrl.split('/')[2], 'provider baseURL points at the ephemeral bridge port')

  const info = await (await fetch(bridgeUrl + '/_arcodeapp/freebuff')).json()
  assert(info.connected === true && info.quota?.hoursRemaining === 4, `quota missing: ${JSON.stringify(info)}`)

  const logout = await (await post('/_arcodeapp/freebuff/logout')).json()
  assert(logout.ok === true, 'freebuff logout did not acknowledge')

  const qoder = await (await fetch(bridgeUrl + '/_arcodeapp/qoder')).json()
  assert(qoder.connected === false, 'qoder status should report disconnected')
  const qoderUsage = await (await fetch(bridgeUrl + '/_arcodeapp/qoder/usage')).json()
  assert(qoderUsage.ok === true && qoderUsage.usage === null, 'qoder usage shape wrong')

  const qoderIntegration = await (await fetch(bridgeUrl + '/api/integration/qoder')).json()
  assert(qoderIntegration.data?.id === 'qoder' && Array.isArray(qoderIntegration.data?.connections), 'qoder integration route shape wrong')
  assert(qoderIntegration.data.connections.length === 0, 'qoder integration should have no connections when signed out')
  const qoderProxy = await fetch(bridgeUrl + '/qoder/v1/models')
  assert(qoderProxy.status === 401, `qoder proxy without sign-in returned ${qoderProxy.status}`)

  const reset = await post('/_arcodeapp/reset-limits?mode=fast')
  assert(reset.status === 200, `reset-limits status ${reset.status}`)
  const resetBody = await reset.json()
  assert(resetBody.ok === true && resetBody.mode === 'local', 'reset-limits did not reset the local ledger')

  const unknown = await fetch(bridgeUrl + '/_arcodeapp/fork-only/future')
  assert(unknown.status === 404, `unknown fork route status ${unknown.status}`)
  const unknownBody = await unknown.json()
  assert(/not available in this build/.test(unknownBody.error ?? ''), 'unknown fork route returned HTML or wrong JSON')
  return 'freebuff login + provider + proxy + logout, qoder, reset-limits'
})

await check('usage limits cap prompt dispatches and report state', async () => {
  const api = (suffix, init) => fetch(bridgeUrl + '/_arcodeapp/usage' + suffix, init)
  const post = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const prompt = (session) => fetch(bridgeUrl + `/api/session/${session}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt: { text: 'hello usage' } }),
  })

  // Earlier prompt translation check already consumed one request: reset first.
  let res = await api('/reset', post({}))
  assert(res.status === 200, `reset status ${res.status}`)
  let body = await (await api('')).json()
  assert(body.state.requests === 0 && body.state.blocked === 0, 'reset did not clear counters')

  res = await api('/config', post({ config: { usage: { dailyRequestLimit: 2, perSessionLimit: 0, dailyTokenLimit: 0 } } }))
  assert(res.status === 200, `config status ${res.status}`)

  assert((await prompt('ses_a')).status === 200, 'first prompt blocked early')
  assert((await prompt('ses_a')).status === 200, 'second prompt blocked early')
  const third = await prompt('ses_a')
  assert(third.status === 429, `third prompt status ${third.status}`)
  const thirdBody = await third.json()
  assert(thirdBody.code === 'usage_limit' && thirdBody.limit === 'daily-requests', `gate code/limit ${thirdBody.code}/${thirdBody.limit}`)

  // Per-session cap: block the repeat inside one session, allow another.
  await api('/reset', post({}))
  await api('/config', post({ config: { usage: { dailyRequestLimit: 0, perSessionLimit: 1 } } }))
  assert((await prompt('ses_a')).status === 200, 'session cap first prompt blocked')
  assert((await prompt('ses_a')).status === 429, 'session cap repeat passed')
  assert((await prompt('ses_b')).status === 200, 'session cap leaked across sessions')

  body = await (await api('?session=ses_a')).json()
  assert(body.state.enabled === true && body.state.sessions.ses_a.requests === 1, 'summary sessions off')
  assert(body.session?.requests === 1, 'session query not answered')
  assert(typeof body.state.ratio === 'number', 'summary ratio missing')
  await fsp.access(path.join(root, 'arcode-usage.json'))

  // Disabling the gate restores pass-through.
  await api('/config', post({ config: { usage: { enabled: false } } }))
  assert((await prompt('ses_a')).status === 200, 'disabled gate still blocking')
  await api('/config', post({ config: { usage: { enabled: true, dailyRequestLimit: 0, perSessionLimit: 0 } } }))
  return '429 gate + summary + ledger file'
})

await check('upstream mode meters completion calls with the same gate', async () => {
  const upstreamHits = []
  const upstreamServer = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      upstreamHits.push({ url: req.url, auth: req.headers.authorization ?? '' })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path: req.url }))
    })
  })
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve))
  const upstreamPort = upstreamServer.address().port
  const upstreamState = path.join(root, 'upstream', 'service.json')
  const child = spawn(process.execPath, [BRIDGE, '--upstream', `http://127.0.0.1:${upstreamPort}`, '--api-key', 'sk-test', '--state', upstreamState], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    const line = await waitForLine(child, /listening on (http:\/\/[^\s]+)/)
    const url = line.replace(/[.,;]+$/, '')
    const api = (suffix, init) => fetch(url + '/_arcodeapp/usage' + suffix, init)
    const post = (body) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    await api('/reset', post({}))
    await api('/config', post({ config: { usage: { enabled: true, dailyRequestLimit: 1, perSessionLimit: 0, dailyTokenLimit: 0, resetHour: 0 } } }))
    // Host may have a live WARP/Tor lane; pin direct so the stub upstream is
    // always reachable and the assertion measures the usage gate, not egress.
    await fetch(url + '/_arcodeapp/egress/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config: { enabled: false, activeMethod: 'direct' } }),
    })

    const complete = (session, text) => fetch(url + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-arcode-session': session },
      body: JSON.stringify({ model: 'gpt-test', messages: [{ role: 'user', content: text }] }),
    })

    const first = await complete('up_a', 'hello upstream')
    assert(first.status === 200, `first completion status ${first.status}`)
    const second = await complete('up_a', 'hello again')
    assert(second.status === 429, `second completion status ${second.status}`)
    const gateBody = await second.json()
    assert(gateBody.code === 'usage_limit' && gateBody.limit === 'daily-requests', `gate ${gateBody.code}/${gateBody.limit}`)
    assert(upstreamHits.length === 1, `blocked call reached upstream (${upstreamHits.length})`)
    assert(upstreamHits[0].auth === 'Bearer sk-test', `upstream auth ${upstreamHits[0].auth}`)
    const summary = await (await api('?session=up_a')).json()
    assert(summary.state.requests === 1 && summary.state.blocked === 1, `summary ${summary.state.requests}/${summary.state.blocked}`)
    assert(summary.session?.requests === 1, 'upstream session tally missing')
  } finally {
    killTree(child.pid)
    await new Promise((resolve) => upstreamServer.close(resolve))
  }
  return 'completion POSTs gated, blocked call never reached upstream'
})

await check('stopping the bridge reaps the engine', async () => {
  assert(bridgeChild?.pid > 0, 'bridge pid missing')
  const pid = bridgeChild.pid
  killTree(pid)
  let stopped = false
  for (let i = 0; i < 60; i += 1) {
    if (!alive(pid)) { stopped = true; break }
    await new Promise((r) => setTimeout(r, 100))
  }
  assert(stopped, `bridge pid ${pid} still alive`)
  return `pid ${pid} reaped`
})

await new Promise((resolve) => socksServer.close(resolve))
await new Promise((resolve) => freebuffStub.close(resolve))
await fsp.rm(root, { recursive: true, force: true }).catch(() => undefined)

const failed = results.filter((r) => !r.ok)
if (json) {
  console.log(JSON.stringify({ ok: failed.length === 0, checks: results }, null, 2))
} else {
  console.log('')
  console.log(failed.length === 0 ? 'EGRESS BRIDGE: PASS' : `EGRESS BRIDGE: FAIL (${failed.length})`)
}
process.exit(failed.length === 0 ? 0 : 1)
