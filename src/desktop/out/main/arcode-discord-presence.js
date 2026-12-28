// Discord Rich Presence extension for Arcode (Electron glue).
//
// Owns the user-facing config (userData/arcode-discord-presence.json), the
// renderer IPC channels, and status broadcasts. The wire protocol lives in
// arcode-discord-ipc.js so it can be tested without Electron.
//
// IPC surface used by the preload bridge:
//   arcode:discord-status, arcode:discord-config, arcode:discord-activity,
//   arcode:discord-open-invite, arcode:discord-open-portal
// Event: arcode:discord-status-changed

import { app, BrowserWindow, ipcMain, shell } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_ACTIVITY_CONFIG,
  DISCORD_INVITE,
  DISCORD_PORTAL,
  DiscordRpc,
  composeActivity,
  normalizeClientId,
  normalizeUser,
} from './arcode-discord-ipc.js'

const CONFIG_FILE = 'arcode-discord-presence.json'
const CONFIG_VERSION = 1

let started = false
let config = { ...DEFAULT_ACTIVITY_CONFIG, lastUser: null }
let rendererActivity = null
let rpc = null
let lastStatusJson = ''

function log(...args) {
  try {
    console.log('[discord-presence]', ...args)
  } catch {}
}

function configPath() {
  return path.join(app.getPath('userData'), CONFIG_FILE)
}

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(), 'utf8'))
    if (raw && typeof raw === 'object') {
      config = {
        ...DEFAULT_ACTIVITY_CONFIG,
        enabled: raw.enabled !== false,
        clientId: normalizeClientId(raw.clientId),
        inviteButton: raw.inviteButton !== false,
        largeImage: typeof raw.largeImage === 'string' ? raw.largeImage.slice(0, 64) : DEFAULT_ACTIVITY_CONFIG.largeImage,
        largeText: typeof raw.largeText === 'string' ? raw.largeText.slice(0, 64) : DEFAULT_ACTIVITY_CONFIG.largeText,
        lastUser: normalizeUser(raw.lastUser),
      }
    }
  } catch {
    config = { ...DEFAULT_ACTIVITY_CONFIG, lastUser: null }
  }
  const envId = normalizeClientId(process.env.ARCODE_DISCORD_CLIENT_ID || '')
  if (!config.clientId && envId) config.clientId = envId
}

function saveConfig() {
  try {
    const file = configPath()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ version: CONFIG_VERSION, ...config }, null, 2), 'utf8')
  } catch (err) {
    log('config write failed:', err && err.message)
  }
}

function activityForCurrentState() {
  return composeActivity({
    config,
    source: rendererActivity || {},
    startedAt: startStamp,
    invite: DISCORD_INVITE,
  })
}

const startStamp = Date.now()

function statusPayload() {
  const rpcStatus = rpc ? rpc.status() : { connected: false, connecting: false, lastError: '', user: null }
  const activity = activityForCurrentState()
  const configured = normalizeClientId(config.clientId) !== ''
  let lastError = rpcStatus.lastError || ''
  if (config.enabled && !configured) lastError = 'Add a Discord Application ID'
  // Discord hands the signed-in account over in the READY event; keep the
  // last one on disk so the id shows immediately on the next launch too.
  const user = rpcStatus.user || config.lastUser || null
  return {
    enabled: config.enabled,
    clientId: config.clientId,
    configured,
    connected: !!rpcStatus.connected,
    connecting: !!rpcStatus.connecting,
    user,
    discordId: user ? user.id : '',
    activity,
    details: activity ? activity.details : '',
    state: activity ? activity.state : '',
    lastError,
    invite: DISCORD_INVITE,
    portal: DISCORD_PORTAL,
    version: app.getVersion(),
    startedAt: startStamp,
  }
}

function emitStatus(force = false) {
  const payload = statusPayload()
  const json = JSON.stringify(payload)
  if (!force && json === lastStatusJson) return
  lastStatusJson = json
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    try {
      win.webContents.send('arcode:discord-status-changed', payload)
    } catch {}
  }
}

function pushActivity() {
  if (!rpc) return
  rpc.setActivity(activityForCurrentState())
}

function updateConfig(patch) {
  if (!patch || typeof patch !== 'object') return statusPayload()
  const next = { ...config }
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
  if (typeof patch.clientId === 'string' || typeof patch.clientId === 'number') next.clientId = normalizeClientId(patch.clientId)
  if (typeof patch.inviteButton === 'boolean') next.inviteButton = patch.inviteButton
  if (typeof patch.largeImage === 'string') next.largeImage = patch.largeImage.trim().slice(0, 64)
  if (typeof patch.largeText === 'string') next.largeText = patch.largeText.trim().slice(0, 64)
  config = next
  saveConfig()
  if (rpc) {
    rpc.configure({ enabled: config.enabled, clientId: config.clientId })
    pushActivity()
  }
  emitStatus(true)
  return statusPayload()
}

export function startDiscordPresence() {
  if (started) return
  started = true
  loadConfig()
  rpc = new DiscordRpc({ user: config.lastUser })
  rpc.on('status', (rpcStatus) => {
    if (rpcStatus && rpcStatus.user && JSON.stringify(rpcStatus.user) !== JSON.stringify(config.lastUser)) {
      config.lastUser = rpcStatus.user
      saveConfig()
    }
    emitStatus()
  })
  const channels = ['arcode:discord-status', 'arcode:discord-config', 'arcode:discord-activity', 'arcode:discord-open-invite', 'arcode:discord-open-portal']
  for (const channel of channels) {
    try {
      ipcMain.removeHandler(channel)
    } catch {}
  }
  ipcMain.handle('arcode:discord-status', () => statusPayload())
  ipcMain.handle('arcode:discord-config', (_event, patch) => updateConfig(patch))
  ipcMain.handle('arcode:discord-activity', (_event, payload) => {
    if (!payload || typeof payload !== 'object') {
      rendererActivity = null
    } else {
      rendererActivity = {
        details: typeof payload.details === 'string' ? payload.details.slice(0, 128) : '',
        state: typeof payload.state === 'string' ? payload.state.slice(0, 128) : '',
      }
    }
    pushActivity()
    emitStatus()
    return statusPayload()
  })
  ipcMain.handle('arcode:discord-open-invite', async () => {
    await shell.openExternal(DISCORD_INVITE)
    return { ok: true }
  })
  ipcMain.handle('arcode:discord-open-portal', async () => {
    await shell.openExternal(DISCORD_PORTAL)
    return { ok: true }
  })
  app.on('before-quit', () => {
    if (rpc) rpc.shutdown()
  })
  app.on('window-all-closed', () => {})
  rpc.configure({ enabled: config.enabled, clientId: config.clientId })
  pushActivity()
  emitStatus(true)
}
