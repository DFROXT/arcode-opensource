// Discord local IPC client for Arcode's Rich Presence extension.
//
// Pure Node (no Electron imports) so the frame codec, pipe discovery and the
// reconnect/rate-limit state machine can be exercised by scripts/test-discord-presence.mjs
// against a fake discord-ipc server.
//
// Protocol reference: Discord's local RPC transport is a socket at
//   Windows: \\.\pipe\discord-ipc-0..9
//   Linux:   $XDG_RUNTIME_DIR/discord-ipc-0..9 (plus /tmp and snap/flatpak dirs)
// Frames are [op:int32LE][length:int32LE][json utf8].

import { EventEmitter } from 'node:events'
import net from 'node:net'

export const OP_HANDSHAKE = 0
export const OP_FRAME = 1
export const OP_CLOSE = 2
export const OP_PING = 3
export const OP_PONG = 4

export const DISCORD_INVITE = 'https://discord.gg/b3dtm7jNN'
export const DISCORD_PORTAL = 'https://discord.com/developers/applications'
export const MAX_FIELD = 128
export const MAX_FRAME = 1 << 20

export const DEFAULT_ACTIVITY_CONFIG = {
  enabled: true,
  clientId: '',
  inviteButton: true,
  largeImage: 'arcode',
  largeText: 'Arcode Open Source',
}

export function normalizeClientId(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  const digits = String(value).replace(/[^\d]/g, '')
  return /^\d{15,25}$/.test(digits) ? digits : ''
}

export function candidatePipes(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const uid = options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : null)
  const names = []
  if (platform === 'win32') {
    for (let i = 0; i < 10; i++) names.push(`\\\\.\\pipe\\discord-ipc-${i}`)
    return names
  }
  const dirs = []
  const pushDir = (dir) => {
    if (!dir) return
    const clean = String(dir).replace(/\/+$/, '') || '/'
    if (!dirs.includes(clean)) dirs.push(clean)
  }
  pushDir(env.XDG_RUNTIME_DIR)
  pushDir(env.TMPDIR)
  pushDir(env.TMP)
  pushDir(env.TEMP)
  pushDir('/tmp')
  if (uid !== null && uid !== undefined) pushDir(`/run/user/${uid}`)
  for (const dir of [...dirs]) {
    pushDir(`${dir}/snap.discord`)
    pushDir(`${dir}/app/com.discordapp.Discord`)
    pushDir(`${dir}/app/com.discordapp.DiscordCanary`)
  }
  for (const dir of dirs) {
    for (let i = 0; i < 10; i++) names.push(`${dir}/discord-ipc-${i}`)
  }
  return names
}

export function encodeFrame(op, payload) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const data = Buffer.from(body, 'utf8')
  const head = Buffer.alloc(8)
  head.writeInt32LE(op, 0)
  head.writeInt32LE(data.length, 4)
  return Buffer.concat([head, data])
}

export function decodeFrames(buffer) {
  const frames = []
  let rest = buffer
  while (rest.length >= 8) {
    const op = rest.readInt32LE(0)
    const length = rest.readInt32LE(4)
    if (length < 0 || length > MAX_FRAME) return { frames, rest: Buffer.alloc(0), error: `frame too large (${length})` }
    if (rest.length < 8 + length) break
    const body = rest.subarray(8, 8 + length).toString('utf8')
    rest = rest.subarray(8 + length)
    let data = null
    if (body) {
      try {
        data = JSON.parse(body)
      } catch {
        data = null
      }
    }
    frames.push({ op, body, data })
  }
  return { frames, rest, error: null }
}

export function clipField(value, fallback = '') {
  const text = typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').trim() : ''
  const chosen = text || fallback || ''
  return chosen.slice(0, MAX_FIELD)
}

// Discord returns the local account in the READY event (data.user), so the
// user's Discord identity is auto-detected without OAuth or any token read.
export function normalizeUser(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = normalizeClientId(raw.id)
  if (!id) return null
  const username = typeof raw.username === 'string' ? raw.username.slice(0, 64) : ''
  const globalName = typeof raw.global_name === 'string' ? raw.global_name.slice(0, 64) : ''
  const discriminator = raw.discriminator !== undefined && raw.discriminator !== null ? String(raw.discriminator).slice(0, 8) : ''
  const avatar = typeof raw.avatar === 'string' ? raw.avatar.slice(0, 128) : ''
  const legacyTag = username && discriminator && discriminator !== '0' ? `${username}#${discriminator}` : username
  const displayName = globalName || legacyTag || `user-${id.slice(-4)}`
  const avatarUrl = avatar
    ? `https://cdn.discordapp.com/avatars/${id}/${avatar}.${avatar.startsWith('a_') ? 'gif' : 'png'}?size=128`
    : ''
  return { id, username, globalName, discriminator, avatar, tag: legacyTag, displayName, avatarUrl }
}

