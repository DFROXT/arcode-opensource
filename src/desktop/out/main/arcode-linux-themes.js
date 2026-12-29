// Arcode Linux-only appearance bridge.
//
// Exposes desktop theme export (GTK / Qt / KDE / Matugen) to the renderer.
// Handlers answer on every platform; status reports supported:false outside
// Linux so the renderer surface stays hidden on Windows.
import { ipcMain } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { applyLinuxTheme, configHome, linuxThemeStatus } from './arcode-linux-theme-core.js'

const STATUS = 'arcode:linux-themes-status'
const APPLY = 'arcode:linux-themes-apply'
const AUTO = 'arcode:linux-themes-auto'

function stateFile() {
  return path.join(configHome(), 'arcode', 'linux-themes.json')
}

function readSaved() {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
  } catch {
    return {}
  }
}

function writeSaved(next) {
  const file = stateFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ ...readSaved(), ...next }, null, 2), 'utf8')
}

export function installLinuxThemes() {
  try { ipcMain.removeHandler(STATUS) } catch {}
  try { ipcMain.removeHandler(APPLY) } catch {}
  try { ipcMain.removeHandler(AUTO) } catch {}

  ipcMain.handle(STATUS, async () => linuxThemeStatus())

  ipcMain.handle(AUTO, async (_event, enabled) => {
    try {
      writeSaved({ autoApply: enabled === true })
      return { ok: true, autoApply: enabled === true }
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err) }
    }
  })

  ipcMain.handle(APPLY, async (_event, payload) => {
    if (process.platform !== 'linux') return { ok: false, error: 'Linux only' }
    try {
      const result = applyLinuxTheme(payload ?? {})
      if (payload?.autoApply === true) writeSaved({ autoApply: true })
      return result
    } catch (err) {
      return { ok: false, error: err?.message ?? String(err) }
    }
  })
}
