#!/usr/bin/env node
// Checks the Linux theme exporters (GTK / Qt / KDE / Matugen) and the
// Catppuccin palette entries.
//
// Everything writes under a temp HOME/XDG tree - the real config is untouched.
//
// Usage: node scripts/test-linux-themes.mjs [--json]
// Exit codes: 0 pass, 1 failure, 2 usage error.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const core = await import(pathToFileURL(path.join(repo, 'src', 'desktop', 'out', 'main', 'arcode-linux-theme-core.js')).href)
const shim = await import(pathToFileURL(path.join(repo, 'packaging', 'linux-theme-export.mjs')).href)

const json = process.argv.includes('--json')
const results = []

function check(name, fn) {
  try {
    const detail = fn()
    results.push({ name, ok: true, detail })
    if (!json) console.log(`  [ok]   ${name}${detail ? ` (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, ok: false, detail: err.message })
    if (!json) console.log(`  [fail] ${name}: ${err.message}`)
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arcode-linux-themes-'))
  const env = {
    HOME: root,
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_DATA_HOME: path.join(root, 'share'),
    PATH: '',
    root,
  }
  env.config = env.XDG_CONFIG_HOME
  env.data = env.XDG_DATA_HOME
  return env
}

if (!json) console.log('== Linux themes')

check('packaging shim re-exports the shipped core', () => {
  assert(shim.applyLinuxTheme === core.applyLinuxTheme, 'applyLinuxTheme mismatch')
  assert(shim.linuxThemeStatus === core.linuxThemeStatus, 'linuxThemeStatus mismatch')
  return 'same module'
})

check('Catppuccin palette entries exist with the upstream base colors', () => {
  const expect = {
    'catppuccin-latte': { family: 'light', bg: '#eff1f5', accent: '#8839ef' },
    'catppuccin-frappe': { family: 'dark', bg: '#303446', accent: '#ca9ee6' },
    'catppuccin-macchiato': { family: 'dark', bg: '#24273a', accent: '#c6a0f6' },
    'catppuccin-mocha': { family: 'dark', bg: '#1e1e2e', accent: '#cba6f7' },
  }
  for (const [id, value] of Object.entries(expect)) {
    const theme = core.themeById(id)
    assert(theme.id === id, `${id} not found`)
    assert(theme.family === value.family, `${id} family ${theme.family}`)
    assert(theme.bg === value.bg, `${id} bg ${theme.bg}`)
    assert(theme.accent === value.accent, `${id} accent ${theme.accent}`)
  }
  return Object.keys(expect).length + ' themes'
})

check('palette normalization preserves rgba and fills missing keys', () => {
  const p = core.normalizePalette({ 'bg-base': '#1e1e2e', accent: '#cba6f7', 'border-base': 'rgba(255,255,255,0.15)' })
  assert(p['bg-base'] === '#1e1e2e', 'bg-base lost')
  assert(p['text-base'] === core.normalizePalette({})['text-base'], 'fallback not applied')
  assert(core.colorToRgb('rgba(255, 255, 255, 0.15)').join(',') === '255,255,255', 'rgba rgb parse')
  assert(core.hex('#abc') === '#aabbcc', 'short hex expand')
  return 'ok'
})

check('GTK CSS emits managed block with valid colors and shade()', () => {
  const palette = {
    ...core.paletteFor(core.themeById('catppuccin-mocha')),
    'border-base': 'rgba(255,255,255,0.15)',
  }
  const css = core.renderGtkCss(palette, 'dark')
  assert(css.includes('/* arcode-theme:begin */') && css.includes('/* arcode-theme:end */'), 'markers missing')
  assert(css.includes('@define-color arcode_bg #1e1e2e;'), 'base color missing')
  assert(css.includes('@define-color arcode_accent #cba6f7;'), 'accent missing')
  assert(!css.includes('@define-shade'), 'invalid @define-shade left in CSS')
  assert(css.includes('shade(@arcode_bg_layer, 1.1)'), 'shade() missing')
  const rgba = core.renderGtkCss(core.normalizePalette({ ...palette, 'border-base': 'rgba(255,255,255,0.15)' }), 'dark')
  assert(/@define-color arcode_border rgba\(255, 255, 255, 0\.15\)/.test(rgba), 'rgba border not preserved')
  return 'valid'
})

check('applyLinuxTheme writes GTK/Qt/KDE/Matugen under the injected XDG tree', () => {
  const env = makeEnv()
  const res = core.applyLinuxTheme({ id: 'catppuccin-mocha', family: 'dark', palette: core.paletteFor(core.themeById('catppuccin-mocha')) }, { env })
  assert(res.ok === true, 'apply failed')
  assert(res.id === 'catppuccin-mocha', 'id mismatch')
  for (const file of [
    path.join(env.config, 'gtk-3.0', 'gtk.css'),
    path.join(env.config, 'gtk-4.0', 'gtk.css'),
    path.join(env.config, 'qt5ct', 'colors', 'arcode.conf'),
    path.join(env.config, 'qt6ct', 'colors', 'arcode.conf'),
    path.join(env.config, 'matugen', 'templates', 'arcode-colors.json'),
    path.join(env.config, 'matugen', 'arcode-palette.json'),
    path.join(env.data, 'color-schemes', 'Arcode.colors'),
    path.join(env.config, 'arcode', 'linux-themes.json'),
  ]) {
    assert(fs.existsSync(file), `missing ${path.relative(env.root, file)}`)
  }
  const gtk = fs.readFileSync(path.join(env.config, 'gtk-3.0', 'gtk.css'), 'utf8')
  assert(gtk.includes('#1e1e2e') && gtk.includes('#cba6f7'), 'GTK theme colors wrong')
  const qt = fs.readFileSync(path.join(env.config, 'qt5ct', 'colors', 'arcode.conf'), 'utf8')
  assert(qt.includes('[ColorScheme]') && qt.includes('active_colors='), 'qt5ct format wrong')
  const active = /^active_colors=(.+)$/m.exec(qt)?.[1] ?? ''
  assert(active.split(',').length === 21, `qt5ct has ${active.split(',').length} roles, expected 21`)
  assert(/^#ff[0-9a-f]{6}$/i.test(active.split(',')[0].trim()), 'qt5ct colors are not ARGB')
  const kde = fs.readFileSync(path.join(env.data, 'color-schemes', 'Arcode.colors'), 'utf8')
  assert(kde.includes('[Colors:Window]') && kde.includes('BackgroundNormal=30,30,46'), 'KDE colors wrong')
  const tpl = fs.readFileSync(path.join(env.config, 'matugen', 'templates', 'arcode-colors.json'), 'utf8')
  assert(tpl.includes('{{ colors.background.default.hex }}'), 'Matugen template uses default mode')
  assert(!tpl.includes('.dark.hex'), 'Matugen template hardcodes dark')
  const state = JSON.parse(fs.readFileSync(path.join(env.config, 'arcode', 'linux-themes.json'), 'utf8'))
  assert(state.id === 'catppuccin-mocha' && state.family === 'dark', 'state wrong')
  return res.files.length + ' files'
})

check('GTK managed block is idempotent and keeps surrounding user CSS', () => {
  const env = makeEnv()
  const gtkFile = path.join(env.config, 'gtk-3.0', 'gtk.css')
  fs.mkdirSync(path.dirname(gtkFile), { recursive: true })
  fs.writeFileSync(gtkFile, '/* user pre */\nwindow { border-radius: 4px; }\n', 'utf8')
  core.applyLinuxTheme({ id: 'catppuccin-mocha' }, { env })
  const first = fs.readFileSync(gtkFile, 'utf8')
  assert(first.startsWith('/* user pre */'), 'user CSS was dropped')
  assert(first.split('/* arcode-theme:begin */').length - 1 === 1, 'block duplicated on first apply')
  core.applyLinuxTheme({ id: 'catppuccin-latte', family: 'light' }, { env })
  const second = fs.readFileSync(gtkFile, 'utf8')
  assert(second.startsWith('/* user pre */'), 'user CSS lost on re-apply')
  assert(second.split('/* arcode-theme:begin */').length - 1 === 1, 'block duplicated on re-apply')
  assert(second.includes('#eff1f5'), 'light theme not applied')
  assert(!second.includes('#1e1e2e'), 'old dark palette leaked after re-apply')
  return 'single block'
})

check('linuxThemeStatus reports platform, artifacts and saved theme', () => {
  const env = makeEnv()
  const before = core.linuxThemeStatus({ env, platform: 'linux' })
  assert(before.supported === true, 'linux supported false')
  assert(before.gtk === false && before.qt === false, 'detected files before apply')
  const win = core.linuxThemeStatus({ env, platform: 'win32' })
  assert(win.supported === false, 'windows supported true')
  const res = core.applyLinuxTheme({ id: 'catppuccin-frappe' }, { env })
  assert(res.ok, 'apply failed')
  const after = core.linuxThemeStatus({ env, platform: 'linux' })
  assert(after.gtk === true, 'gtk not detected after apply')
  assert(after.qt === true, 'qt not detected after apply')
  assert(after.lastId === 'catppuccin-frappe', `lastId=${after.lastId}`)
  assert(after.matugen === false, 'matugen binary should be absent with empty PATH')
  return 'ok'
})

check('Linux theme UI mounts only when main reports supported:true', () => {
  const src = fs.readFileSync(path.join(repo, 'src', 'desktop', 'out', 'renderer', 'linux-themes.js'), 'utf8')
  assert(src.includes("s.supported !== true"), 'renderer missing supported gate')
  assert(!/if\s*\(!s\)\s*return;\s*init\(s\)/.test(src), 'renderer mounts without supported check')
  const html = fs.readFileSync(path.join(repo, 'src', 'desktop', 'out', 'renderer', 'index.html'), 'utf8')
  assert(html.includes('<script src="./linux-themes.js"></script>'), 'index.html missing script tag')
  const preload = fs.readFileSync(path.join(repo, 'src', 'desktop', 'out', 'preload', 'index.cjs'), 'utf8')
  assert(preload.includes('linuxThemes:{'), 'preload missing linuxThemes API')
  assert(preload.includes('arcode:linux-themes-apply'), 'preload missing apply invoke')
  const main = fs.readFileSync(path.join(repo, 'src', 'desktop', 'out', 'main', 'index.js'), 'utf8')
  assert(main.includes('_arcLinuxThemes()'), 'main missing installLinuxThemes call')
  return 'wired'
})

check('footer fix is Linux-only and Windows keeps its layout', () => {
  const src = fs.readFileSync(path.join(repo, 'src', 'desktop', 'out', 'renderer', 'infinite-toolbar.js'), 'utf8')
  assert(src.includes('const IS_LINUX = /Linux/i.test('), 'missing Linux platform gate')
  assert(src.includes('const BAR_HEIGHT = IS_LINUX ? 48 : 40;'), 'bar height not gated')
  assert(src.includes('if (IS_LINUX) return;'), 'adjustLayout not gated')
  assert(src.includes('max-width: calc(100vw - 20px)'), 'Linux footer width missing')
  assert(src.includes('max-width: calc(100vw - 320px)'), 'Windows footer width lost')
  assert(src.includes('z-index: 999999;'), 'Windows z-index lost')
  assert(src.includes('z-index: 61;'), 'Linux z-index missing')
  return 'gated'
})

check('Auto JB prefers the sidecar bridge and falls back to any HTTP server', () => {
  const src = fs.readFileSync(path.join(repo, 'src', 'desktop', 'out', 'renderer', 'assets', 'dropzone-Dn-X2899.js'), 'utf8')
  assert(src.includes("t.find(e=>e.type===`sidecar`)??t[0]"), 'sidecar entry not preferred')
  assert(src.includes('let a0=[l(),...e.list]'), 'fallback candidate list missing')
  assert(src.includes('V1(x),i(n.enabled===!0),o(!0)'), 'resolved Auto JB entry not remembered')
  assert(src.includes('let p=async()=>{let e=q();'), 'toggle does not use resolved entry')
  assert(src.includes('m=()=>{let e=q();'), 'edit does not use resolved entry')
  return 'fallback wired'
})

check('auto-reset stops only the recorded service and never crash-relaunches in a loop', () => {
  const src = fs.readFileSync(path.join(repo, 'src', 'desktop', 'out', 'main', 'arcode-reset-engine.js'), 'utf8')
  assert(!src.includes('taskkill /F /IM opencode-cli.exe'), 'broad taskkill still present')
  assert(src.includes('taskkill /PID ${pid} /T /F'), 'PID-targeted Windows stop missing')
  assert(src.includes('function _arcServiceStateFiles()'), 'service state file list missing')
  assert(src.includes('lastAutoRestartAt || 0) < 120000'), 'relaunch cooldown missing')
  assert(src.includes('if (process.env.OPENCODE_DESKTOP_TEST_ROOT) return;\n  if (_arcRotating || _arcAutoResetting'), 'guard tick test-root gate missing')
  return 'guarded'
})

if (json) {
  console.log(JSON.stringify({ ok: results.every((r) => r.ok), results }, null, 2))
} else {
  const failed = results.filter((r) => !r.ok)
  console.log(failed.length ? `\nFAILED: ${failed.length}/${results.length}` : `\nPASS: ${results.length} checks`)
}
process.exit(results.every((r) => r.ok) ? 0 : 1)