export function composeActivity(options = {}) {
  const config = { ...DEFAULT_ACTIVITY_CONFIG, ...(options.config || {}) }
  if (config.enabled === false) return null
  const source = options.source && typeof options.source === 'object' ? options.source : {}
  const invite = typeof options.invite === 'string' && options.invite ? options.invite : DISCORD_INVITE
  const activity = {
    details: clipField(source.details, 'In Arcode'),
    state: clipField(source.state, 'Open Source workspace'),
    timestamps: { start: Number(options.startedAt) || Date.now() },
    instance: false,
  }
  if (config.largeImage) {
    activity.assets = {
      large_image: String(config.largeImage).slice(0, 64),
      large_text: clipField(config.largeText, 'Arcode Open Source'),
    }
  }
  if (config.inviteButton !== false) {
    activity.buttons = [{ label: 'Join the Discord', url: invite }]
  }
  return activity
}

function openPipePath(pipePath, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const socket = net.createConnection(pipePath)
    const finish = (ok) => {
      if (done) return
      done = true
      clearTimeout(timer)
      socket.removeListener('connect', onConnect)
      socket.removeListener('error', onError)
      if (ok) {
        resolve(socket)
      } else {
        try {
          socket.destroy()
        } catch {}
        resolve(null)
      }
    }
    const onConnect = () => finish(true)
    const onError = () => finish(false)
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
}

export class DiscordRpc extends EventEmitter {
  constructor(options = {}) {
    super()
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.uid = options.uid
    this.pid = options.pid ?? process.pid
    this.connectTimeoutMs = options.connectTimeoutMs ?? 600
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10000
    this.retryMs = options.retryMs ?? 8000
    this.pingMs = options.pingMs ?? 25000
    this.minSendMs = options.minSendMs ?? 4000
    this.openPipe = options.openPipe ?? ((pipePath, timeoutMs) => openPipePath(pipePath, timeoutMs))

    this.config = { enabled: false, clientId: '' }
    this.user = options.user ? normalizeUser(options.user) : null
    this.activity = null
    this.sock = null
    this.connecting = false
    this.connected = false
    this.clientIdInUse = ''
    this.rx = Buffer.alloc(0)
    this.handshakeTimer = null
    this.pingTimer = null
    this.retryTimer = null
    this.sendTimer = null
    this.lastSentJson = ''
    this.lastSentAt = 0
    this.nonce = 0
    this.lastError = ''
    this.lastEmitted = ''
    this.stopped = false
  }

  pipePaths() {
    return candidatePipes({ platform: this.platform, env: this.env, uid: this.uid })
  }

  status() {
    return {
      connected: this.connected && this.sock !== null,
      connecting: this.connecting,
      lastError: this.lastError,
      clientId: this.clientIdInUse,
      user: this.user,
      sentAt: this.lastSentAt,
    }
  }

  emitStatus() {
    const payload = this.status()
    const json = JSON.stringify(payload)
    if (json === this.lastEmitted) return
    this.lastEmitted = json
    this.emit('status', payload)
  }

  configure(next = {}) {
    if (this.stopped) return this.status()
    const enabled = next.enabled !== undefined ? next.enabled !== false : this.config.enabled
    const clientId = next.clientId !== undefined ? normalizeClientId(next.clientId) : this.config.clientId
    const idChanged = clientId !== this.config.clientId
    const enabledChanged = enabled !== this.config.enabled
    this.config = { enabled, clientId }
    if (!enabled) {
      this.cancelRetry()
      this.teardownQuiet()
      this.lastError = ''
      this.emitStatus()
      return this.status()
    }
    if (idChanged || enabledChanged || (!this.sock && !this.connecting)) {
      this.cancelRetry()
      this.teardownQuiet()
      this.lastSentJson = ''
      if (clientId) {
        this.lastError = ''
        this.connectNow()
      } else {
        this.lastError = 'Add a Discord Application ID'
      }
    }
    this.queueSend(true)
    this.emitStatus()
    return this.status()
  }

  setActivity(activity) {
    this.activity = activity || null
    if (!this.config.enabled) {
      this.emitStatus()
      return
    }
    this.queueSend(false)
    this.emitStatus()
  }

  queueSend(force) {
    if (!this.sock || !this.connected) return
    const json = JSON.stringify(this.activity)
    if (!force && json === this.lastSentJson) return
    const wait = force ? 0 : Math.max(0, this.minSendMs - (Date.now() - this.lastSentAt))
    if (wait > 0) {
      if (this.sendTimer) return
      this.sendTimer = setTimeout(() => {
        this.sendTimer = null
        this.sendActivity(false)
      }, wait)
      return
    }
    this.sendActivity(force)
  }

  sendActivity(force) {
    if (!this.sock || !this.connected) return
    const json = JSON.stringify(this.activity)
    if (!force && json === this.lastSentJson) return
    const args = { pid: this.pid }
    if (this.activity) args.activity = this.activity
    this.lastSentJson = json
    this.lastSentAt = Date.now()
    this.write(OP_FRAME, { cmd: 'SET_ACTIVITY', args, nonce: String(++this.nonce) })
  }

