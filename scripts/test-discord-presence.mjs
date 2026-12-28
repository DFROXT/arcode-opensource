#!/usr/bin/env node
// Discord Rich Presence: codec, pipe discovery, activity shape, and a live
// round-trip against a fake discord-ipc server.

import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_ACTIVITY_CONFIG,
  DISCORD_INVITE,
  DiscordRpc,
  OP_FRAME,
  OP_HANDSHAKE,
  OP_PING,
  OP_PONG,
  candidatePipes,
  composeActivity,
  decodeFrames,
  encodeFrame,
  normalizeClientId,
  normalizeUser,
} from '../src/desktop/out/main/arcode-discord-ipc.js'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed++
  console.log(`  [${ok ? 'ok' : 'FAIL'}] ${name}${detail ? ` - ${detail}` : ''}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (fn, timeout = 4000) => {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (fn()) return true
    await sleep(15)
  }
  return false
}

// --- unit: client id, pipe list, codec, activity -----------------------------
check('normalizeClientId strips punctuation', normalizeClientId(' 1234-5678-9012-3456 ') === '1234567890123456')
check('normalizeClientId rejects short input', normalizeClientId('12345') === '')
check('normalizeClientId rejects text', normalizeClientId('not-an-id') === '')
check('normalizeClientId accepts snowflake', normalizeClientId('1234567890123456789') === '1234567890123456789')

const parsedUser = normalizeUser({ id: '123456789012345678', username: 'exploit', global_name: 'EXPLOIT', avatar: 'a_abc123', discriminator: '0' })
check('normalizeUser parses READY user', parsedUser?.id === '123456789012345678' && parsedUser.displayName === 'EXPLOIT' && parsedUser.username === 'exploit')
check('normalizeUser builds avatar url', parsedUser?.avatarUrl === 'https://cdn.discordapp.com/avatars/123456789012345678/a_abc123.gif?size=128')
const legacyUser = normalizeUser({ id: '223456789012345678', username: 'olduser', discriminator: '0420' })
check('normalizeUser handles legacy tag', legacyUser?.tag === 'olduser#0420' && legacyUser.displayName === 'olduser#0420')
check('normalizeUser rejects missing id', normalizeUser({ username: 'nope' }) === null && normalizeUser(null) === null)
const noAvatar = normalizeUser({ id: '323456789012345678', username: 'plain' })
check('normalizeUser falls back to username+id', noAvatar?.displayName === 'plain' && noAvatar.avatarUrl === '')
const noName = normalizeUser({ id: '423456789012345678' })
check('normalizeUser falls back to id suffix', noName?.displayName === 'user-5678')

const winPipes = candidatePipes({ platform: 'win32' })
check('Windows pipe list covers 0..9', winPipes.length === 10 && winPipes[0] === '\\\\.\\pipe\\discord-ipc-0' && winPipes[9] === '\\\\.\\pipe\\discord-ipc-9')
const linuxPipes = candidatePipes({ platform: 'linux', env: { XDG_RUNTIME_DIR: '/run/user/1000', TMPDIR: '/tmp' }, uid: 1000 })
check('Linux pipe list includes XDG_RUNTIME_DIR', linuxPipes.includes('/run/user/1000/discord-ipc-0'))
check('Linux pipe list includes snap domain', linuxPipes.includes('/run/user/1000/snap.discord/discord-ipc-0'))
check('Linux pipe list includes flatpak domain', linuxPipes.includes('/run/user/1000/app/com.discordapp.Discord/discord-ipc-3'))

const frame = encodeFrame(OP_HANDSHAKE, { v: 1, client_id: '123456789012345678' })
check('encodeFrame layout', frame.length === 8 + Buffer.byteLength(JSON.stringify({ v: 1, client_id: '123456789012345678' })) && frame.readInt32LE(0) === OP_HANDSHAKE)
const split = Buffer.concat([frame.subarray(0, 5)])
const partial = decodeFrames(split)
check('decodeFrames waits for header', partial.frames.length === 0 && partial.rest.length === 5)
const full = decodeFrames(Buffer.concat([split, frame.subarray(5)]))
check('decodeFrames parses reassembled frame', full.frames.length === 1 && full.frames[0].data.v === 1 && full.frames[0].data.client_id === '123456789012345678')
const doubled = decodeFrames(Buffer.concat([encodeFrame(OP_PING, '{}'), encodeFrame(OP_FRAME, { evt: 'READY' })]))
check('decodeFrames parses back-to-back frames', doubled.frames.length === 2 && doubled.frames[1].data.evt === 'READY')
const badLen = Buffer.alloc(8)
badLen.writeInt32LE(OP_FRAME, 0)
badLen.writeInt32LE(1 << 26, 4)
check('decodeFrames rejects oversized frame', decodeFrames(badLen).error !== null)

const activity = composeActivity({
  config: { ...DEFAULT_ACTIVITY_CONFIG, enabled: true },
  source: { details: 'Fixing chat', state: 'Arcode Open Source' },
  startedAt: 1700000000000,
})
check('activity carries details/state', activity.details === 'Fixing chat' && activity.state === 'Arcode Open Source')
check('activity carries start timestamp', activity.timestamps.start === 1700000000000)
check('activity carries large image', activity.assets.large_image === 'arcode' && activity.assets.large_text === 'Arcode Open Source')
check('activity carries Discord invite button', activity.buttons?.[0]?.url === DISCORD_INVITE && activity.buttons[0].label.length > 0)
const longActivity = composeActivity({ config: { enabled: true }, source: { details: 'x'.repeat(300), state: 'line1\nline2' } })
check('activity clips details to 128', longActivity.details.length === 128)
check('activity flattens newlines', longActivity.state === 'line1 line2')
check('activity returns null when disabled', composeActivity({ config: { enabled: false }, source: {} }) === null)
const noButton = composeActivity({ config: { enabled: true, inviteButton: false }, source: {} })
check('activity omits button when disabled', noButton.buttons === undefined)
check('activity defaults copy', composeActivity({ config: { enabled: true }, source: {} }).details === 'In Arcode')

// --- live round-trip against a fake discord-ipc server -----------------------
const pipePath = process.platform === 'win32'
  ? `\\\\.\\pipe\\arcode-discord-test-${process.pid}-${Date.now()}`
  : path.join(os.tmpdir(), `arcode-discord-test-${process.pid}-${Date.now()}.sock`)

const server = {
  frames: [],
  sockets: new Set(),
  connections: 0,
  pingReply: null,
  readyWaiters: [],
}
const srv = net.createServer((socket) => {
  server.connections++
  server.sockets.add(socket)
  let rx = Buffer.alloc(0)
  socket.on('close', () => server.sockets.delete(socket))
  socket.on('data', (chunk) => {
    rx = Buffer.concat([rx, chunk])
    const { frames, rest } = decodeFrames(rx)
    rx = rest
    for (const f of frames) {
      server.frames.push(f)
      if (f.op === OP_HANDSHAKE && f.data && f.data.v === 1) {
        const ready = encodeFrame(OP_FRAME, { evt: 'READY', data: { v: 1, user: { id: '123456789012345678', username: 'exploit', global_name: 'EXPLOIT', avatar: 'abc123', discriminator: '0' } } })
        socket.write(ready.subarray(0, 4))
        socket.write(ready.subarray(4))
      }
      if (f.op === OP_HANDSHAKE && f.data && f.data.client_id === 'bad') {
        socket.write(encodeFrame(OP_FRAME, { evt: 'ERROR', data: { code: 4000, message: 'Invalid Client ID' } }))
      }
      if (f.op === OP_PONG) server.pingReply = f.body
    }
  })
})
await new Promise((resolve, reject) => {
  srv.once('error', reject)
  srv.listen(pipePath, resolve)
})

const rpc = new DiscordRpc({ retryMs: 150, pingMs: 60000, minSendMs: 25, handshakeTimeoutMs: 2500, connectTimeoutMs: 800 })
rpc.pipePaths = () => [pipePath]
const statuses = []
rpc.on('status', (st) => statuses.push(st))

rpc.configure({ enabled: true, clientId: '123456789012345678' })
const isConnected = await waitFor(() => rpc.status().connected)
check('rpc connects and completes READY handshake', isConnected)
const hs = server.frames.find((f) => f.op === OP_HANDSHAKE)
check('handshake frame has v1 + client id', hs?.data?.v === 1 && hs?.data?.client_id === '123456789012345678')
const fetchedUser = rpc.status().user
check('READY user is auto-fetched into status', fetchedUser?.id === '123456789012345678' && fetchedUser?.displayName === 'EXPLOIT')
check('READY user carries avatar url', fetchedUser?.avatarUrl === 'https://cdn.discordapp.com/avatars/123456789012345678/abc123.png?size=128')
const userStatus = statuses.find((st) => st.user && st.user.id === '123456789012345678')
check('status event carries fetched user', !!userStatus)

const liveActivity = composeActivity({
  config: { ...DEFAULT_ACTIVITY_CONFIG, enabled: true },
  source: { details: 'Live chat', state: 'Arcode Open Source' },
  startedAt: 1710000000000,
})
rpc.setActivity(liveActivity)
const gotActivity = await waitFor(() => server.frames.some((f) => f.op === OP_FRAME && f.data?.cmd === 'SET_ACTIVITY' && f.data?.args?.activity))
const sentFrame = server.frames.find((f) => f.op === OP_FRAME && f.data?.cmd === 'SET_ACTIVITY' && f.data?.args?.activity)
check('SET_ACTIVITY frame arrives', gotActivity)
check('SET_ACTIVITY carries pid + activity', sentFrame?.data?.args?.pid === process.pid && sentFrame?.data?.args?.activity?.details === 'Live chat')
check('SET_ACTIVITY carries invite button', sentFrame?.data?.args?.activity?.buttons?.[0]?.url === DISCORD_INVITE)
check('SET_ACTIVITY carries timestamps', sentFrame?.data?.args?.activity?.timestamps?.start === 1710000000000)

// Duplicate activity must not spam the socket.
const countBefore = server.frames.filter((f) => f.data?.cmd === 'SET_ACTIVITY').length
rpc.setActivity(liveActivity)
await sleep(120)
const countAfter = server.frames.filter((f) => f.data?.cmd === 'SET_ACTIVITY').length
check('duplicate activity is deduplicated', countAfter === countBefore)

// Ping round-trip.
const socketNow = [...server.sockets][0]
socketNow.write(encodeFrame(OP_PING, '{"ping":7}'))
const gotPong = await waitFor(() => server.pingReply !== null)
check('OP_PING answered with OP_PONG', gotPong && server.pingReply === '{"ping":7}')

// Clear activity (args without activity).
rpc.setActivity(null)
const gotClear = await waitFor(() => server.frames.some((f) => f.data?.cmd === 'SET_ACTIVITY' && !f.data?.args?.activity && f.data?.args?.pid === process.pid && f.data?.nonce > sentFrame.data.nonce))
check('clearing activity sends SET_ACTIVITY without activity', gotClear)

// Invalid id surfaces the error path instead of connecting.
rpc.configure({ enabled: true, clientId: 'bad-id' })
check('invalid client id reports missing application id', rpc.status().lastError === 'Add a Discord Application ID' && !rpc.status().connected)
const errRpc = new DiscordRpc({ retryMs: 5000, pingMs: 60000, connectTimeoutMs: 800 })
errRpc.pipePaths = () => [pipePath]
errRpc.configure({ enabled: true, clientId: 'bad-client-id-0123456789' })
// normalizeClientId keeps only digits; 'bad-client-id-0123456789' -> 0123456789 (10 digits) -> rejected.
check('short numeric id is rejected before connecting', !errRpc.status().connected && errRpc.status().lastError === 'Add a Discord Application ID')
errRpc.shutdown()

// Disabled config clears and disconnects.
rpc.configure({ enabled: false, clientId: '123456789012345678' })
const disconnected = await waitFor(() => !rpc.status().connected)
check('disabling disconnects the socket', disconnected)
rpc.shutdown()
for (const s of server.sockets) s.destroy()
await new Promise((resolve) => srv.close(resolve))

// --- wiring: main import/boot, preload bridge, toolbar controls --------------
const read = (p) => fs.readFileSync(path.join(repo, p), 'utf8')
const main = read('src/desktop/out/main/index.js')
const preload = read('src/desktop/out/preload/index.cjs')
const toolbar = read('src/desktop/out/renderer/infinite-toolbar.js')
const presence = read('src/desktop/out/main/arcode-discord-presence.js')
const ipcSrc = read('src/desktop/out/main/arcode-discord-ipc.js')
check('main imports + boots discord presence', main.includes('./arcode-discord-presence.js') && main.includes('_arcDiscordPresence()'))
check('presence registers IPC channels', ['arcode:discord-status', 'arcode:discord-config', 'arcode:discord-activity', 'arcode:discord-open-invite', 'arcode:discord-open-portal'].every((c) => presence.includes(c)))
check('presence broadcasts status event', presence.includes('arcode:discord-status-changed'))
check('preload exposes discord bridge under arcode namespace', ['discordStatus', 'discordConfig', 'discordActivity', 'discordOpenInvite', 'discordOpenPortal', 'onDiscordStatus'].every((n) => preload.includes(n)))
check('toolbar renders Discord Activity section', toolbar.includes('Show my activity in Discord') && toolbar.includes('id="acd-rpc-client"') && toolbar.includes('id="acd-rpc-toggle"'))
check('toolbar shows auto-fetched Discord user card', toolbar.includes('id="acd-rpc-user"') && toolbar.includes('id="acd-rpc-uname"') && toolbar.includes('id="acd-rpc-uid"') && toolbar.includes('Discord ID ') && toolbar.includes('Copy ID'))
check('presence status exposes fetched user + discordId', presence.includes('discordId:') && presence.includes('rpcStatus.user') && presence.includes('lastUser'))
check('presence persists last user across launches', presence.includes('lastUser: normalizeUser(raw.lastUser)') && presence.includes('config.lastUser = rpcStatus.user'))
check('toolbar reports activity via preload', toolbar.includes('discordActivity') && toolbar.includes('discordConfig') && toolbar.includes('detectActivity'))
check('invite link is the Arcode Discord', toolbar.includes('https://discord.gg/b3dtm7jNN') && ipcSrc.includes(DISCORD_INVITE))
check('ipc talks discord-ipc pipe', ipcSrc.includes('discord-ipc-') && ipcSrc.includes('SET_ACTIVITY') && ipcSrc.includes('OP_HANDSHAKE'))
check('no external rpc dependency', !fs.readFileSync(path.join(repo, 'package.json'), 'utf8').includes('discord'))

if (failed) {
  console.error(`DISCORD PRESENCE: FAIL (${failed} failed)`)
  process.exit(1)
}
console.log('DISCORD PRESENCE: PASS')
