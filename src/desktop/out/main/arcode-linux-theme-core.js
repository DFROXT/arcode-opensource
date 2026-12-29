// arcode-open-source: Linux theme core (GTK / Qt / KDE / Matugen)
//
// Pure helpers with no Electron or DOM imports so tests run under plain Node.
// The renderer sends the active Arcode palette (the --kit-* variables); the
// exporters write desktop-facing theme files into XDG dirs.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const PALETTE_KEYS = [
  'bg-base', 'bg-subtle', 'bg-layer-01', 'bg-layer-02', 'bg-layer-03',
  'accent', 'accent-hover', 'on-accent',
  'text-base', 'text-muted', 'text-faint',
  'border-base', 'border-strong',
  'danger', 'warn', 'success',
]

export const THEMES = [
  { id: 'aurora', label: 'Aurora', family: 'dark', bg: '#10101c', accent: '#b6a4ff' },
  { id: 'graphite', label: 'Graphite', family: 'dark', bg: '#141517', accent: '#d4d6dc' },
  { id: 'ink', label: 'Ink', family: 'dark', bg: '#000000', accent: '#ffffff' },
  { id: 'lagoon', label: 'Lagoon', family: 'dark', bg: '#08191c', accent: '#69dfcf' },
  { id: 'ember', label: 'Ember', family: 'dark', bg: '#1b1310', accent: '#ffb182' },
  { id: 'neon', label: 'Neon', family: 'dark', bg: '#170e1e', accent: '#f6a2e1' },
  { id: 'frost', label: 'Frost', family: 'dark', bg: '#101a28', accent: '#91d8fa' },
  { id: 'obsidian', label: 'Obsidian', family: 'dark', bg: '#101112', accent: '#ece5db' },
  { id: 'phosphor', label: 'Phosphor', family: 'dark', bg: '#0b160f', accent: '#91e9a3' },
  { id: 'prism', label: 'Prism', family: 'dark', bg: '#141522', accent: '#acbaff' },
  { id: 'vapor', label: 'Vapor', family: 'dark', bg: '#201329', accent: '#ffb8a0' },
  { id: 'midnight', label: 'Midnight', family: 'dark', bg: '#0b1020', accent: '#7fa6ff' },
  { id: 'forest', label: 'Forest', family: 'dark', bg: '#0e1a12', accent: '#7fd39a' },
  { id: 'espresso', label: 'Espresso', family: 'dark', bg: '#1a1210', accent: '#d3a876' },
  { id: 'oxblood', label: 'Oxblood', family: 'dark', bg: '#1c0d0f', accent: '#e58a8a' },
  { id: 'slate', label: 'Slate', family: 'dark', bg: '#14181f', accent: '#9db4d4' },
  { id: 'paper', label: 'Paper', family: 'light', bg: '#fafafa', accent: '#34343d' },
  { id: 'porcelain', label: 'Porcelain', family: 'light', bg: '#f9f7f2', accent: '#645145' },
  { id: 'sakura', label: 'Sakura', family: 'light', bg: '#fff5f8', accent: '#9c2955' },
  { id: 'linen', label: 'Linen', family: 'light', bg: '#f7f3e9', accent: '#70531c' },
  { id: 'cloud', label: 'Cloud', family: 'light', bg: '#f3f7fe', accent: '#285cad' },
  { id: 'mint', label: 'Mint', family: 'light', bg: '#f0f9f4', accent: '#246345' },
  { id: 'lavender', label: 'Lavender', family: 'light', bg: '#f7f3ff', accent: '#6644a0' },
  { id: 'sand', label: 'Sand', family: 'light', bg: '#fff5ec', accent: '#994321' },
  { id: 'clear', label: 'Clear', family: 'dark', bg: '#0b1026', accent: '#7dd3fc' },
  { id: 'catppuccin-latte', label: 'Catppuccin Latte', family: 'light', bg: '#eff1f5', accent: '#8839ef' },
  { id: 'catppuccin-frappe', label: 'Catppuccin Frappe', family: 'dark', bg: '#303446', accent: '#ca9ee6' },
  { id: 'catppuccin-macchiato', label: 'Catppuccin Macchiato', family: 'dark', bg: '#24273a', accent: '#c6a0f6' },
  { id: 'catppuccin-mocha', label: 'Catppuccin Mocha', family: 'dark', bg: '#1e1e2e', accent: '#cba6f7' },
]