  write(op, payload) {
    if (!this.sock) return
    try {
      this.sock.write(encodeFrame(op, payload))
    } catch (err) {
      this.lastError = err && err.message ? err.message : 'write failed'
    }
  }

  cancelRetry() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  scheduleRetry(delay) {
    if (this.stopped || !this.config.enabled || !this.config.clientId) return
    if (this.retryTimer) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.connectNow()
    }, delay ?? this.retryMs)
  }

  startPing() {
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.pingTimer = setInterval(() => {
      if (!this.sock || !this.connected) return
      this.write(OP_PING, '{}')
    }, this.pingMs)
  }

  async findSocket() {
    for (const pipePath of this.pipePaths()) {
      const socket = await this.openPipe(pipePath, this.connectTimeoutMs)
      if (socket) return socket
    }
    return null
  }

  async connectNow() {
    if (this.stopped || this.sock || this.connecting) return
    if (!this.config.enabled || !this.config.clientId) return
    this.connecting = true
    const wantedId = this.config.clientId
    let socket = null
    try {
      socket = await this.findSocket()
    } catch {
      socket = null
    }
    this.connecting = false
    if (this.stopped || !this.config.enabled || this.config.clientId !== wantedId) {
      if (socket) {
        try {
          socket.destroy()
        } catch {}
      }
      return
    }
    if (!socket) {
      this.lastError = 'Waiting for Discord'
      this.emitStatus()
      this.scheduleRetry()
      return
    }
    this.sock = socket
    this.clientIdInUse = wantedId
    this.rx = Buffer.alloc(0)
    this.connected = false
    this.lastError = ''
    this.lastSentJson = ''
    socket.on('data', (chunk) => this.onData(chunk))
    socket.on('error', (err) => {
      if (this.sock === socket) this.teardown(err && err.message ? err.message : 'Discord connection error')
    })
    socket.on('close', () => {
      if (this.sock === socket) this.teardown(this.connected ? 'Discord closed the connection' : this.lastError || 'Discord closed the connection')
    })
    this.write(OP_HANDSHAKE, { v: 1, client_id: wantedId })
    this.handshakeTimer = setTimeout(() => {
      if (this.sock === socket && !this.connected) this.teardown('Discord handshake timed out')
    }, this.handshakeTimeoutMs)
    this.emitStatus()
  }

  onData(chunk) {
    this.rx = Buffer.concat([this.rx, chunk])
    const { frames, rest, error } = decodeFrames(this.rx)
    this.rx = rest
    if (error) {
      this.teardown('Discord sent an invalid frame')
      return
    }
    for (const frame of frames) this.handleFrame(frame)
    if (this.sock && this.connected) this.queueSend(false)
  }

  handleFrame(frame) {
    if (frame.op === OP_PING) {
      const raw = frame.body && frame.body.length ? frame.body : '{}'
      this.write(OP_PONG, raw)
      return
    }
    if (frame.op === OP_CLOSE) {
      this.teardown('Discord closed the connection')
      return
    }
    if (frame.op !== OP_FRAME || !frame.data) return
    const data = frame.data
    if (data.evt === 'READY') {
      this.connected = true
      this.lastError = ''
      const readyUser = normalizeUser(data.data && data.data.user)
      if (readyUser) this.user = readyUser
      if (this.handshakeTimer) {
        clearTimeout(this.handshakeTimer)
        this.handshakeTimer = null
      }
      this.startPing()
      this.emitStatus()
      this.sendActivity(true)
      return
    }
    if (data.evt === 'ERROR') {
      const d = data.data || {}
      const msg = d.message || (d.code !== undefined ? `Discord error ${d.code}` : 'Discord rejected the activity')
      this.lastError = String(msg)
      this.emitStatus()
    }
  }

  teardown(reason) {
    const had = this.sock
    this.sock = null
    this.connected = false
    this.rx = Buffer.alloc(0)
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (had) {
      try {
        had.removeAllListeners()
        had.destroy()
      } catch {}
    }
    if (reason) this.lastError = reason
    this.emitStatus()
    this.scheduleRetry()
  }

  teardownQuiet() {
    const had = this.sock
    this.sock = null
    this.connected = false
    this.rx = Buffer.alloc(0)
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (this.sendTimer) {
      clearTimeout(this.sendTimer)
      this.sendTimer = null
    }
    if (had) {
      try {
        had.removeAllListeners()
        had.destroy()
      } catch {}
    }
  }

  shutdown() {
    this.stopped = true
    this.cancelRetry()
    if (this.sock && this.connected) {
      try {
        this.sock.write(encodeFrame(OP_FRAME, { cmd: 'SET_ACTIVITY', args: { pid: this.pid }, nonce: String(++this.nonce) }))
        this.sock.write(encodeFrame(OP_CLOSE, {}))
      } catch {}
    }
    this.teardownQuiet()
  }
}