const FALLBACK = {
  'bg-base': '#10101c', 'bg-subtle': '#14141f', 'bg-layer-01': '#161623',
  'bg-layer-02': '#1a1a29', 'bg-layer-03': '#1f1f30',
  accent: '#b6a4ff', 'accent-hover': '#c6b8ff', 'on-accent': '#ffffff',
  'text-base': '#f1f2f6', 'text-muted': '#b8bac6', 'text-faint': '#8b8e9d',
  'border-base': 'rgba(255,255,255,0.15)', 'border-strong': 'rgba(255,255,255,0.30)',
  danger: '#ff9bac', warn: '#f1cc83', success: '#9bddb1',
}

export function themeById(id) {
  return THEMES.find((t) => t.id === id) ?? THEMES[0]
}

function parseHex(color) {
  let h = String(color ?? '').replace('#', '').trim()
  if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('')
  if (h.length < 6) return [16, 16, 28]
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

function mix(a, b, t) {
  const A = parseHex(a)
  const B = parseHex(b)
  const m = A.map((v, i) => Math.round(v * (1 - t) + B[i] * t))
  return '#' + m.map((v) => v.toString(16).padStart(2, '0')).join('')
}

// Mirror the renderer's QB() palette derivation so the exported files match
// the active Arcode theme exactly.
export function paletteFor(theme) {
  const t = theme.family === 'light'
  const other = t ? '#242530' : '#ffffff'
  const fg = t ? '#242530' : '#f1f2f6'
  return {
    'bg-base': theme.bg,
    'bg-subtle': mix(theme.bg, other, 0.025),
    'bg-layer-01': mix(theme.bg, other, 0.045),
    'bg-layer-02': mix(theme.bg, other, 0.075),
    'bg-layer-03': mix(theme.bg, other, 0.11),
    accent: theme.accent,
    'accent-hover': mix(theme.accent, t ? '#000000' : '#ffffff', 0.12),
    'on-accent': t ? '#ffffff' : '#111218',
    'text-base': fg,
    'text-muted': mix(theme.bg, fg, 0.76),
    'text-faint': mix(theme.bg, fg, t ? 0.72 : 0.68),
    'border-base': mix(theme.bg, other, 0.15),
    'border-strong': mix(theme.bg, other, 0.3),
    danger: t ? '#ad2943' : '#ff9bac',
    warn: t ? '#75520b' : '#f1cc83',
    success: t ? '#22683d' : '#9bddb1',
  }
}

export function normalizePalette(input = {}) {
  const out = {}
  for (const key of PALETTE_KEYS) {
    const value = input?.[key]
    out[key] = typeof value === 'string' && value.trim() ? value.trim() : FALLBACK[key]
  }
  return out
}

export function colorToRgb(value, fallback = [16, 16, 28]) {
  const raw = String(value ?? '').trim().toLowerCase()
  const hexMatch = /^#([0-9a-f]{3,8})$/.exec(raw)
  if (hexMatch) {
    let h = hexMatch[1]
    if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('')
    if (h.length >= 6) {
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
    }
  }
  const rgb = /^rgba?\(\s*([0-9.]+)[,\s]+([0-9.]+)[,\s]+([0-9.]+)/.exec(raw)
  if (rgb) return [Math.round(Number(rgb[1])), Math.round(Number(rgb[2])), Math.round(Number(rgb[3]))]
  return fallback.slice()
}

export function hex(value, fallback = '#10101c') {
  const raw = String(value ?? '').trim()
  if (/^#[0-9a-f]{6}$/i.test(raw)) return raw.toLowerCase()
  if (/^#[0-9a-f]{3,4}$/i.test(raw)) {
    const body = raw.slice(1, 4).split('').map((c) => c + c).join('')
    return ('#' + body).toLowerCase()
  }
  const [r, g, b] = colorToRgb(raw)
  if (fallback && raw === '') return hex(fallback)
  return '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')
}

function argbHex(value) {
  const [r, g, b] = colorToRgb(value)
  return '#ff' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')
}

const GTK_BEGIN = '/* arcode-theme:begin */'
const GTK_END = '/* arcode-theme:end */'

function cssColor(value) {
  const raw = String(value ?? '').trim()
  if (/^rgba?\(/i.test(raw)) {
    const [r, g, b] = colorToRgb(raw)
    const alphaMatch = /^rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)/i.exec(raw)
    const alpha = alphaMatch ? Math.max(0, Math.min(1, Number(alphaMatch[1]))) : 1
    return alpha >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alpha})`
  }
  return hex(raw)
}

export function renderGtkCss(paletteInput, family = 'dark') {
  const p = normalizePalette(paletteInput)
  return [
    GTK_BEGIN,
    `/* Arcode GTK theme (${family}) */`,
    `@define-color arcode_bg ${hex(p['bg-base'])};`,
    `@define-color arcode_bg_subtle ${hex(p['bg-subtle'])};`,
    `@define-color arcode_bg_layer ${hex(p['bg-layer-01'])};`,
    `@define-color arcode_accent ${hex(p.accent)};`,
    `@define-color arcode_accent_hover ${hex(p['accent-hover'])};`,
    `@define-color arcode_on_accent ${hex(p['on-accent'])};`,
    `@define-color arcode_text ${hex(p['text-base'])};`,
    `@define-color arcode_text_muted ${hex(p['text-muted'])};`,
    `@define-color arcode_border ${cssColor(p['border-base'])};`,
    `@define-color arcode_danger ${hex(p.danger)};`,
    `@define-color arcode_warn ${hex(p.warn)};`,
    `@define-color arcode_success ${hex(p.success)};`,
    `@define-color theme_bg_color ${hex(p['bg-base'])};`,
    `@define-color theme_fg_color ${hex(p['text-base'])};`,
    `@define-color theme_base_color ${hex(p['bg-layer-01'])};`,
    `@define-color theme_text_color ${hex(p['text-base'])};`,
    `@define-color theme_selected_bg_color ${hex(p.accent)};`,
    `@define-color theme_selected_fg_color ${hex(p['on-accent'])};`,
    `@define-color theme_unfocused_bg_color ${hex(p['bg-subtle'])};`,
    `@define-color borders ${cssColor(p['border-base'])};`,
    `@define-color accent_color ${hex(p.accent)};`,
    `@define-color accent_bg_color ${hex(p.accent)};`,
    `@define-color accent_fg_color ${hex(p['on-accent'])};`,
    'window, window.background, .background, dialog, popover { background-color: @arcode_bg; color: @arcode_text; }',
    'headerbar, .titlebar, toolbar { background: @arcode_bg_subtle; color: @arcode_text; border-color: @arcode_border; }',
    'button, entry, spinbutton, textview, list, listview, treeview { background-color: @arcode_bg_layer; color: @arcode_text; border-color: @arcode_border; }',
    'button:hover, button:focus, entry:focus { background-color: shade(@arcode_bg_layer, 1.1); border-color: @arcode_accent; }',
    'selection, *:selected, row:selected { background-color: @arcode_accent; color: @arcode_on_accent; }',
    'scrollbar slider { background-color: @arcode_text_muted; }',
    family === 'light' ? '/* prefer-light */' : '/* prefer-dark */',
    GTK_END,
  ].join('\n')
}

function mergeManagedBlock(existing, begin, end, block) {
  if (!existing) return block + '\n'
  const start = existing.indexOf(begin)
  const finish = existing.indexOf(end)
  if (start >= 0 && finish > start) {
    return existing.slice(0, start) + block + existing.slice(finish + end.length)
  }
  return existing.replace(/\s*$/, '\n') + '\n' + block + '\n'
}

// KDE Plasma colour scheme (.colors): RGB triplets per section.
export function renderQtColors(paletteInput, name = 'Arcode') {
  const p = normalizePalette(paletteInput)
  const rgb = (k) => colorToRgb(p[k]).join(',')
  const section = (bg, fg) =>
    [
      `BackgroundNormal=${rgb(bg)}`,
      `ForegroundNormal=${rgb(fg)}`,
      `BackgroundInactive=${rgb(bg)}`,
      `ForegroundInactive=${rgb('text-muted')}`,
      `BackgroundActive=${rgb('bg-layer-02')}`,
      `ForegroundActive=${rgb(fg)}`,
      `BackgroundLink=${rgb('bg-layer-02')}`,
      `ForegroundLink=${rgb('accent')}`,
      `BackgroundVisited=${rgb('bg-layer-02')}`,
      `ForegroundVisited=${rgb('accent')}`,
      `BackgroundNegative=${rgb('bg-layer-02')}`,
      `ForegroundNegative=${rgb('danger')}`,
      `BackgroundNeutral=${rgb('bg-layer-02')}`,
      `ForegroundNeutral=${rgb('warn')}`,
      `BackgroundPositive=${rgb('bg-layer-02')}`,
      `ForegroundPositive=${rgb('success')}`,
    ].join('\n')
  return [
    '[General]',
    `ColorScheme=${name}`,
    `Name=${name}`,
    'shadeSortColumn=true',
    '',
    '[Colors:Window]',
    section('bg-base', 'text-base'),
    '',
    '[Colors:View]',
    section('bg-layer-01', 'text-base'),
    '',
    '[Colors:Button]',
    section('bg-layer-02', 'text-base'),
    '',
    '[Colors:Selection]',
    `BackgroundNormal=${rgb('accent')}`,
    `ForegroundNormal=${rgb('on-accent')}`,
    `BackgroundInactive=${rgb('bg-layer-02')}`,
    `ForegroundInactive=${rgb('text-muted')}`,
    '',
    '[Colors:Tooltip]',
    section('bg-layer-03', 'text-base'),
    '',
    '[Colors:Complementary]',
    section('bg-subtle', 'text-base'),
    '',
  ].join('\n')
}

// qt5ct / qt6ct colour scheme: 21 ARGB values in QPalette::ColorRole order,
// comma separated. One line each for active, inactive and disabled groups.
export function renderQtctColors(paletteInput) {
  const p = normalizePalette(paletteInput)
  const light = mix(p['bg-base'], '#ffffff', 0.12)
  const midlight = mix(p['bg-base'], '#ffffff', 0.08)
  const dark = mix(p['bg-base'], '#000000', 0.12)
  const mid = mix(p['bg-base'], '#000000', 0.08)
  const roles = [
    p['text-base'], p['bg-layer-02'], light, midlight, dark, mid,
    p['text-base'], p['on-accent'], p['text-base'], p['bg-layer-01'], p['bg-base'],
    '#000000', p.accent, p['on-accent'], p.accent, p['accent-hover'], p['bg-subtle'],
    p['bg-layer-03'], p['bg-layer-03'], p['text-base'], p['text-faint'],
  ]
  const row = (brighten, dim) => roles.map((c) => {
    let value = c
    if (brighten) value = mix(c, '#ffffff', brighten)
    if (dim) value = mix(c, p['bg-base'], dim)
    return argbHex(value)
  }).join(', ')
  const active = row(0, 0)
  const inactive = row(0.08, 0.12)
  const disabled = row(0, 0.45)
  return ['[ColorScheme]', `active_colors=${active}`, `inactive_colors=${inactive}`, `disabled_colors=${disabled}`, ''].join('\n')
}

// Matugen Go template: renders any matugen palette into the Arcode --kit-*
// JSON shape so a user's `matugen config` can point at Arcode.
export function renderMatugenTemplate() {
  return [
    '{{- /* Arcode kit palette generated by matugen */ -}}',
    '{',
    '  "id": "matugen",',
    '  "family": "{{ mode }}",',
    '  "palette": {',
    '    "bg-base": "{{ colors.background.default.hex }}",',
    '    "bg-subtle": "{{ colors.surface_container_lowest.default.hex }}",',
    '    "bg-layer-01": "{{ colors.surface_container_low.default.hex }}",',
    '    "bg-layer-02": "{{ colors.surface_container.default.hex }}",',
    '    "bg-layer-03": "{{ colors.surface_container_high.default.hex }}",',
    '    "accent": "{{ colors.primary.default.hex }}",',
    '    "accent-hover": "{{ colors.primary_container.default.hex }}",',
    '    "on-accent": "{{ colors.on_primary.default.hex }}",',
    '    "text-base": "{{ colors.on_surface.default.hex }}",',
    '    "text-muted": "{{ colors.on_surface_variant.default.hex }}",',
    '    "text-faint": "{{ colors.outline.default.hex }}",',
    '    "border-base": "{{ colors.outline_variant.default.hex }}",',
    '    "border-strong": "{{ colors.outline.default.hex }}",',
    '    "danger": "{{ colors.error.default.hex }}",',
    '    "warn": "{{ colors.tertiary.default.hex }}",',
    '    "success": "{{ colors.primary.default.hex }}"',
    '  }',
    '}',
    '',
  ].join('\n')
}

// Snapshot of the active Arcode palette for matugen to consume alongside the
// template above (usable with `matugen --json` / custom scripts).
export function renderMatugenPalette(paletteInput, family = 'dark') {
  const p = normalizePalette(paletteInput)
  return JSON.stringify({ mode: family, colors: p }, null, 2) + '\n'
}

export function configHome(env = process.env) {
  return env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config')
}

export function dataHome(env = process.env) {
  return env.XDG_DATA_HOME || path.join(env.HOME || os.homedir(), '.local', 'share')
}

export function applyLinuxTheme(input, options = {}) {
  const env = options.env ?? process.env
  const home = options.configHome ?? configHome(env)
  const data = options.dataHome ?? dataHome(env)
  const theme = themeById(input?.id)
  const palette = input?.palette ? normalizePalette(input.palette) : paletteFor(theme)
  const family = input?.family === 'light' || (!input?.family && theme.family === 'light') ? 'light' : 'dark'
  const name = 'Arcode'
  const written = []

  const gtkBlock = renderGtkCss(palette, family)
  for (const sub of ['gtk-3.0', 'gtk-4.0']) {
    const dir = path.join(home, sub)
    const file = path.join(dir, 'gtk.css')
    fs.mkdirSync(dir, { recursive: true })
    let existing = ''
    try { existing = fs.readFileSync(file, 'utf8') } catch {}
    fs.writeFileSync(file, mergeManagedBlock(existing, GTK_BEGIN, GTK_END, gtkBlock), 'utf8')
    written.push(file)
  }

  const kdeDir = path.join(data, 'color-schemes')
  fs.mkdirSync(kdeDir, { recursive: true })
  const kdeFile = path.join(kdeDir, 'Arcode.colors')
  fs.writeFileSync(kdeFile, renderQtColors(palette, name), 'utf8')
  written.push(kdeFile)

  for (const sub of ['qt5ct', 'qt6ct']) {
    const dir = path.join(home, sub, 'colors')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'arcode.conf')
    fs.writeFileSync(file, renderQtctColors(palette), 'utf8')
    written.push(file)
  }

  const matugenDir = path.join(home, 'matugen')
  fs.mkdirSync(path.join(matugenDir, 'templates'), { recursive: true })
  const tpl = path.join(matugenDir, 'templates', 'arcode-colors.json')
  fs.writeFileSync(tpl, renderMatugenTemplate(), 'utf8')
  written.push(tpl)
  const matugenPalette = path.join(matugenDir, 'arcode-palette.json')
  fs.writeFileSync(matugenPalette, renderMatugenPalette(palette, family), 'utf8')
  written.push(matugenPalette)

  const arcodeDir = path.join(home, 'arcode')
  fs.mkdirSync(arcodeDir, { recursive: true })
  const stateFile = path.join(arcodeDir, 'linux-themes.json')
  let prev = {}
  try { prev = JSON.parse(fs.readFileSync(stateFile, 'utf8')) } catch {}
  fs.writeFileSync(stateFile, JSON.stringify({
    ...prev,
    id: input?.id ?? prev.id ?? null,
    lastId: input?.id ?? prev.lastId ?? null,
    family,
    updatedAt: Date.now(),
  }, null, 2), 'utf8')
  written.push(stateFile)

  return { ok: true, id: input?.id ?? null, family, files: written }
}

export function linuxThemeStatus(options = {}) {
  const env = options.env ?? process.env
  const home = options.configHome ?? configHome(env)
  const arcodeDir = path.join(home, 'arcode')
  let saved = {}
  try { saved = JSON.parse(fs.readFileSync(path.join(arcodeDir, 'linux-themes.json'), 'utf8')) } catch {}
  const detect = (cmd) => {
    const dirs = String(env.PATH ?? '').split(path.delimiter).filter(Boolean)
    for (const dir of dirs) {
      const candidate = path.join(dir, cmd)
      try { if (fs.existsSync(candidate)) return candidate } catch {}
    }
    return null
  }
  const matugen = detect('matugen')
  return {
    supported: (options.platform ?? process.platform) === 'linux',
    autoApply: saved.autoApply === true,
    lastId: saved.lastId ?? saved.id ?? null,
    gtk: fs.existsSync(path.join(home, 'gtk-3.0')) || fs.existsSync(path.join(home, 'gtk-4.0')),
    qt: fs.existsSync(path.join(home, 'qt5ct')) || fs.existsSync(path.join(home, 'qt6ct')) || fs.existsSync(path.join(home, 'kdeglobals')),
    matugen: !!matugen,
  }
}
