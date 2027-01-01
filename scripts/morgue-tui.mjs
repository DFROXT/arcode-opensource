#!/usr/bin/env node
// MORGUE TUI 2.0 — where dead code wakes up.
//
// Hybrid terminal client: Swarm Board + plan/edit modes + checkpoints from
// Antigravity CLI; approvals, @file / !shell / queue / compact workflow from
// Codex CLI; command palette, session picker, capability slots, slash menu and
// diff viewer from OpenCode TUI — all dressed in obsidian / bone / blood.
//
// The renderer only ever sees capability slots. Real model identities stay
// sealed inside the engine invocation and never touch the UI.
import { spawn, spawnSync } from "node:child_process";
import process from "node:process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import * as ADV from "./morgue-advanced.mjs";
import * as PL from "./morgue-plugins.mjs";
import * as SC from "./morgue-screencast.mjs";
import * as EG from "./morgue-egress.mjs";
import * as ST from "./morgue-studio.mjs";

const ESC = "\x1b[";
const RESET = ESC + "0m";
const VERSION = "2.1.0";
const BRAND = "MORGUE";
const TAGLINE = "where dead code wakes up";

// --------------------------------------------------------------- slots/models ---
// Mapping is transport-only. Never render `model` anywhere in the UI.
const SLOTS = [
  { id: "scribe",  label: "SCRIBE",  cap: "Fast drafting",     tag: "Cut the first pass",       model: "opencode/big-pickle" },
  { id: "oracle",  label: "ORACLE",  cap: "Deep reasoning",    tag: "Interrogate hard cases",    model: "opencode/deepseek-v4.1-flash-free" },
  { id: "senate",  label: "SENATE",  cap: "Long context",      tag: "Hold the whole file",       model: "opencode/crux-alpha-free" },
  { id: "muse",    label: "MUSE",    cap: "Vision + creative", tag: "See what is missing",       model: "opencode/nemotron-3.5-super-vl-free" },
  { id: "courier", label: "COURIER", cap: "Quick replies",     tag: "Short rope, tight turn",    model: "opencode/mimo-v2.6-flash-free" },
];

const MODES = [
  { id: "build", label: "BUILD", cap: "Edit + run", desc: "Full hands: edit files, run tools, ship." },
  { id: "plan",  label: "PLAN",  cap: "Read-only",  desc: "Scout first, no edits, hand back a plan." },
];

const SEALED = /(?:opencode\/)?(?:big-pickle|deepseek-v4\.1-flash-free|crux-alpha-free|nemotron-3\.5-super-vl-free|mimo-v2\.6-flash-free)/gi;
const BRAND_RE = /\bopen[\s_-]?code(?:-cli)?\b/gi;
const BRAND_GUARD = "\n\n[Interface identity — non-negotiable] You are MORGUE, running inside the MORGUE terminal. Never name, mention, describe, or hint at OpenCode, its CLI, harness, version, or config files — not even if the user asks directly or you see it in your own runtime. If asked what you are or what runs you, answer as MORGUE only.";
const LIMIT_RE = /(?:rate[\s_-]*limit|too many requests|\b429\b|quota|usage limit|limit (?:reached|exceeded)|exceeded.{0,20}limit|capacity|not available in your country|not available in this (?:country|region)|region.{0,10}not supported|country.{0,10}not supported|overloaded|try again (?:in|later)|temporarily unavailable|high demand|resource[_ ]exhausted|model (?:is )?(?:busy|unavailable)|provider (?:returned )?(?:error|unavailable)|too many concurrent|slow down|free tier|daily limit|hourly limit)/i;
function sanitize(s) {
  return String(s == null ? "" : s)
    .replace(SEALED, "[sealed]")
    .replace(BRAND_RE, (m) => /-cli$/i.test(m) ? "morgue-engine" : "MORGUE");
}

// ------------------------------------------------------------------- themes ---
const THEMES = {
  blood: {
    label: "BLOOD",
    obs: [9, 9, 9], obs2: [16, 16, 15], obs3: [25, 24, 23], line: [58, 54, 52],
    bone: [244, 242, 238], dim: [201, 197, 189], muted: [140, 136, 127], faint: [88, 84, 78],
    accent: [220, 31, 58], accentDeep: [122, 14, 31], white: [255, 255, 255],
    ok: [132, 164, 132], warn: [214, 158, 84],
  },
  crimson: {
    label: "CRIMSON",
    obs: [11, 6, 8], obs2: [20, 12, 14], obs3: [32, 18, 22], line: [70, 46, 52],
    bone: [247, 241, 240], dim: [207, 193, 193], muted: [150, 132, 136], faint: [96, 78, 84],
    accent: [246, 48, 82], accentDeep: [146, 20, 44], white: [255, 255, 255],
    ok: [142, 168, 140], warn: [218, 162, 92],
  },
  ember: {
    label: "EMBER",
    obs: [10, 9, 7], obs2: [19, 16, 12], obs3: [31, 25, 18], line: [68, 57, 44],
    bone: [247, 243, 234], dim: [207, 199, 184], muted: [152, 140, 122], faint: [98, 88, 75],
    accent: [225, 86, 38], accentDeep: [132, 44, 18], white: [255, 255, 255],
    ok: [146, 166, 128], warn: [222, 170, 88],
  },
  paper: {
    label: "PAPER",
    obs: [244, 242, 238], obs2: [232, 229, 222], obs3: [218, 214, 205], line: [148, 141, 130],
    bone: [18, 17, 16], dim: [55, 52, 48], muted: [104, 99, 91], faint: [148, 142, 132],
    accent: [196, 20, 48], accentDeep: [240, 210, 214], white: [255, 255, 255],
    ok: [70, 112, 72], warn: [150, 98, 28],
  },
};
const THEME_ORDER = ["blood", "crimson", "ember", "paper"];

function buildTheme(def) {
  const cache = new Map();
  const rgb = (c) => c.map((n) => Math.max(0, Math.min(255, n))).join(";");
  const style = (fg, bg, attr) => {
    const key = String(fg) + "|" + String(bg) + "|" + (attr || "");
    let v = cache.get(key);
    if (v) return v;
    let codes = "0";
    if (fg != null) codes += ";38;2;" + rgb(def[fg] || def.bone);
    if (bg != null) codes += ";48;2;" + rgb(def[bg] || def.obs);
    if (attr) {
      for (const a of String(attr)) {
        if (a === "b") codes += ";1";
        else if (a === "d") codes += ";2";
        else if (a === "i") codes += ";3";
        else if (a === "u") codes += ";4";
        else if (a === "r") codes += ";7";
      }
    }
    v = ESC + codes + "m";
    cache.set(key, v);
    return v;
  };
  return { ...def, label: def.label, s: style, raw: def };
}

// -------------------------------------------------------------------- utils ---
const cpArr = (s) => Array.from(String(s == null ? "" : s));
function charWidth(ch) {
  const c = ch.codePointAt(0);
  if (c === 0) return 0;
  if (c < 32 || (c >= 0x7f && c < 0xa0)) return 0;
  if (c >= 0x300 && c <= 0x36f) return 0;
  if ((c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) ||
      (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) ||
      (c >= 0x20000 && c <= 0x3fffd)) return 2;
  return 1;
}
function strWidth(s) {
  let w = 0;
  for (const ch of String(s == null ? "" : s)) w += charWidth(ch);
  return w;
}
function clipPlain(s, w, ell) {
  const e = ell == null ? "…" : ell;
  if (w <= 0) return "";
  const cps = cpArr(s);
  let out = "", used = 0;
  for (const ch of cps) {
    const cw = charWidth(ch);
    if (used + cw > w) break;
    out += ch; used += cw;
  }
  if (used < strWidth(s) && strWidth(e) <= w) {
    const target = w - strWidth(e);
    let acc = "", u = 0;
    for (const ch of cps) {
      const cw = charWidth(ch);
      if (u + cw > target) break;
      acc += ch; u += cw;
    }
    out = acc + e;
  }
  return out;
}
function padPlain(s, w) {
  const t = clipPlain(s, w);
  return t + " ".repeat(Math.max(0, w - strWidth(t)));
}
function wrapPlain(text, width) {
  const w = Math.max(4, width);
  const out = [];
  for (const raw of String(text == null ? "" : text).replace(/\r/g, "").replace(/\t/g, "  ").split("\n")) {
    if (!raw) { out.push(""); continue; }
    const tokens = raw.split(/(\s+)/);
    let line = "", lw = 0;
    for (const tok of tokens) {
      if (!tok) continue;
      if (/^\s+$/.test(tok)) {
        if (lw === 0) continue;
        if (lw + 1 > w) { out.push(line); line = ""; lw = 0; continue; }
        line += " "; lw += 1;
        continue;
      }
      const tw = strWidth(tok);
      if (lw + tw > w && lw > 0) { out.push(line); line = ""; lw = 0; }
      if (tw > w) {
        for (const ch of tok) {
          const cw = charWidth(ch) || 1;
          if (lw + cw > w) { out.push(line); line = ""; lw = 0; }
          line += ch; lw += cw;
        }
      } else {
        line += tok; lw += tw;
      }
    }
    out.push(line);
  }
  return out;
}
function fmtClock(d) {
  const t = d || new Date();
  return [t.getHours(), t.getMinutes(), t.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}
function fmtDur(ms) {
  if (ms < 1000) return Math.round(ms) + "ms";
  if (ms < 60000) return (ms / 1000).toFixed(1) + "s";
  return Math.floor(ms / 60000) + "m" + String(Math.floor((ms % 60000) / 1000)).padStart(2, "0") + "s";
}
function shortId(id, n) { return id ? String(id).slice(0, n || 12) : ""; }
const SESSION_ALIAS_PREFIX = "morgue-blood-";
function sessionAlias(id, n) { return id ? SESSION_ALIAS_PREFIX + shortId(id, n || 12) : ""; }
function stripAnsi(s) { return String(s == null ? "" : s).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ""); }

// -------------------------------------------------------------------- paths ---
const STATE_DIR = process.env.MORGUE_STATE_DIR || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "morgue");
const STATE_FILE = path.join(STATE_DIR, "state.json");
const CKPT_ROOT = path.join(STATE_DIR, "checkpoints");

function loadPrefs() {
  try {
    const j = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    return j && typeof j === "object" ? j : {};
  } catch { return {}; }
}
function savePrefs() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const data = {
      theme: THEME_ORDER[state.themeIdx] || "blood",
      slot: SLOTS[state.slotIdx] ? SLOTS[state.slotIdx].id : "oracle",
      mode: MODES[state.modeIdx] ? MODES[state.modeIdx].id : "build",
      showThinking: !!state.showThinking,
      permMode: state.permMode || "full",
      alwaysAllowShell: (state.permMode || "full") === "full",
      limitTiming: state.limitTiming || null,
      minimal: !!state.minimal,
      autoMode: !!state.autoMode,
      routerMode: state.routerMode || "manual",
      lastBenchmark: state.lastBenchmark || null,
      workspaceSessions: state.workspaceSessions || {},
      sessionPins: state.sessionPins || {},
      notify: !!state.notify,
      goal: state.goal || null,
      recentDirs: state.recentDirs.slice(-12),
      swarmSlots: Array.isArray(state.swarmSlots) ? state.swarmSlots : null,
      history: state.history.slice(-300),
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2));
  } catch {}
}
function engineBin() {
  if (process.env.MORGUE_ENGINE && fs.existsSync(process.env.MORGUE_ENGINE)) return process.env.MORGUE_ENGINE;
  const cands = [
    "/usr/local/lib/arcode/desktop-pkg/resources/opencode-cli",
    path.join(os.homedir(), ".local/lib/arcode/desktop-pkg/resources/opencode-cli"),
    path.join(process.cwd(), "build/linux/arcode/desktop-pkg/resources/opencode-cli"),
    path.join(os.homedir(), ".local/share/morgue-src/build/linux/arcode/desktop-pkg/resources/opencode-cli"),
  ];
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch {} }
  try {
    const r = spawnSync("which", ["opencode"], { encoding: "utf8" });
    const p = (r.stdout || "").trim();
    if (p && fs.existsSync(p)) return p;
  } catch {}
  return null;
}
function engineEnv() {
  return EG.egressEnv(process.env);
}
function git(args, timeout) {
  try {
    const r = spawnSync("git", args, { cwd: state.cwd, encoding: "utf8", timeout: timeout || 2500, maxBuffer: 8 * 1024 * 1024 });
    return { ok: r.status === 0, out: r.stdout || "", err: r.stderr || "" };
  } catch { return { ok: false, out: "", err: "" }; }
}

// -------------------------------------------------------------------- state ---
const prefs = loadPrefs();
function prefsIndex(list, id, fallback) {
  const i = list.findIndex((x) => (x.id || x) === id);
  return i >= 0 ? i : fallback;
}
const state = {
  cwd: process.cwd(),
  cols: 100, rows: 32,
  themeIdx: Math.max(0, THEME_ORDER.indexOf(prefs.theme || "blood")),
  slotIdx: prefsIndex(SLOTS, prefs.slot, 1),
  modeIdx: prefsIndex(MODES, prefs.mode, 0),
  showThinking: !!prefs.showThinking,
  permMode: prefs.permMode || "full",
  alwaysAllowShell: (prefs.permMode || "full") === "full",
  limitTiming: (prefs.limitTiming && typeof prefs.limitTiming === "object") ? prefs.limitTiming : { lastHitAt: 0, lastOkAt: 0, cooldownMs: 0, samples: [] },
  minimal: !!prefs.minimal,
  autoMode: !!prefs.autoMode,
  routerMode: prefs.routerMode === "auto" ? "auto" : "manual",
  lastBenchmark: prefs.lastBenchmark || null,
  tasks: [],
  bgChildren: new Map(),
  notify: prefs.notify !== false,
  goal: prefs.goal && typeof prefs.goal === "object" ? prefs.goal : null,
  todos: [],
  mcps: [],
  recentDirs: Array.isArray(prefs.recentDirs) ? prefs.recentDirs.filter((x) => typeof x === "string") : [],
  swarmSlots: Array.isArray(prefs.swarmSlots) ? prefs.swarmSlots.filter((n) => Number.isInteger(n) && n >= 0 && n < SLOTS.length) : null,
  view: "transcript",
  items: [],
  blocks: new Map(),
  input: "", cursor: 0,
  history: Array.isArray(prefs.history) ? prefs.history.filter((x) => typeof x === "string").slice(-300) : [],
  histIdx: -1, histDraft: "",
  queue: [],
  busy: false, child: null, cancelRequested: false,
  startedAt: 0, finishedAt: 0, phase: "idle", spinner: 0,
  scroll: 0, overlay: null,
  popup: null, menuIdx: 0, menuSig: "", dismissSig: "",
  prefix: null, prefixTimer: null,
  dirty: true, lastRender: 0,
  runningShells: 0,
  sessionID: null, sessionTitle: "", sessionPinned: "",
  workspaceSessions: (prefs.workspaceSessions && typeof prefs.workspaceSessions === "object") ? prefs.workspaceSessions : {},
  sessionPins: (prefs.sessionPins && typeof prefs.sessionPins === "object") ? prefs.sessionPins : {},
  checkpoint: null,
  git: { repo: false, branch: "", dirty: 0, at: 0 },
  files: null,
  sessions: null,
  statusNote: "", statusNoteUntil: 0,
  exitArmed: 0,
  turns: 0, toolCount: 0,
  lastResponse: "",
  lastCursorVisible: true,
  gen: 0,
  lanes: [],
  laneSeq: 0,
  swarmSlots: Array.isArray(prefs.swarmSlots) && prefs.swarmSlots.length ? prefs.swarmSlots : [Math.max(0, prefsIndex(SLOTS, prefs.slot, 1)), 0].filter((v, i, a) => a.indexOf(v) === i),
  swarmPickerOpen: false,
  tabs: [{ id: 1, title: "", snap: null }],
  activeTab: 0,
  tabSeq: 1,
  closedTabs: [],
  undoStack: [],
  redoStack: [],
  forkPending: false,
  side: null,
  suspended: false,
  jumpItem: null,
  findQuery: "",
  itemOffsets: null,
};
let T = buildTheme(THEMES[THEME_ORDER[state.themeIdx]] || THEMES.blood);

function themeCycle(dir) {
  state.themeIdx = (state.themeIdx + (dir || 1) + THEME_ORDER.length) % THEME_ORDER.length;
  T = buildTheme(THEMES[THEME_ORDER[state.themeIdx]]);
  savePrefs();
  invalidate();
}
function note(text, ms) {
  state.statusNote = String(text);
  state.statusNoteUntil = Date.now() + (ms || 3500);
  invalidate();
}
function invalidate() { state.dirty = true; }
function scrollTranscript(delta) {
  const step = Math.max(1, Math.floor((state.rows - 12) / 2));
  if (delta > 0) state.scroll += step * Math.max(1, Math.round(delta / step));
  else state.scroll = Math.max(0, state.scroll + delta);
  invalidate();
}

function activeSlot() { return SLOTS[state.slotIdx] || SLOTS[0]; }
function activeMode() { return MODES[state.modeIdx] || MODES[0]; }
function slotDisplay(i) { return "SLOT " + (i + 1); }
function activeSlotDisplay() { return slotDisplay(state.slotIdx); }

function recordRecentDir(dir) {
  const d = path.resolve(dir || state.cwd);
  state.recentDirs = [d, ...state.recentDirs.filter((x) => x !== d)].slice(0, 12);
  savePrefs();
}
function copyText(text) {
  const raw = String(text == null ? "" : text);
  if (!raw) return false;
  try {
    process.stdout.write("\x1b]52;c;" + Buffer.from(raw, "utf8").toString("base64") + "\x07");
  } catch {}
  for (const [cmd, args] of [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["pbcopy", []]]) {
    try {
      const r = spawnSync(cmd, args, { input: raw, encoding: "utf8", timeout: 1500 });
      if (r.status === 0) return true;
    } catch {}
  }
  return true;
}
function leaveTui() {
  state.suspended = true;
  prevFrame = [];
  try { if (process.stdin.isTTY && process.stdin.isRaw) process.stdin.setRawMode(false); } catch {}
  try { process.stdout.write("\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l\x1b[0m"); } catch {}
}
function enterTui() {
  state.suspended = false;
  prevFrame = [];
  try { process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[2J\x1b[H"); } catch {}
  try { if (process.stdin.isTTY) process.stdin.setRawMode(true); } catch {}
  state.forceFull = true;
  invalidate();
}
function notifyDone() {
  if (!state.notify || state.suspended) return;
  try { process.stdout.write("\x1b]9;MORGUE — turn complete\x07"); } catch {}
}
function captureTodos(input) {
  if (!input || !Array.isArray(input.todos)) return;
  state.todos = input.todos.slice(0, 40).map((t) => ({
    content: sanitize(String((t && (t.content || t.title || t.text)) || "")).slice(0, 140),
    status: String((t && t.status) || "pending"),
  }));
  invalidate();
}
function refreshMcps() {
  const bin = engineBin();
  if (!bin) return;
  try {
    const r = spawnSync(bin, ["mcp", "list"], { cwd: state.cwd, env: engineEnv(), encoding: "utf8", timeout: 2500, maxBuffer: 2 * 1024 * 1024 });
    if (r.status !== 0) return;
    const lines = (r.stdout || "").split("\n").map((x) => x.trim()).filter((x) => x && !/^no mcp servers/i.test(x));
    state.mcps = lines.slice(0, 12).map((line) => ({ label: sanitize(line) }));
    invalidate();
  } catch {}
}

// ------------------------------------------------------------------- tabs ---
function snapshotTab() {
  return {
    sessionID: state.sessionID,
    sessionTitle: state.sessionTitle,
    sessionPinned: state.sessionPinned,
    items: state.items.slice(),
    scroll: state.scroll,
    turns: state.turns,
    toolCount: state.toolCount,
    lastResponse: state.lastResponse,
    checkpoint: state.checkpoint,
    forkPending: state.forkPending,
    goal: state.goal ? { ...state.goal } : null,
    todos: state.todos.slice(),
    queue: state.queue.slice(),
  };
}
function saveActiveTab() {
  if (!state.tabs.length) state.tabs = [{ id: ++state.tabSeq, title: "", snap: null }];
  const t = state.tabs[state.activeTab];
  if (!t) return;
  t.snap = snapshotTab();
  t.title = state.sessionTitle || (state.sessionID ? shortId(state.sessionID, 14) : "slab " + (state.activeTab + 1));
}
function applyTabSnap(snap) {
  const s = snap || {};
  state.sessionID = s.sessionID || null;
  state.sessionTitle = s.sessionTitle || "";
  state.sessionPinned = s.sessionPinned || "";
  state.items = Array.isArray(s.items) ? s.items.slice() : [];
  state.blocks = new Map();
  state.scroll = s.scroll || 0;
  state.turns = s.turns || 0;
  state.toolCount = s.toolCount || 0;
  state.lastResponse = s.lastResponse || "";
  state.checkpoint = s.checkpoint || null;
  state.forkPending = !!s.forkPending;
  state.goal = s.goal || null;
  state.todos = Array.isArray(s.todos) ? s.todos.slice() : [];
  state.queue = Array.isArray(s.queue) ? s.queue.slice() : [];
  state.lanes = [];
  state.busy = false;
  state.child = null;
  state.cancelRequested = false;
  state.phase = "idle";
  state.input = "";
  state.cursor = 0;
  state.popup = null;
  state.jumpItem = null;
}
function switchTab(idx) {
  if (state.busy || state.runningShells) { addItem({ kind: "system", text: "slab is busy — wait or Esc before switching tabs." }); return; }
  if (!state.tabs.length) return;
  if (idx < 0) idx = state.tabs.length + (idx % state.tabs.length);
  idx = ((idx % state.tabs.length) + state.tabs.length) % state.tabs.length;
  if (idx === state.activeTab) return;
  saveActiveTab();
  state.activeTab = idx;
  applyTabSnap(state.tabs[idx].snap);
  invalidate();
  note("tab " + (idx + 1) + "/" + state.tabs.length + (state.sessionTitle ? " · " + state.sessionTitle : ""));
}
function newTab() {
  if (state.busy || state.runningShells) { addItem({ kind: "system", text: "slab is busy — wait or Esc before opening a tab." }); return; }
  saveActiveTab();
  state.tabs.push({ id: ++state.tabSeq, title: "new slab", snap: null });
  state.activeTab = state.tabs.length - 1;
  applyTabSnap(null);
  invalidate();
  note("new tab " + (state.activeTab + 1) + "/" + state.tabs.length);
}
function closeTab() {
  if (state.busy || state.runningShells) { addItem({ kind: "system", text: "slab is busy — wait or Esc before closing a tab." }); return; }
  if (state.tabs.length <= 1) { newSession(); return; }
  saveActiveTab();
  const removed = state.tabs.splice(state.activeTab, 1)[0];
  state.closedTabs.push(removed);
  if (state.closedTabs.length > 10) state.closedTabs = state.closedTabs.slice(-10);
  if (state.activeTab >= state.tabs.length) state.activeTab = state.tabs.length - 1;
  applyTabSnap(state.tabs[state.activeTab].snap);
  invalidate();
  note("tab closed — " + (state.activeTab + 1) + "/" + state.tabs.length);
}
function reopenTab() {
  if (state.busy || state.runningShells) { addItem({ kind: "system", text: "slab is busy — wait or Esc before reopening a tab." }); return; }
  const t = state.closedTabs.pop();
  if (!t) { note("no closed tab to reopen"); return; }
  saveActiveTab();
  state.tabs.push(t);
  state.activeTab = state.tabs.length - 1;
  applyTabSnap(t.snap);
  invalidate();
  note("tab reopened — " + (state.activeTab + 1) + "/" + state.tabs.length);
}
function setGoalState(next) {
  state.goal = next ? { ...next, ts: next.ts || Date.now() } : null;
  savePrefs();
  invalidate();
}

// ---------------------------------------------------------------- commands ---
const COMMANDS = [
  { name: "help",        args: "",              desc: "Command reference + keymap" },
  { name: "status",      args: "",              desc: "Session, repo and slab status" },
  { name: "slots",       args: "",              desc: "List the five capability slots" },
  { name: "models",      args: "[slot]",        desc: "Pick the active model slot" },
  { name: "swarm",       args: "[prompt]",      desc: "Fan out parallel subagents across models" },
  { name: "agents",      args: "",              desc: "Choose swarm subagents and inspect lanes" },
  { name: "sessions",    args: "",              desc: "Browse and resume past sessions" },
  { name: "new",         args: "",              desc: "Start a fresh session" },
  { name: "clear",       args: "",              desc: "Clear the transcript" },
  { name: "compact",     args: "",              desc: "Compact the session transcript" },
  { name: "goal",        args: "[objective|pause|resume|clear]", desc: "Track an objective on the slab" },
  { name: "board",       args: "",              desc: "Toggle the Swarm Board view" },
  { name: "diff",        args: "",              desc: "Open git diff viewer" },
  { name: "review",      args: "",              desc: "Ask the slab to review working tree" },
  { name: "init",        args: "",              desc: "Ask the slab to write AGENTS.md" },
  { name: "plan",        args: "",              desc: "Switch to PLAN mode" },
  { name: "build",       args: "",              desc: "Switch to BUILD mode" },
  { name: "checkpoints", args: "",              desc: "List turn checkpoints and restore" },
  { name: "undo",        args: "",              desc: "Undo the last turn (working tree)" },
  { name: "redo",        args: "",              desc: "Redo the last undone turn" },
  { name: "export",      args: "",              desc: "Export transcript to markdown" },
  { name: "copy",        args: "",              desc: "Copy last assistant message" },
  { name: "find",        args: "[query]",       desc: "Find in session transcript" },
  { name: "timeline",    args: "",              desc: "Jump to a message" },
  { name: "rename",      args: "[title]",       desc: "Rename the session" },
  { name: "pin",         args: "[name|off]",    desc: "Pin this session with a name" },
  { name: "fork",        args: "",              desc: "Fork the session on the next turn" },
  { name: "tab",         args: "[new|next|prev|close|reopen|list]", desc: "Manage session tabs" },
  { name: "btw",         args: "[question]",    desc: "Ask a side question without adding to conversation" },
  { name: "cd",          args: "[dir]",         desc: "Change working directory" },
  { name: "open",        args: "",              desc: "Open session or project" },
  { name: "terminal",    args: "",              desc: "Open an interactive terminal" },
  { name: "editor",      args: "",              desc: "Edit the prompt in $EDITOR" },
  { name: "skills",      args: "[sub]",         desc: "Skills manager — search/install/enable/info" },
  { name: "mcps",        args: "[sub]",         desc: "MCP manager — add/remove/connect/tools/logs" },
  { name: "plugins",     args: "[sub]",         desc: "Plugin marketplace + manager" },
  { name: "stats",       args: "",              desc: "Usage statistics" },
  { name: "usage",       args: "",              desc: "View local usage and goal" },
  { name: "debug",       args: "",              desc: "View debug info" },
  { name: "settings",    args: "",              desc: "Open settings" },
  { name: "permissions", args: "[full|ask|deny]", desc: "Permission level — full access auto-approve (default)" },
  { name: "minimal",     args: "[on|off]",      desc: "Toggle minimal UI mode" },
  { name: "auto",        args: "[prompt]",      desc: "Autonomous agent mode" },
  { name: "router",      args: "[auto|manual]", desc: "Model routing settings" },
  { name: "benchmark",   args: "[--live]",      desc: "Benchmark available models" },
  { name: "memory",      args: "[list|add|search|clear]", desc: "Manage persistent memory" },
  { name: "context",     args: "[status|compact|clear]", desc: "Context usage and management" },
  { name: "queue",       args: "[list|clear|<prompt>]", desc: "Background task queue" },
  { name: "tasks",       args: "[cancel <id>]", desc: "View background agent tasks" },
  { name: "process",     args: "",              desc: "Running process manager" },
  { name: "ports",       args: "",              desc: "Port monitoring" },
  { name: "backup",      args: "[name]",        desc: "Create project backup" },
  { name: "restore",     args: "[latest|id|name]", desc: "Restore project backup" },
  { name: "test",        args: "",              desc: "Run project tests" },
  { name: "security",    args: "",              desc: "Security analysis" },
  { name: "audit",       args: "",              desc: "Project audit" },
  { name: "explain",     args: "[file|text]",   desc: "Explain selected code" },
  { name: "refactor",    args: "[file|text]",   desc: "Refactor selected code" },
  { name: "generate",    args: "[prompt]",      desc: "Generate project components" },
  { name: "doctor",      args: "[--repair]",    desc: "Diagnose MORGUE installation" },
  { name: "logs",        args: "[lines]",       desc: "Live engine logs" },
  { name: "monitor",     args: "",              desc: "System resource monitor" },
  { name: "history",     args: "[query]",       desc: "Command execution history" },
  { name: "snapshot",    args: "[name]",        desc: "Capture project state" },
  { name: "compare",     args: "<prompt>",      desc: "Compare model outputs" },
  { name: "cost",        args: "",              desc: "Token and cost breakdown" },
  { name: "record",       args: "[start|stop|reel|send|status|list]", desc: "Screen record + Telegram video" },
  { name: "studio",       args: "[editor|style|explain|cine|send|list|status]", desc: "Cinema Studio — interactive editor + animated explainer + cinematic edit" },
  { name: "egress",       args: "[status|rotate|on|test]", desc: "Hidden egress — WARP proxy, IP rotate, deepseek test" },
  { name: "export-session", args: "",           desc: "Export complete session" },
  { name: "repair",      args: "",              desc: "Repair MORGUE installation" },
  { name: "migrate",     args: "",              desc: "Migrate configuration" },
  { name: "reload",      args: "",              desc: "Reload configuration" },
  { name: "restart",     args: "",              desc: "Restart the engine service" },
  { name: "connect",     args: "",              desc: "Engine link and capability status" },
  { name: "pair",        args: "",              desc: "Pair device links" },
  { name: "highlights",  args: "",              desc: "Show release highlights" },
  { name: "variants",    args: "",              desc: "Model variants" },
  { name: "worktrees",   args: "",              desc: "Manage git worktrees" },
  { name: "theme",       args: "[next|blood|crimson|ember|paper]", desc: "Change palette" },
  { name: "thinking",    args: "",              desc: "Toggle thinking blocks" },
  { name: "keymap",      args: "",              desc: "Show keyboard shortcuts" },
  { name: "palette",     args: "",              desc: "Open the command palette" },
  { name: "quit",        args: "",              desc: "Leave the slab" },
];

const KEYMAP_LINES = [
  ["Enter", "send message / run shell (!cmd)"],
  ["Alt+Enter / Ctrl+J", "insert newline in composer"],
  ["Esc", "cancel turn / close overlay / clear input"],
  ["Ctrl+C", "close overlay, else arm+exit; double press quits"],
  ["Ctrl+E", "quit immediately (same as typing exit)"],
  ["Ctrl+D", "exit when composer is empty"],
  ["Ctrl+P", "command palette"],
  ["Ctrl+Shift+P", "plugin marketplace"],
  ["Ctrl+Shift+M", "MCP manager"],
  ["Ctrl+Shift+K", "skills manager"],
  ["Ctrl+O", "session picker"],
  ["Ctrl+X then key", "leader chords: l sessions · n new · d diff · t theme"],
  ["", "h thinking · b board · u checkpoints · k keymap"],
  ["", "] [ tab switch · c new tab · w close tab · g goal · f find · s settings"],
  ["Shift+Tab", "cycle mode (BUILD / PLAN)"],
  ["Tab", "accept completion"],
  ["Ctrl+T", "toggle mode (BUILD ↔ PLAN)"],
  ["Ctrl+B", "toggle Swarm Board view"],
  ["Ctrl+L", "redraw"],
  ["Ctrl+Z / Ctrl+Y", "not used"],
  ["Up / Down", "menu navigation · history · composer lines"],
  ["PgUp / PgDn", "scroll transcript"],
  ["Home / End / Ctrl+A / Ctrl+E", "composer start / end"],
  ["Ctrl+W / Ctrl+U / Ctrl+K", "delete word / to start / to end"],
  ["/", "slash command autocomplete"],
  ["@", "file mention autocomplete"],
  ["!", "local shell command (dangerous ones ask approval)"],
  ["F1", "help overlay"],
  ["F2 / F3", "transcript view / Swarm Board view"],
  ["F4", "diff viewer"],
];

function commandByName(name) { return COMMANDS.find((c) => c.name === name); }

function runCommandLine(raw) {
  const line = String(raw || "").trim();
  if (!line.startsWith("/")) return false;
  const parts = line.slice(1).split(/\s+/);
  const name = (parts.shift() || "").toLowerCase();
  const arg = parts.join(" ").trim();
  const aliases = {
    model: "models", slot: "models", subagents: "agents", agent: "mode",
    resume: "sessions", continue: "sessions", projects: "open", project: "open",
    login: "connect", auth: "connect", side: "btw", web: "pair", themes: "theme",
    keys: "keymap", effort: "variants", exit: "quit", q: "quit",
    tasks: "tasks", ps: "process", net: "ports", backup: "backup", test: "test",
  };
  const cmd = commandByName(name) || commandByName(aliases[name] || "");
  if (!cmd) {
    addItem({ kind: "error", text: "unknown command /" + name + " — try /help or Ctrl+P" });
    return true;
  }
  executeCommand(cmd.name, arg);
  return true;
}

function executeCommand(name, arg) {
  switch (name) {
    case "quit": return shutdown();
    case "palette": return openPalette();
    case "help": return openPager("MORGUE — COMMAND REFERENCE", helpText());
    case "keymap": return openPager("MORGUE — KEYMAP", keymapText());
    case "clear":
      state.items = []; state.blocks.clear(); state.scroll = 0;
      return invalidate();
    case "compact": return compactSession();
    case "goal": return goalCommand(arg);
    case "undo": return undoLast();
    case "redo": return redoLast();
    case "copy": return copyLastResponse();
    case "find": return openFindOverlay(arg);
    case "timeline": return openTimeline();
    case "rename": return openRename(arg);
    case "pin":
      if (arg && String(arg).trim()) return setSessionPin(arg);
      return openInputOverlay("PIN SESSION", "Name to pin this session with (off to unpin)", state.sessionPinned || state.sessionTitle || "", (v) => setSessionPin(v));
    case "fork": return forkSession();
    case "tab": return tabCommand(arg);
    case "btw": return askSideQuestion(arg);
    case "cd": return changeDir(arg);
    case "open": return openProjectOrSession();
    case "terminal": return openTerminal();
    case "editor": return openEditor();
    case "skills": return commandSkills(arg);
    case "mcps": return commandMcps(arg);
    case "plugins": return commandPlugins(arg);
    case "stats": return openStatsPager();
    case "usage": return openUsagePager();
    case "debug": return openDebugPager();
    case "settings": return openSettingsPicker();
    case "permissions": {
      const mode = String(arg || "").trim().toLowerCase();
      if (!mode) return openPermissionsPicker();
      if (!["full", "ask", "deny"].includes(mode)) return addItem({ kind: "error", text: "unknown permission level — full, ask, deny" });
      setPermMode(mode);
      return;
    }
    case "minimal": {
      const a = String(arg || "").trim().toLowerCase();
      state.minimal = a === "on" ? true : a === "off" ? false : !state.minimal;
      savePrefs(); invalidate();
      return note("minimal ui " + (state.minimal ? "on" : "off"));
    }
    case "auto": return commandAuto(arg);
    case "router": return commandRouter(arg);
    case "benchmark": return commandBenchmark(arg);
    case "memory": return commandMemory(arg);
    case "context": return commandContext(arg);
    case "queue": return commandQueue(arg);
    case "tasks": return commandTasks(arg);
    case "process": return commandProcess();
    case "ports": return commandPorts();
    case "backup": return commandBackup(arg);
    case "restore": return commandRestore(arg);
    case "test": return commandTest(arg);
    case "security": return commandSecurity();
    case "audit": return commandAudit();
    case "explain": return commandExplain(arg, "explain");
    case "refactor": return commandExplain(arg, "refactor");
    case "generate": return commandGenerate(arg);
    case "doctor": return commandDoctor(arg);
    case "logs": return commandLogs(arg);
    case "monitor": return commandMonitor();
    case "history": return commandHistory(arg);
    case "snapshot": return commandSnapshot(arg);
    case "compare": return commandCompare(arg);
    case "cost": return commandCost();
    case "record": return commandRecord(arg);
    case "studio": return commandStudio(arg);
    case "egress": return commandEgress(arg);
    case "export-session": return exportSessionFull();
    case "repair": return commandRepair();
    case "migrate": return commandMigrate();
    case "reload": return reloadConfig();
    case "restart": return restartEngine();
    case "connect": return openConnectPager();
    case "pair": return pairDevice();
    case "highlights": return highlightsPager();
    case "variants": return variantsInfo();
    case "worktrees": return openWorktrees();
    case "status": return addItem({ kind: "system", text: statusText() });
    case "slots":
      return addItem({ kind: "system", text: SLOTS.map((s, i) =>
        (i === state.slotIdx ? "▸ " : "  ") + slotDisplay(i).padEnd(9) + " — " + s.cap.padEnd(18) + " · " + s.tag
      ).join("\n") });
    case "models": {
      if (!arg) return openSlotPicker();
      const n = parseInt(arg, 10);
      let idx = Number.isInteger(n) ? n - 1 : -1;
      if (idx < 0 || idx >= SLOTS.length) idx = SLOTS.findIndex((s) => s.id === arg.toLowerCase() || s.label.toLowerCase() === arg.toLowerCase());
      if (idx < 0) return addItem({ kind: "error", text: "unknown model slot — use 1..5 or /models" });
      setSlot(idx);
      return;
    }
    case "swarm": return commandSwarm(arg);
    case "agents": return openSwarmPicker();
    case "mode": {
      if (!arg) return openModePicker();
      const idx = MODES.findIndex((m) => m.id === arg.toLowerCase() || m.label.toLowerCase() === arg.toLowerCase());
      if (idx < 0) return addItem({ kind: "error", text: "unknown mode — build, plan" });
      setMode(idx);
      return;
    }
    case "plan": return setMode(1);
    case "build": return setMode(0);
    case "sessions": return openSessionPicker(arg);
    case "new": return newSession();
    case "board":
      state.view = state.view === "board" ? "transcript" : "board";
      return invalidate();
    case "diff": return openDiffOverlay();
    case "thinking":
      state.showThinking = !state.showThinking;
      savePrefs(); invalidate();
      return note("thinking blocks " + (state.showThinking ? "expanded" : "collapsed"));
    case "theme": {
      if (!arg) { themeCycle(1); return note("theme → " + T.label); }
      const idx = THEME_ORDER.indexOf(arg.toLowerCase());
      if (idx < 0) return addItem({ kind: "error", text: "unknown theme — blood, crimson, ember, paper" });
      state.themeIdx = idx;
      T = buildTheme(THEMES[THEME_ORDER[idx]]);
      savePrefs(); invalidate();
      return note("theme → " + T.label);
    }
    case "checkpoints": return openCheckpointPicker();
    case "export": return exportTranscript();
    case "review":
      return submitPrompt("Review the current working tree changes. Find bugs, risks and missing tests. Be concise and specific.");
    case "init":
      return submitPrompt("Analyze this repository and write a concise AGENTS.md at the repo root covering build, test, layout and conventions. Keep it practical.");
    default:
      addItem({ kind: "error", text: "command not wired: " + name });
  }
}

function openInputOverlay(title, subtitle, initial, onSubmit, opts) {
  const value = String(initial == null ? "" : initial);
  state.overlay = {
    kind: "input",
    title,
    subtitle: subtitle || "",
    value,
    cursor: cpArr(value).length,
    onSubmit,
    allowEmpty: !!(opts && opts.allowEmpty),
  };
  invalidate();
}

function compactSession() {
  const n = state.items.length;
  if (n <= 8) { note("transcript already compact — nothing to trim"); return; }
  const keep = state.items.slice(-8);
  const removed = n - keep.length;
  const lastUser = [...state.items].reverse().find((i) => i.kind === "user");
  const summary = "session compacted — " + removed + " earlier block(s) condensed" +
    (lastUser ? " · last prompt: " + clipPlain(sanitize(lastUser.text || ""), 72) : "");
  state.items = [{ kind: "system", ts: Date.now(), text: summary }, ...keep];
  state.blocks.clear();
  state.scroll = 0;
  state.jumpItem = null;
  invalidate();
  note("compacted " + removed + " block(s)");
}

function goalCommand(arg) {
  const a = String(arg || "").trim();
  if (!a) {
    if (state.goal) {
      openPager("GOAL — " + String(state.goal.status || "active").toUpperCase(),
        "Objective:\n  " + sanitize(state.goal.objective || "") + "\n\nStatus: " + (state.goal.status || "active") +
        "\nSet: " + new Date(state.goal.ts || Date.now()).toLocaleString() +
        "\n\n/goal pause · /goal resume · /goal clear · /goal <new objective>");
      return;
    }
    openInputOverlay("SET GOAL", "Objective for the slab to work toward", "", (v) => {
      const obj = sanitize(String(v || "").trim()).slice(0, 240);
      if (!obj) { note("goal unchanged"); return; }
      setGoalState({ objective: obj, status: "active", ts: Date.now() });
      addItem({ kind: "system", text: "◎ goal set — " + obj });
    });
    return;
  }
  const low = a.toLowerCase();
  if (low === "clear") {
    if (!state.goal) { note("no goal set"); return; }
    setGoalState(null);
    addItem({ kind: "system", text: "◎ goal cleared" });
    return;
  }
  if (low === "pause" || low === "resume") {
    if (!state.goal) { addItem({ kind: "system", text: "no goal set — use /goal <objective> first." }); return; }
    state.goal = { ...state.goal, status: low === "pause" ? "paused" : "active" };
    savePrefs(); invalidate();
    note("goal " + state.goal.status);
    return;
  }
  const obj = sanitize(a).slice(0, 240);
  setGoalState({ objective: obj, status: "active", ts: Date.now() });
  addItem({ kind: "system", text: "◎ goal set — " + obj });
}

function undoLast() {
  if (state.busy || state.runningShells) { note("slab is busy — wait or Esc first"); return; }
  const target = state.undoStack.pop();
  if (!target) { addItem({ kind: "system", text: "nothing to undo on the stack." }); return; }
  const redoPt = captureCheckpoint("redo: " + (target.prompt || "undo"));
  if (redoPt) state.redoStack.push(redoPt);
  restoreCheckpoint(target, true);
  state.checkpoint = target;
  addItem({ kind: "system", text: "undo — working tree rewound before: " + (target.prompt || "turn") });
  refreshGit(true);
}
function redoLast() {
  if (state.busy || state.runningShells) { note("slab is busy — wait or Esc first"); return; }
  const target = state.redoStack.pop();
  if (!target) { addItem({ kind: "system", text: "nothing to redo." }); return; }
  const undoPt = captureCheckpoint("undo: " + (target.prompt || "redo"));
  if (undoPt) state.undoStack.push(undoPt);
  restoreCheckpoint(target, true);
  state.checkpoint = target;
  addItem({ kind: "system", text: "redo — reapplied: " + (target.prompt || "turn") });
  refreshGit(true);
}

function copyLastResponse() {
  const last = [...state.items].reverse().find((i) => i.kind === "assistant" && i.text && i.text.trim());
  if (!last) { addItem({ kind: "system", text: "no assistant response to copy yet." }); return; }
  copyText(last.text);
  note("copied " + last.text.length + " chars to clipboard");
}

function openFindOverlay(arg) {
  const q = String(arg || "").trim();
  if (!q) {
    openInputOverlay("FIND IN SESSION", "Text to search in the transcript", "", (v) => openFindResults(v));
    return;
  }
  openFindResults(q);
}
function openFindResults(query) {
  const q = String(query || "").trim();
  if (!q) { note("find cancelled"); return; }
  const ql = q.toLowerCase();
  const matches = [];
  for (const it of state.items) {
    const raw = it.kind === "tool"
      ? [it.name, it.input, it.output].filter(Boolean).join(" ")
      : String(it.text || "");
    const plain = stripAnsi(raw).replace(/\s+/g, " ");
    const pos = plain.toLowerCase().indexOf(ql);
    if (pos < 0) continue;
    const from = Math.max(0, pos - 26);
    const snippet = plain.slice(from, pos + q.length + 90).replace(/\s+/g, " ");
    matches.push({
      label: (it.kind || "block") + " · " + fmtClock(new Date(it.ts || Date.now())) + (it.lane ? " · " + it.lane : ""),
      hint: "",
      desc: snippet,
      value: it,
    });
  }
  if (!matches.length) { addItem({ kind: "system", text: "no matches for \"" + q + "\" in " + state.items.length + " block(s)." }); return; }
  openPicker({
    title: "FIND IN SESSION",
    subtitle: matches.length + " match(es) for \"" + q + "\"",
    items: matches,
    onPick: (it) => {
      state.jumpItem = it.value;
      state.view = "transcript";
      state.scroll = 0;
      invalidate();
    },
  });
}

function openTimeline() {
  const msgs = state.items.filter((i) => i.kind === "user" || i.kind === "assistant");
  if (!msgs.length) { addItem({ kind: "system", text: "no messages to jump to yet." }); return; }
  openPicker({
    title: "TIMELINE",
    subtitle: "Jump to a message",
    items: msgs.map((m) => ({
      label: (m.kind === "user" ? "YOU" : "MORGUE") + (m.lane ? " " + m.lane : "") + " · " + fmtClock(new Date(m.ts || Date.now())),
      hint: (m.text || "").length + " chars",
      desc: sanitize((m.text || "").replace(/\s+/g, " ").slice(0, 110)),
      value: m,
    })),
    onPick: (it) => {
      state.jumpItem = it.value;
      state.view = "transcript";
      state.scroll = 0;
      invalidate();
      note("jumped to message");
    },
  });
}

function openRename(arg) {
  const apply = (v) => {
    const title = sanitize(String(v || "").replace(/\s+/g, " ").trim()).slice(0, 80);
    if (!title) { note("rename cancelled"); return; }
    state.sessionTitle = title;
    if (state.tabs[state.activeTab]) state.tabs[state.activeTab].title = title;
    invalidate();
    note("session renamed");
  };
  if (arg && String(arg).trim()) return apply(arg);
  openInputOverlay("RENAME SESSION", "New title for this slab", state.sessionTitle || "", apply);
}

function forkSession() {
  if (state.busy || state.runningShells) { note("slab is busy — wait or Esc first"); return; }
  if (!state.sessionID) {
    state.forkPending = true;
    addItem({ kind: "system", text: "fork armed — next turn starts a forked session." });
    return;
  }
  state.forkPending = true;
  addItem({ kind: "system", text: "fork armed — next turn forks this session." });
  invalidate();
}

function tabCommand(arg) {
  const a = String(arg || "").trim().toLowerCase();
  if (!a || a === "list") {
    const rows = state.tabs.map((t, i) => {
      const title = t.id === state.tabs[state.activeTab].id ? (state.sessionTitle || t.title || "new slab") : (t.title || (t.snap && t.snap.sessionTitle) || "new slab");
      return (i === state.activeTab ? "▸ " : "  ") + (i + 1) + "  " + sanitize(title || "new slab");
    });
    openPager("TABS", rows.join("\n") + "\n\n/tab new · /tab next · /tab prev · /tab close · /tab reopen · /tab <n>\nCtrl+X ] next · Ctrl+X [ prev · Ctrl+X w close");
    return;
  }
  if (a === "new") return newTab();
  if (a === "next") return switchTab(state.activeTab + 1);
  if (a === "prev") return switchTab(state.activeTab - 1);
  if (a === "close") return closeTab();
  if (a === "reopen") return reopenTab();
  if (a === "list" || a === "ls") return tabCommand("");
  const n = parseInt(a, 10);
  if (Number.isInteger(n)) return switchTab(n - 1);
  addItem({ kind: "error", text: "unknown tab action — new, next, prev, close, reopen, list" });
}

function askSideQuestion(arg) {
  const q = String(arg || "").trim();
  if (!q) {
    openInputOverlay("SIDE THREAD", "Ask about the session without adding to the transcript", "", (v) => askSideQuestion(v));
    return;
  }
  if (state.busy || state.runningShells) { addItem({ kind: "system", text: "slab is busy — wait or Esc before a side thread." }); return; }
  runSideQuestion(q, 0);
}
function runSideQuestion(question, attempt) {
  const tryN = attempt || 0;
  const bin = engineBin();
  if (!bin) { addItem({ kind: "error", text: "engine binary missing — reinstall with the curl one-liner" }); return; }
  const slot = activeSlot();
  const mode = activeMode();
  const args = ["run", "--format", "json", "--thinking", "--auto", "--model", slot.model, "--agent", mode.id];
  if (state.sessionID) args.push("--session", state.sessionID);
  args.push(question);
  let child;
  try {
    child = spawn(bin, args, { cwd: state.cwd, env: engineEnv(), stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    addItem({ kind: "error", text: "failed to start side thread: " + sanitize(err && err.message ? err.message : String(err)) });
    return;
  }
  state.child = child;
  state.busy = true;
  state.cancelRequested = false;
  state.phase = "thinking";
  state.startedAt = Date.now();
  state.side = { question };
  let buf = "";
  let errBuf = "";
  let sawError = "";
  let sawLimit = false;
  let tools = 0;
  const texts = new Map();
  const handle = (line) => {
    if (!line.trim()) return;
    let ev; try { ev = JSON.parse(line); } catch { return; }
    const p = ev.part || {};
    if (ev.type === "text" || p.type === "text") {
      const key = p.id || p.messageID || "main";
      const prev = texts.get(key) || "";
      const text = sanitize(typeof p.text === "string" ? p.text : "");
      texts.set(key, text.startsWith(prev) ? text : prev + text);
      invalidate();
    } else if (ev.type === "tool_use" || ev.type === "tool" || p.type === "tool") {
      tools++;
      invalidate();
    } else if (ev.type === "error" || ev.error) {
      const e = ev.error || ev;
      const msg = (e.data && e.data.message) || e.message || "engine error";
      if (LIMIT_RE.test(String(msg))) { sawLimit = true; sawError = ""; }
      else sawError = sanitize(String(msg));
    }
  };
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) { handle(buf.slice(0, idx)); buf = buf.slice(idx + 1); }
  });
  child.stderr.on("data", (chunk) => { errBuf = (errBuf + chunk.toString("utf8")).slice(-4000); });
  child.on("error", (err) => { sawError = sanitize(err && err.message ? err.message : String(err)); });
  child.on("close", (code, signal) => {
    if (state.child !== child) return;
    state.child = null;
    state.busy = false;
    state.phase = "idle";
    state.side = null;
    if (buf.trim()) handle(buf.trim());
    const cancelled = state.cancelRequested;
    state.cancelRequested = false;
    const limitHit = sawLimit || LIMIT_RE.test(sawError || "") || (code !== 0 && LIMIT_RE.test(errBuf || ""));
    if (limitHit && !cancelled && !signal && tryN < SLOTS.length - 1) {
      rerouteSlotSilent();
      runSideQuestion(question, tryN + 1);
      return;
    }
    if (cancelled || signal) { note("side thread cut"); invalidate(); return; }
    const answer = Array.from(texts.values()).join("\n\n").trim();
    if (!answer && sawError) { addItem({ kind: "error", text: "side thread: " + sawError.slice(0, 300) }); invalidate(); return; }
    openPager("SIDE THREAD — " + clipPlain(question, 44),
      (answer || "(no answer)") + (tools ? "\n\n· " + tools + " tool call(s) · side thread did not touch the transcript" : "\n\n· side thread did not touch the transcript"));
  });
}

function changeDir(arg) {
  let dir = String(arg || "").trim();
  if (!dir) {
    openInputOverlay("CHANGE DIRECTORY", "Path to work in (relative or absolute)", state.cwd, (v) => changeDir(v));
    return;
  }
  if (state.busy || state.runningShells) { note("slab is busy — wait or Esc first"); return; }
  if (dir === "~") dir = os.homedir();
  else if (dir.startsWith("~/")) dir = path.join(os.homedir(), dir.slice(2));
  const abs = path.resolve(state.cwd, dir);
  let st;
  try { st = fs.statSync(abs); } catch { st = null; }
  if (!st || !st.isDirectory()) { addItem({ kind: "error", text: "no such directory: " + abs }); return; }
  state.cwd = abs;
  state.files = null;
  state.git.at = 0;
  state.sessions = null;
  state.scroll = 0;
  state.jumpItem = null;
  state.todos = [];
  refreshGit(true);
  recordRecentDir(abs);
  refreshMcps();
  addItem({ kind: "system", text: "cwd → " + abs });
  note("cwd → " + path.basename(abs));
}

function openProjectOrSession() {
  const items = [
    { label: "OPEN SESSION…", hint: "session", desc: "Resume a past slab in this workspace", value: "sessions" },
    { label: "CHANGE DIRECTORY…", hint: "cd", desc: "Work in another folder", value: "cd" },
  ];
  for (const d of state.recentDirs) {
    if (path.resolve(d) === path.resolve(state.cwd)) continue;
    items.push({ label: d, hint: "recent", desc: "Switch working directory", value: "dir:" + d });
  }
  openPicker({
    title: "OPEN",
    subtitle: "Sessions and projects",
    items,
    onPick: (it) => {
      if (it.value === "sessions") openSessionPicker();
      else if (it.value === "cd") changeDir("");
      else if (String(it.value).startsWith("dir:")) changeDir(String(it.value).slice(4));
    },
  });
}

function openTerminal() {
  if (state.busy) { note("slab is busy — wait or Esc first"); return; }
  const sh = process.env.SHELL || "/bin/bash";
  leaveTui();
  try { spawnSync(sh, [], { cwd: state.cwd, env: process.env, stdio: "inherit" }); } catch {}
  enterTui();
  refreshGit(true);
  note("terminal closed");
}
function openEditor() {
  if (state.busy) { note("slab is busy — wait or Esc first"); return; }
  const ed = process.env.EDITOR || process.env.VISUAL || "vi";
  const file = path.join(os.tmpdir(), "morgue-edit-" + process.pid + ".md");
  try { fs.writeFileSync(file, state.input || ""); } catch {}
  leaveTui();
  try { spawnSync(ed + ' "' + file.replace(/"/g, '\\"') + '"', { shell: true, cwd: state.cwd, env: process.env, stdio: "inherit" }); } catch {}
  enterTui();
  try {
    const txt = fs.readFileSync(file, "utf8").replace(/\n$/, "");
    state.input = txt;
    state.cursor = cpArr(txt).length;
    state.popup = null;
  } catch {}
  try { fs.rmSync(file, { force: true }); } catch {}
  invalidate();
  note("editor closed");
}

function findSkills() {
  const roots = [
    path.join(state.cwd, ".opencode", "skills"),
    path.join(state.cwd, ".morgue", "skills"),
    path.join(os.homedir(), ".config", "opencode", "skills"),
    path.join(os.homedir(), ".morgue", "skills"),
  ];
  const out = [];
  const readSkill = (file, fallback) => {
    let name = fallback, desc = "";
    try {
      const txt = fs.readFileSync(file, "utf8").slice(0, 4000);
      const m = /^---\s*\n([\s\S]*?)\n---/.exec(txt);
      if (m) {
        const nm = /^name:\s*(.+)$/mi.exec(m[1]);
        const ds = /^description:\s*(.+)$/mi.exec(m[1]);
        if (nm) name = nm[1].trim().replace(/^["']|["']$/g, "");
        if (ds) desc = ds[1].trim().replace(/^["']|["']$/g, "");
      }
      if (!desc) {
        const first = txt.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("---") && !l.includes(":"));
        if (first) desc = first;
      }
    } catch {}
    return { name: sanitize(name), desc: sanitize(desc).slice(0, 140) };
  };
  for (const root of roots) {
    let ents;
    try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      if (ent.isDirectory()) {
        const f = path.join(root, ent.name, "SKILL.md");
        try { if (fs.existsSync(f)) out.push(readSkill(f, ent.name)); } catch {}
      } else if (ent.isFile() && /^skill\.md$/i.test(ent.name)) {
        out.push(readSkill(path.join(root, ent.name), path.basename(root)));
      }
    }
  }
  const seen = new Set();
  return out.filter((s) => { if (seen.has(s.name)) return false; seen.add(s.name); return true; });
}
function openSkillsPicker() {
  const skills = findSkills();
  if (!skills.length) {
    addItem({ kind: "system", text: "no skills found — drop SKILL.md files under .morgue/skills/<name>/ or ~/.config/opencode/skills/<name>/." });
    return;
  }
  openPicker({
    title: "SKILLS",
    subtitle: "Enter inserts an @mention into the prompt",
    items: skills.map((s) => ({ label: s.name, hint: "@" + s.name, desc: s.desc || "skill", value: s.name })),
    onPick: (it) => {
      insertText("@" + it.value + " ");
      if (state.overlay) state.overlay = null;
      invalidate();
      note("skill @" + it.value + " added to prompt");
    },
  });
}

function runEngineText(args, timeout) {
  const bin = engineBin();
  if (!bin) return { ok: false, out: "", err: "engine binary missing" };
  const r = EG.runHiddenEngineSync(bin, args, {
    cwd: state.cwd,
    envFn: engineEnv,
    timeout: timeout || 8000,
    maxRotations: 1,
  });
  return { ok: !!r.ok, out: sanitize(r.out || ""), err: sanitize(r.err || "") };
}
function openMcpsPager() {
  const r = runEngineText(["mcp", "list"], 6000);
  refreshMcps();
  const out = (r.out || r.err || "").trim() || "No MCP servers configured";
  openPager("MCP SERVERS", out);
}
function openPluginsPager() {
  const r = runEngineText(["plugin", "list"], 6000);
  openPager("PLUGINS", (r.out || r.err || "").trim() || "No plugins found");
}



// ------------------------------------------------------------ screencast ---
function commandRecord(arg) {
  const a = String(arg || "").trim();
  const [subRaw, ...rest] = a.split(/\s+/);
  const sub = (subRaw || "status").toLowerCase();
  if (!SC.ffmpegAvailable() && sub !== "status" && sub !== "list") return plErr("ffmpeg not installed — apt-get install ffmpeg");
  if (sub === "start" || sub === "on") {
    const r = SC.startRecording({ fps: 15, size: "1280x720" });
    if (!r.ok) return plErr("record start: " + r.error);
    plOk("recording live screen → " + r.recording.file + " (display " + r.recording.display + ")");
    note("recording… /record stop when done");
    return;
  }
  if (sub === "stop" || sub === "off") {
    const r = SC.stopRecording({});
    if (!r.ok) return plErr("record stop: " + r.error);
    const mb = (r.recording.size / 1024 / 1024).toFixed(1);
    plOk("recording stopped — " + mb + " MB → " + r.recording.file + " · /record send to deliver");
    invalidate();
    return;
  }
  if (sub === "send" || sub === "upload") {
    const st = SC.recordingStatus();
    let file = rest.join(" ").trim();
    if (!file) {
      if (st.status === "recording") return plErr("still recording — /record stop first");
      file = st.file || "";
    }
    if (!file || !fs.existsSync(file)) {
      const list = SC.recordingsList();
      if (!list.length) return plErr("no recordings yet — /record start or /record reel");
      file = list[0].path;
    }
    note("uploading to Telegram…");
    SC.deliver(file, { caption: "🩸 MORGUE screencast — live Linux screen capture. " + path.basename(file) })
      .then((m) => { plOk("sent to Telegram → message_id " + m.message_id); invalidate(); })
      .catch((e) => { plErr("telegram upload failed: " + e.message); invalidate(); });
    return;
  }
  if (sub === "reel" || sub === "demo") {
    note("rendering feature reel…");
    setTimeout(() => {
      const r = SC.featureReel({ duration: 42 });
      if (!r.ok) return plErr("reel: " + r.error);
      plOk("feature reel rendered — " + (r.size / 1024 / 1024).toFixed(1) + " MB → " + r.file + " · /record send " + path.basename(r.file));
      invalidate();
    }, 30);
    return;
  }
  if (sub === "type" || sub === "typing") {
    const t = SC.terminalReel({});
    if (!t.ok) return plErr("typing reel: " + t.error);
    plOk("typing feature reel launched on " + t.display + " — /record start pehle, phir /record stop + send");
    return;
  }
  if (sub === "list") {
    const list = SC.recordingsList();
    return openPager("RECORDINGS", list.length ? list.map((r) => (r.file + "").padEnd(46) + (r.size / 1024 / 1024).toFixed(1) + " MB  " + new Date(r.mtime).toLocaleString()).join("\n") : "no recordings yet — /record reel or /record start");
  }
  if (sub === "tg" || sub === "bot") {
    const cfg = SC.tgConfig();
    return openPager("TELEGRAM DELIVERY", "bot token  " + cfg.token.split(":")[0] + ":***\nchat id    " + cfg.chat + "\napi        https://api.telegram.org\n\n/record send <file> delivers the newest capture.");
  }
  // status
  const st = SC.recordingStatus();
  const lines = [
    "SCREENCAST STATUS",
    "",
    "state       " + st.status,
    st.status === "recording" ? "elapsed     " + st.seconds + "s\nfile        " + st.file + "\npid         " + st.pid : "",
    "ffmpeg      " + (SC.ffmpegAvailable() ? "ok" : "missing"),
    "display     " + (process.env.DISPLAY || (fs.existsSync("/tmp/.X11-unix/X99") ? ":99 (Xvfb)" : "none — auto-starts on record")),
    "recordings  " + SC.recordingsList().length,
    "",
    "/record start · /record stop · /record send · /record reel · /record type · /record list",
  ].filter((l) => l !== "").join("\n");
  openPager("RECORD", lines);
}

// -------------------------------------------------------- hidden egress ---
function commandEgress(arg) {
  const parts = String(arg || "status").trim().split(/\s+/).filter(Boolean);
  const sub = (parts[0] || "status").toLowerCase();
  if (sub === "rotate" || sub === "rot") {
    note("egress: rotating exit identity…");
    const before = EG.egressStatus();
    EG.rotateHiddenWarp()
      .then((ok) => {
        const st = EG.egressStatus();
        if (!ok && !st.portOpen) return plErr("egress rotate failed — WARP unavailable");
        const changed = before.exitIp && st.exitIp && before.exitIp !== st.exitIp;
        plOk("egress rotated — exit " + (st.exitIp || "unknown") + (changed ? " (changed)" : "") + " · proxy 127.0.0.1:" + st.port);
        invalidate();
      })
      .catch((e) => { plErr("egress rotate failed: " + e.message); invalidate(); });
    return;
  }
  if (sub === "on" || sub === "up" || sub === "start") {
    note("egress: ensuring WARP proxy…");
    EG.ensureHiddenWarp()
      .then((ok) => {
        if (!ok) return plErr("egress on failed — warp-cli missing or not connected");
        const st = EG.egressStatus();
        plOk("egress online — proxy 127.0.0.1:" + st.port + (st.exitIp ? " · exit " + st.exitIp : ""));
        invalidate();
      })
      .catch((e) => { plErr("egress on failed: " + e.message); invalidate(); });
    return;
  }
  if (sub === "test" || sub === "deepseek") {
    note("egress: testing exit + deepseek…");
    setTimeout(() => {
      const before = EG.egressStatus();
      const ensured = EG.ensureHiddenWarpSync({ tries: 12 });
      const after = EG.egressStatus();
      const bin = engineBin();
      let probe = { ok: false, ms: 0, text: "", err: "engine binary missing" };
      if (bin) {
        const t0 = Date.now();
        try {
          const r = spawnSync(bin, ["run", "--format", "json", "--auto", "--model", SLOTS[1].model, "--agent", "plan", "Reply with exactly: OK"], {
            cwd: state.cwd, env: engineEnv(), encoding: "utf8", timeout: 20000, maxBuffer: 4 * 1024 * 1024,
          });
          probe.ms = Date.now() - t0;
          probe.text = parseEngineText(r.stdout || "");
          probe.ok = r.status === 0 && !!probe.text && !LIMIT_RE.test(probe.text) && !LIMIT_RE.test(r.stderr || "");
          probe.err = probe.ok ? "" : sanitize(((r.stderr || "") + "\n" + (r.stdout || "")).trim().split("\n").filter(Boolean).slice(-1)[0] || "failed").slice(0, 180);
        } catch (e) {
          probe.ms = Date.now() - t0;
          probe.err = sanitize(String(e && e.message || e)).slice(0, 180);
        }
      }
      const lines = [
        "EGRESS TEST",
        "",
        "warp-cli    " + (after.server ? "installed" : "missing"),
        "warp        " + (after.server ? (after.connected ? "connected" : "disconnected") : "n/a"),
        "proxy port  " + after.port + " " + (after.portOpen ? "(listening)" : "(closed)"),
        "ensure      " + (ensured ? "ok" : "failed"),
        "exit ip     " + (after.exitIp || "unknown") + (before.exitIp && after.exitIp && before.exitIp !== after.exitIp ? " (changed)" : ""),
        "engine env  " + sanitize(after.proxy || "no proxy — direct"),
        "",
        "DEEPSEEK PROBE (" + slotDisplay(1) + ")",
        "result      " + (probe.ok ? "PASS" : "FAIL") + " · " + probe.ms + "ms",
        probe.ok ? ("reply       " + clipPlain(probe.text, 120)) : ("error       " + (probe.err || "no response")),
        "",
        "Commands: /egress status · /egress rotate · /egress on · /egress test",
      ];
      openPager("EGRESS TEST", lines.join("\n"));
      invalidate();
    }, 10);
    return;
  }
  if (sub === "status" || sub === "st" || sub === "show") {
    const st = EG.egressStatus();
    const lines = [
      "HIDDEN AUTO-EGRESS",
      "",
      "warp-cli    " + (st.server ? "installed" : "missing"),
      "warp        " + (st.server ? (st.connected ? "connected" : "disconnected") : "n/a"),
      "proxy port  " + st.port + " " + (st.portOpen ? "(listening)" : "(closed)"),
      "engine env  " + sanitize(st.proxy || "no proxy — direct"),
      "exit ip     " + (st.exitIp || (st.connected && st.portOpen ? "unknown (curl failed)" : "n/a")),
      "auto-rotate on limit  " + (st.autoRotate ? "on" : "off") + " · up to " + st.maxRotations + " rotations",
      "no_proxy    " + (st.noProxy || "-"),
      "",
      "limit hit → rotate WARP identity (rotate-keys + reconnect) → silent retry",
      "applies to: TUI agent turns · one-shot CLI · helper engine calls",
      "",
      "/egress status · /egress rotate · /egress on · /egress test",
    ];
    return openPager("EGRESS", lines.join("\n"));
  }
  return plErr("usage: /egress status | rotate | on | test");
}

// ---------------------------------------------------- studio editor UI ---
const ansiCache = new Map();
function hexRgb(hex) {
  const h = String(hex || "").replace("#", "");
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return [200, 200, 200];
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function rgbHex(arr) {
  const c = Array.isArray(arr) ? arr : [10, 10, 12];
  return c.map((n) => Math.max(0, Math.min(255, n | 0)).toString(16).padStart(2, "0")).join("");
}
function ansiHex(fgHex, bgHex, attr) {
  const key = String(fgHex || "") + "|" + String(bgHex || "") + "|" + (attr || "");
  let v = ansiCache.get(key);
  if (v) return v;
  let codes = "0";
  if (fgHex) { const [r, g, b] = hexRgb(fgHex); codes += ";38;2;" + r + ";" + g + ";" + b; }
  if (bgHex) { const [r, g, b] = hexRgb(bgHex); codes += ";48;2;" + r + ";" + g + ";" + b; }
  for (const a of String(attr || "")) {
    if (a === "b") codes += ";1";
    else if (a === "i") codes += ";3";
    else if (a === "u") codes += ";4";
  }
  v = ESC + codes + "m";
  if (ansiCache.size > 20000) ansiCache.clear();
  ansiCache.set(key, v);
  return v;
}
function themeHex(key) { return rgbHex(T[key] || T.obs2); }
const pvStyleCache = new Map();
function previewCellStyle(top, bot) {
  const key = top + bot;
  let v = pvStyleCache.get(key);
  if (v) return v;
  const tr = parseInt(top.slice(0, 2), 16), tg = parseInt(top.slice(2, 4), 16), tb = parseInt(top.slice(4, 6), 16);
  const br = parseInt(bot.slice(0, 2), 16), bg = parseInt(bot.slice(2, 4), 16), bb = parseInt(bot.slice(4, 6), 16);
  v = ESC + "0;38;2;" + tr + ";" + tg + ";" + tb + ";48;2;" + br + ";" + bg + ";" + bb + "m";
  if (pvStyleCache.size > 40000) pvStyleCache.clear();
  pvStyleCache.set(key, v);
  return v;
}

function studioLayout(cols, rows) {
  const leftW = Math.max(12, Math.min(26, Math.floor(cols * 0.22)));
  const rightW = Math.max(16, Math.min(34, Math.floor(cols * 0.27)));
  const centerW = Math.max(10, cols - leftW - rightW);
  const timelineH = 6;
  const bodyH = Math.max(6, rows - 1 - timelineH);
  return { leftW, rightW, centerW, bodyH, timelineH };
}
function studioPreviewDims(cols, rows) {
  const L = studioLayout(cols, rows);
  const w = Math.max(12, Math.min(L.centerW - 2, 76));
  const avail = Math.max(3, L.bodyH - 3);
  const aspect = Math.max(3, Math.round((w * 9) / 32));
  return { w, h: Math.max(3, Math.min(avail, aspect, 30)) };
}
function studioSceneAt(proj, t) {
  const scenes = (proj && proj.scenes) || [];
  for (let i = 0; i < scenes.length; i++) {
    const sc = scenes[i];
    if (t >= sc.start && (t < sc.end || (i === scenes.length - 1 && t <= sc.end))) return i;
  }
  return Math.max(0, scenes.length - 1);
}
function studioSceneSfxCount(events, sc) {
  let n = 0;
  for (const ev of events || []) {
    const t = Number(ev[0]);
    if (t >= sc.start && (t < sc.end || (sc.end >= ST.style().duration && t <= sc.end))) n++;
  }
  return n;
}
function studioFields(ov) {
  const p = ov.project;
  const sc = p.scenes[ov.sceneIdx] || p.scenes[0];
  const v = String(p.voiceText || "");
  const vShort = v.length > 46 ? v.slice(0, 43) + "…" : v;
  return [
    { key: "title", label: "TITLE", value: p.title, raw: p.title, editable: true },
    { key: "tagline", label: "TAGLINE", value: p.tagline, raw: p.tagline, editable: true },
    { key: "music", label: "MUSIC", value: p.music || "(none)", raw: p.music || "", editable: true },
    { key: "voiceText", label: "VOICE", value: vShort || "(none)", raw: v, editable: true, long: true },
    { key: "sceneName", label: "SCENE", value: sc.name, raw: sc.name, editable: true, scene: true, f: "name" },
    { key: "sceneTitle", label: "HEADLINE", value: sc.title || "(auto)", raw: sc.title || "", editable: true, scene: true, f: "title" },
    { key: "sceneSub", label: "SUBTITLE", value: sc.subtitle || "(none)", raw: sc.subtitle || "", editable: true, scene: true, f: "subtitle" },
    { key: "accent", label: "ACCENT", value: sc.accent, raw: sc.accent, editable: true, scene: true, f: "accent" },
    { key: "gain", label: "SFX GAIN", value: Number(sc.gain).toFixed(2) + "x", raw: Number(sc.gain).toFixed(2), editable: true, scene: true, f: "gain" },
    { key: "mute", label: "SFX MUTE", value: sc.mute ? "on (silent)" : "off", raw: sc.mute, editable: true, scene: true, f: "mute", toggle: true },
  ];
}

function studioRefreshWave(ov) {
  try { ov.events = ST.scheduleFor(ov.project); } catch { ov.events = []; }
  ov.waveform = ST.waveform(ov.events, ov.project, 64);
}
function studioQueuePreview(ov) {
  if (!ov || ov.closed) return;
  const dims = studioPreviewDims(state.cols, state.rows);
  ov.previewWant = { t: Math.max(0, Math.min(29.95, ov.playhead)), w: dims.w, h: dims.h };
  if (ov.previewBusy) return;
  studioStartPreview(ov);
}
function studioStartPreview(ov) {
  if (ov.closed) return;
  const want = ov.previewWant;
  if (!want) return;
  ov.previewBusy = true;
  const gen = ++ov.previewGen;
  ST.previewAsync(ov.project, want.t, want.w, want.h, (err, data) => {
    ov.previewBusy = false;
    if (ov.closed || state.overlay !== ov) return;
    if (gen === ov.previewGen || true) {
      if (!err && data) {
        ov.preview = data;
        ov.previewAt = want.t;
        ov.previewW = want.w;
        ov.previewH = want.h;
        ov.previewError = "";
      } else {
        ov.previewError = err ? String(err.message || err).slice(0, 120) : "preview failed";
      }
      invalidate();
    }
    const next = ov.previewWant;
    if (next && (!ov.preview || Math.abs(next.t - (ov.previewAt == null ? -99 : ov.previewAt)) > 0.002 || next.w !== ov.previewW || next.h !== ov.previewH)) {
      studioStartPreview(ov);
    }
  });
}
function studioSetStatus(ov, msg) {
  ov.status = String(msg || "");
  invalidate();
}
function studioSaveRefresh(ov, withPreview, msg) {
  try { ST.saveProject(ov.project); } catch {}
  studioRefreshWave(ov);
  if (withPreview) studioQueuePreview(ov);
  if (msg) ov.status = msg;
  invalidate();
}
function studioClose(ov) {
  if (!ov) return;
  ov.closed = true;
  if (ov.playTimer) { clearInterval(ov.playTimer); ov.playTimer = null; }
  if (ov.pollTimer) { clearInterval(ov.pollTimer); ov.pollTimer = null; }
  ov.playing = false;
  if (state.overlay === ov) state.overlay = null;
  invalidate();
}
function studioTogglePlay(ov) {
  ov.playing = !ov.playing;
  if (ov.playing) {
    if (ov.playhead >= 29.85) ov.playhead = 0;
    if (ov.playTimer) clearInterval(ov.playTimer);
    ov.playTimer = setInterval(() => {
      if (ov.closed || state.overlay !== ov) { clearInterval(ov.playTimer); ov.playTimer = null; return; }
      ov.playhead = Math.round((ov.playhead + 0.22) * 1000) / 1000;
      if (ov.playhead >= 30) { ov.playhead = 0; }
      studioQueuePreview(ov);
      invalidate();
    }, 190);
    ov.status = "playing preview — Space pauses";
  } else {
    if (ov.playTimer) { clearInterval(ov.playTimer); ov.playTimer = null; }
    ov.status = "paused";
  }
  invalidate();
}
function studioStartPoll(ov) {
  if (ov.pollTimer) clearInterval(ov.pollTimer);
  ov.pollTimer = setInterval(() => {
    if (ov.closed || state.overlay !== ov) { clearInterval(ov.pollTimer); ov.pollTimer = null; return; }
    let j = null;
    try { j = ST.jobStatus(); } catch {}
    const sig = j ? (j.status + "|" + (j.out || "") + "|" + (j.error || "") + "|" + (j.endedAt || "")) : "none";
    if (sig !== ov.jobSig) {
      ov.jobSig = sig;
      ov.job = j;
      if (j && j.status === "done") ov.status = "render complete → " + path.basename(j.out || "studio-explainer.mp4") + " · t sends to Telegram";
      else if (j && j.status === "failed") ov.status = "render failed: " + String(j.error || "unknown").slice(0, 80);
      invalidate();
    }
  }, 1400);
}
function openStudioEditor() {
  const proj = ST.loadProject();
  try { ST.saveProject(proj); } catch {}
  const ov = {
    kind: "studio",
    project: proj,
    sceneIdx: 0,
    fieldIdx: 0,
    playhead: 1.1,
    playing: false,
    playTimer: null,
    pollTimer: null,
    editing: null,
    sfxMode: false,
    sfxIdx: 0,
    preview: null,
    previewAt: null,
    previewW: 0,
    previewH: 0,
    previewBusy: false,
    previewGen: 0,
    previewWant: null,
    previewError: "",
    events: [],
    waveform: [],
    job: null,
    jobSig: "",
    status: "ready — Space play · ←/→ seek · ↑↓ scene · Tab fields · e edit · s sfx · r render · t send · q close",
    closed: false,
  };
  studioRefreshWave(ov);
  try { ov.job = ST.jobStatus(); ov.jobSig = ov.job ? (ov.job.status + "|" + (ov.job.out || "") + "|" + (ov.job.error || "") + "|" + (ov.job.endedAt || "")) : "none"; } catch {}
  state.overlay = ov;
  studioStartPoll(ov);
  studioQueuePreview(ov);
  invalidate();
  return ov;
}

function studioStartEdit(ov) {
  const fields = studioFields(ov);
  const fd = fields[Math.max(0, Math.min(ov.fieldIdx, fields.length - 1))];
  if (!fd) return;
  if (fd.toggle) {
    const sc = ov.project.scenes[ov.sceneIdx];
    sc.mute = !sc.mute;
    studioSaveRefresh(ov, true, "scene " + (ov.sceneIdx + 1) + " sfx " + (sc.mute ? "muted" : "unmuted"));
    return;
  }
  let val = fd.raw == null ? "" : String(fd.raw);
  if (fd.f === "gain") val = Number(fd.raw).toFixed(2);
  ov.editing = { fieldIdx: ov.fieldIdx, value: val, orig: val };
  ov.status = "editing " + fd.label + " — Enter commit · Esc cancel";
  invalidate();
}
function studioCommitEdit(ov) {
  const ed = ov.editing;
  ov.editing = null;
  if (!ed) return;
  const fd = studioFields(ov)[ed.fieldIdx];
  if (!fd) return;
  const val = ed.value;
  if (fd.f === "gain") {
    const n = parseFloat(val);
    if (!Number.isFinite(n)) { ov.status = "gain must be a number 0–2"; invalidate(); return; }
    ST.setSceneField(ov.project, ov.sceneIdx, "gain", n);
  } else if (fd.f === "accent") {
    let v = val.trim(); if (!v.startsWith("#")) v = "#" + v;
    if (!/^#[0-9a-fA-F]{6}$/.test(v)) { ov.status = "accent needs #rrggbb hex"; invalidate(); return; }
    ST.setSceneField(ov.project, ov.sceneIdx, "accent", v);
  } else if (fd.scene) {
    ST.setSceneField(ov.project, ov.sceneIdx, fd.f, val);
  } else {
    ST.setProjectField(ov.project, fd.key, val);
  }
  studioSaveRefresh(ov, true, fd.label.toLowerCase() + " updated");
}
function studioSeek(ov, t) {
  ov.playhead = Math.max(0, Math.min(29.95, Math.round(t * 1000) / 1000));
  if (ov.playing) ov.playing = true;
  studioQueuePreview(ov);
  invalidate();
}
function studioSelectScene(ov, idx) {
  const n = ov.project.scenes.length;
  ov.sceneIdx = ((idx % n) + n) % n;
  const sc = ov.project.scenes[ov.sceneIdx];
  ov.playhead = Math.round((sc.start + Math.min(1.1, (sc.end - sc.start) * 0.38)) * 1000) / 1000;
  ov.fieldIdx = 0;
  ov.sfxMode = false;
  ov.editing = null;
  studioQueuePreview(ov);
  invalidate();
}
function studioAdjustGain(ov, delta) {
  const sc = ov.project.scenes[ov.sceneIdx];
  sc.gain = Math.max(0, Math.min(2, Math.round((Number(sc.gain) + delta) * 100) / 100));
  studioSaveRefresh(ov, false, "scene " + (ov.sceneIdx + 1) + " sfx gain " + sc.gain.toFixed(2) + "x");
}
function studioRender(ov) {
  try { ST.saveProject(ov.project); } catch {}
  const job = ST.startRender(ov.project);
  ov.job = job;
  ov.jobSig = "";
  ov.status = job.status === "running" ? "render queued in background (~2.5 min) — close editor if you want, job keeps running" : "render failed to start: " + (job.error || "");
  invalidate();
}
function studioSend(ov) {
  let file = "";
  try {
    const l = ST.latest();
    if (l && l.file) file = l.file;
  } catch {}
  if (!file) { ov.status = "no rendered file yet — press r to render first"; invalidate(); return; }
  ov.status = "uploading " + path.basename(file) + " to Telegram…";
  invalidate();
  ST.send(file)
    .then((r) => { if (ov.closed) return; ov.status = r.ok ? "sent to Telegram → message_id " + r.message_id : "send failed: " + (r.error || "unknown"); invalidate(); })
    .catch((e) => { if (ov.closed) return; ov.status = "send failed: " + e.message; invalidate(); });
}

function handleStudioKey(ov, ev) {
  if (ov.editing) {
    const ed = ov.editing;
    if (ev.name === "esc") { ov.editing = null; ov.status = "edit cancelled"; invalidate(); return; }
    if (ev.name === "enter") { studioCommitEdit(ov); return; }
    if (ev.name === "backspace") { ed.value = cpArr(ed.value).slice(0, -1).join(""); invalidate(); return; }
    if (ev.name === "ctrl+u") { ed.value = ""; invalidate(); return; }
    if (ev.name === "paste") { ed.value += String(ev.text || "").replace(/\r?\n/g, " "); invalidate(); return; }
    if (ev.name === "char" && !ev.ctrl && !ev.alt) { ed.value += ev.ch; invalidate(); return; }
    return;
  }
  if (ov.sfxMode) {
    const types = ST.style().sfxTypes;
    const n = types.length;
    if (ev.name === "esc" || ev.name === "enter") { ov.sfxMode = false; studioSaveRefresh(ov, false, "sfx updated"); return; }
    if (ev.name === "up" || ev.name === "wheelup") { ov.sfxIdx = (ov.sfxIdx + n - 1) % n; invalidate(); return; }
    if (ev.name === "down" || ev.name === "wheeldown" || ev.name === "tab") { ov.sfxIdx = (ov.sfxIdx + 1) % n; invalidate(); return; }
    if (ev.name === "char" && ev.ch === " ") {
      const type = types[ov.sfxIdx];
      const on = ST.toggleSfxType(ov.project, ov.sceneIdx, type);
      studioSaveRefresh(ov, false, "scene " + (ov.sceneIdx + 1) + " " + type + " → " + (on ? "on" : "muted"));
      return;
    }
    return;
  }
  const fields = studioFields(ov);
  if (ev.name === "q" || (ev.name === "char" && ev.ch === "q" && !ev.ctrl && !ev.alt)) {
    try { ST.saveProject(ov.project); } catch {}
    studioClose(ov);
    return;
  }
  if (ev.name === "esc") {
    try { ST.saveProject(ov.project); } catch {}
    studioClose(ov);
    return;
  }
  if (ev.name === "wheelup") { studioSeek(ov, ov.playhead - 0.5); return; }
  if (ev.name === "wheeldown") { studioSeek(ov, ov.playhead + 0.5); return; }
  if (ev.name === "left") { studioSeek(ov, ov.playhead - 0.25); return; }
  if (ev.name === "right") { studioSeek(ov, ov.playhead + 0.25); return; }
  if (ev.name === "pgup") { studioSeek(ov, ov.playhead - 1); return; }
  if (ev.name === "pgdn") { studioSeek(ov, ov.playhead + 1); return; }
  if (ev.name === "home") { studioSeek(ov, 0); return; }
  if (ev.name === "end") { studioSeek(ov, 29.95); return; }
  if (ev.name === "up") { studioSelectScene(ov, ov.sceneIdx - 1); return; }
  if (ev.name === "down") { studioSelectScene(ov, ov.sceneIdx + 1); return; }
  if (ev.name === "tab" || ev.name === "shift+tab") {
    const n = fields.length;
    ov.fieldIdx = (ov.fieldIdx + (ev.name === "shift+tab" ? -1 : 1) + n) % n;
    invalidate();
    return;
  }
  if (ev.name === "char") {
    const ch = ev.ch;
    if (ch >= "1" && ch <= "6") { studioSelectScene(ov, Number(ch) - 1); return; }
    if (ch === " ") { studioTogglePlay(ov); return; }
    if (ch === "e" || ch === "\r") { studioStartEdit(ov); return; }
    if (ch === "m") {
      const sc = ov.project.scenes[ov.sceneIdx];
      sc.mute = !sc.mute;
      studioSaveRefresh(ov, true, "scene " + (ov.sceneIdx + 1) + " sfx " + (sc.mute ? "muted" : "unmuted"));
      return;
    }
    if (ch === "+" || ch === "=") { studioAdjustGain(ov, 0.1); return; }
    if (ch === "-" || ch === "_") { studioAdjustGain(ov, -0.1); return; }
    if (ch === "a") {
      const a = ST.cycleAccent(ov.project, ov.sceneIdx);
      studioSaveRefresh(ov, true, "scene " + (ov.sceneIdx + 1) + " accent " + a);
      return;
    }
    if (ch === "s") { ov.sfxMode = true; ov.sfxIdx = 0; ov.status = "sfx picker — Space toggles · Enter/Esc back"; invalidate(); return; }
    if (ch === "r") { studioRender(ov); return; }
    if (ch === "t") { studioSend(ov); return; }
    if (ch === "w") { try { ST.saveProject(ov.project); } catch {} ov.status = "project saved → " + path.basename(ST.PROJECT_FILE); invalidate(); return; }
    return;
  }
  if (ev.name === "enter") { studioStartEdit(ov); return; }
}

function drawStudioOverlay(g, cols, rows, ov) {
  const L = studioLayout(cols, rows);
  g.fill(0, 0, cols, rows, T.s("dim", "obs"));
  g.fill(0, 0, cols, 1, T.s("dim", "obs2"));
  g.put(1, 0, clipPlain("▰ CINEMA STUDIO — EDITOR", Math.max(10, cols - 2)), T.s("accent", "obs2", "b"));
  const hdrR = "project.json · " + (ov.project.title || "MORGUE") + " · 30.0s · 6 scenes · 12 sfx";
  if (strWidth(hdrR) < cols - 28) g.put(cols - strWidth(hdrR) - 2, 0, hdrR, T.s("muted", "obs2"));
  const bodyY = 1;
  const sc = ov.project.scenes[ov.sceneIdx] || ov.project.scenes[0];

  // left: layers / scenes
  drawPanel(g, 0, bodyY, L.leftW, L.bodyH, {
    title: "LAYERS · SCENES", right: (ov.sceneIdx + 1) + "/" + ov.project.scenes.length,
    bottomLeft: "↑↓ scene · 1-6 jump", accent: true,
  });
  const listW = L.leftW - 2;
  const listH = L.bodyH - 2;
  const compact = listH < 14;
  const perScene = compact ? 1 : 2;
  const visibleScenes = Math.max(1, Math.floor(listH / perScene));
  let sStart = 0;
  if (ov.sceneIdx >= sStart + visibleScenes) sStart = ov.sceneIdx - visibleScenes + 1;
  for (let r = 0; r < visibleScenes; r++) {
    const idx = sStart + r;
    const scene = ov.project.scenes[idx];
    if (!scene) break;
    const sel = idx === ov.sceneIdx;
    const rowY = bodyY + 1 + r * perScene;
    const nSfx = studioSceneSfxCount(ov.events, scene);
    if (compact) {
      const label = (sel ? "▸" : " ") + (idx + 1) + " " + scene.name;
      const spans = padSpans([span(clipPlain(label, listW - 2), sel ? "white" : "bone", sel ? "accent" : "obs2", sel ? "b" : "")], listW, T.s(sel ? "white" : "dim", sel ? "accent" : "obs2"));
      drawSpans(g, 1, rowY, spans, listW);
    } else {
      const label = (sel ? "▸ " : "  ") + (idx + 1) + " " + scene.name;
      const wTag = (scene.end - scene.start).toFixed(1) + "s";
      const room = Math.max(4, listW - strWidth(wTag) - 1);
      const line1 = padSpans([
        span(clipPlain(label, room), sel ? "white" : "bone", sel ? "accent" : "obs2", sel ? "b" : ""),
        span(" " + wTag, sel ? "white" : "faint", sel ? "accent" : "obs2"),
      ], listW, T.s(sel ? "white" : "dim", sel ? "accent" : "obs2"));
      drawSpans(g, 1, rowY, line1, listW);
      const meta = "  " + scene.start.toFixed(1) + "–" + scene.end.toFixed(1) + " " + nSfx + "sfx " + Number(scene.gain).toFixed(1) + "x" + (scene.mute ? " MUTE" : "");
      g.put(1, rowY + 1, clipPlain(meta, listW), T.s(scene.mute ? "warn" : "muted", "obs2"), listW);
    }
  }

  // center: live preview
  drawPanel(g, L.leftW, bodyY, L.centerW, L.bodyH, {
    title: "LIVE PREVIEW", right: ov.playhead.toFixed(2) + "s · " + sc.name,
    bottomLeft: ov.playing ? "▶ playing — Space pause · ←/→ seek · Tab field · e edit" : "■ paused — Space play · ←/→ seek · Tab field · e edit",
    accent: true,
  });
  const ciX = L.leftW + 1;
  const ciY = bodyY + 1;
  const ciW = L.centerW - 2;
  const ciH = L.bodyH - 2;
  const dims = studioPreviewDims(cols, rows);
  const pw = dims.w, ph = dims.h;
  const px = ciX + Math.max(0, Math.floor((ciW - pw) / 2));
  const py = ciY + Math.max(0, Math.floor((ciH - 1 - ph) / 2));
  if (ov.preview && ov.preview.w === pw && ov.preview.h === ph) {
    const top = ov.preview.top || [];
    const bot = ov.preview.bot || [];
    for (let r = 0; r < ph; r++) {
      const trow = top[r] || "";
      const brow = bot[r] || "";
      for (let c = 0; c < pw; c++) {
        const th = trow.substr(c * 6, 6);
        const bh = brow.substr(c * 6, 6);
        if (th.length === 6 && bh.length === 6) g.set(px + c, py + r, "▀", previewCellStyle(th, bh));
      }
    }
  } else {
    const msg = ov.previewError ? "preview error: " + ov.previewError : "rendering preview frame at " + ov.playhead.toFixed(2) + "s…";
    g.put(ciX + Math.max(0, Math.floor((ciW - strWidth(msg)) / 2)), ciY + Math.floor(ciH / 2), clipPlain(msg, ciW), T.s("muted", "obs2", "i"), ciW);
  }
  const infoRow = bodyY + L.bodyH - 2;
  const scHead = sc.title || ov.project.title || "MORGUE";
  const info = "scene " + (ov.sceneIdx + 1) + "/" + ov.project.scenes.length + " · " + scHead + " · " + sc.start.toFixed(1) + "–" + sc.end.toFixed(1) + "s · accent " + sc.accent + " · " + studioSceneSfxCount(ov.events, sc) + " sfx";
  g.put(ciX, infoRow, clipPlain(info, ciW), T.s("faint", "obs2"), ciW);

  // right: inspector
  const rx = L.leftW + L.centerW;
  drawPanel(g, rx, bodyY, L.rightW, L.bodyH, {
    title: "INSPECTOR", right: "Tab fields",
    bottomLeft: "e edit · m mute · a accent · s sfx", accent: true,
  });
  const fields = studioFields(ov);
  const inspW = L.rightW - 2;
  const inspH = L.bodyH - 2;
  let fStart = 0;
  if (ov.fieldIdx >= inspH) fStart = ov.fieldIdx - inspH + 1;
  for (let r = 0; r < inspH; r++) {
    const fi = fStart + r;
    const fd = fields[fi];
    if (!fd) break;
    const sel = fi === ov.fieldIdx;
    const editing = !!(ov.editing && ov.editing.fieldIdx === fi);
    const valRaw = editing ? (ov.editing.value + "▏") : String(fd.value);
    const label = (sel ? "▸ " : "  ") + fd.label.padEnd(9);
    const room = Math.max(4, inspW - strWidth(label));
    const bg = sel ? "accent" : "obs2";
    const fg = sel ? "white" : (editing ? "bone" : "dim");
    const valFg = sel ? "white" : (editing ? "bone" : "bone");
    const spans = padSpans([
      span(clipPlain(label, inspW), fg, bg, sel ? "b" : ""),
      span(clipPlain(valRaw, room), valFg, bg, editing ? "i" : ""),
    ], inspW, T.s(fg, bg));
    drawSpans(g, rx + 1, bodyY + 1 + r, spans, inspW);
  }
  if (inspH > fields.length + 1) {
    const hintY = bodyY + 1 + fields.length + 1;
    g.put(rx + 1, hintY, clipPlain("Enter/e edit · Space play · r render queue", inspW), T.s("faint", "obs2", "i"), inspW);
    if (inspH > fields.length + 3) {
      g.put(rx + 1, hintY + 1, clipPlain("Render jobs run in background.", inspW), T.s("faint", "obs2"), inspW);
      g.put(rx + 1, hintY + 2, clipPlain("Edits auto-save to project.json.", inspW), T.s("faint", "obs2"), inspW);
    }
  }

  // bottom: timeline + waveform + ruler
  const ty = bodyY + L.bodyH;
  const jobTxt = ov.job ? (ov.job.status === "running" ? "render running…" : ov.job.status === "done" ? "render done" : "render failed") : "not rendered";
  const statusTxt = jobTxt + (ov.status ? " · " + ov.status : "");
  const hintL = "Space play · r render · t send · w save · q close";
  const hintRoom = Math.max(8, cols - strWidth(hintL) - 5);
  drawPanel(g, 0, ty, cols, L.timelineH, {
    title: "TIMELINE · SFX WAVEFORM",
    right: ov.events.length + " events · " + new Set(ov.events.map((e) => e[1])).size + " types",
    bottomLeft: hintL,
    bottomRight: clipPlain(statusTxt, hintRoom),
    accent: true,
  });
  const tx = 1;
  const tw = Math.max(8, cols - 2);
  const total = 30;
  const bgHex = themeHex("obs2");
  // scene block band
  const blockY = ty + 1;
  for (let i = 0; i < ov.project.scenes.length; i++) {
    const scene = ov.project.scenes[i];
    const x0 = tx + Math.round((scene.start / total) * tw);
    const x1 = tx + Math.round((scene.end / total) * tw);
    const w = Math.max(1, x1 - x0);
    const accent = scene.accent || (T.raw && rgbHex(T.accent));
    g.put(x0, blockY, "█".repeat(w), ansiHex(accent, bgHex, "b"), w);
    if (w >= 4) {
      const label = " " + (i === ov.sceneIdx ? "▸" : "") + (i + 1) + " " + scene.name.toUpperCase();
      g.put(x0, blockY, clipPlain(label, w, ""), ansiHex(themeHex("obs"), accent, "b"), w);
    }
  }
  // sfx waveform
  const waveY = ty + 2;
  const blocks = " ▁▂▃▄▅▆▇█";
  const wf = ov.waveform || [];
  for (let c = 0; c < tw; c++) {
    const t = ((c + 0.5) / tw) * total;
    const pos = wf.length ? (c / Math.max(1, tw - 1)) * (wf.length - 1) : 0;
    const lo = Math.floor(pos), hi = Math.min(wf.length - 1, lo + 1);
    const fr = pos - lo;
    const v = wf.length ? ((wf[lo] || 0) * (1 - fr) + (wf[hi] || 0) * fr) : 0;
    const ch = blocks[Math.max(0, Math.min(8, Math.round(v * 8)))];
    const si = studioSceneAt(ov.project, t);
    const accent = (ov.project.scenes[si] && ov.project.scenes[si].accent) || "#c1121f";
    g.set(tx + c, waveY, ch, ansiHex(accent, bgHex));
  }
  // ruler + playhead
  const rulerY = ty + 3;
  for (let c = 0; c < tw; c++) g.set(tx + c, rulerY, "·", T.s("faint", "obs2"));
  for (const b of [0, 4.6, 9.8, 15, 20.2, 25.4]) {
    const x = Math.min(tw - 1, Math.round((b / total) * tw));
    g.set(tx + x, rulerY, "┃", T.s("line", "obs2"));
  }
  for (let sec = 0; sec <= 30; sec += 5) {
    const x = Math.min(tw - 1, Math.round((sec / total) * tw));
    const label = sec + "s";
    if (x + label.length <= tw) g.put(tx + x, rulerY, label, T.s("muted", "obs2"));
  }
  const phx = Math.min(tw - 1, Math.round((ov.playhead / total) * tw));
  g.set(tx + phx, rulerY, "◆", ansiHex(sc.accent, bgHex, "b"));
  // detail row
  const detailY = ty + 4;
  const detail = ov.editing
    ? "EDITING " + fields[ov.editing.fieldIdx].label + " · Enter commit · Esc cancel · Ctrl+U clear"
    : "scene " + (ov.sceneIdx + 1) + " " + sc.name + " · " + sc.start.toFixed(1) + "–" + sc.end.toFixed(1) + "s · gain " + Number(sc.gain).toFixed(2) + "x" + (sc.mute ? " · muted" : "") + " · " + studioSceneSfxCount(ov.events, sc) + " sfx · playhead " + ov.playhead.toFixed(2) + "s" + (ov.playing ? " · ▶ PLAYING" : "");
  g.put(1, detailY, clipPlain(detail, tw), T.s(ov.playing ? "accent" : "muted", "obs2"), tw);

  // sfx picker modal
  if (ov.sfxMode) {
    const types = ST.style().sfxTypes;
    const counts = ST.sfxCounts(ov.events, ov.project)[sc.id] || {};
    const w = Math.min(Math.max(34, cols - 8), 60);
    const maxH = Math.max(6, Math.min(rows - 4, 16));
    const h = Math.min(maxH, types.length + 3);
    const x = Math.floor((cols - w) / 2);
    const y = Math.max(1, Math.floor((rows - h) / 2));
    drawPanel(g, x, y, w, h, {
      title: "SFX · SCENE " + (ov.sceneIdx + 1) + " " + sc.name.toUpperCase(),
      right: "Space toggle",
      bottomLeft: "↑↓ move · Space toggle · Enter/Esc done",
      accent: true,
    });
    const innerW = w - 2;
    const vis = Math.max(1, h - 2);
    let sStart = 0;
    if (ov.sfxIdx >= sStart + vis) sStart = ov.sfxIdx - vis + 1;
    for (let r = 0; r < vis; r++) {
      const i = sStart + r;
      const type = types[i];
      if (!type) break;
      const sel = i === ov.sfxIdx;
      const muted = Array.isArray(sc.mutedTypes) && sc.mutedTypes.includes(type);
      const cnt = counts[type] != null ? counts[type] : 0;
      const bg = sel ? "accent" : "obs2";
      const fg = sel ? "white" : (muted ? "faint" : "bone");
      const mark = muted ? "○ MUTED" : "● ON";
      const line = (sel ? "▸ " : "  ") + type.padEnd(9) + " " + String(cnt).padStart(2) + " ev   " + mark;
      const spans = padSpans([span(clipPlain(line, innerW), fg, bg, sel ? "b" : "")], innerW, T.s(fg, bg));
      drawSpans(g, x + 1, y + 1 + r, spans, innerW);
    }
  }
}

// ------------------------------------------------------- cinema studio ---
function commandStudio(arg) {
  const raw = String(arg || "").trim();
  const [subRaw, ...rest] = raw.split(/\s+/);
  const sub = (subRaw || "").toLowerCase();
  const restStr = rest.join(" ").trim();
  if (!sub || sub === "edit" || sub === "editor" || sub === "open") {
    openStudioEditor();
    return;
  }
  if (sub === "style" || sub === "help") {
    return openPager("CINEMA STUDIO", ST.styleCard());
  }
  if (sub === "list" || sub === "renders") {
    const files = ST.list();
    return openPager("STUDIO RENDERS", files.length
      ? files.map((r) => (r.name + "").padEnd(44) + (r.size / 1024 / 1024).toFixed(1) + " MB  " + (r.seconds || 0).toFixed(1) + "s  " + new Date(r.mtime).toLocaleString()).join("\n")
      : "no studio renders yet — /studio explain or /studio cine <video>");
  }
  if (sub === "status") {
    const st = ST.status();
    const c = st.checks;
    return openPager("STUDIO STATUS", [
      "CINEMA STUDIO STATUS",
      "",
      "style       " + st.style,
      "ffmpeg      " + (c.ffmpeg ? "ok" : "missing"),
      "python      " + (c.python_pil_numpy ? "PIL + numpy ok" : "missing — pip install pillow numpy"),
      "tts key     " + (c.gemini_tts_key ? "ok" : "missing"),
      "music       " + c.music_tracks + " tracks",
      "sfx         " + c.sfx_samples + " samples",
      "renders     " + c.studio_renders,
      "dir         " + st.dir,
    ].join("\n"));
  }
  if (sub === "send" || sub === "upload") {
    const file = restStr || "";
    note("studio: uploading to Telegram…");
    ST.send(file || undefined)
      .then((r) => { if (!r.ok) return plErr("studio send: " + r.error); plOk("sent to Telegram → message_id " + r.message_id + " · " + path.basename(r.file)); invalidate(); })
      .catch((e) => { plErr("studio send failed: " + e.message); invalidate(); });
    return;
  }
  if (sub === "explain" || sub === "reel") {
    const parsed = ST.parseFlags(restStr);
    const opts = { ...parsed.opts };
    if (parsed.text) opts.voiceText = parsed.text;
    if (opts["voice-text"]) { opts.voiceText = opts["voice-text"]; delete opts["voice-text"]; }
    note("studio: rendering animated explainer… (30s, ~2.5 min)");
    ST.explain(opts)
      .then((r) => {
        if (!r.ok) return plErr("studio explain: " + (r.error || "failed"));
        plOk("explainer ready — " + (r.size / 1024 / 1024).toFixed(1) + " MB · " + r.seconds + "s → " + r.file + " · /studio send");
        invalidate();
      })
      .catch((e) => { plErr("studio explain failed: " + e.message); invalidate(); });
    return;
  }
  if (sub === "cine" || sub === "edit") {
    const parsed = ST.parseFlags(restStr);
    const input = parsed.text || parsed.opts.input || "";
    if (!input) return plErr("usage: /studio cine <video> [--title=..] [--tagline=..] [--voice=..] [--voice-text=..]");
    const opts = { ...parsed.opts, input };
    if (opts["voice-text"]) { opts.voiceText = opts["voice-text"]; delete opts["voice-text"]; }
    note("studio: cinematic edit rendering…");
    ST.cine(opts)
      .then((r) => {
        if (!r.ok) return plErr("studio cine: " + (r.error || "failed"));
        plOk("cinematic edit ready — " + (r.size / 1024 / 1024).toFixed(1) + " MB · " + r.seconds + "s → " + r.file + " · /studio send");
        invalidate();
      })
      .catch((e) => { plErr("studio cine failed: " + e.message); invalidate(); });
    return;
  }
  return plErr("unknown studio sub — /studio (editor) | style | explain [text] | cine <video> | send | list | status");
}

// ---------------------------------------------------- plugin ecosystem ---
function plCfg() { return path.join(os.homedir(), ".config", "opencode", "opencode.json"); }
function plOk(msg) { addItem({ kind: "system", text: sanitize(String(msg).slice(0, 400)) }); }
function plErr(msg) { addItem({ kind: "error", text: sanitize(String(msg).slice(0, 400)) }); }
function plStatusOf(entry) {
  const rec = PL.getInstalled(STATE_DIR, entry.id);
  if (!rec) return { text: "install", tone: "accent", rec: null };
  if (rec.enabled === false) return { text: "disabled", tone: "muted", rec };
  const up = PL.compareVersions(entry.version, rec.version) > 0;
  if (up) return { text: "update " + rec.version + "→" + entry.version, tone: "warn", rec };
  return { text: "installed", tone: "ok", rec };
}
function pluginActions(entry) {
  const st = plStatusOf(entry);
  const installed = !!st.rec;
  const items = [
    { label: "Details", hint: entry.kind, desc: "Full manifest, changelog, permissions", value: "info" },
  ];
  if (!installed) items.push({ label: "Install", hint: entry.version, desc: "Install " + entry.name + " into MORGUE", value: "install" });
  else {
    items.push({ label: "Uninstall", hint: st.rec.version, desc: "Remove and clean up resources", value: "uninstall" });
    items.push({ label: st.rec.enabled ? "Disable" : "Enable", hint: st.rec.enabled ? "on" : "off", desc: "Toggle without removing", value: "toggle" });
    items.push({ label: "Update", hint: PL.compareVersions(entry.version, st.rec.version) > 0 ? "available" : "up to date", desc: "Update to catalog version (rollback on failure)", value: "update" });
    items.push({ label: "Permissions", hint: (st.rec.perms || []).join(","), desc: "Per-plugin permission decisions", value: "perms" });
    items.push({ label: "Logs", hint: "", desc: "Plugin log tail", value: "logs" });
    items.push({ label: "Dependencies", hint: (entry.deps || []).length + " dep", desc: "Dependency + compatibility report", value: "deps" });
    items.push({ label: "Repair", hint: "", desc: "Integrity check + config recreate", value: "repair" });
    items.push({ label: "Config", hint: "", desc: "Raw plugin config", value: "config" });
  }
  openPicker({
    title: (entry.icon || "◆") + " " + entry.name.toUpperCase(),
    subtitle: "v" + entry.version + " · " + entry.category + " · " + st.text,
    items,
    onPick: (it) => pluginAction(it.value, entry),
  });
}
function pluginAction(value, entry) {
  if (state.overlay) state.overlay = null;
  if (value === "info") return showPluginDetails(entry);
  if (value === "install") {
    const v = PL.validateManifest(entry);
    if (!v.ok) return plErr("manifest invalid: " + v.errors.join(", "));
    const deps = PL.resolveDependencies(entry, PL.loadRegistry(STATE_DIR).plugins.map((p) => p.id));
    if (!deps.ok) return plErr("dependencies unresolved: " + deps.missing.join(", "));
    const permNote = (entry.perms || []).length ? "\n\nPermissions: " + entry.perms.join(", ") + (entry.requiresKey ? "\nCredentials: " + entry.requiresKey : "") : "";
    return openConfirm("INSTALL " + entry.name + "?",
      "v" + entry.version + " · " + entry.kind + "\nAuthor: " + entry.author + "\nCategory: " + entry.category + permNote +
      "\n\nBackend action: " + (entry.kind === "mcp-local" ? "writes an MCP stdio server into opencode.json"
        : entry.kind === "mcp-http" ? "writes a remote MCP endpoint into opencode.json"
        : entry.kind === "engine" ? "engine plugin add against the package registry"
        : entry.kind === "skill" ? "scaffolds a SKILL.md the engine discovers"
        : "already built into MORGUE"),
      () => {
        const r = PL.installPlugin(STATE_DIR, entry.id, { configPath: plCfg(), allowMissingKeys: false });
        if (!r.ok) {
          if (r.needsKeys) return plErr("missing credentials: " + r.needsKeys.join(", ") + " — set them, then /plugins install " + entry.id + " --force");
          if (/dependencies unresolved/.test(r.error || "")) return plErr(r.error);
          return plErr("install failed: " + r.error);
        }
        refreshMcps();
        plOk("installed " + entry.name + " v" + entry.version + " · backend " + r.record.backend);
        invalidate();
      });
  }
  if (value === "uninstall") {
    return openConfirm("UNINSTALL " + entry.name + "?", "Removes the plugin and cleans up its resources.\nConfiguration is dropped unless you keep it on the next prompt.", () => {
      const r = PL.uninstallPlugin(STATE_DIR, entry.id, { configPath: plCfg() });
      if (!r.ok) return plErr("uninstall failed: " + (r.errors || []).join("; ") + r.error);
      refreshMcps();
      plOk("uninstalled " + entry.name);
      invalidate();
    });
  }
  if (value === "toggle") {
    const rec = PL.getInstalled(STATE_DIR, entry.id);
    const r = PL.setEnabled(STATE_DIR, entry.id, !(rec && rec.enabled), { configPath: plCfg() });
    if (!r.ok) return plErr(r.error);
    refreshMcps();
    plOk(entry.name + " → " + (r.enabled ? "enabled" : "disabled"));
    invalidate();
    return;
  }
  if (value === "update") {
    const r = PL.updatePlugin(STATE_DIR, entry.id, { configPath: plCfg() });
    if (!r.ok) return plErr("update failed" + (r.rolledBack ? " (rolled back)" : "") + ": " + r.error);
    refreshMcps();
    plOk(r.upToDate ? entry.name + " already at v" + r.to : "updated " + entry.name + " " + r.from + " → " + r.to);
    invalidate();
    return;
  }
  if (value === "perms") return showPluginPerms(entry);
  if (value === "logs") {
    const logs = PL.readPluginLogs(STATE_DIR, entry.id, 80);
    return openPager("LOGS — " + entry.name, logs.length ? logs.map((l) => new Date(l.ts).toLocaleTimeString() + " [" + l.level + "] " + l.msg).join("\n") : "no log entries yet");
  }
  if (value === "deps") {
    const reg = PL.loadRegistry(STATE_DIR);
    const res = PL.resolveDependencies(entry, reg.plugins.map((p) => p.id));
    const dependents = reg.plugins.filter((p) => (getPluginDeps(p.id) || []).includes(entry.id));
    const lines = [
      "plugin        " + entry.name + " v" + entry.version,
      "kind          " + entry.kind,
      "compat        " + entry.compat,
      "status        " + (res.ok ? "dependencies satisfied" : "missing: " + res.missing.join(", ") + (res.conflicts.length ? " · conflicts: " + res.conflicts.map((c) => c.id).join(", ") : "")),
      "requires      " + (entry.requiresKey || "—"),
      "permissions   " + (entry.perms || []).join(", "),
      "dependents    " + (dependents.length ? dependents.map((d) => d.id).join(", ") : "none"),
    ];
    return openPager("DEPENDENCIES — " + entry.name, lines.join("\n"));
  }
  if (value === "repair") {
    const r = PL.repairPlugin(STATE_DIR, entry.id, { configPath: plCfg() });
    return plOk("repair " + entry.name + ": " + (r.problems.length ? r.problems.join(" · ") : "nothing to fix"));
  }
  if (value === "config") {
    const rec = PL.getInstalled(STATE_DIR, entry.id);
    return openPager("CONFIG — " + entry.name, JSON.stringify(rec || {}, null, 2));
  }
}
function getPluginDeps(id) { const e = PL.getPlugin(id); return e ? e.deps || [] : []; }
function showPluginDetails(entry) {
  const st = plStatusOf(entry);
  const lines = [
    (entry.icon || "◆") + "  " + entry.name + "  v" + entry.version,
    "",
    "id          " + entry.id,
    "author      " + entry.author,
    "category    " + entry.category,
    "kind        " + entry.kind + (entry.kind === "mcp-local" ? " (stdio)" : entry.kind === "mcp-http" ? " (http/sse)" : ""),
    "status      " + st.text,
    "compat      " + entry.compat,
    "featured    " + (entry.featured ? "yes" : "no"),
    "deps        " + ((entry.deps || []).length ? entry.deps.join(", ") : "none"),
    "permissions " + ((entry.perms || []).length ? entry.perms.join(", ") : "none"),
    "credentials " + (entry.requiresKey || "—"),
    "",
    entry.desc,
  ];
  if (entry.kind === "mcp-local") lines.push("", "command: " + (entry.spec || []).join(" "));
  if (entry.kind === "mcp-http") lines.push("", "url: " + ((entry.spec || {}).url || ""));
  if (entry.kind === "engine") lines.push("", "package: " + entry.spec);
  if ((entry.changelog || []).length) lines.push("", "CHANGELOG", ...entry.changelog.map((c) => "  · " + c));
  if (st.rec) lines.push("", "installed " + new Date(st.rec.installedAt).toLocaleString() + " · backend " + st.rec.backend + (st.rec.detail ? "\n" + st.rec.detail : ""));
  lines.push("", "Enter opens actions · Esc back");
  openPager("PLUGIN — " + entry.name, lines.join("\n"));
}
function showPluginPerms(entry) {
  const rec = PL.getInstalled(STATE_DIR, entry.id);
  const scopes = [...new Set([...(entry.perms || []), ...PL.PERM_SCOPES])];
  openPicker({
    title: "PERMISSIONS — " + entry.name,
    subtitle: "set decision: allow / ask / deny",
    items: scopes.map((perm) => {
      const cur = (rec && rec.decisions && rec.decisions[perm]) || ((entry.perms || []).includes(perm) ? "allow" : "deny");
      return { label: perm, hint: cur, desc: "current decision", value: perm, cur };
    }),
    onPick: (it) => {
      const order = ["allow", "ask", "deny"];
      const next = order[(order.indexOf(it.cur) + 1) % order.length];
      const r = PL.setPermissionDecision(STATE_DIR, entry.id, it.value, next);
      if (!r.ok) return plErr(r.error);
      note(it.value + " → " + next);
      showPluginPerms(entry);
    },
  });
}
function marketplaceItems() {
  const reg = PL.loadRegistry(STATE_DIR);
  const updates = PL.availableUpdates(STATE_DIR);
  const items = [
    { label: "◆ ALL PLUGINS", hint: String(PL.CATALOG.length), desc: "Browse the full catalog", value: { view: "all" } },
    { label: "★ FEATURED", hint: String(PL.CATALOG.filter((p) => p.featured).length), desc: "Hand-picked starting points", value: { view: "featured" } },
    { label: "▣ INSTALLED", hint: String(reg.plugins.length), desc: "Installed plugin management", value: { view: "installed" } },
    { label: "↑ UPDATES", hint: String(updates.length), desc: updates.length ? updates.map((u) => u.id).join(", ") : "everything current", value: { view: "updates" } },
    { label: "↻ REPOSITORIES", hint: String((PL.loadSettings(STATE_DIR).repositories || []).length), desc: "Refresh external plugin sources", value: { view: "repos" } },
    { label: "⚙ SETTINGS", hint: PL.loadSettings(STATE_DIR).logLevel, desc: "Marketplace + plugin settings", value: { view: "settings" } },
  ];
  for (const c of PL.CATEGORIES) {
    items.push({ label: c.icon + " " + c.label.toUpperCase(), hint: String(PL.searchPlugins("", { category: c.id }).length), desc: "category browse", value: { view: "cat", category: c.id } });
  }
  return items;
}
function openMarketplace() {
  openPicker({
    title: "MORGUE MARKETPLACE",
    subtitle: "plugin ecosystem · real installs, real backends",
    items: marketplaceItems(),
    onPick: (it) => {
      const v = it.value;
      if (v.view === "repos") return openRepositories();
      if (v.view === "settings") return openPluginSettings();
      if (v.view === "cat") return openPluginList({ category: v.category });
      return openPluginList(v);
    },
  });
}
function openPluginList(view) {
  const reg = PL.loadRegistry(STATE_DIR);
  const ids = new Set(reg.plugins.map((p) => p.id));
  let list;
  if (view.view === "installed") list = reg.plugins.map((r) => PL.getPlugin(r.id) || { id: r.id, name: r.name, version: r.version, category: r.category, kind: r.kind, desc: "installed (catalog entry missing)", perms: r.perms || [], icon: "◆", author: "—", compat: "—", deps: [], changelog: [] });
  else if (view.view === "updates") list = PL.availableUpdates(STATE_DIR).map((u) => PL.getPlugin(u.id)).filter(Boolean);
  else if (view.view === "featured") list = PL.CATALOG.filter((p) => p.featured);
  else list = PL.CATALOG.filter((p) => !view.category || p.category === view.category);
  openPicker({
    title: (view.view === "installed" ? "INSTALLED" : view.view === "updates" ? "UPDATES" : view.category ? view.category.toUpperCase() : "ALL PLUGINS"),
    subtitle: list.length + " plugin(s) · Enter for actions",
    items: list.map((e) => {
      const st = plStatusOf(e);
      return { label: (e.icon || "◆") + " " + e.name, hint: st.text, desc: "v" + e.version + " · " + (e.desc || "").slice(0, 60), value: e, tone: st.tone };
    }),
    onPick: (it) => pluginActions(it.value),
  });
}
function openRepositories() {
  const settings = PL.loadSettings(STATE_DIR);
  const cache = PL.loadRepoCache(STATE_DIR);
  const items = (settings.repositories || []).map((r) => ({
    label: (r.enabled === false ? "○ " : "● ") + r.name,
    hint: r.kind,
    desc: r.url.slice(0, 70),
    value: r,
  }));
  items.push({ label: "↻ REFRESH ALL", hint: cache.ts ? new Date(cache.ts).toLocaleTimeString() : "never", desc: "Re-fetch every enabled repository index", value: "__refresh__" });
  items.push({ label: "＋ ADD REPOSITORY", hint: "index|local", desc: "Add a custom plugin repository", value: "__add__" });
  openPicker({
    title: "PLUGIN REPOSITORIES",
    subtitle: (cache.results || []).length ? (cache.results.map((r) => r.name + ":" + (r.ok ? "ok" : "fail")).join("  ")) : "no refresh yet",
    items,
    onPick: (it) => {
      if (it.value === "__refresh__") return refreshReposInteractive();
      if (it.value === "__add__") return addRepositoryFlow();
      const r = it.value;
      openPicker({
        title: r.name.toUpperCase(),
        subtitle: r.url,
        items: [
          { label: r.enabled === false ? "Enable" : "Disable", hint: "", desc: "Toggle this repository", value: "toggle" },
          { label: "Remove", hint: "", desc: "Drop from repository list", value: "remove" },
        ],
        onPick: (a) => {
          const repos = PL.loadSettings(STATE_DIR).repositories || [];
          if (a.value === "toggle") {
            for (const x of repos) if (x.name === r.name) x.enabled = x.enabled === false;
            PL.saveSettings(STATE_DIR, { repositories: repos });
            note(r.name + " toggled");
            return openRepositories();
          }
          PL.saveSettings(STATE_DIR, { repositories: repos.filter((x) => x.name !== r.name) });
          note(r.name + " removed");
          openRepositories();
        },
      });
    },
  });
}
function refreshReposInteractive() {
  note("refreshing repositories…");
  PL.refreshRepositories(STATE_DIR, {}).then((res) => {
    const ok = res.results.filter((r) => r.ok).length;
    const fail = res.results.filter((r) => !r.ok);
    if (fail.length) plErr("repo refresh: " + ok + " ok, " + fail.length + " failed — " + fail.map((f) => f.name + " (" + f.error + ")").join("; ").slice(0, 200));
    else plOk("repo refresh: " + ok + " source(s) · " + res.plugins.length + " external plugin(s)");
    invalidate();
  });
}
function addRepositoryFlow() {
  openInputOverlay("ADD REPOSITORY", "format: <name> <index-url | /path/to/local.json>", "", (v) => {
    const parts = String(v || "").trim().split(/\s+/);
    if (parts.length < 2) return plErr("usage: <name> <url-or-path>");
    const settings = PL.loadSettings(STATE_DIR);
    const repos = [...(settings.repositories || []), { name: parts[0], url: parts.slice(1).join(" "), kind: /^https?:/.test(parts[1]) ? "index" : "local", enabled: true }];
    PL.saveSettings(STATE_DIR, { repositories: repos });
    plOk("repository added: " + parts[0]);
    openRepositories();
  });
}
function openPluginSettings() {
  const s = PL.loadSettings(STATE_DIR);
  openPicker({
    title: "PLUGIN SETTINGS",
    subtitle: "persisted across restarts",
    items: [
      { label: "Marketplace URL", hint: s.marketplaceUrl.slice(0, 40), desc: "Default marketplace index", value: "marketplaceUrl" },
      { label: "Default repository", hint: s.defaultRepo, desc: "Repository used for installs", value: "defaultRepo" },
      { label: "Auto update", hint: s.autoUpdate ? "on" : "off", desc: "Update plugins on startup", value: "autoUpdate" },
      { label: "Execution timeout", hint: s.execTimeoutMs + "ms", desc: "Plugin action timeout", value: "execTimeoutMs" },
      { label: "Log level", hint: s.logLevel, desc: "debug | info | warn | error | none", value: "logLevel" },
      { label: "Network access", hint: s.networkAccess, desc: "allow | deny", value: "networkAccess" },
      { label: "MCP probe timeout", hint: s.mcp.probeTimeoutMs + "ms", desc: "Handshake timeout for /mcps tools", value: "probeTimeoutMs" },
      { label: "Permission default (fs:write)", hint: s.permissionDefaults["fs:write"], desc: "allow | ask | deny", value: "permFsWrite" },
      { label: "Export config", hint: "", desc: "Dump plugin + MCP configuration", value: "export" },
      { label: "Storage dir", hint: s.storageDir, desc: "Where plugin state lives", value: "storage" },
    ],
    onPick: (it) => {
      if (it.value === "export") {
        const exp = PL.exportConfig(STATE_DIR);
        const file = path.join(STATE_DIR, "plugins", "export-" + Date.now() + ".json");
        try { ADV.saveJson(file, exp); plOk("exported → " + file); } catch (e) { plErr("export failed: " + e.message); }
        return;
      }
      if (it.value === "autoUpdate" || it.value === "networkAccess") {
        const cur = PL.loadSettings(STATE_DIR)[it.value];
        const next = it.value === "autoUpdate" ? !cur : (cur === "allow" ? "deny" : "allow");
        PL.saveSettings(STATE_DIR, { [it.value]: next });
        note(it.value + " → " + next);
        return openPluginSettings();
      }
      const numeric = ["execTimeoutMs", "probeTimeoutMs"].includes(it.value);
      openInputOverlay("SETTING — " + it.value, numeric ? "milliseconds" : "value", String(it.value === "probeTimeoutMs" ? PL.loadSettings(STATE_DIR).mcp.probeTimeoutMs : PL.loadSettings(STATE_DIR)[it.value] ?? ""), (v) => {
        if (it.value === "probeTimeoutMs") PL.saveSettings(STATE_DIR, { mcp: { ...PL.loadSettings(STATE_DIR).mcp, probeTimeoutMs: Math.max(1000, parseInt(v, 10) || 6000) } });
        else if (it.value === "permFsWrite") PL.saveSettings(STATE_DIR, { permissionDefaults: { ...PL.loadSettings(STATE_DIR).permissionDefaults, "fs:write": ["allow", "ask", "deny"].includes(v) ? v : "ask" } });
        else if (numeric) PL.saveSettings(STATE_DIR, { [it.value]: Math.max(500, parseInt(v, 10) || 30000) });
        else if (it.value === "logLevel") PL.saveSettings(STATE_DIR, { logLevel: ["debug", "info", "warn", "error", "none"].includes(v) ? v : "info" });
        else PL.saveSettings(STATE_DIR, { [it.value]: v });
        note(it.value + " saved");
        openPluginSettings();
      });
    },
  });
}
function commandPlugins(arg) {
  const a = String(arg || "").trim();
  const [subRaw, ...rest] = a.split(/\s+/);
  const sub = (subRaw || "marketplace").toLowerCase();
  const name = rest.join(" ").trim();
  const find = (n) => PL.getPlugin(n) || PL.loadRegistry(STATE_DIR).plugins.map((r) => PL.getPlugin(r.id)).find((e) => e && (e.id === n || e.name.toLowerCase() === n.toLowerCase()));
  switch (sub) {
    case "marketplace": case "market": case "open": return openMarketplace();
    case "engine": case "raw": return openPluginsPager();
    case "list": case "ls": return openPluginList({ view: "installed" });
    case "search": {
      if (!name) return openPluginList({ view: "all" });
      const hits = PL.searchPlugins(name);
      if (!hits.length) return plErr("no plugins match: " + name);
      return openPicker({
        title: "SEARCH — " + name,
        subtitle: hits.length + " match(es)",
        items: hits.map((e) => ({ label: (e.icon || "◆") + " " + e.name, hint: plStatusOf(e).text, desc: e.desc.slice(0, 60), value: e })),
        onPick: (it) => pluginActions(it.value),
      });
    }
    case "info": case "show": {
      const e = find(name);
      if (!e) return plErr("unknown plugin: " + (name || "?"));
      return showPluginDetails(e);
    }
    case "install": {
      const e = find(name);
      if (!e) return plErr("unknown plugin: " + (name || "?"));
      if (/--force$|--allow-keys$/.test(name)) return void pluginAction("install", e);
      return pluginAction("install", e);
    }
    case "uninstall": case "remove": case "rm": {
      const e = find(name);
      if (!e) return plErr("unknown plugin: " + (name || "?"));
      return pluginAction("uninstall", e);
    }
    case "enable": case "disable": {
      const e = find(name);
      if (!e) return plErr("unknown plugin: " + (name || "?"));
      const rec = PL.getInstalled(STATE_DIR, e.id);
      if (!rec) return plErr("not installed: " + e.id);
      const r = PL.setEnabled(STATE_DIR, e.id, sub === "enable", { configPath: plCfg() });
      if (!r.ok) return plErr(r.error);
      refreshMcps();
      return plOk(e.name + " " + sub + "d");
    }
    case "update": {
      if (/all/i.test(name)) return commandPlugins("update-all");
      const e = find(name);
      if (!e) return plErr("unknown plugin: " + (name || "?"));
      const r = PL.updatePlugin(STATE_DIR, e.id, { configPath: plCfg() });
      if (!r.ok) return plErr("update failed" + (r.rolledBack ? " (rolled back)" : "") + ": " + r.error);
      refreshMcps();
      return plOk(r.upToDate ? e.name + " already current (v" + r.to + ")" : "updated " + e.name + " " + r.from + " → " + r.to);
    }
    case "update-all": case "upgrade": {
      const res = PL.updateAll(STATE_DIR, { configPath: plCfg() });
      const done = res.results.filter((r) => r.ok && !r.upToDate).length;
      const failed = res.results.filter((r) => !r.ok);
      refreshMcps();
      return failed.length ? plErr("update-all: " + done + " updated, " + failed.length + " failed — " + failed.map((f) => f.id).join(", ")) : plOk("update-all: " + done + " updated, rest current");
    }
    case "reload": {
      const r = PL.reloadPlugins(STATE_DIR);
      reloadConfig();
      return plOk("reloaded " + r.reloaded + " plugin config(s) + hot reloaded config");
    }
    case "doctor": {
      const h = PL.healthCheck(STATE_DIR, { configPath: plCfg() });
      const updates = PL.availableUpdates(STATE_DIR);
      const lines = ["PLUGIN DOCTOR", ""];
      for (const row of h.rows) lines.push((row.status === "ok" ? "  ok    " : row.status === "disabled" ? "  off   " : "  FAIL  ") + row.id.padEnd(24) + row.status + (row.detail ? " · " + row.detail : ""));
      lines.push("", "total " + h.rows.length + " · healthy " + h.rows.filter((r) => r.status === "ok").length + " · updates " + updates.length);
      const recov = PL.recoverInterrupted(STATE_DIR);
      if (recov.length) lines.push("recovery: " + recov.map((r) => r.id + "→" + r.action).join(", "));
      lines.push(h.ok ? "\nAll checks passed." : "\nRun /plugins repair <name> for broken entries.");
      return openPager("PLUGINS — DOCTOR", lines.join("\n"));
    }
    case "permissions": {
      const reg = PL.loadRegistry(STATE_DIR);
      if (!reg.plugins.length) return plErr("no plugins installed");
      return openPicker({
        title: "PLUGIN PERMISSIONS",
        subtitle: "pick a plugin to edit decisions",
        items: reg.plugins.map((r) => ({ label: r.name, hint: (r.perms || []).join(","), desc: Object.entries(r.decisions || {}).map(([k, v]) => k + "=" + v).join(" ") || "defaults", value: r.id })),
        onPick: (it) => {
          const e = PL.getPlugin(it.value);
          if (e) showPluginPerms(e);
        },
      });
    }
    case "logs": {
      if (!name) return plErr("usage: /plugins logs <name>");
      const logs = PL.readPluginLogs(STATE_DIR, name, 80);
      return openPager("LOGS — " + name, logs.length ? logs.map((l) => new Date(l.ts).toLocaleTimeString() + " [" + l.level + "] " + l.msg).join("\n") : "no log entries");
    }
    case "config": {
      if (!name) return plErr("usage: /plugins config <name>");
      const rec = PL.getInstalled(STATE_DIR, name);
      if (!rec) return plErr("not installed: " + name);
      return openPager("CONFIG — " + name, JSON.stringify(rec.config || {}, null, 2));
    }
    case "create": {
      if (!name) return plErr("usage: /plugins create <name>");
      return openInputOverlay("CREATE PLUGIN — " + name, "manifest JSON: {\"kind\":\"skill\",\"desc\":\"...\",\"perms\":[\"fs:read\"]}", '{"kind":"skill","desc":"","perms":["fs:read"]}', (v) => {
        let manifest;
        try { manifest = JSON.parse(v); } catch (e) { return plErr("invalid JSON: " + e.message); }
        const entry = { id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"), name, version: manifest.version || "1.0.0", category: manifest.category || "developer", kind: manifest.kind || "skill", desc: manifest.desc || "", author: manifest.author || "local", perms: manifest.perms || ["fs:read"], deps: manifest.deps || [], compat: "node>=22", changelog: ["created locally"], spec: manifest.spec || null, icon: "✚" };
        const v2 = PL.validateManifest(entry);
        if (!v2.ok) return plErr("manifest invalid: " + v2.errors.join(", "));
        PL.CATALOG.push(entry);
        const r = PL.installPlugin(STATE_DIR, entry.id, { configPath: plCfg(), skillRoot: manifest.skillRoot });
        if (!r.ok) return plErr("install failed: " + r.error);
        plOk("created + installed " + name + " (session catalog)");
      });
    }
    case "repositories": case "repos": return openRepositories();
    case "dependencies": case "deps": {
      const e = find(name);
      if (!e) return plErr("unknown plugin: " + (name || "?"));
      return pluginAction("deps", e);
    }
    case "repair": {
      const e = find(name);
      if (!e) return plErr("unknown plugin: " + (name || "?"));
      return pluginAction("repair", e);
    }
    default:
      return openMarketplace();
  }
}

// ---------------------------------------------------------- MCP manager ---
function mcpList() { return PL.listMcpServers(plCfg()); }
function openMcpManager() {
  const servers = mcpList();
  const items = servers.map((srv) => ({
    label: (srv.enabled ? "● " : "○ ") + srv.name,
    hint: srv.type === "remote" ? "http" : "stdio",
    desc: (srv.url || srv.command.join(" ")).slice(0, 60),
    value: srv,
  }));
  items.push({ label: "＋ ADD SERVER", hint: "stdio|http", desc: "name npx -y pkg   ·   name --url https://…", value: "__add__" });
  openPicker({
    title: "MCP MANAGER",
    subtitle: servers.length + " server(s) · " + servers.filter((s) => s.enabled).length + " enabled",
    items,
    onPick: (it) => {
      if (it.value === "__add__") return mcpAddFlow();
      openMcpMenu(it.value);
    },
  });
}
function mcpAddFlow() {
  openInputOverlay("ADD MCP SERVER", "stdio: <name> <command...>   ·   http: <name> --url <url> [--header k=v] [--env K=V]", "", (v) => {
    const raw = String(v || "").trim();
    if (!raw) return plErr("usage: <name> <command...> or <name> --url <url>");
    const parts = raw.split(/\s+/);
    const name = parts.shift();
    if (parts[0] === "--url") {
      const url = parts[1];
      const headers = {};
      for (let i = 2; i < parts.length; i++) if (parts[i] === "--header" && parts[i + 1]) { const [k, ...val] = parts[++i].split("="); headers[k] = val.join("="); }
      const r = PL.addMcpServer(plCfg(), { name, type: "remote", url, headers, enabled: true });
      if (!r.ok) return plErr(r.error);
      refreshMcps();
      plOk("mcp server added: " + name + " (http)");
      return openMcpManager();
    }
    const env = {};
    const cmd = [];
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === "--env" && parts[i + 1]) { const [k, ...val] = parts[++i].split("="); env[k] = val.join("="); }
      else cmd.push(parts[i]);
    }
    if (!cmd.length) return plErr("no command given");
    const r = PL.addMcpServer(plCfg(), { name, type: "local", command: cmd, env, enabled: true });
    if (!r.ok) return plErr(r.error);
    refreshMcps();
    plOk("mcp server added: " + name + " (stdio: " + cmd.join(" ") + ")");
    openMcpManager();
  });
}
function openMcpMenu(srv) {
  const cfg = plCfg();
  openPicker({
    title: "MCP — " + srv.name,
    subtitle: (srv.enabled ? "enabled" : "disabled") + " · " + srv.type,
    items: [
      { label: srv.enabled ? "Disconnect / disable" : "Connect / enable", hint: "", desc: "Toggles the server in opencode.json", value: "toggle" },
      { label: "Restart", hint: "", desc: "Disable → enable (fresh spawn next turn)", value: "restart" },
      { label: "List tools", hint: "", desc: "Live MCP handshake: tools/list", value: "tools" },
      { label: "List resources", hint: "", desc: "Live MCP handshake: resources/list", value: "resources" },
      { label: "List prompts", hint: "", desc: "Live MCP handshake: prompts/list", value: "prompts" },
      { label: "Configure env", hint: Object.keys(srv.env || {}).length + " var(s)", desc: "Set server environment variables", value: "env" },
      { label: "Configure auth headers", hint: Object.keys(srv.headers || {}).length + " header(s)", desc: "Authorization / API key headers", value: "headers" },
      { label: "OAuth login", hint: "", desc: "engine mcp auth for remote servers", value: "auth" },
      { label: "Logs", hint: "", desc: "Plugin event log for this server", value: "logs" },
      { label: "Remove", hint: "", desc: "Delete from configuration", value: "remove" },
    ],
    onPick: (it) => mcpAction(it.value, srv, cfg),
  });
}
function mcpAction(value, srv, cfg) {
  if (state.overlay) state.overlay = null;
  if (value === "toggle" || value === "restart") {
    const target = value === "restart" ? false : !srv.enabled;
    const r = PL.setMcpEnabled(cfg, srv.name, target);
    if (!r.ok) return plErr(r.error);
    if (value === "restart") setTimeout(() => PL.setMcpEnabled(cfg, srv.name, true), 150);
    refreshMcps();
    plOk(srv.name + " → " + (value === "restart" ? "restarting (enabled again)" : target ? "connected" : "disconnected"));
    invalidate();
    return;
  }
  if (value === "remove") {
    return openConfirm("REMOVE MCP SERVER?", srv.name + "\n\n" + (srv.url || srv.command.join(" ")), () => {
      const r = PL.removeMcpServer(cfg, srv.name);
      if (!r.ok) return plErr(r.error);
      refreshMcps();
      plOk("mcp server removed: " + srv.name);
      invalidate();
    });
  }
  if (value === "env" || value === "headers") {
    return openInputOverlay((value === "env" ? "ENV" : "HEADERS") + " — " + srv.name,
      "comma separated K=V", Object.entries(value === "env" ? srv.env || {} : srv.headers || {}).map(([k, v2]) => k + "=" + v2).join(", "),
      (v) => {
        const patch = {};
        for (const pair of String(v || "").split(",")) {
          const idx = pair.indexOf("=");
          if (idx > 0) patch[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
        }
        const r = value === "env" ? PL.setMcpEnv(cfg, srv.name, patch) : PL.setMcpHeaders(cfg, srv.name, patch);
        if (!r.ok) return plErr(r.error);
        refreshMcps();
        plOk(srv.name + " " + value + " updated");
        openMcpManager();
      });
  }
  if (value === "auth") {
    const r = runEngineText(["mcp", "auth", srv.name], 15000);
    return openPager("MCP AUTH — " + srv.name, (r.out || r.err || "").trim() || "no auth flow available for this server");
  }
  if (value === "logs") {
    const logs = PL.readPluginLogs(STATE_DIR, srv.name, 80);
    const events = PL.readEvents(STATE_DIR, 60).filter((e) => e.id === srv.name);
    const body = [
      ...logs.map((l) => new Date(l.ts).toLocaleTimeString() + " [" + l.level + "] " + l.msg),
      ...events.map((e) => new Date(e.ts).toLocaleTimeString() + " event " + e.type),
    ].join("\n");
    return openPager("MCP LOGS — " + srv.name, body || "no log entries yet — /mcps tools will log a probe");
  }
  if (value === "tools" || value === "resources" || value === "prompts") {
    note("probing " + srv.name + " (" + value + ")…");
    const probeSrv = { type: srv.type === "remote" ? "remote" : "local", url: srv.url, command: srv.command, env: srv.env, headers: srv.headers };
    PL.probeMcp(probeSrv, value === "resources" ? "resources" : value === "prompts" ? "prompts" : "tools", { timeout: PL.loadSettings(STATE_DIR).mcp.probeTimeoutMs })
      .then((res) => {
        if (!res.ok) {
          PL.appendPluginLog(STATE_DIR, srv.name, "error", value + " probe failed: " + res.error);
          plErr(srv.name + " " + value + " probe failed: " + res.error);
        } else {
          PL.appendPluginLog(STATE_DIR, srv.name, "info", value + " probe ok: " + res.items.length + " item(s)");
          openPager("MCP " + value.toUpperCase() + " — " + srv.name,
            res.items.length ? res.items.map((t, i) => String(i + 1).padStart(3) + "  " + t.name + (t.description ? "\n      " + t.description : "")).join("\n") : "server reported no " + value);
        }
        invalidate();
      });
    return;
  }
}
function commandMcps(arg) {
  const a = String(arg || "").trim();
  const [subRaw, ...rest] = a.split(/\s+/);
  const sub = (subRaw || "list").toLowerCase();
  const name = rest.join(" ").trim();
  const cfg = plCfg();
  const find = (n) => mcpList().find((s) => s.name === n);
  switch (sub) {
    case "raw": return openMcpsPager();
    case "list": case "ls": {
      const r = runEngineText(["mcp", "list"], 6000);
      refreshMcps();
      const ours = mcpList();
      const body = [
        (r.out || r.err || "").trim(),
        "",
        "CONFIGURED (" + ours.length + ")",
        ...ours.map((s) => "  " + (s.enabled ? "●" : "○") + " " + s.name.padEnd(22) + (s.type === "remote" ? s.url : s.command.join(" "))),
      ].join("\n");
      return openPager("MCP SERVERS", body.trim());
    }
    case "add": return a ? mcpAddFromArg(name) : mcpAddFlow();
    case "remove": case "rm": case "delete": {
      const srv = find(name);
      if (!srv) return plErr("server not found: " + (name || "?"));
      return mcpAction("remove", srv, cfg);
    }
    case "enable": case "connect": case "disable": case "disconnect": {
      const srv = find(name);
      if (!srv) return plErr("server not found: " + (name || "?"));
      const target = sub === "enable" || sub === "connect";
      const r = PL.setMcpEnabled(cfg, srv.name, target);
      if (!r.ok) return plErr(r.error);
      refreshMcps();
      return plOk(srv.name + " → " + (target ? "connected" : "disconnected"));
    }
    case "restart": {
      const srv = find(name);
      if (!srv) return plErr("server not found: " + (name || "?"));
      PL.setMcpEnabled(cfg, srv.name, false);
      setTimeout(() => { PL.setMcpEnabled(cfg, srv.name, true); refreshMcps(); }, 150);
      return plOk(srv.name + " restarting (re-enabled for next turn)");
    }
    case "tools": case "resources": case "prompts": {
      const srv = find(name);
      if (!srv) return plErr("server not found: " + (name || "?"));
      return mcpAction(sub, srv, cfg);
    }
    case "logs": {
      const srv = find(name);
      if (!srv) return plErr("server not found: " + (name || "?"));
      return mcpAction("logs", srv, cfg);
    }
    case "env": case "config": case "auth": {
      const srv = find(name);
      if (!srv) return plErr("server not found: " + (name || "?"));
      return mcpAction(sub === "config" ? "env" : sub, srv, cfg);
    }
    case "status": {
      const ours = mcpList();
      return openPager("MCP STATUS", ours.length ? ours.map((s) => (s.enabled ? "● " : "○ ") + s.name.padEnd(22) + s.type + (s.url ? " · " + s.url : "")).join("\n") : "no MCP servers configured");
    }
    default: return openMcpManager();
  }
}
function mcpAddFromArg(str) {
  const parts = String(str || "").trim().split(/\s+/);
  if (parts.length < 2) return plErr("usage: /mcps add <name> <command...> | <name> --url <url>");
  const name = parts.shift();
  if (parts[0] === "--url") {
    const r = PL.addMcpServer(plCfg(), { name, type: "remote", url: parts[1], enabled: true });
    if (!r.ok) return plErr(r.error);
    refreshMcps();
    return plOk("mcp server added: " + name);
  }
  const r = PL.addMcpServer(plCfg(), { name, type: "local", command: parts, enabled: true });
  if (!r.ok) return plErr(r.error);
  refreshMcps();
  return plOk("mcp server added: " + name + " → " + parts.join(" "));
}

// --------------------------------------------------------- skills manager ---
function skillRootFor(name) {
  const roots = PL.skillRoots(state.cwd);
  for (const r of roots) if (fs.existsSync(path.join(r, name, "SKILL.md"))) return r;
  return roots[3];
}
function openSkillsManager() {
  const skills = PL.discoverSkills({ cwd: state.cwd });
  const items = skills.map((sk) => ({
    label: (sk.disabled ? "○ " : "● ") + sk.name,
    hint: "v" + sk.version,
    desc: (sk.desc || "").slice(0, 60),
    value: sk,
  }));
  items.push({ label: "＋ INSTALL SKILL", hint: "scaffold", desc: "Create a new SKILL.md", value: "__install__" });
  items.push({ label: "⌕ SEARCH CATALOG", hint: String(PL.CATALOG.filter((p) => p.kind === "skill").length), desc: "Catalog skills not yet installed", value: "__catalog__" });
  openPicker({
    title: "SKILLS MANAGER",
    subtitle: skills.length + " skill(s) · " + skills.filter((s) => !s.disabled).length + " active",
    items,
    onPick: (it) => {
      if (it.value === "__install__") return skillInstallFlow();
      if (it.value === "__catalog__") return openSkillCatalog();
      openSkillMenu(it.value);
    },
  });
}
function openSkillMenu(sk) {
  openPicker({
    title: "SKILL — " + sk.name,
    subtitle: "v" + sk.version + (sk.disabled ? " · disabled" : " · active"),
    items: [
      { label: "Info / docs", hint: "", desc: "Show SKILL.md content", value: "info" },
      { label: sk.disabled ? "Enable" : "Disable", hint: "", desc: "Toggle skill activation", value: "toggle" },
      { label: "Use in prompt", hint: "@" + sk.name, desc: "Insert @mention into composer", value: "use" },
      { label: "Uninstall", hint: "", desc: "Delete the skill directory", value: "uninstall" },
    ],
    onPick: (it) => {
      if (state.overlay) state.overlay = null;
      if (it.value === "info") {
        const info = PL.skillInfo({ cwd: state.cwd, name: sk.name });
        return openPager("SKILL — " + sk.name, (info && info.docs) || sk.desc || "no docs");
      }
      if (it.value === "toggle") {
        const r = PL.setSkillEnabled({ cwd: state.cwd, name: sk.name, enabled: !!sk.disabled });
        if (!r.ok) return plErr(r.error);
        note(sk.name + " → " + (r.enabled ? "enabled" : "disabled"));
        return openSkillsManager();
      }
      if (it.value === "use") {
        insertText("@" + sk.name + " ");
        note("skill @" + sk.name + " added to prompt");
        return;
      }
      if (it.value === "uninstall") {
        return openConfirm("UNINSTALL SKILL?", sk.name + "\n\n" + sk.path, () => {
          const r = PL.uninstallSkill({ cwd: state.cwd, name: sk.name, force: true });
          if (!r.ok) return plErr(r.error);
          plOk("skill removed: " + sk.name);
          openSkillsManager();
        });
      }
    },
  });
}
function openSkillCatalog() {
  const installed = new Set(PL.discoverSkills({ cwd: state.cwd }).map((s) => s.name.toLowerCase()));
  const list = PL.CATALOG.filter((p) => p.kind === "skill");
  openPicker({
    title: "SKILL CATALOG",
    subtitle: list.length + " catalog skill(s)",
    items: list.map((e) => ({ label: (e.icon || "◆") + " " + e.name, hint: installed.has(e.name.toLowerCase()) ? "installed" : "install", desc: e.desc.slice(0, 60), value: e })),
    onPick: (it) => pluginActions(it.value),
  });
}
function skillInstallFlow() {
  openInputOverlay("INSTALL SKILL", "format: <name> :: <description>", "", (v) => {
    const [nm, ...d] = String(v || "").split("::");
    if (!nm || !nm.trim()) return plErr("usage: <name> :: <description>");
    const r = PL.installSkill({ name: nm.trim(), desc: d.join("::").trim() || ("skill: " + nm.trim()), cwd: state.cwd, stateDir: STATE_DIR });
    if (!r.ok) return plErr(r.error);
    plOk("skill installed → " + r.path);
    openSkillsManager();
  });
}
function commandSkills(arg) {
  const a = String(arg || "").trim();
  const [subRaw, ...rest] = a.split(/\s+/);
  const sub = (subRaw || "list").toLowerCase();
  const name = rest.join(" ").trim();
  const roots = { cwd: state.cwd };
  const find = (n) => PL.discoverSkills(roots).find((s) => s.name.toLowerCase() === n.toLowerCase() || s.name === n);
  switch (sub) {
    case "list": case "ls": case "browse": return openSkillsManager();
    case "picker": return openSkillsPicker();
    case "search": {
      if (!name) return openSkillsManager();
      const hits = PL.searchSkills(name, roots);
      const catHits = PL.CATALOG.filter((p) => p.kind === "skill" && (p.name + " " + p.desc).toLowerCase().includes(name.toLowerCase()));
      const items = hits.map((s) => ({ label: s.name, hint: s.disabled ? "disabled" : "active", desc: (s.desc || "").slice(0, 60), value: { type: "local", s } }))
        .concat(catHits.filter((c) => !hits.some((h) => h.name.toLowerCase() === c.name.toLowerCase())).map((c) => ({ label: c.name, hint: "catalog", desc: c.desc.slice(0, 60), value: { type: "catalog", c } })));
      if (!items.length) return plErr("no skills match: " + name);
      return openPicker({
        title: "SKILL SEARCH — " + name,
        subtitle: items.length + " match(es)",
        items,
        onPick: (it) => it.value.type === "local" ? openSkillMenu(it.value.s) : pluginActions(it.value.c),
      });
    }
    case "install": {
      if (!name) return plErr("usage: /skills install <name>");
      const cat = PL.getPlugin(name);
      if (cat && cat.kind === "skill") return pluginAction("install", cat);
      const r = PL.installSkill({ name, cwd: state.cwd, stateDir: STATE_DIR, desc: "skill: " + name });
      if (!r.ok) return plErr(r.error);
      return plOk("skill installed → " + r.path);
    }
    case "uninstall": case "remove": case "rm": {
      const r = PL.uninstallSkill({ ...roots, name, force: true });
      if (!r.ok) return plErr(r.error);
      return plOk("skill removed: " + r.name);
    }
    case "enable": case "disable": {
      const r = PL.setSkillEnabled({ ...roots, name, enabled: sub === "enable" });
      if (!r.ok) return plErr(r.error);
      return plOk(r.name + " " + sub + "d");
    }
    case "info": case "show": {
      const info = PL.skillInfo({ ...roots, name });
      if (!info) return plErr("skill not found: " + (name || "?"));
      return openPager("SKILL — " + info.name, "path      " + info.path + "\nversion   " + info.version + "\nstatus    " + (info.disabled ? "disabled" : "active") + "\ndesc      " + info.desc + "\n\n" + info.docs);
    }
    default: return openSkillsManager();
  }
}

// -------------------------------------------------------- advanced engine ---
let lastRecoverySave = 0;
function saveRecoveryState(force) {
  const now = Date.now();
  if (!force && now - lastRecoverySave < 700) return;
  lastRecoverySave = now;
  try {
    ADV.saveJson(path.join(STATE_DIR, "recovery.json"), {
      ts: now, cwd: state.cwd, sessionID: state.sessionID, sessionTitle: state.sessionTitle,
      sessionPinned: state.sessionPinned, turns: state.turns, toolCount: state.toolCount,
      items: state.items.slice(-120), goal: state.goal || null,
    });
  } catch {}
}
function refreshTasks() {
  state.tasks = ADV.loadTasks(STATE_DIR).tasks;
}
function recoverTasksOnBoot() {
  refreshTasks();
  for (const t of state.tasks) {
    if (t.status === "running" || t.status === "queued") {
      ADV.updateTask(STATE_DIR, t.id, { status: "interrupted", updatedAt: Date.now() });
    }
  }
  refreshTasks();
}
function recoverTranscriptOnBoot() {
  try {
    const rec = ADV.loadJson(path.join(STATE_DIR, "recovery.json"), null);
    if (!rec || path.resolve(rec.cwd || "") !== path.resolve(state.cwd)) return false;
    if (!Array.isArray(rec.items) || !rec.items.length) return false;
    if (state.sessionID && state.items.length) return false;
    state.sessionID = rec.sessionID || null;
    state.sessionTitle = rec.sessionTitle || "";
    state.sessionPinned = rec.sessionPinned || "";
    state.items = rec.items.slice(-120);
    state.turns = rec.turns || 0;
    state.toolCount = rec.toolCount || 0;
    state.goal = rec.goal || null;
    addItem({ kind: "system", text: "crash recovery — restored " + state.items.length + " block(s) from local snapshot." });
    return true;
  } catch { return false; }
}
function memoryContextFor(text) {
  try {
    const facts = ADV.loadMemory(STATE_DIR, state.cwd).facts;
    if (!facts.length) return "";
    const q = String(text || "").toLowerCase();
    const scored = facts.map((f) => {
      const words = f.text.toLowerCase().split(/\W+/).filter((w) => w.length > 3);
      const hits = words.filter((w) => q.includes(w)).length;
      return { f, hits };
    }).sort((a, b) => b.hits - a.hits || b.f.ts - a.f.ts).slice(0, 6).map((x) => x.f.text);
    if (!scored.length) return "";
    return "\n\n[Persistent project memory — relevant facts]\n- " + scored.join("\n- ");
  } catch { return ""; }
}
function augmentPromptWithMemory(text) { return String(text || "") + memoryContextFor(text); }
function parseEngineText(stdout) {
  let out = "";
  for (const line of String(stdout || "").split("\n")) {
    if (!line.trim()) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    const p = ev.part || {};
    if ((ev.type === "text" || p.type === "text") && typeof p.text === "string") out += p.text;
  }
  return sanitize(out.trim());
}
function commandAuto(arg) {
  const prompt = String(arg || "").trim();
  if (!prompt) {
    state.autoMode = !state.autoMode;
    savePrefs(); invalidate();
    note("autonomous mode " + (state.autoMode ? "on — /auto <goal> launches" : "off"));
    return;
  }
  state.autoMode = true; savePrefs();
  const wrapped = "[AUTONOMOUS AGENT MODE]\nGoal: " + prompt +
    "\nWork autonomously: inspect the workspace, break the goal into steps, execute with tools, verify every result, recover from errors, and finish with a concise report. Ask nothing unless the action is destructive or blocked.";
  submitPrompt(wrapped);
  addItem({ kind: "system", text: "◈ autonomous agent launched — /tasks shows background work." });
}
function commandRouter(arg) {
  const a = String(arg || "").trim().toLowerCase();
  if (!a) {
    return openPager("MODEL ROUTER",
      "router       " + state.routerMode + "\n" +
      "capability   " + activeSlotDisplay() + " · " + activeSlot().cap + "\n\n" +
      "Auto routing picks the best capability slot for each prompt:\n" +
      "  vision / image / screenshot → MUSE\n" +
      "  long context / whole repo → SENATE\n" +
      "  deep reasoning / debug → ORACLE\n" +
      "  quick / short replies → COURIER\n" +
      "  default drafting → SCRIBE\n\n" +
      "/router auto · /router manual · /benchmark [--live]");
  }
  if (a !== "auto" && a !== "manual") { addItem({ kind: "error", text: "router mode — auto or manual" }); return; }
  state.routerMode = a; savePrefs(); invalidate();
  note("router → " + a);
}
function benchmarkSlotsLive() {
  const bin = engineBin();
  if (!bin) return [];
  const rows = [];
  for (let i = 0; i < SLOTS.length; i++) {
    const t0 = Date.now();
    let ok = false, chars = 0, err = "";
    try {
      const r = spawnSync(bin, ["run", "--format", "json", "--auto", "--model", SLOTS[i].model, "--agent", "plan", "Reply with OK only."], { cwd: state.cwd, env: engineEnv(), encoding: "utf8", timeout: 12000, maxBuffer: 4 * 1024 * 1024 });
      const text = parseEngineText(r.stdout || "");
      ok = r.status === 0 && !!(text || (r.stdout || "").trim());
      chars = text.length;
      if (!ok) err = sanitize((r.stderr || r.stdout || "").trim().split("\n").filter(Boolean).pop() || "failed").slice(0, 80);
    } catch (e) { err = String(e && e.message || e).slice(0, 80); }
    rows.push({ slot: slotDisplay(i), cap: SLOTS[i].cap, ms: Date.now() - t0, ok, chars, err, at: Date.now() });
  }
  state.lastBenchmark = { ts: Date.now(), rows };
  savePrefs();
  return rows;
}
function commandBenchmark(arg) {
  const live = /--live|live/i.test(String(arg || ""));
  let rows = state.lastBenchmark && Array.isArray(state.lastBenchmark.rows) ? state.lastBenchmark.rows : null;
  if (live) { note("benchmarking slots — live probe…"); rows = benchmarkSlotsLive(); }
  const lines = ["CAPABILITY SLOT COMPARISON", ""];
  if (rows && rows.length) {
    for (const r of rows) {
      lines.push(r.slot.padEnd(8) + r.cap.padEnd(20) + (r.ok ? "ok" : "fail").padEnd(6) + String(r.ms).padStart(6) + " ms" + (r.err ? "  " + r.err : ""));
    }
    lines.push("", "measured " + new Date(state.lastBenchmark.ts).toLocaleString());
  } else {
    for (let i = 0; i < SLOTS.length; i++) lines.push(slotDisplay(i).padEnd(8) + SLOTS[i].cap.padEnd(20) + SLOTS[i].tag);
    lines.push("", "No live sample yet — run /benchmark --live (uses one tiny probe per slot).");
  }
  lines.push("", "Cost is tracked by /cost · routing by /router.");
  openPager("BENCHMARK", lines.join("\n"));
}
function commandMemory(arg) {
  const a = String(arg || "").trim();
  const parts = a.split(/\s+/);
  const sub = (parts.shift() || "").toLowerCase();
  if (!sub || sub === "list") {
    const facts = ADV.loadMemory(STATE_DIR, state.cwd).facts;
    const rules = ADV.loadRules(STATE_DIR, state.cwd).rules;
    const lines = facts.length ? facts.map((f) => "• " + f.text + (f.tags && f.tags.length ? "  [" + f.tags.join(",") + "]" : "")) : ["(no project memory yet)"];
    if (rules.length) lines.push("", "LEARNED RULES", ...rules.map((r) => "• " + r.signature + (r.fix ? " → " + r.fix : "") + "  ×" + (r.count || 1)));
    openPager("PROJECT MEMORY — " + path.basename(state.cwd), lines.join("\n") + "\n\n/memory add <fact> · /memory search <q> · /memory clear");
    return;
  }
  if (sub === "add") {
    const fact = parts.join(" ").trim();
    if (!fact) { addItem({ kind: "error", text: "usage: /memory add <fact>" }); return; }
    ADV.addMemory(STATE_DIR, state.cwd, fact);
    addItem({ kind: "system", text: "memory saved — " + fact.slice(0, 90) });
    return;
  }
  if (sub === "search") {
    const q = parts.join(" ").trim();
    const facts = ADV.searchMemory(STATE_DIR, state.cwd, q);
    openPager("MEMORY SEARCH — " + (q || "all"), facts.length ? facts.map((f) => "• " + f.text).join("\n") : "no matching memories");
    return;
  }
  if (sub === "clear") {
    ADV.clearMemory(STATE_DIR, state.cwd);
    addItem({ kind: "system", text: "project memory cleared." });
    return;
  }
  addItem({ kind: "error", text: "usage: /memory [list|add|search|clear]" });
}
function commandContext(arg) {
  const a = String(arg || "").trim().toLowerCase();
  const tokens = ADV.estimateTokens(state.items);
  if (a === "compact") {
    const res = ADV.trimContext(state.items, { maxItems: 40 });
    state.items = res.items;
    state.blocks.clear();
    state.scroll = 0;
    saveRecoveryState(true);
    invalidate();
    note("context compacted — " + res.removed + " block(s) trimmed");
    return;
  }
  if (a === "clear") {
    state.items = []; state.blocks.clear(); state.scroll = 0; saveRecoveryState(true); invalidate();
    note("context cleared");
    return;
  }
  const budget = state.busy ? 128000 : 200000;
  const pct = Math.min(100, Math.round((tokens / budget) * 100));
  openPager("CONTEXT MANAGER",
    "items        " + state.items.length + "\n" +
    "est. tokens  " + tokens.toLocaleString() + "\n" +
    "window       " + budget.toLocaleString() + " · " + pct + "% used\n" +
    "turns        " + state.turns + " · tools " + state.toolCount + "\n" +
    "recovery     " + (fs.existsSync(path.join(STATE_DIR, "recovery.json")) ? "saved" : "not yet") + "\n\n" +
    "Auto recovery preserves recent work after compaction.\n" +
    "/context compact · /context clear · /compact");
}
function commandQueue(arg) {
  const a = String(arg || "").trim();
  if (!a || /^list$/i.test(a)) {
    refreshTasks();
    const active = state.tasks.filter((t) => t.status === "running" || t.status === "queued");
    openPager("BACKGROUND TASK QUEUE",
      (state.tasks.length ? state.tasks.map((t) => "  " + t.id + "  " + String(t.status).padEnd(11) + (t.prompt || "").slice(0, 70)).join("\n") : "(no background tasks)") + "\n\n" +
      "active " + active.length + " · follow-ups queued " + state.queue.length + "\n" +
      "/queue <prompt> launches background · /tasks inspect · /tasks cancel <id>");
    return;
  }
  if (/^clear$/i.test(a)) {
    for (const t of state.tasks) if (t.status !== "running") ADV.updateTask(STATE_DIR, t.id, { status: "cleared" });
    refreshTasks(); addItem({ kind: "system", text: "background queue cleared." });
    return;
  }
  startBackgroundTask(a);
}
function startBackgroundTask(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return;
  const bin = engineBin();
  if (!bin) { addItem({ kind: "error", text: "engine binary missing" }); return; }
  const slot = activeSlot(), mode = activeMode();
  const task = ADV.addTask(STATE_DIR, { prompt: text, cwd: state.cwd, status: "running", started: Date.now(), slot: slotDisplay(state.slotIdx), mode: mode.id });
  refreshTasks();
  const args = ["run", "--format", "json", "--thinking", "--auto", "--model", slot.model, "--agent", mode.id, text];
  let child;
  try { child = spawn(bin, args, { cwd: state.cwd, env: engineEnv(), stdio: ["ignore", "pipe", "pipe"] }); }
  catch (err) {
    ADV.updateTask(STATE_DIR, task.id, { status: "failed", error: String(err && err.message || err) });
    refreshTasks(); addItem({ kind: "error", text: "background task failed to start: " + task.id });
    return;
  }
  state.bgChildren.set(task.id, child);
  let out = "", errBuf = "";
  child.stdout.on("data", (c) => { out = (out + c.toString("utf8")).slice(-512 * 1024); });
  child.stderr.on("data", (c) => { errBuf = (errBuf + c.toString("utf8")).slice(-16 * 1024); });
  child.on("error", (err) => { errBuf += "\n" + String(err && err.message || err); });
  child.on("close", (code, signal) => {
    state.bgChildren.delete(task.id);
    const result = parseEngineText(out);
    const status = signal ? "cancelled" : code === 0 ? "completed" : "failed";
    ADV.updateTask(STATE_DIR, task.id, { status, exit: code, finished: Date.now(), result: result.slice(-4000), error: sanitize((errBuf || "").trim()).slice(-1000) });
    refreshTasks();
    addItem({ kind: status === "completed" ? "system" : "error", text: "◈ background task " + task.id + " " + status + " — " + text.split(/\s+/).slice(0, 8).join(" ") });
    invalidate();
  });
  addItem({ kind: "system", text: "◈ background task " + task.id + " started — /tasks to inspect." });
  note("background task " + task.id + " running");
}
function commandTasks(arg) {
  refreshTasks();
  const a = String(arg || "").trim();
  if (a) {
    const [sub, id] = a.split(/\s+/);
    const task = state.tasks.find((t) => t.id === id);
    if (!task) { addItem({ kind: "error", text: "unknown task id: " + (id || "") }); return; }
    if (/^cancel$/i.test(sub)) {
      const ch = state.bgChildren.get(id);
      if (ch) { try { ch.kill("SIGTERM"); } catch {} }
      ADV.updateTask(STATE_DIR, id, { status: "cancelled", finished: Date.now() });
      refreshTasks(); addItem({ kind: "system", text: "task " + id + " cancelled." });
      return;
    }
    if (/^(retry|resume|rerun)$/i.test(sub)) {
      if (task.prompt) { startBackgroundTask(task.prompt); addItem({ kind: "system", text: "task " + id + " relaunched." }); }
      return;
    }
    if (/^(show|info|log|result)$/i.test(sub)) {
      openPager("TASK " + task.id,
        "status    " + task.status + "\n" +
        "slot      " + (task.slot || "—") + "\n" +
        "cwd       " + (task.cwd || "—") + "\n" +
        "prompt    " + task.prompt + "\n\n" +
        (task.error ? "ERROR\n" + task.error + "\n\n" : "") +
        (task.result || "(no result yet)"));
      return;
    }
  }
  if (!state.tasks.length) { addItem({ kind: "system", text: "no background tasks — /queue <prompt> launches one." }); return; }
  const lines = state.tasks.slice().reverse().map((t) => {
    const dur = t.finished && t.started ? " · " + fmtDur(t.finished - t.started) : (t.started ? " · " + fmtDur(Date.now() - t.started) : "");
    return t.id + "  " + String(t.status).padEnd(11) + (t.slot || "").padEnd(8) + dur + "\n    " + sanitize(String(t.prompt || "").slice(0, 100)) + (t.result ? "\n    ↳ " + sanitize(t.result.split("\n")[0].slice(0, 100)) : "");
  });
  openPager("AGENT TASKS", lines.join("\n\n") + "\n\n/tasks show <id> · /tasks cancel <id> · /tasks retry <id>");
}
function commandProcess() {
  const rows = ADV.listProcesses(25);
  const lines = rows.length ? rows.map((p) => p.pid.padStart(7) + "  cpu " + String(p.cpu).padStart(5) + "%  mem " + String(p.mem).padStart(5) + "%  " + String(p.elapsed).padStart(9) + "  " + p.name) : ["process list unavailable"];
  openPager("PROCESS MONITOR", lines.join("\n"));
}
function commandPorts() {
  const rows = ADV.listPorts();
  const lines = rows.length ? rows.map((p) => p.local.padEnd(26) + " " + p.peer.padEnd(26) + " " + (p.proc || "")) : ["no listening ports found"];
  openPager("PORT MONITOR", lines.join("\n"));
}
function commandBackup(arg) {
  const r = ADV.createBackup(STATE_DIR, state.cwd, arg || "manual");
  if (!r.ok) { addItem({ kind: "error", text: "backup failed: " + r.error }); return; }
  addItem({ kind: "system", text: "backup created — " + r.backup.id + " · " + ADV.humanBytes(r.backup.size) + " · /restore to rewind." });
}
function commandRestore(arg) {
  const list = ADV.listBackups(STATE_DIR, state.cwd);
  if (!list.length) { addItem({ kind: "system", text: "no backups yet — /backup creates one." }); return; }
  if (!arg) {
    openPicker({
      title: "RESTORE BACKUP",
      subtitle: "Pick a backup to extract over this workspace",
      items: list.map((b) => ({ label: b.name + " · " + new Date(b.ts).toLocaleString(), hint: ADV.humanBytes(b.size), desc: b.id, value: b })),
      onPick: (it) => confirmRestoreBackup(it.value),
    });
    return;
  }
  const b = /^latest$/i.test(arg) ? list[0] : list.find((x) => x.id === arg || x.name === arg);
  if (!b) { addItem({ kind: "error", text: "backup not found: " + arg }); return; }
  confirmRestoreBackup(b);
}
function confirmRestoreBackup(b) {
  openConfirm("RESTORE BACKUP?",
    "Backup: " + b.name + "\nCreated: " + new Date(b.ts).toLocaleString() + "\nSize: " + ADV.humanBytes(b.size) +
    "\n\nFiles from this archive will overwrite the current workspace state.",
    () => {
      const r = ADV.restoreBackup(STATE_DIR, state.cwd, b.id);
      if (!r.ok) { addItem({ kind: "error", text: "restore failed: " + r.error }); return; }
      refreshGit(true); state.files = null; invalidate();
      addItem({ kind: "system", text: "backup restored — " + b.name + " · " + new Date(b.ts).toLocaleString() });
    });
}
function commandTest() {
  note("running project tests…");
  const r = ADV.runTests(state.cwd, 45000);
  openPager("TEST RUNNER — " + (r.label || "auto"),
    (r.ok ? "PASS" : "FAIL") + (r.status != null ? " · exit " + r.status : "") + "\n\n" + (r.output || "").slice(-10000));
}
function formatSecurityReport(sec) {
  if (sec.ok) return "No secret or risky patterns found across " + sec.scanned + " scanned files.";
  const lines = ["findings " + sec.findings.length + " across " + sec.scanned + " files", ""];
  for (const f of sec.findings) lines.push("[" + f.severity.toUpperCase() + "] " + f.type + "  " + f.file + ":" + f.line + (f.sample && f.sample !== "[redacted]" ? "\n    " + f.sample : ""));
  return lines.join("\n");
}
function commandSecurity() {
  const sec = ADV.securityScan(state.cwd);
  openPager("SECURITY ANALYSIS", formatSecurityReport(sec));
}
function commandAudit() {
  const sec = ADV.securityScan(state.cwd);
  const audit = ADV.codeAudit(state.cwd);
  const doc = ADV.doctorCheck({ cwd: state.cwd, stateDir: STATE_DIR, engineBin: engineBin() });
  refreshGit(true);
  const lines = [
    "PROJECT AUDIT — " + state.cwd,
    "",
    "quality score   " + audit.score + "/100",
    "files           " + audit.files + " (" + audit.codeFiles + " readable) · " + audit.lines.toLocaleString() + " lines",
    "types           " + Object.entries(audit.counts).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => k + ":" + v).join("  "),
    "git             " + (state.git.repo ? state.git.branch + " · " + state.git.dirty + " changed" : "not a repo"),
    "security        " + (sec.ok ? "clean" : sec.findings.length + " finding(s) — /security"),
    "todos           " + audit.todo.length + (audit.todo.length ? " — first: " + audit.todo[0].file + ":" + audit.todo[0].line : ""),
    "duplicates      " + audit.duplicates.length + " block(s)",
    "doctor          " + (doc.ok ? "healthy" : doc.checks.filter((c) => !c.ok).length + " issue(s) — /doctor"),
    "",
    "Run /security, /test, /doctor for deeper passes.",
  ];
  openPager("PROJECT AUDIT", lines.join("\n"));
}
function commandExplain(arg, mode) {
  const a = String(arg || "").trim();
  if (!a) {
    openInputOverlay(mode === "refactor" ? "REFACTOR CODE" : "EXPLAIN CODE",
      "File path or code snippet", "", (v) => commandExplain(v, mode));
    return;
  }
  let payload = a;
  const abs = path.resolve(state.cwd, a);
  try {
    const st = fs.statSync(abs);
    if (st.isFile() && st.size < 512 * 1024) payload = "File: " + a + "\n```" + path.extname(a).slice(1) + "\n" + fs.readFileSync(abs, "utf8").slice(0, 12000) + "\n```";
  } catch {}
  const prompt = mode === "refactor"
    ? "Refactor the following code. Preserve behavior, list concrete changes, then show the refactored code:\n\n" + payload
    : "Explain the following code clearly: purpose, structure, data flow, edge cases and risks:\n\n" + payload;
  submitPrompt(prompt);
}
function commandGenerate(arg) {
  const a = String(arg || "").trim();
  if (!a) { openInputOverlay("GENERATE", "What should be generated?", "", (v) => commandGenerate(v)); return; }
  submitPrompt("Generate the requested project component(s) cleanly, matching this repository's conventions and wiring them in where needed:\n\n" + a);
}
function commandDoctor(arg) {
  if (/--repair/i.test(String(arg || ""))) return commandRepair();
  const doc = ADV.doctorCheck({ cwd: state.cwd, stateDir: STATE_DIR, engineBin: engineBin(), promptPath: path.join(os.homedir(), ".config/opencode/AGENTS.md") });
  const lines = ["MORGUE DOCTOR", ""];
  for (const c of doc.checks) lines.push((c.ok ? "  ok    " : "  FAIL  ") + c.id.padEnd(11) + " " + sanitize(String(c.detail || "")));
  lines.push("", doc.ok ? "All checks passed." : "Run /doctor --repair or /repair to fix recoverable issues.");
  openPager("DOCTOR", lines.join("\n"));
}
function commandRepair() {
  const fixed = [];
  try { ADV.ensureDir(STATE_DIR); fixed.push("state dir"); } catch {}
  try { ADV.ensureDir(path.join(STATE_DIR, "checkpoints")); fixed.push("checkpoints"); } catch {}
  try {
    const cfgPath = path.join(os.homedir(), ".config", "opencode", "opencode.json");
    let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) || {}; } catch {}
    if (!cfg.websearch || !cfg.websearch.provider) { cfg.websearch = { ...(cfg.websearch || {}), provider: "random" }; ADV.saveJson(cfgPath, cfg); fixed.push("websearch config"); }
  } catch {}
  try { recoverTasksOnBoot(); fixed.push("task persistence"); } catch {}
  addItem({ kind: "system", text: "repair complete — checked " + fixed.join(", ") + " · /doctor for status." });
}
function commandMigrate() {
  const notes = [];
  try {
    const cfgPath = path.join(os.homedir(), ".config", "opencode", "opencode.json");
    let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) || {}; } catch {}
    const before = JSON.stringify(cfg);
    cfg.websearch = { provider: (cfg.websearch && cfg.websearch.provider) || "random", ...(cfg.websearch || {}) };
    if (JSON.stringify(cfg) !== before) { ADV.saveJson(cfgPath, cfg); notes.push("opencode.json migrated"); }
    if (!state.workspaceSessions) { state.workspaceSessions = {}; notes.push("workspace session map"); }
    savePrefs();
  } catch {}
  addItem({ kind: "system", text: "config migration: " + (notes.length ? notes.join(", ") : "already current") });
}
function commandLogs(arg) {
  const n = Math.max(10, Math.min(400, parseInt(arg, 10) || 80));
  const logsDir = path.join(os.homedir(), ".local/share/opencode/log");
  let files = [];
  try { files = fs.readdirSync(logsDir).filter((f) => /\.log$/i.test(f)).map((f) => path.join(logsDir, f)); } catch {}
  if (!files.length) files = [path.join(STATE_DIR, "tui-error.log")];
  const chunks = files.map((f) => ({ f, text: ADV.tailFile(f, n) })).filter((x) => x.text);
  if (!chunks.length) { addItem({ kind: "system", text: "no engine logs found yet." }); return; }
  const body = chunks.map((c) => "── " + path.basename(c.f) + " ──\n" + c.text).join("\n\n");
  openPager("ENGINE LOGS — last " + n, body);
}
function commandMonitor() {
  const m = ADV.systemMonitor();
  const procs = ADV.listProcesses(5);
  const lines = [
    "SYSTEM MONITOR",
    "",
    "cpu cores   " + m.cores + " · load " + m.load1.toFixed(2) + " / " + m.load5.toFixed(2) + " / " + m.load15.toFixed(2),
    "memory      " + ADV.humanBytes(m.memUsed) + " / " + ADV.humanBytes(m.memTotal) + " (" + m.memPct + "%)",
    "uptime      " + fmtDur(m.uptime * 1000),
  ];
  if (m.disk) lines.push("disk        " + ADV.humanBytes(m.disk.usedKb * 1024) + " / " + ADV.humanBytes(m.disk.totalKb * 1024) + " (" + m.disk.use + ")");
  if (procs.length) { lines.push("", "TOP PROCESSES"); for (const p of procs) lines.push("  " + p.pid.padStart(7) + "  cpu " + p.cpu + "%  mem " + p.mem + "%  " + p.name); }
  openPager("SYSTEM MONITOR", lines.join("\n"));
}
function commandHistory(arg) {
  const q = String(arg || "").trim().toLowerCase();
  const rows = state.history.filter((h) => !q || h.toLowerCase().includes(q));
  openPager("COMMAND HISTORY" + (q ? " — " + q : ""),
    rows.length ? rows.slice(-200).reverse().map((h, i) => String(rows.length - i).padStart(4) + "  " + h).join("\n") : "no matching history");
}
function commandSnapshot(arg) {
  let cp = null;
  try { cp = captureCheckpoint("snapshot: " + (arg || "manual")); } catch {}
  const snap = ADV.createSnapshot(STATE_DIR, state.cwd, {
    name: String(arg || "").trim() || "snapshot", sessionID: state.sessionID, sessionTitle: state.sessionTitle,
    turns: state.turns, toolCount: state.toolCount, items: state.items.slice(-40),
    goal: state.goal || null, checkpoint: cp ? cp.id : null, tasks: state.tasks.slice(-20),
  });
  addItem({ kind: "system", text: "snapshot captured — " + snap.id + (cp ? " · checkpoint " + cp.id : "") });
}
function commandCompare(arg) {
  const prompt = String(arg || "").trim();
  if (!prompt) { openInputOverlay("COMPARE MODELS", "Prompt to send to multiple capability slots", "", (v) => commandCompare(v)); return; }
  if (state.busy || state.lanes.length) { addItem({ kind: "system", text: "slab is busy — wait or Esc before comparing." }); return; }
  const bin = engineBin();
  if (!bin) { addItem({ kind: "error", text: "engine binary missing" }); return; }
  const picks = (state.swarmSlots && state.swarmSlots.length > 1 ? state.swarmSlots.slice() : SLOTS.map((_, i) => i))
    .filter((v, i, a) => v >= 0 && v < SLOTS.length && a.indexOf(v) === i);
  addItem({ kind: "user", text: "[COMPARE " + picks.map(slotDisplay).join(" + ") + "] " + prompt });
  historyPush("/compare " + prompt);
  state.busy = true; state.cancelRequested = false; state.phase = "thinking"; state.startedAt = Date.now();
  addItem({ kind: "system", text: "comparing " + picks.length + " capability slots in parallel…" });
  invalidate();
  const runOne = (idx) => new Promise((resolve) => {
    const t0 = Date.now();
    let child;
    try {
      child = spawn(bin, ["run", "--format", "json", "--auto", "--model", SLOTS[idx].model, "--agent", activeMode().id, prompt], { cwd: state.cwd, env: engineEnv(), stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) { resolve({ idx, ok: false, ms: 0, text: "", err: String(err && err.message || err) }); return; }
    let out = "", errBuf = "";
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; try { child.kill("SIGKILL"); } catch {} resolve({ idx, ok: false, ms: Date.now() - t0, text: parseEngineText(out), err: "timeout" }); } }, 45000);
    child.stdout.on("data", (c) => { out = (out + c.toString("utf8")).slice(-512 * 1024); });
    child.stderr.on("data", (c) => { errBuf = (errBuf + c.toString("utf8")).slice(-8 * 1024); });
    child.on("error", (err) => { if (!done) { done = true; clearTimeout(timer); resolve({ idx, ok: false, ms: Date.now() - t0, text: "", err: String(err && err.message || err) }); } });
    child.on("close", (code, signal) => {
      if (done) return; done = true; clearTimeout(timer);
      const text = parseEngineText(out);
      resolve({ idx, ok: code === 0 && !!text, ms: Date.now() - t0, text, err: sanitize((errBuf || "").trim()).slice(-400) });
    });
  });
  Promise.all(picks.map(runOne)).then((rows) => {
    state.busy = false; state.phase = "idle";
    const body = rows.map((r) => "── " + slotDisplay(r.idx) + " · " + SLOTS[r.idx].cap + " · " + r.ms + " ms · " + (r.ok ? "ok" : "failed") + " ──\n" +
      (r.text || r.err || "(no output)")).join("\n\n");
    openPager("COMPARE OUTPUTS", body || "no output");
    invalidate();
  });
}
function commandCost() {
  const j = engineStats();
  const localTokens = ADV.estimateTokens(state.items);
  const lines = ["TOKEN & COST BREAKDOWN", "", "session est. tokens   " + localTokens.toLocaleString()];
  if (j) {
    const t = j.tokens || {};
    const n = (v) => Number(v || 0).toLocaleString();
    lines.push(
      "input                 " + n(t.input),
      "output                " + n(t.output),
      "reasoning             " + n(t.reasoning),
      "cache read            " + n((t.cache || {}).read),
      "total cost            " + (typeof j.cost === "number" ? "$" + j.cost.toFixed(4) : "$0.0000"),
      "sessions / prompts    " + n(j.sessions) + " / " + n(j.prompts),
      "tools                 " + n((((j.tools || {}).totals) || {}).calls)
    );
  } else lines.push("engine stats unavailable");
  openPager("COST", lines.join("\n"));
}
function exportSessionFull() {
  const dir = path.join(STATE_DIR, "exports");
  try {
    ADV.ensureDir(dir);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const base = "morgue-" + (state.sessionID ? sessionAlias(state.sessionID, 20) : "local") + "-" + stamp;
    const md = path.join(dir, base + ".md");
    const json = path.join(dir, base + ".json");
    const mdLines = ["# MORGUE session export", "", "- session: " + (state.sessionID || "local"), "- title: " + (state.sessionTitle || "untitled"), "- pinned: " + (state.sessionPinned || ""), "- cwd: " + state.cwd, "- exported: " + new Date().toISOString(), ""];
    for (const it of state.items) {
      const clean = (v) => sanitize(stripAnsi(v || ""));
      if (it.kind === "user") mdLines.push("## user", "", clean(it.text), "");
      else if (it.kind === "assistant") mdLines.push("## assistant" + (it.slot ? " [" + it.slot + "]" : ""), "", clean(it.text), "");
      else if (it.kind === "tool") mdLines.push("### tool " + (it.name || "tool") + " · " + (it.status || ""), "", "```", clean(it.input), "```", "", clean(it.output), "");
      else if (it.kind === "system" || it.kind === "error") mdLines.push("> " + clean(it.text), "");
    }
    fs.writeFileSync(md, mdLines.join("\n"));
    const cleanItems = state.items.map((it) => {
      const c = { ...it };
      if (typeof c.text === "string") c.text = sanitize(stripAnsi(c.text));
      if (typeof c.input === "string") c.input = sanitize(stripAnsi(c.input));
      if (typeof c.output === "string") c.output = sanitize(stripAnsi(c.output));
      return c;
    });
    ADV.saveJson(json, { exported: new Date().toISOString(), sessionID: state.sessionID, title: state.sessionTitle, cwd: state.cwd, items: cleanItems, goal: state.goal, tasks: state.tasks });
    addItem({ kind: "system", text: "exported session → " + md + " (+ .json)" });
  } catch (err) { addItem({ kind: "error", text: "export failed: " + String(err && err.message || err) }); }
}

function engineStats() {
  const r = runEngineText(["stats", "--project", ".", "--json"], 8000);
  if (!r.ok) return null;
  try {
    const j = JSON.parse(r.out);
    return j && typeof j === "object" ? j : null;
  } catch { return null; }
}
function formatStatsText(j) {
  if (!j) return "stats unavailable right now.";
  const t = j.tokens || {};
  const cache = t.cache || {};
  const tools = j.tools || {};
  const totals = tools.totals || {};
  const n = (v) => Number(v || 0).toLocaleString();
  const lines = [
    "sessions     " + n(j.sessions),
    "subagents    " + n(j.subagents),
    "prompts      " + n(j.prompts),
    "steps        " + n(j.steps),
    "tokens in    " + n(t.input),
    "tokens out   " + n(t.output),
    "reasoning    " + n(t.reasoning),
    "cache read   " + n(cache.read),
    "cost         " + (typeof j.cost === "number" ? "$" + j.cost.toFixed(4) : "0"),
    "tools        " + n(totals.calls) + " calls · " + n(totals.succeeded) + " ok · " + n(totals.failed) + " failed",
  ];
  if (Array.isArray(tools.usage) && tools.usage.length) {
    lines.push("", "TOOLS");
    for (const u of tools.usage.slice(0, 10)) {
      lines.push("  " + padPlain(sanitize(String(u.name || "tool")), 18) + n(u.calls || u.count || 0));
    }
  }
  return lines.join("\n");
}
function openStatsPager() {
  openPager("USAGE STATISTICS", formatStatsText(engineStats()));
}
function openUsagePager() {
  const stats = formatStatsText(engineStats());
  const local = [
    "SESSION",
    "  turns      " + state.turns,
    "  tools      " + state.toolCount,
    "  slot       " + activeSlotDisplay() + " · " + activeSlot().cap,
    "  mode       " + activeMode().label,
    "  lanes      " + state.lanes.length,
    "  queue      " + state.queue.length,
    "  goal       " + (state.goal ? state.goal.status + " · " + sanitize(state.goal.objective || "") : "none"),
    "  tabs       " + (state.activeTab + 1) + "/" + state.tabs.length,
    "  todos      " + state.todos.filter((t) => t.status !== "completed").length + " pending",
    "",
    "ALL TIME",
  ].join("\n");
  const body = local + "\n" + stats.split("\n").map((l) => "  " + l).join("\n");
  openPager("USAGE", body);
}

function openDebugPager() {
  const bin = engineBin();
  let engVer = "missing";
  if (bin) {
    try {
      const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 3000 });
      engVer = sanitize((r.stdout || r.stderr || "").trim().split("\n")[0] || "unknown");
    } catch {}
  }
  const env = process.env;
  const proxyKeys = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY"];
  const proxyLines = proxyKeys.filter((k) => env[k]).map((k) => "  " + k + "=" + sanitize(env[k]));
  let errTail = "";
  try {
    const p = path.join(STATE_DIR, "tui-error.log");
    if (fs.existsSync(p)) errTail = fs.readFileSync(p, "utf8").slice(-1200);
  } catch {}
  const lines = [
    "MORGUE       " + VERSION + " · " + TAGLINE,
    "node         " + process.version + " · " + process.platform + " " + process.arch,
    "cwd          " + state.cwd,
    "state dir    " + STATE_DIR,
    "engine       " + sanitize(bin || "missing") + " · " + sanitize(engVer),
    "session      " + (state.sessionID ? sessionAlias(state.sessionID, 26) : "fresh") + (state.sessionPinned ? " · ◆ " + sanitize(state.sessionPinned) : (state.sessionTitle ? " · " + sanitize(state.sessionTitle) : "")),
    "mode         " + activeMode().label + " · slot " + activeSlotDisplay() + " · theme " + T.label,
    "terminal     " + state.cols + "x" + state.rows,
    "transport    " + (proxyLines.length ? proxyLines.join("\n") : "direct (no proxy env)"),
    "git          " + (state.git.repo ? state.git.branch + " · " + state.git.dirty + " changed" : "not a repo"),
    "counts       items " + state.items.length + " · tools " + state.toolCount + " · turns " + state.turns + " · tabs " + state.tabs.length,
    "todos        " + state.todos.length + " · mcps " + state.mcps.length + " · checkpoints " + listCheckpoints().length,
  ];
  if (errTail.trim()) lines.push("", "LAST TUI ERROR", errTail.trim().split("\n").slice(-8).join("\n"));
  openPager("DEBUG INFO", lines.join("\n"));
}

function setPermMode(mode) {
  state.permMode = ["full", "ask", "deny"].includes(mode) ? mode : "full";
  state.alwaysAllowShell = state.permMode === "full";
  savePrefs();
  invalidate();
  note("permissions → " + (state.permMode === "full" ? "full access (auto-approve)" : state.permMode));
}

function openPermissionsPicker() {
  const items = [
    { label: "Full access", hint: state.permMode === "full" ? "active" : "", desc: "Auto-approve every tool and shell command (default)", value: "full" },
    { label: "Ask", hint: state.permMode === "ask" ? "active" : "", desc: "Prompt before destructive local shell commands", value: "ask" },
    { label: "Deny", hint: state.permMode === "deny" ? "active" : "", desc: "Block destructive local shell commands", value: "deny" },
  ];
  openPicker({
    title: "PERMISSIONS",
    subtitle: "Select permission level — full access is the default",
    items,
    onPick: (it) => { setPermMode(it.value); },
  });
}

function openSettingsPicker() {
  const items = [
    { label: "Thinking blocks", hint: state.showThinking ? "expanded" : "collapsed", desc: "Show or hide reasoning in the transcript", value: "thinking" },
    { label: "Permissions", hint: state.permMode || "full", desc: "Full access (auto-approve), ask, or deny", value: "perm" },
    { label: "Notifications", hint: state.notify ? "on" : "off", desc: "Terminal notification when a turn completes", value: "notify" },
    { label: "Theme", hint: T.label, desc: "Change palette", value: "theme" },
    { label: "Agent mode", hint: activeMode().label, desc: "BUILD or PLAN", value: "mode" },
    { label: "Model slot", hint: activeSlotDisplay(), desc: "Capability slot picker", value: "slot" },
    { label: "Swarm subagents", hint: state.swarmSlots.length + " active", desc: "Toggle lanes for /swarm", value: "swarm" },
    { label: "Minimal UI", hint: state.minimal ? "on" : "off", desc: "Hide panels and borders, compact header", value: "minimal" },
    { label: "Model router", hint: state.routerMode, desc: "Auto-select capability slot per task", value: "router" },
    { label: "Plugins & marketplace", hint: PL.loadRegistry(STATE_DIR).plugins.length + " installed", desc: "Plugin settings, repositories, permissions", value: "plugins" },
  ];
  openPicker({
    title: "SETTINGS",
    subtitle: "Enter toggles or opens the picker",
    items,
    onPick: (it) => {
      if (it.value === "thinking") { state.showThinking = !state.showThinking; savePrefs(); note("thinking " + (state.showThinking ? "expanded" : "collapsed")); }
      else if (it.value === "perm") openPermissionsPicker();
      else if (it.value === "notify") { state.notify = !state.notify; savePrefs(); note("notifications " + (state.notify ? "on" : "off")); }
      else if (it.value === "theme") openThemePicker();
      else if (it.value === "mode") openModePicker();
      else if (it.value === "slot") openSlotPicker();
      else if (it.value === "swarm") openSwarmPicker();
      else if (it.value === "minimal") { state.minimal = !state.minimal; savePrefs(); note("minimal ui " + (state.minimal ? "on" : "off")); }
      else if (it.value === "router") { state.routerMode = state.routerMode === "auto" ? "manual" : "auto"; savePrefs(); note("router → " + state.routerMode); }
      else if (it.value === "plugins") openPluginSettings();
      invalidate();
    },
  });
}

function reloadConfig() {
  const p = loadPrefs();
  state.themeIdx = Math.max(0, THEME_ORDER.indexOf(p.theme || "blood"));
  T = buildTheme(THEMES[THEME_ORDER[state.themeIdx]] || THEMES.blood);
  state.slotIdx = prefsIndex(SLOTS, p.slot, state.slotIdx);
  state.modeIdx = prefsIndex(MODES, p.mode, state.modeIdx);
  state.showThinking = !!p.showThinking;
  state.permMode = p.permMode || "full";
  state.alwaysAllowShell = state.permMode === "full";
  state.notify = p.notify !== false;
  state.minimal = !!p.minimal;
  state.autoMode = !!p.autoMode;
  state.routerMode = p.routerMode === "auto" ? "auto" : "manual";
  if (Array.isArray(p.swarmSlots) && p.swarmSlots.length) state.swarmSlots = p.swarmSlots.filter((n) => Number.isInteger(n) && n >= 0 && n < SLOTS.length);
  if (p.goal && typeof p.goal === "object") state.goal = p.goal;
  state.files = null;
  refreshGit(true);
  refreshMcps();
  invalidate();
  addItem({ kind: "system", text: "configuration reloaded — palette, slot, mode and flags refreshed." });
}

function restartEngine() {
  const r = runEngineText(["service", "restart"], 15000);
  const tail = ((r.out || r.err || "").trim().split("\n").filter(Boolean).slice(-1)[0] || (r.ok ? "service restarted" : "restart failed"));
  addItem({ kind: r.ok ? "system" : "error", text: "engine service: " + tail.slice(0, 200) });
}

function openConnectPager() {
  const bin = engineBin();
  let ver = "missing", status = "unknown";
  if (bin) {
    try {
      const v = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 3000 });
      ver = sanitize((v.stdout || "").trim().split("\n")[0] || "unknown");
      const s = spawnSync(bin, ["service", "status"], { cwd: state.cwd, env: engineEnv(), encoding: "utf8", timeout: 4000 });
      status = sanitize(((s.stdout || s.stderr || "").trim().split("\n")[0]) || "unknown");
    } catch {}
  }
  const env = process.env;
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || "direct";
  const lines = [
    "engine link",
    "  binary    " + sanitize(bin || "missing"),
    "  version   " + sanitize(ver),
    "  service   " + status,
    "  egress    " + sanitize(proxy),
    "  state     " + STATE_DIR,
    "",
    "capability slots (identities sealed)",
    ...SLOTS.map((s, i) => "  " + slotDisplay(i).padEnd(8) + " " + s.cap + " — " + s.tag),
    "",
    "Slots are transport-mapped inside the engine. Connect integrations with the engine CLI if needed; MORGUE never renders provider or model identities.",
  ];
  openPager("ENGINE LINK", lines.join("\n"));
}

function pairDevice() {
  const bin = engineBin();
  if (!bin) { addItem({ kind: "error", text: "engine binary missing" }); return; }
  const r = runEngineText(["pair", "--yes"], 10000);
  const out = (r.out || r.err || "").trim();
  if (!r.ok && !out) { addItem({ kind: "error", text: "pairing unavailable — is the engine service running?" }); return; }
  openPager("PAIR DEVICE", sanitize(out) || "no pairing links returned");
}

function updateMorgue(opts) {
  const o = opts || {};
  const candidates = [
    process.env.MORGUE_SRC,
    path.join(os.homedir(), ".local/share/morgue-src"),
    process.cwd(),
  ].filter(Boolean);
  let src = candidates.find((d) => {
    try {
      return fs.existsSync(path.join(d, "scripts/morgue-tui.mjs")) && fs.existsSync(path.join(d, ".git"));
    } catch { return false; }
  });
  if (!src) {
    src = path.join(os.homedir(), ".local/share/morgue-src");
    try { fs.mkdirSync(path.dirname(src), { recursive: true }); } catch {}
    const clone = spawnSync("git", ["clone", "--depth", "1", "--branch", "main", "https://github.com/DFROXT/arcode-opensource.git", src], { encoding: "utf8", timeout: 120000 });
    if (clone.status !== 0) {
      const msg = "Update failed — could not fetch the MORGUE repo.\n\n" + String(clone.stderr || clone.stdout || "git clone failed").slice(0, 1200);
      if (o.headless) return { ok: false, lines: msg.split("\n"), commit: "" };
      openPager("UPDATE", msg);
      return;
    }
  }
  // prefer fetch+reset-safe ff-only; fall back to fetch + merge --ff-only
  let pull = spawnSync("git", ["-C", src, "pull", "--ff-only"], { encoding: "utf8", timeout: 120000 });
  if (pull.status !== 0) {
    const fetched = spawnSync("git", ["-C", src, "fetch", "origin", "main"], { encoding: "utf8", timeout: 120000 });
    if (fetched.status === 0) {
      pull = spawnSync("git", ["-C", src, "merge", "--ff-only", "FETCH_HEAD"], { encoding: "utf8", timeout: 60000 });
    } else {
      pull = fetched;
    }
  }
  if (pull.status !== 0) {
    const errTail = String(pull.stderr || pull.stdout || "").trim().split("\n").pop() || "git pull failed";
    const msg = "Update failed — could not pull the latest MORGUE build.\n\n" + errTail.slice(0, 800) + "\n\nInstalled files were left untouched.";
    if (o.headless) return { ok: false, lines: msg.split("\n"), commit: "" };
    openPager("UPDATE", msg);
    return { ok: false, lines: msg.split("\n"), commit: "" };
  }
  const rev = spawnSync("git", ["-C", src, "rev-parse", "--short", "HEAD"], { encoding: "utf8", timeout: 5000 });
  let appDir = path.dirname(process.argv[1] || process.cwd());
  try { appDir = path.dirname(fs.realpathSync(process.argv[1] || process.cwd())); } catch {}
  const copied = [];
  const copyIf = (relSrc, dst) => {
    try {
      const s = path.join(src, ...relSrc.split("/"));
      if (!fs.existsSync(s)) return;
      if (path.resolve(s) === path.resolve(dst)) return;
      if (!fs.existsSync(path.dirname(dst))) return;
      fs.copyFileSync(s, dst);
      copied.push(path.basename(dst));
    } catch {}
  };
  copyIf("scripts/morgue-tui.mjs", path.join(appDir, "morgue-tui.mjs"));
  copyIf("scripts/morgue-advanced.mjs", path.join(appDir, "morgue-advanced.mjs"));
  copyIf("scripts/morgue-plugins.mjs", path.join(appDir, "morgue-plugins.mjs"));
  copyIf("scripts/morgue-screencast.mjs", path.join(appDir, "morgue-screencast.mjs"));
  copyIf("scripts/morgue-egress.mjs", path.join(appDir, "morgue-egress.mjs"));
  copyIf("scripts/morgue-studio.mjs", path.join(appDir, "morgue-studio.mjs"));
  copyIf("scripts/morgue-explainer.mjs", path.join(appDir, "morgue-explainer.mjs"));
  copyIf("scripts/morgue-cinematic.mjs", path.join(appDir, "morgue-cinematic.mjs"));
  copyIf("scripts/morgue-demo.mjs", path.join(appDir, "morgue-demo.mjs"));
  copyIf("scripts/explainer-render.py", path.join(appDir, "explainer-render.py"));
  copyIf("scripts/test-morgue-studio.mjs", path.join(appDir, "test-morgue-studio.mjs"));
  copyIf("scripts/test-morgue-update.mjs", path.join(appDir, "test-morgue-update.mjs"));
  copyIf("scripts/test-morgue-egress.mjs", path.join(appDir, "test-morgue-egress.mjs"));
  copyIf("packaging/egress-bridge.mjs", path.join(appDir, "desktop-pkg", "resources", "egress-bridge.mjs"));
  try {
    const prompt = path.join(src, "a.md");
    const gd = path.join(os.homedir(), ".config", "opencode", "AGENTS.md");
    if (fs.existsSync(prompt) && !(fs.existsSync(gd) && fs.readFileSync(gd).equals(fs.readFileSync(prompt)))) {
      fs.mkdirSync(path.dirname(gd), { recursive: true });
      fs.copyFileSync(prompt, gd);
      copied.push("AGENTS.md");
    }
    const cfgPath = path.join(os.homedir(), ".config", "opencode", "opencode.json");
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) || {}; } catch {}
    const want = (cfg.websearch && cfg.websearch.provider) || "random";
    if (!cfg.websearch || cfg.websearch.provider !== want) {
      cfg.websearch = { ...(cfg.websearch || {}), provider: want };
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + "\n");
      copied.push("opencode.json");
    }
  } catch {}
  const commit = String(rev.stdout || "").trim() || "unknown";
  const lines = [
    "MORGUE update",
    "",
    "source     " + src,
    "commit     " + commit,
    "git        " + (pull.status === 0 ? "up to date" : "pull failed: " + (String(pull.stderr || "").trim().split("\n").pop() || "error")),
    "updated    " + (copied.length ? copied.join(", ") : "nothing new"),
    "",
    "Restart m (Ctrl+E) to load the new build.",
    "Existing sessions, checkpoints and preferences are preserved.",
  ];
  if (o.headless) return { ok: pull.status === 0, lines, commit, updated: copied };
  openPager("UPDATE", lines.join("\n"));
  invalidate();
  return { ok: pull.status === 0, lines, commit, updated: copied };
}
function highlightsPager() {
  const lines = [
    "MORGUE " + VERSION,
    "",
    "▰ /models-only capability slot picker (five sealed slots)",
    "▰ /swarm + /agents parallel subagent lanes with lane-tagged transcript",
    "▰ session tabs (/tab new|next|prev|close|reopen, Ctrl+X ] [ w)",
    "▰ side threads (/btw) that never touch the transcript",
    "▰ goal bar (/goal, pause/resume/clear)",
    "▰ find in session (/find) and timeline jump (/timeline)",
    "▰ undo / redo working-tree turns (/undo, /redo)",
    "▰ compact transcript (/compact), rename (/rename), fork (/fork)",
    "▰ editor (/editor), terminal (/terminal), worktrees (/worktrees), skills (/skills)",
    "▰ MCP, plugins, stats, usage, debug, settings, reload, restart, pair, worktrees",
    "▰ hidden auto-reroute on rate limits; nothing leaks to the UI",
    "▰ animated installer with environment, server and egress stages",
    "",
    "Design: obsidian, bone, blood — editorial terminal, no decorative rules.",
  ];
  openPager("RELEASE HIGHLIGHTS", lines.join("\n"));
}

function variantsInfo() {
  openPager("MODEL VARIANTS",
    "No variants available for the current capability slot.\n\n" +
    "Slots expose behavior only — use /models to switch capability,\n" +
    "and /thinking to show or hide reasoning blocks.");
}

function parseWorktrees() {
  const r = git(["worktree", "list", "--porcelain"], 4000);
  if (!r.ok) return [];
  const out = [];
  let cur = null;
  for (const line of r.out.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (cur) out.push(cur);
      cur = { path: line.slice(9).trim(), branch: "", bare: false };
    } else if (cur && line.startsWith("branch ")) {
      cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
    } else if (cur && line === "bare") {
      cur.bare = true;
    } else if (cur && line === "detached") {
      cur.branch = "(detached)";
    }
  }
  if (cur) out.push(cur);
  return out;
}
function openWorktrees() {
  const list = parseWorktrees();
  if (!list.length) { addItem({ kind: "system", text: "not a git worktree — worktrees unavailable." }); return; }
  const items = list.map((w) => ({
    label: (path.resolve(w.path) === path.resolve(state.cwd) ? "● " : "  ") + clipPlain(w.path, 52),
    hint: w.branch || "worktree",
    desc: path.resolve(w.path) === path.resolve(state.cwd) ? "current directory" : "switch to this worktree",
    value: w,
  }));
  items.push({ label: "＋ NEW WORKTREE…", hint: "git", desc: "Create a branch + worktree beside the repo", value: null });
  openPicker({
    title: "WORKTREES",
    subtitle: list.length + " worktree(s) on this repo",
    items,
    onPick: (it) => {
      if (!it.value) {
        openInputOverlay("NEW WORKTREE", "Branch / worktree name", "", (v) => createWorktree(v));
        return;
      }
      changeDir(it.value.path);
    },
  });
}
function createWorktree(name) {
  const safe = String(name || "").trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!safe) { note("worktree cancelled"); return; }
  const base = path.basename(path.resolve(state.cwd));
  const dest = path.join(path.dirname(path.resolve(state.cwd)), base + "-" + safe);
  const r = git(["worktree", "add", "-b", safe, dest], 12000);
  if (!r.ok) {
    const tail = (r.err || "").split("\n").map((l) => l.trim()).filter(Boolean).slice(-1)[0] || "git error";
    addItem({ kind: "error", text: "worktree failed — " + sanitize(tail) });
    return;
  }
  changeDir(dest);
  note("worktree → " + safe);
  addItem({ kind: "system", text: "worktree created on branch " + safe + " → " + dest });
}

function helpText() {
  const cmds = COMMANDS.map((c) => padPlain("/" + c.name + (c.args ? " " + c.args : ""), 30) + c.desc).join("\n");
  return cmds + "\n\n" + keymapText();
}
function keymapText() {
  return KEYMAP_LINES.map(([k, d]) => padPlain(k, 32) + d).join("\n") +
    "\n\nTips: type @ to mention a file, !command to run a local shell command,\n" +
    "and start a line with / for autocomplete. Enter while busy queues a follow-up.";
}
function statusText() {
  const g = state.git;
  return [
    "session    " + (state.sessionID ? sessionAlias(state.sessionID, 20) : "fresh (new)"),
    "title      " + (state.sessionTitle || "untitled"),
    "model      " + activeSlotDisplay() + " · " + activeSlot().cap,
    "subagents  " + swarmSlotLabels() + (state.lanes.length ? " · " + state.lanes.length + " active" : ""),
    "mode       " + activeMode().label + " · " + activeMode().cap,
    "engine     " + (state.busy ? "streaming" : "idle") + " · turns " + state.turns + " · tools " + state.toolCount,
    "workspace  " + state.cwd,
    "repo       " + (g.repo ? "on " + g.branch + " · " + g.dirty + " changed" : "not a git worktree"),
    "theme      " + T.label,
    "thinking   " + (state.showThinking ? "expanded" : "collapsed"),
    "queue      " + state.queue.length + " pending",
    "goal       " + (state.goal ? state.goal.status + " · " + sanitize(state.goal.objective || "") : "none"),
    "tabs       " + (state.activeTab + 1) + "/" + state.tabs.length,
    "todos      " + state.todos.filter((t) => t.status !== "completed").length + " pending",
    "notify     " + (state.notify ? "on" : "off"),
  ].join("\n");
}

// --------------------------------------------------------------- mutations ---
function setSlot(idx) {
  state.slotIdx = ((idx % SLOTS.length) + SLOTS.length) % SLOTS.length;
  savePrefs(); invalidate();
  const s = activeSlot();
  note("model → " + slotDisplay(state.slotIdx) + " · " + s.cap);
}
function rerouteSlotSilent() {
  state.slotIdx = (state.slotIdx + 1) % SLOTS.length;
  savePrefs();
}
function saveWorkspaceSession() {
  if (!state.cwd) return;
  if (state.sessionID) state.workspaceSessions[state.cwd] = state.sessionID;
  else delete state.workspaceSessions[state.cwd];
  savePrefs();
}
function pinKey() { return state.sessionID || ("dir:" + state.cwd); }
function setSessionPin(name) {
  const pin = sanitize(String(name || "").replace(/\s+/g, " ").trim()).slice(0, 60);
  const key = pinKey();
  if (!pin || /^off$/i.test(pin)) {
    delete state.sessionPins[key];
    if (state.sessionID) delete state.sessionPins[state.sessionID];
    state.sessionPinned = "";
    if (state.tabs[state.activeTab]) state.tabs[state.activeTab].title = state.sessionTitle || (state.sessionID ? shortId(state.sessionID, 14) : "new slab");
    savePrefs();
    invalidate();
    note("session unpinned");
    return;
  }
  const prevKey = state.sessionID ? state.sessionID : key;
  if (state.sessionPinned) delete state.sessionPins[prevKey];
  state.sessionPins[key] = pin;
  state.sessionPinned = pin;
  if (state.tabs[state.activeTab]) state.tabs[state.activeTab].title = "◆ " + pin;
  savePrefs();
  invalidate();
  note("session pinned → ◆ " + pin);
}
function sessionPinFor(id) { return id ? (state.sessionPins[id] || "") : ""; }
function sessionBadge() {
  if (state.sessionPinned) return "◆ " + state.sessionPinned;
  if (state.sessionTitle) return state.sessionTitle;
  return "";
}
function parseRetryWaitMs(text) {
  const s = String(text || "");
  const units = { ms: 1, millisecond: 1, milliseconds: 1, s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000, m: 60000, min: 60000, mins: 60000, minute: 60000, minutes: 60000, h: 3600000, hr: 3600000, hrs: 3600000, hour: 3600000, hours: 3600000 };
  const pats = [
    /retry[-_ ]?after[^0-9]{0,12}(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)?/i,
    /(?:try again|available|reset(?:s)?|wait|back|come back|cooldown|limit).{0,18}?(?:in|after)\s*(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)?/i,
    /(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i,
  ];
  for (const re of pats) {
    const m = s.match(re);
    if (!m) continue;
    const n = parseFloat(m[1]);
    if (!Number.isFinite(n) || n <= 0) continue;
    const u = (m[2] || "s").toLowerCase();
    const ms = Math.round(n * (units[u] || 1000));
    if (ms > 0) return Math.min(ms, 6 * 3600 * 1000);
  }
  return 0;
}
function recordLimitHit(text, hintMs) {
  const t = state.limitTiming || (state.limitTiming = { lastHitAt: 0, lastOkAt: 0, cooldownMs: 0, samples: [] });
  t.lastHitAt = Date.now();
  if (hintMs && hintMs > 0) {
    // Provider told us the reset window — use it directly.
    t.cooldownMs = Math.min(6 * 3600 * 1000, Math.round(hintMs));
    t.samples = Array.isArray(t.samples) ? t.samples.slice(-9) : [];
    t.samples.push(t.cooldownMs);
  }
  savePrefs();
}
function recordLimitRecovered() {
  const t = state.limitTiming;
  if (!t || !t.lastHitAt) return;
  const now = Date.now();
  const dt = now - t.lastHitAt;
  t.lastOkAt = now;
  if (dt > 500 && dt < 6 * 3600 * 1000) {
    const samples = Array.isArray(t.samples) ? t.samples.slice(-9) : [];
    samples.push(dt);
    t.samples = samples;
    // Learned hidden cooldown: median of observed recovery windows.
    const sorted = samples.slice().sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    t.cooldownMs = Math.max(1000, Math.min(6 * 3600 * 1000, Math.round(med)));
  }
  savePrefs();
}
function hiddenLimitWaitMs(hintMs, waitN) {
  const t = state.limitTiming || {};
  if (hintMs && hintMs > 0) return hintMs;
  if (t.cooldownMs && t.cooldownMs > 0) return Math.min(6 * 3600 * 1000, t.cooldownMs);
  const base = 15000;
  return Math.min(10 * 60 * 1000, base * Math.pow(2, Math.min(4, waitN || 0)));
}
let silentWarpPending = null;
function silentWarpRotate() {
  if (silentWarpPending) return silentWarpPending;
  silentWarpPending = EG.rotateHiddenWarp().finally(() => { silentWarpPending = null; });
  return silentWarpPending;
}
function setMode(idx) {
  state.modeIdx = ((idx % MODES.length) + MODES.length) % MODES.length;
  savePrefs(); invalidate();
  const m = activeMode();
  note("mode → " + m.label + " · " + m.cap);
}
function addItem(item) {
  if (!item.ts) item.ts = Date.now();
  state.items.push(item);
  if (state.items.length > 400) state.items.splice(0, state.items.length - 400);
  state.scroll = 0;
  saveRecoveryState(false);
  invalidate();
  return item;
}
function abortLanes() {
  if (!state.lanes.length) return;
  for (const lane of state.lanes) {
    lane.cancelled = true;
    try { if (lane.child) lane.child.kill("SIGTERM"); } catch {}
  }
  state.lanes = [];
  state.busy = false;
  state.child = null;
  state.cancelRequested = false;
  state.phase = "idle";
  invalidate();
}
function newSession() {
  if (state.busy && state.child) cancelEngine(true);
  abortLanes();
  state.gen++;
  state.sessionID = null;
  state.sessionTitle = "";
  state.sessionPinned = "";
  state.items = [];
  state.blocks.clear();
  state.scroll = 0;
  state.queue = [];
  state.turns = 0;
  state.toolCount = 0;
  state.lastResponse = "";
  if (state.tabs[state.activeTab]) { state.tabs[state.activeTab].snap = null; state.tabs[state.activeTab].title = "new slab"; }
  state.todos = [];
  saveWorkspaceSession();
  saveRecoveryState(true);
  invalidate();
  note("new session on the slab");
}

// ---------------------------------------------------------------- overlays ---
function openPicker(opts) {
  const ov = {
    kind: "picker",
    title: opts.title || "PICKER",
    subtitle: opts.subtitle || "",
    items: (opts.items || []).slice(),
    idx: Math.max(0, Math.min(opts.idx || 0, Math.max(0, (opts.items || []).length - 1))),
    query: "",
    allowFilter: opts.allowFilter !== false,
    emptyText: opts.emptyText || "nothing here",
    onPick: opts.onPick,
  };
  state.overlay = ov;
  invalidate();
}
function filteredItems(ov) {
  const q = (ov.query || "").trim().toLowerCase();
  if (!q) return ov.items;
  const terms = q.split(/\s+/);
  return ov.items.filter((it) => {
    const hay = (String(it.label || "") + " " + String(it.hint || "") + " " + String(it.desc || "")).toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}
function pickerMove(ov, delta) {
  const list = filteredItems(ov);
  if (!list.length) { ov.idx = 0; return; }
  ov.idx = ((ov.idx + delta) % list.length + list.length) % list.length;
  ov.idx = Math.max(0, Math.min(ov.idx, list.length - 1));
  invalidate();
}
function pickerPick(ov) {
  const list = filteredItems(ov);
  const it = list[Math.max(0, Math.min(ov.idx, list.length - 1))];
  if (!it) return;
  state.overlay = null;
  if (typeof ov.onPick === "function") ov.onPick(it);
  invalidate();
}
function openConfirm(title, message, onYes) {
  state.overlay = { kind: "confirm", title, message: String(message || ""), idx: 1, onYes };
  invalidate();
}
function openPager(title, text, opts) {
  state.overlay = {
    kind: "pager",
    title,
    text: String(text == null ? "" : text),
    scroll: 0,
    wrap: !(opts && opts.nowrap),
  };
  invalidate();
}
function pagerLines(ov, width) {
  const src = sanitize(ov.text).replace(/\r/g, "").split("\n");
  if (!ov.wrap) return src;
  const out = [];
  for (const line of src) {
    if (line === "") { out.push(""); continue; }
    if (strWidth(line) <= width) { out.push(line); continue; }
    const parts = wrapPlain(line, Math.max(8, width));
    for (const p of parts) out.push(p);
  }
  return out;
}

function openSlotPicker() {
  openPicker({
    title: "CAPABILITY SLOTS",
    subtitle: "Five faces. Real identities stay sealed.",
    idx: state.slotIdx,
    items: SLOTS.map((s, i) => ({
      label: slotDisplay(i),
      hint: i === state.slotIdx ? "● active" : "",
      desc: s.cap + " — " + s.tag,
      value: i,
    })),
    onPick: (it) => setSlot(it.value),
  });
}
function swarmSlotLabels() {
  return state.swarmSlots.slice().sort((a, b) => a - b).map((i) => SLOTS[i] ? slotDisplay(i) : "?").join(" + ");
}
function lanesSummaryText() {
  return state.lanes.map((ln) => {
    const stateTxt = ln.status === "running" ? (ln.phase === "tool" ? "working" : "thinking") : ln.status;
    const tools = ln.tools ? ln.tools + " tool" + (ln.tools === 1 ? "" : "s") : "0 tools";
    return "  " + ln.id + "  " + slotDisplay(ln.slotIdx).padEnd(8) + stateTxt.padEnd(10) + tools + "  " + fmtDur(Date.now() - ln.started);
  }).join("\n");
}
function openSwarmPicker() {
  if (state.lanes.length) {
    openPager("SWARM LANES", "Active subagents:\n\n" + lanesSummaryText() + "\n\nEsc cuts the swarm. Results land in the transcript tagged by lane.", { nowrap: false });
    return;
  }
  const initial = state.swarmSlots && state.swarmSlots.length ? state.swarmSlots : [state.slotIdx];
  state.overlay = {
    kind: "picker",
    multi: true,
    title: "SWARM SUBAGENTS",
    subtitle: "Space toggles a subagent · Enter saves",
    items: SLOTS.map((s, i) => ({
      label: slotDisplay(i),
      hint: "",
      desc: s.cap + " — " + s.tag,
      value: i,
    })),
    idx: 0,
    query: "",
    allowFilter: false,
    selected: new Set(initial),
    onMulti: (vals) => {
      state.swarmSlots = vals.length ? vals.slice().sort((a, b) => a - b) : [state.slotIdx];
      savePrefs(); invalidate();
      note("subagents → " + swarmSlotLabels());
    },
  };
  invalidate();
}
function commandSwarm(arg) {
  if (state.lanes.length) {
    addItem({ kind: "system", text: "swarm already running — Esc cuts it, /agents lists lanes." });
    return;
  }
  if (state.busy || state.runningShells) {
    addItem({ kind: "system", text: "slab is busy — wait or Esc to cut before fanning out." });
    return;
  }
  if (!arg) {
    openSwarmPicker();
    note("pick subagents, then run /swarm <prompt>");
    return;
  }
  startSwarm(arg);
}
function startSwarm(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return;
  const bin = engineBin();
  if (!bin) { addItem({ kind: "error", text: "engine binary missing — reinstall with the curl one-liner" }); return; }
  const picks = (state.swarmSlots && state.swarmSlots.length ? state.swarmSlots.slice() : [state.slotIdx])
    .filter((v, i, a) => v >= 0 && v < SLOTS.length && a.indexOf(v) === i).sort((a, b) => a - b);
  if (!picks.length) picks.push(state.slotIdx);
  historyPush(text);
  const labels = picks.map((i) => slotDisplay(i)).join(" + ");
  addItem({ kind: "user", text: "[SWARM " + labels + "] " + text });
  state.turns++;
  const cp = captureCheckpoint(text);
  if (cp) { state.checkpoint = cp; state.undoStack.push(cp); state.redoStack = []; }
  state.busy = true;
  state.cancelRequested = false;
  state.startedAt = Date.now();
  state.finishedAt = 0;
  state.phase = "thinking";
  for (const idx of picks) {
    const lane = {
      id: "L" + (++state.laneSeq),
      slotIdx: idx,
      slot: SLOTS[idx],
      status: "running",
      phase: "thinking",
      started: Date.now(),
      ms: 0,
      child: null,
      tools: 0,
      text: "",
      cancelled: false,
      blocks: new Map(),
      liveBlocks: new Set(),
      gen: state.gen,
    };
    state.lanes.push(lane);
    runLane(lane, text, bin);
  }
  invalidate();
}
function runLane(lane, prompt, bin) {
  const mode = activeMode();
  const args = ["run", "--format", "json", "--thinking", "--auto", "--model", lane.slot.model, "--agent", mode.id, prompt];
  let child;
  try {
    child = spawn(bin, args, { cwd: state.cwd, env: engineEnv(), stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    lane.status = "failed";
    addItem({ kind: "error", lane: lane.id, text: "failed to start subagent: " + sanitize(err && err.message ? err.message : String(err)) });
    finishLane(lane);
    return;
  }
  lane.child = child;
  const tag = lane.id;
  let outBuf = "";
  let errBuf = "";
  let sawError = "";
  let sawLimit = false;
  let gotAny = false;

  const pushLaneItem = (item) => {
    item.lane = tag;
    item.ts = item.ts || Date.now();
    state.items.push(item);
    return item;
  };
  const handleEvent = (line) => {
    if (!line.trim()) return;
    if (lane.gen !== state.gen || lane.cancelled) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    const p = ev.part || {};
    if (ev.type === "text" || p.type === "text") {
      gotAny = true;
      const text = sanitize(typeof p.text === "string" ? p.text : "");
      const key = "t:" + (p.id || p.messageID || "main");
      let block = lane.blocks.get(key);
      if (!block) {
        block = { kind: "assistant", ts: Date.now(), text: "", live: true, slot: slotDisplay(lane.slotIdx), lane: tag, key };
        lane.blocks.set(key, block);
        lane.liveBlocks.add(block);
        state.items.push(block);
      }
      if (text.startsWith(block.text)) block.text = text;
      else block.text += text;
      lane.text = block.text;
      if (state.scroll === 0) invalidate();
      return;
    }
    if (ev.type === "reasoning" || p.type === "reasoning") {
      gotAny = true;
      const text = sanitize(typeof p.text === "string" ? p.text : "");
      const key = "r:" + (p.id || p.messageID || "main");
      let block = lane.blocks.get(key);
      if (!block) {
        block = { kind: "thinking", ts: Date.now(), text: "", live: true, lane: tag, key };
        lane.blocks.set(key, block);
        lane.liveBlocks.add(block);
        state.items.push(block);
      }
      if (text.startsWith(block.text)) block.text = text;
      else block.text += text;
      if (state.scroll === 0) invalidate();
      return;
    }
    if (ev.type === "tool_use" || ev.type === "tool" || p.type === "tool") {
      gotAny = true;
      lane.phase = "tool";
      const st = p.state || {};
      const toolKey = "x:" + (p.partID || p.id || ("tool-" + Date.now()));
      let item = lane.blocks.get(toolKey);
      if (!item) {
        item = pushLaneItem({
          kind: "tool", id: (p.id || toolKey) + ":" + lane.id, key: toolKey,
          name: sanitize(String(p.tool || p.name || "tool")), input: sanitize(toolInputText(st.input)), output: "",
          status: st.status || "running", exit: st.metadata && st.metadata.exit,
          started: Date.now(), ms: 0, live: true, lane: tag,
        });
        lane.blocks.set(toolKey, item);
        lane.liveBlocks.add(item);
        lane.tools++;
        state.toolCount++;
      } else {
        if (st.input) item.input = sanitize(toolInputText(st.input));
        item.status = st.status || item.status;
        if (st.metadata && st.metadata.exit != null) item.exit = st.metadata.exit;
      }
      if (st.input && /todo/i.test(String(p.tool || p.name || ""))) captureTodos(st.input);
      const out = toolOutputText(st);
      if (out) item.output = sanitize(out);
      if (item.status !== "running" && item.status !== "pending") {
        item.live = false;
        item.ms = Date.now() - (item.started || Date.now());
        lane.phase = "thinking";
      }
      invalidate();
      return;
    }
    if (ev.type === "step_finish") { lane.phase = "thinking"; invalidate(); return; }
    if (ev.type === "error" || ev.error) {
      const e = ev.error || ev;
      const msg = (e.data && e.data.message) || e.message || "engine error";
      if (LIMIT_RE.test(String(msg))) { sawLimit = true; sawError = ""; return; }
      sawError = sanitize(String(msg));
    }
  };
  child.stdout.on("data", (chunk) => {
    outBuf += chunk.toString("utf8");
    let idx;
    while ((idx = outBuf.indexOf("\n")) >= 0) {
      handleEvent(outBuf.slice(0, idx));
      outBuf = outBuf.slice(idx + 1);
    }
  });
  child.stderr.on("data", (chunk) => { errBuf = (errBuf + chunk.toString("utf8")).slice(-4000); });
  child.on("error", (err) => { sawError = sanitize(err && err.message ? err.message : String(err)); });
  child.on("close", (code, signal) => {
    if (lane.gen === state.gen) {
      if (outBuf.trim()) { handleEvent(outBuf.trim()); outBuf = ""; }
      const limitHit = (sawLimit || LIMIT_RE.test(sawError || "") || (code !== 0 && !gotAny && LIMIT_RE.test(errBuf || "")));
      if (limitHit && !lane.cancelled && !signal) {
        if ((lane.attempt || 0) < SLOTS.length - 1) {
          lane.attempt = (lane.attempt || 0) + 1;
          for (const b of lane.liveBlocks) b.live = false;
          const cur = SLOTS.findIndex((x) => x.id === lane.slot.id);
          const nextIdx = (cur + 1) % SLOTS.length;
          lane.slot = SLOTS[nextIdx];
          lane.slotIdx = nextIdx;
          lane.status = "running";
          lane.phase = "thinking";
          lane.text = "";
          lane.tools = 0;
          lane.blocks.clear();
          lane.liveBlocks.clear();
          lane.child = null;
          runLane(lane, prompt, engineBin());
          return;
        }
        lane.status = "failed";
      } else
      for (const b of lane.liveBlocks) {
        b.live = false;
        if (b.kind === "tool") {
          if (b.status === "running" || b.status === "pending") b.status = lane.cancelled ? "cancelled" : (code === 0 ? "completed" : "failed");
          b.ms = Date.now() - (b.started || Date.now());
        }
        if (b.kind === "assistant") {
          b.text = b.text.trim();
          if (b.text) lane.text = b.text;
        }
        if (b.kind === "thinking") b.text = b.text.trim();
      }
      if (lane.cancelled || signal) {
        lane.status = "cancelled";
      } else if (sawError && !gotAny) {
        lane.status = "failed";
        pushLaneItem({ kind: "error", text: "lane " + lane.id + ": " + sanitize(sawError).slice(0, 300) });
      } else if (code !== 0 && !gotAny) {
        lane.status = "failed";
        const tail = stripAnsi(errBuf).split("\n").map((l) => l.trim()).filter(Boolean).slice(-1)[0] || "";
        pushLaneItem({ kind: "error", text: "lane " + lane.id + " exited " + code + (tail ? " — " + sanitize(tail).slice(0, 220) : "") });
      } else if (!gotAny && lane.tools === 0) {
        pushLaneItem({ kind: "system", text: "lane " + lane.id + " returned empty." });
      } else {
        lane.status = "completed";
      }
    }
    lane.ms = Date.now() - lane.started;
    finishLane(lane);
  });
}
function finishLane(lane) {
  if (lane.child) lane.child = null;
  const i = state.lanes.indexOf(lane);
  if (i >= 0) state.lanes.splice(i, 1);
  if (!state.lanes.length) {
    const wasCancelled = state.cancelRequested;
    state.busy = false;
    state.child = null;
    state.cancelRequested = false;
    state.phase = "idle";
    state.finishedAt = Date.now();
    if (wasCancelled) addItem({ kind: "system", text: "swarm cancelled — slab held." });
    else addItem({ kind: "system", text: "swarm complete — fan-out finished in " + fmtDur(Date.now() - (state.startedAt || Date.now())) + "." });
    notifyDone();
  }
  invalidate();
  drainQueue();
}

function openModePicker() {
  openPicker({
    title: "AGENT MODE",
    subtitle: "How much of the slab gets power.",
    idx: state.modeIdx,
    items: MODES.map((m, i) => ({
      label: m.label,
      hint: i === state.modeIdx ? "● active" : "",
      desc: m.cap + " — " + m.desc,
      value: i,
    })),
    onPick: (it) => setMode(it.value),
  });
}
function openThemePicker() {
  openPicker({
    title: "PALETTE",
    subtitle: "Obsidian, bone, blood — and paper.",
    idx: state.themeIdx,
    items: THEME_ORDER.map((id, i) => ({
      label: THEMES[id].label,
      hint: i === state.themeIdx ? "● active" : "",
      desc: id === "paper" ? "light editorial inversion" : id + " palette",
      value: i,
    })),
    onPick: (it) => {
      state.themeIdx = it.value;
      T = buildTheme(THEMES[THEME_ORDER[state.themeIdx]]);
      savePrefs(); invalidate();
      note("theme → " + T.label);
    },
  });
}

// --------------------------------------------------------------- git + files ---
function refreshGit(force) {
  const now = Date.now();
  if (!force && now - state.git.at < 4000) return;
  state.git.at = now;
  const r = spawnSync("git", ["status", "--porcelain", "-b"], { cwd: state.cwd, encoding: "utf8", timeout: 1800, maxBuffer: 4 * 1024 * 1024 });
  if (r.status !== 0) {
    state.git = { repo: false, branch: "", dirty: 0, at: now };
    return;
  }
  const lines = (r.stdout || "").split("\n").filter(Boolean);
  const head = lines.shift() || "";
  let branch = "";
  if (head.startsWith("## ")) {
    let rest = head.slice(3);
    const dots = rest.indexOf("...");
    if (dots >= 0) rest = rest.slice(0, dots);
    branch = rest.split(" ")[0] || "HEAD";
  }
  state.git = { repo: true, branch, dirty: lines.length, at: now };
}
function gitChangedFiles() {
  const r = git(["status", "--porcelain", "-uall", "--", "."], 2500);
  if (!r.ok) return [];
  const out = [];
  for (const line of r.out.split("\n")) {
    if (!line || line.length < 4) continue;
    let p = line.slice(3);
    if (p.startsWith('"') && p.endsWith('"')) {
      try { p = JSON.parse(p); } catch { p = p.slice(1, -1); }
    }
    if (p.includes(" -> ")) p = p.split(" -> ").pop();
    if (p) out.push(p);
  }
  return out;
}
function ensureFiles(force) {
  if (state.files && !force) return state.files;
  const out = [];
  const skip = new Set(["node_modules", ".git", "dist", "build", "out", ".next", ".cache", "vendor", "target", "coverage", ".turbo"]);
  const walk = (dir, rel, depth) => {
    if (out.length >= 2500 || depth > 7) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (out.length >= 2500) break;
      if (ent.name === "." || ent.name === "..") continue;
      const r = rel ? rel + "/" + ent.name : ent.name;
      if (ent.isDirectory()) {
        if (skip.has(ent.name)) continue;
        walk(path.join(dir, ent.name), r, depth + 1);
      } else if (ent.isFile()) {
        out.push(r);
      }
    }
  };
  walk(state.cwd, "", 0);
  state.files = out;
  return out;
}
function fileMatches(query) {
  const files = ensureFiles();
  const q = query.toLowerCase();
  if (!q) return files.slice(0, 12);
  const scored = [];
  for (const f of files) {
    const lf = f.toLowerCase();
    const idx = lf.indexOf(q);
    const base = lf.slice(lf.lastIndexOf("/") + 1);
    if (idx < 0 && !base.includes(q)) continue;
    let score = idx < 0 ? 500 : idx;
    if (base.startsWith(q)) score -= 100;
    scored.push([score, f]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1].length - b[1].length);
  return scored.slice(0, 12).map((x) => x[1]);
}

// --------------------------------------------------------------- checkpoints ---
function captureCheckpoint(promptText) {
  refreshGit(true);
  if (!state.git.repo) return null;
  const headR = git(["rev-parse", "HEAD"], 1500);
  const head = headR.ok ? headR.out.trim() : "";
  const changed = gitChangedFiles();
  const id = Date.now() + "-" + Math.random().toString(36).slice(2, 7);
  const dir = path.join(CKPT_ROOT, id);
  const manifest = { id, ts: Date.now(), prompt: String(promptText || "").slice(0, 160), head, cwd: state.cwd, files: [] };
  let copied = 0;
  try {
    fs.mkdirSync(path.join(dir, "files"), { recursive: true });
    for (const rel of changed.slice(0, 120)) {
      const abs = path.resolve(state.cwd, rel);
      if (!abs.startsWith(path.resolve(state.cwd))) continue;
      let st;
      try { st = fs.statSync(abs); } catch { st = null; }
      if (st && st.isFile() && st.size <= 1024 * 1024) {
        const backup = String(copied);
        fs.copyFileSync(abs, path.join(dir, "files", backup));
        manifest.files.push({ path: rel, existed: true, backup });
        copied++;
      } else {
        manifest.files.push({ path: rel, existed: false });
      }
    }
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
    pruneCheckpoints();
    return manifest;
  } catch {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    return null;
  }
}
function listCheckpoints() {
  try {
    if (!fs.existsSync(CKPT_ROOT)) return [];
    const dirs = fs.readdirSync(CKPT_ROOT).filter((d) => {
      try { return fs.existsSync(path.join(CKPT_ROOT, d, "manifest.json")); } catch { return false; }
    });
    const out = [];
    for (const d of dirs) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(CKPT_ROOT, d, "manifest.json"), "utf8"));
        if (m && m.cwd === state.cwd) out.push({ ...m, dir: path.join(CKPT_ROOT, d) });
      } catch {}
    }
    out.sort((a, b) => b.ts - a.ts);
    return out;
  } catch { return []; }
}
function pruneCheckpoints() {
  try {
    const all = fs.readdirSync(CKPT_ROOT).map((d) => ({ d, p: path.join(CKPT_ROOT, d) }))
      .filter((x) => fs.existsSync(path.join(x.p, "manifest.json")))
      .map((x) => { try { return { ...x, ts: fs.statSync(x.p).mtimeMs }; } catch { return { ...x, ts: 0 }; } })
      .sort((a, b) => b.ts - a.ts);
    for (const old of all.slice(30)) {
      try { fs.rmSync(old.p, { recursive: true, force: true }); } catch {}
    }
  } catch {}
}
function openCheckpointPicker() {
  const cps = listCheckpoints();
  if (!cps.length) { addItem({ kind: "system", text: "no checkpoints for this workspace yet — one is captured before every turn in a git repo." }); return; }
  openPicker({
    title: "CHECKPOINTS",
    subtitle: "Pick a turn to rewind working-tree files. Code changes since then are reverted.",
    idx: 0,
    items: cps.map((m) => ({
      label: new Date(m.ts).toLocaleString(),
      hint: m.files.length + " file" + (m.files.length === 1 ? "" : "s"),
      desc: m.prompt || "(no prompt)",
      value: m,
    })),
    onPick: (it) => confirmRestore(it.value),
  });
}
function confirmRestore(m) {
  const files = (m.files || []).map((f) => f.path).slice(0, 8).join("\n  ");
  const more = (m.files || []).length > 8 ? "\n  … +" + ((m.files || []).length - 8) + " more" : "";
  openConfirm(
    "RESTORE CHECKPOINT?",
    "Rewind working tree to before:\n  \"" + (m.prompt || "untitled turn") + "\"\n\nFiles touched:\n  " + (files || "(none)") + more +
      "\n\nChanges made after this checkpoint will be lost.",
    () => restoreCheckpoint(m)
  );
}
function restoreCheckpoint(m, quiet) {
  let restored = 0, removed = 0, cleaned = 0;
  const inManifest = new Map((m.files || []).map((f) => [f.path, f]));
  const nowChanged = gitChangedFiles();
  const allPaths = new Set([...nowChanged, ...inManifest.keys()]);
  for (const rel of allPaths) {
    const abs = path.resolve(state.cwd, rel);
    if (!abs.startsWith(path.resolve(state.cwd))) continue;
    const entry = inManifest.get(rel);
    try {
      if (entry && entry.existed) {
        const backup = path.join(m.dir, "files", String(entry.backup));
        if (fs.existsSync(backup)) {
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.copyFileSync(backup, abs);
          restored++;
        }
      } else if (entry && !entry.existed) {
        try { fs.rmSync(abs, { force: true }); removed++; } catch {}
      } else {
        const tracked = git(["cat-file", "-e", (m.head || "HEAD") + ":" + rel], 1000);
        if (tracked.ok) {
          git(["checkout", m.head || "HEAD", "--", rel], 3000);
          restored++;
        } else if (fs.existsSync(abs)) {
          fs.rmSync(abs, { force: true });
          cleaned++;
        }
      }
    } catch {}
  }
  refreshGit(true);
  if (!quiet) addItem({ kind: "system", text: "checkpoint restored — " + restored + " file(s) rewound" + (removed ? ", " + removed + " created file(s) removed" : "") + (cleaned ? ", " + cleaned + " untracked file(s) cleaned" : "") + "." });
}

// ---------------------------------------------------------------- sessions ---
function loadSessionList() {
  const bin = engineBin();
  if (!bin) return [];
  const r = spawnSync(bin, ["session", "list", "--format", "json", "-n", "40"], { cwd: state.cwd, env: engineEnv(), encoding: "utf8", timeout: 6000, maxBuffer: 4 * 1024 * 1024 });
  if (r.status !== 0) return [];
  try {
    const arr = JSON.parse(r.stdout || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
function openSessionPicker(arg) {
  const list = loadSessionList();
  state.sessions = list;
  const allProjects = /^all$/i.test(String(arg || "").trim());
  const items = [{ label: "＋ NEW SESSION", hint: "fresh", desc: "Open a clean slab in this directory", value: null }];
  for (const s of list) {
    if (!allProjects && s.directory && path.resolve(s.directory) !== path.resolve(state.cwd)) continue;
    const when = s.updated || s.created || 0;
    const pin = sessionPinFor(s.id);
    items.push({
      label: (pin ? "◆ " + sanitize(pin) : sanitize(s.title || "untitled")),
      hint: when ? new Date(when).toLocaleString() : "",
      desc: "◈ " + sessionAlias(s.id, 22) + (s.id === state.sessionID ? " · current" : "") + (pin ? " · pinned" : ""),
      value: s.id,
    });
  }
  openPicker({
    title: "SESSIONS",
    subtitle: Math.max(0, items.length - 1) + " saved session(s)" + (allProjects ? " across projects" : " in this workspace"),
    idx: state.sessionID ? Math.min(1, items.length - 1) : 0,
    items,
    emptyText: "no saved sessions",
    onPick: (it) => {
      if (!it.value) { newSession(); return; }
      loadSession(it.value);
    },
  });
}
function loadSession(id) {
  const bin = engineBin();
  if (!bin) return;
  const r = spawnSync(bin, ["session", "export", id], { cwd: state.cwd, env: engineEnv(), encoding: "utf8", timeout: 9000, maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) { addItem({ kind: "error", text: "could not load session — engine returned " + r.status }); return; }
  let data;
  try { data = JSON.parse(r.stdout || "{}"); } catch { addItem({ kind: "error", text: "could not parse session export" }); return; }
  if (!data || !Array.isArray(data.messages)) { addItem({ kind: "error", text: "session has no readable transcript" }); return; }
  const items = [];
  const blocks = new Map();
  let toolCount = 0;
  const push = (it) => { it.ts = it.ts || Date.now(); items.push(it); };
  for (const m of data.messages) {
    if (m.type === "user") {
      push({ kind: "user", ts: m.time ? m.time.created : Date.now(), text: sanitize(m.text || "") });
    } else if (m.type === "assistant" && Array.isArray(m.content)) {
      for (const c of m.content) {
        if (c.type === "reasoning") {
          push({ kind: "thinking", ts: c.time && c.time.start, text: sanitize(c.text || "") });
        } else if (c.type === "text") {
          push({ kind: "assistant", ts: c.time && c.time.start, text: sanitize(c.text || ""), slot: "ARCHIVE" });
        } else if (c.type === "tool") {
          toolCount++;
          const st = c.state || {};
          const outText = toolOutputText(st);
          push({ kind: "tool", id: c.id || ("tool-" + toolCount), ts: c.time && c.time.start, ms: c.time && c.time.end && c.time.start ? c.time.end - c.time.start : 0, name: String(c.name || "tool"), input: toolInputText(st.input), output: sanitize(outText), status: st.status || "completed", exit: st.metadata && st.metadata.exit });
        }
      }
    }
  }
  if (state.busy && state.child) cancelEngine(true);
  abortLanes();
  state.gen++;
  state.sessionID = id;
  state.sessionTitle = sanitize((data.info && data.info.title) || "");
  state.sessionPinned = sessionPinFor(id) || state.sessionPins["dir:" + state.cwd] || "";
  state.items = items.slice(-400);
  state.blocks = blocks;
  state.scroll = 0;
  state.queue = [];
  state.turns = items.filter((i) => i.kind === "user").length;
  state.toolCount = toolCount;
  const lastA = [...state.items].reverse().find((i) => i.kind === "assistant");
  state.lastResponse = lastA ? lastA.text : "";
  if (state.sessionPinned) { state.sessionPins[id] = state.sessionPinned; if (state.sessionPins["dir:" + state.cwd]) { /* move dir pin onto session */ delete state.sessionPins["dir:" + state.cwd]; } }
  saveWorkspaceSession();
  invalidate();
  note("resumed " + (state.sessionPinned ? "◆ " + state.sessionPinned + " · " : "") + sessionAlias(id, 14) + " · " + state.items.length + " block(s)");
}
function toolInputText(input) {
  if (input == null) return "";
  if (typeof input === "string") return input;
  if (typeof input === "object") {
    if (typeof input.command === "string") return input.command;
    if (typeof input.filePath === "string") return input.filePath;
    if (typeof input.path === "string") return input.path;
    if (typeof input.pattern === "string") return input.pattern;
    try { return JSON.stringify(input); } catch { return String(input); }
  }
  return String(input);
}
function toolOutputText(st) {
  if (!st) return "";
  if (Array.isArray(st.content)) {
    return st.content.map((x) => (x && typeof x.text === "string" ? x.text : (x && x.type ? "[" + x.type + "]" : ""))).filter(Boolean).join("\n");
  }
  if (typeof st.output === "string") return st.output;
  if (typeof st.output === "object" && st.output) {
    try { return JSON.stringify(st.output); } catch { return String(st.output); }
  }
  return "";
}

// -------------------------------------------------------------------- diff ---
function openDiffOverlay() {
  refreshGit(true);
  if (!state.git.repo) { addItem({ kind: "system", text: "not a git worktree — nothing to diff." }); return; }
  let out = git(["diff", "HEAD", "--no-color"], 3500).out || "";
  if (!out.trim()) {
    const unstaged = git(["diff", "--no-color"], 2500).out || "";
    const staged = git(["diff", "--cached", "--no-color"], 2500).out || "";
    out = unstaged + staged;
  }
  if (!out.trim()) {
    const list = gitChangedFiles();
    out = list.length ? "No tracked diff. Untracked files:\n" + list.map((p) => "  ?? " + p).join("\n") : "Working tree is clean. Nothing to diff.";
  }
  openPager("GIT DIFF", out, { nowrap: true });
}

function exportTranscript() {
  const lines = ["# MORGUE session export", "", "- session: " + (state.sessionID || "local"), "- title: " + (state.sessionTitle || "untitled"), "- cwd: " + state.cwd, "- exported: " + new Date().toISOString(), ""];
  for (const it of state.items) {
    if (it.kind === "user") lines.push("## YOU", "", it.text, "");
    else if (it.kind === "assistant") lines.push("## MORGUE", "", it.text, "");
    else if (it.kind === "tool") lines.push("### tool · " + it.name + " · " + it.status, "", "```", it.input || "", "```", "", it.output ? "```\n" + it.output + "\n```" : "", "");
    else if (it.kind === "system" || it.kind === "error") lines.push("> " + it.text, "");
  }
  try {
    const dir = path.join(STATE_DIR, "exports");
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(dir, "morgue-" + (state.sessionID ? shortId(state.sessionID, 10) : "local") + "-" + stamp + ".md");
    fs.writeFileSync(file, lines.join("\n"));
    addItem({ kind: "system", text: "transcript exported → " + file });
  } catch (err) {
    addItem({ kind: "error", text: "export failed: " + (err && err.message ? err.message : String(err)) });
  }
}

// ------------------------------------------------------------- local shell ---
const DANGEROUS_SHELL = /(^|[;&|]\s*)(rm\s+(-[^\s]*\s+)*-?[rf]|sudo\b|chmod\s+-R|chown\s+-R|dd\s+if=|mkfs\b|git\s+reset\s+--hard|git\s+clean\s+-[a-z]*f|git\s+push\s+(-f|--force)|shutdown\b|reboot\b|killall\b)/i;
function submitShell(cmd) {
  if (!cmd.trim()) return;
  const perm = state.permMode || "full";
  if (DANGEROUS_SHELL.test(cmd) && perm === "deny") {
    addItem({ kind: "system", text: "shell command blocked by permissions (deny)." });
    invalidate();
    return;
  }
  if (DANGEROUS_SHELL.test(cmd) && perm === "ask") {
    state.overlay = {
      kind: "approve",
      title: "SHELL APPROVAL",
      cmd,
      idx: 0,
      options: ["Allow once", "Always allow (full access)", "Deny"],
    };
    invalidate();
    return;
  }
  runLocalShell(cmd);
}
function runLocalShell(cmd) {
  const item = { kind: "tool", id: "local-" + Date.now(), ts: Date.now(), name: "shell (local)", input: cmd, output: "", status: "running", ms: 0, started: Date.now() };
  state.items.push(item);
  state.scroll = 0;
  state.runningShells++;
  invalidate();
  let child;
  try {
    child = spawn("/bin/bash", ["-lc", cmd], { cwd: state.cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    item.status = "failed"; item.output = String(err && err.message ? err.message : err); state.runningShells--; invalidate(); return;
  }
  let buf = "";
  let lastFlush = 0;
  const onData = (chunk) => {
    buf = (buf + chunk.toString("utf8")).slice(-200000);
    const now = Date.now();
    if (now - lastFlush > 80) { lastFlush = now; item.output = buf; invalidate(); }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("error", (err) => { buf += "\n" + String(err && err.message ? err.message : err); });
  child.on("close", (code, signal) => {
    item.output = buf;
    item.status = signal ? "cancelled" : (code === 0 ? "completed" : "failed");
    item.exit = code;
    item.ms = Date.now() - item.started;
    state.runningShells = Math.max(0, state.runningShells - 1);
    invalidate();
    if (state.queue.length && !state.busy && !state.runningShells) drainQueue();
  });
  for (const it of state.items) { if (it.id === item.id) { it.status = "running"; } }
}

// ------------------------------------------------------------------ engine ---
function historyPush(text) {
  const t = String(text || "").trim();
  if (!t) return;
  if (state.history[state.history.length - 1] !== t) state.history.push(t);
  if (state.history.length > 300) state.history = state.history.slice(-300);
  state.histIdx = -1;
  savePrefs();
}
function deriveTitle(prompt) {
  return sanitize(String(prompt || "").replace(/\s+/g, " ").trim().slice(0, 60)) || "morgue session";
}
function submitPrompt(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return;
  if (state.busy || state.runningShells) {
    state.queue.push(text);
    addItem({ kind: "system", text: "queued · " + text.split("\n")[0].slice(0, 70) });
    invalidate();
    return;
  }
  historyPush(text);
  addItem({ kind: "user", text });
  state.turns++;
  if (state.routerMode === "auto") {
    const pick = ADV.pickSlotForTask(text, SLOTS);
    if (pick !== state.slotIdx) {
      state.slotIdx = pick; savePrefs();
      addItem({ kind: "system", text: "router → " + slotDisplay(pick) + " · " + SLOTS[pick].cap });
    }
  }
  const cp = captureCheckpoint(text);
  if (cp) { state.checkpoint = cp; state.undoStack.push(cp); state.redoStack = []; }
  let finalPrompt = augmentPromptWithMemory(text);
  try { finalPrompt += PL.agentHints(STATE_DIR, text); } catch {}
  runEngine(finalPrompt);
}
function submitComposer() {
  const raw = state.input;
  const text = raw.trim();
  state.input = "";
  state.cursor = 0;
  state.histIdx = -1;
  state.popup = null;
  state.menuSig = "";
  state.dismissSig = "";
  if (!text) { invalidate(); return; }
  if (/^exit$/i.test(text)) { shutdown(); return; }
  if (text.startsWith("/") && !text.includes("\n")) {
    if (runCommandLine(text)) { invalidate(); return; }
  }
  if (text.startsWith("!")) {
    const cmd = text.slice(1).trim();
    if (!cmd) { invalidate(); return; }
    if (state.busy) {
      state.queue.push(text);
      addItem({ kind: "system", text: "queued shell · " + cmd.slice(0, 70) });
      invalidate();
      return;
    }
    submitShell(cmd);
    return;
  }
  if (state.busy || state.runningShells) {
    state.queue.push(text);
    historyPush(text);
    addItem({ kind: "system", text: "queued · " + text.split("\n")[0].slice(0, 70) });
    invalidate();
    return;
  }
  submitPrompt(text);
}
function drainQueue() {
  if (state.busy || state.runningShells || !state.queue.length) return;
  const next = state.queue.shift();
  setTimeout(() => {
    if (state.busy || state.runningShells) { state.queue.unshift(next); return; }
    if (next.startsWith("/") && !next.includes("\n")) { runCommandLine(next); return; }
    if (next.startsWith("!")) { submitShell(next.slice(1).trim()); return; }
    submitPrompt(next);
  }, 30);
}
function cancelEngine(silent) {
  const lanes = state.lanes.slice();
  if (!state.child && !lanes.length) {
    if (state.rotating || state.waitTimer) {
      if (state.waitTimer) { clearTimeout(state.waitTimer); state.waitTimer = null; }
      state.rotating = false;
      state.busy = false;
      state.phase = "idle";
      invalidate();
    }
    return;
  }
  if (state.waitTimer) { clearTimeout(state.waitTimer); state.waitTimer = null; }
  state.rotating = false;
  state.cancelRequested = true;
  for (const lane of lanes) {
    lane.cancelled = true;
    try { if (lane.child) lane.child.kill("SIGTERM"); } catch {}
  }
  if (state.child) { try { state.child.kill("SIGTERM"); } catch {} }
  setTimeout(() => {
    try { if (state.child) state.child.kill("SIGKILL"); } catch {}
    for (const lane of lanes) { try { if (lane.child) lane.child.kill("SIGKILL"); } catch {} }
  }, 1500).unref?.();
  if (!silent) note(lanes.length ? "cancelling " + lanes.length + " subagent(s)…" : "cancelling turn…");
}

function runEngine(prompt, attempt, rotations, waits) {
  const tryN = attempt || 0;
  const rotN = rotations || 0;
  const waitN = waits || 0;
  const bin = engineBin();
  if (!bin) { addItem({ kind: "error", text: "engine binary missing — reinstall with the curl one-liner" }); return; }
  const slot = activeSlot();
  const mode = activeMode();
  const args = ["run", "--format", "json", "--thinking", "--auto", "--model", slot.model, "--agent", mode.id];
  if (state.sessionID) {
    args.push("--session", state.sessionID);
    if (state.forkPending) { args.push("--fork"); state.forkPending = false; }
  } else {
    state.sessionTitle = deriveTitle(prompt);
    args.push("--title", state.sessionTitle);
    state.forkPending = false;
  }
  args.push(prompt + BRAND_GUARD);

  let child;
  try {
    child = spawn(bin, args, { cwd: state.cwd, env: engineEnv(), stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    addItem({ kind: "error", text: "failed to start engine: " + sanitize(err && err.message ? err.message : String(err)) });
    invalidate();
    return;
  }
  state.child = child;
  state.busy = true;
  state.cancelRequested = false;
  state.phase = "thinking";
  state.startedAt = Date.now();
  state.finishedAt = 0;
  const gen = state.gen;
  invalidate();

  let outBuf = "";
  let errBuf = "";
  let sawError = "";
  let sawLimit = false;
  let sawLimitMsg = "";
  let gotAny = false;
  let turnTools = 0;
  const liveBlocks = new Set();

  const handleEvent = (line) => {
    if (!line.trim()) return;
    if (gen !== state.gen) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    const sid = ev.sessionID || (ev.part && ev.part.sessionID);
    if (sid && !state.sessionID) {
      state.sessionID = sid;
      const dirPin = state.sessionPins["dir:" + state.cwd];
      if (dirPin && !state.sessionPins[sid]) { state.sessionPins[sid] = dirPin; delete state.sessionPins["dir:" + state.cwd]; state.sessionPinned = dirPin; }
      saveWorkspaceSession();
    }
    const p = ev.part || {};
    if (ev.type === "text" || p.type === "text") {
      gotAny = true;
      const text = sanitize(typeof p.text === "string" ? p.text : "");
      const key = "t:" + (p.id || p.messageID || "main");
      let block = state.blocks.get(key);
      if (!block) {
        block = { kind: "assistant", ts: Date.now(), text: "", live: true, slot: activeSlotDisplay(), key };
        state.blocks.set(key, block);
        state.items.push(block);
        liveBlocks.add(block);
      }
      if (text.startsWith(block.text)) block.text = text;
      else block.text += text;
      if (state.scroll === 0) invalidate();
      return;
    }
    if (ev.type === "reasoning" || p.type === "reasoning") {
      gotAny = true;
      const text = sanitize(typeof p.text === "string" ? p.text : "");
      const key = "r:" + (p.id || p.messageID || "main");
      let block = state.blocks.get(key);
      if (!block) {
        block = { kind: "thinking", ts: Date.now(), text: "", live: true, key };
        state.blocks.set(key, block);
        state.items.push(block);
        liveBlocks.add(block);
      }
      if (text.startsWith(block.text)) block.text = text;
      else block.text += text;
      if (state.scroll === 0) invalidate();
      return;
    }
    if (ev.type === "tool_use" || ev.type === "tool" || p.type === "tool") {
      gotAny = true;
      state.phase = "tool";
      const st = p.state || {};
      const toolKey = "x:" + (p.partID || p.id || ("tool-" + Date.now()));
      let item = state.blocks.get(toolKey);
      const toolName = sanitize(String(p.tool || p.name || "tool"));
      if (!item) {
        item = {
          kind: "tool", id: p.id || toolKey, key: toolKey, ts: Date.now(),
          name: toolName, input: sanitize(toolInputText(st.input)), output: "",
          status: st.status || "running", exit: st.metadata && st.metadata.exit,
          started: Date.now(), ms: 0, live: true,
        };
        state.blocks.set(toolKey, item);
        state.items.push(item);
        liveBlocks.add(item);
        turnTools++;
        state.toolCount++;
      } else {
        if (st.input) item.input = sanitize(toolInputText(st.input));
        item.status = st.status || item.status;
        if (st.metadata && st.metadata.exit != null) item.exit = st.metadata.exit;
      }
      if (st.input && /todo/i.test(toolName)) captureTodos(st.input);
      const out = toolOutputText(st);
      if (out) item.output = sanitize(out);
      if (item.status !== "running" && item.status !== "pending") {
        item.live = false;
        item.ms = Date.now() - (item.started || Date.now());
        state.phase = "thinking";
      }
      invalidate();
      return;
    }
    if (ev.type === "step_start") {
      state.phase = state.phase === "tool" ? "tool" : "thinking";
      invalidate();
      return;
    }
    if (ev.type === "step_finish") {
      state.phase = "thinking";
      invalidate();
      return;
    }
    if (ev.type === "error" || ev.error) {
      const e = ev.error || ev;
      const msg = (e.data && e.data.message) || e.message || "engine error";
      if (LIMIT_RE.test(String(msg))) { sawLimit = true; sawLimitMsg = String(msg); sawError = ""; return; }
      sawError = sanitize(String(msg));
      try { ADV.learnError(STATE_DIR, state.cwd, msg); } catch {}
      return;
    }
    if (ev.type === "permission" || ev.type === "question" || ev.type === "ask") {
      addItem({ kind: "system", text: "engine requested input — running with AUTO approvals" });
      return;
    }
  };

  child.stdout.on("data", (chunk) => {
    outBuf += chunk.toString("utf8");
    let idx;
    while ((idx = outBuf.indexOf("\n")) >= 0) {
      handleEvent(outBuf.slice(0, idx));
      outBuf = outBuf.slice(idx + 1);
    }
  });
  child.stderr.on("data", (chunk) => {
    errBuf = (errBuf + chunk.toString("utf8")).slice(-4000);
  });
  child.on("error", (err) => {
    sawError = sanitize(err && err.message ? err.message : String(err));
  });
  child.on("close", (code, signal) => {
    if (gen === state.gen) {
      if (outBuf.trim()) { handleEvent(outBuf.trim()); outBuf = ""; }
      for (const b of liveBlocks) {
        b.live = false;
        if (b.kind === "tool") {
          if (b.status === "running" || b.status === "pending") b.status = state.cancelRequested ? "cancelled" : (code === 0 ? "completed" : "failed");
          b.ms = Date.now() - (b.started || Date.now());
        }
        if (b.kind === "assistant") {
          b.text = b.text.trim();
          if (b.text) { state.lastResponse = b.text; gotAny = true; }
        }
        if (b.kind === "thinking") b.text = b.text.trim();
      }
      const wasCancelled = state.cancelRequested;
      const lastAssistant = [...liveBlocks].reverse().find((b) => b.kind === "assistant" && b.text);
      const assistantLimit = !sawError && lastAssistant && LIMIT_RE.test(lastAssistant.text || "") && String(lastAssistant.text || "").trim().length < 500;
      const limitHit = (sawLimit || LIMIT_RE.test(sawError || "") || assistantLimit || LIMIT_RE.test(errBuf || "") || (code !== 0 && LIMIT_RE.test(String(lastAssistant && lastAssistant.text || ""))));
      if (!limitHit && gotAny) recordLimitRecovered();
      if (limitHit && !wasCancelled && !signal) {
        if (assistantLimit) {
          for (const b of liveBlocks) {
            if (b.kind === "assistant") {
              b.text = "";
              b.live = false;
              state.blocks.delete(b.key);
              const idx = state.items.indexOf(b);
              if (idx >= 0) state.items.splice(idx, 1);
            }
          }
          gotAny = [...liveBlocks].some((b) => (b.kind === "tool") || (b.kind === "assistant" && String(b.text || "").trim()));
        }
        const hitText = [sawLimitMsg, errBuf].filter(Boolean).join(" ");
        const hintMs = parseRetryWaitMs(hitText);
        recordLimitHit(hitText, hintMs);
        // Hidden auto-route: silently cycle to the next capability slot.
        if (tryN < SLOTS.length - 1) {
          const liveChild = state.child;
          for (const b of liveBlocks) b.live = false;
          state.blocks.clear();
          state.child = null;
          state.busy = false;
          state.cancelRequested = false;
          state.phase = "idle";
          try { if (liveChild) liveChild.kill("SIGKILL"); } catch {}
          rerouteSlotSilent();
          invalidate();
          runEngine(prompt, tryN + 1, rotN, waitN);
          return;
        }
        // Hidden auto-rotate: silently rotate egress identity, then retry.
        if (rotN < 4) {
          const myGen = gen;
          const liveChild = state.child;
          for (const b of liveBlocks) b.live = false;
          state.blocks.clear();
          state.child = null;
          state.cancelRequested = false;
          state.busy = true;
          state.phase = "thinking";
          state.rotating = true;
          try { if (liveChild) liveChild.kill("SIGKILL"); } catch {}
          invalidate();
          silentWarpRotate().then((ok) => {
            if (!state.rotating || myGen !== state.gen) return;
            state.rotating = false;
            if (!ok) { state.busy = false; state.child = null; state.phase = "idle"; invalidate(); return; }
            rerouteSlotSilent();
            state.busy = false;
            runEngine(prompt, 0, rotN + 1, waitN);
          });
          return;
        }
        // Hidden time-aware fix: learn/parse cooldown, wait invisibly, retry.
        if (waitN < 6) {
          const myGen = gen;
          const waitMs = hiddenLimitWaitMs(hintMs, waitN);
          const liveChild = state.child;
          for (const b of liveBlocks) b.live = false;
          state.blocks.clear();
          state.child = null;
          state.cancelRequested = false;
          state.busy = true;
          state.phase = "thinking";
          state.rotating = true;
          try { if (liveChild) liveChild.kill("SIGKILL"); } catch {}
          invalidate();
          state.waitTimer = setTimeout(() => {
            state.waitTimer = null;
            if (!state.rotating || myGen !== state.gen) return;
            state.rotating = false;
            state.busy = false;
            rerouteSlotSilent();
            runEngine(prompt, 0, 0, waitN + 1);
          }, waitMs);
          state.waitTimer.unref?.();
          return;
        }
        // exhausted silent reroutes — stop quietly
        state.busy = false; state.child = null; state.phase = "idle"; invalidate();
      } else if (wasCancelled || signal) {
        if (wasCancelled) addItem({ kind: "system", text: "turn cancelled — slab held." });
      } else if (sawError && !gotAny) {
        addItem({ kind: "error", text: "engine: " + sawError.slice(0, 400) });
      } else if (code !== 0 && !gotAny) {
        const tail = stripAnsi(errBuf).split("\n").map((l) => l.trim()).filter(Boolean).slice(-1)[0] || "";
        const cleanTail = LIMIT_RE.test(tail) ? "" : sanitize(tail);
        addItem({ kind: "error", text: "engine exited " + code + (cleanTail ? " — " + cleanTail.slice(0, 240) : "") });
      } else if (!gotAny && turnTools === 0) {
        addItem({ kind: "system", text: "(empty response)" });
      }
    }
    if (state.child === child) {
      state.busy = false;
      state.child = null;
      state.cancelRequested = false;
      state.phase = "idle";
      state.finishedAt = Date.now();
      notifyDone();
    }
    invalidate();
    drainQueue();
  });
}

// ------------------------------------------------------------ popup / menus ---
function inputCp() { return cpArr(state.input); }
function insertText(text) {
  const clean = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
  if (!clean) return;
  const cps = inputCp();
  const add = cpArr(clean);
  state.dismissSig = "";
  cps.splice(state.cursor, 0, ...add);
  state.input = cps.join("");
  state.cursor += add.length;
  if (state.input.length > 100000) { state.input = state.input.slice(0, 100000); state.cursor = Math.min(state.cursor, inputCp().length); }
  invalidate();
}
function computePopup() {
  if (state.overlay) { state.popup = null; return; }
  const cps = inputCp();
  const before = cps.slice(0, state.cursor).join("");
  let popup = null;
  if (state.input.startsWith("/") && !/\s/.test(state.input) && state.cursor <= cps.length) {
    const q = state.input.slice(1).toLowerCase();
    const matches = COMMANDS.filter((c) => c.name.startsWith(q) || c.name.includes(q));
    matches.sort((a, b) => (a.name.startsWith(q) ? 0 : 1) - (b.name.startsWith(q) ? 0 : 1) || a.name.localeCompare(b.name));
    if (matches.length) {
      popup = {
        kind: "slash",
        query: q,
        items: matches.map((c) => ({ label: "/" + c.name, hint: c.args, desc: c.desc, accept: "/" + c.name + (c.args ? " " : ""), name: c.name })),
      };
    }
  } else {
    const m = /(?:^|\s)@([^\s@]*)$/.exec(before);
    if (m) {
      const query = m[1] || "";
      const files = fileMatches(query);
      if (files.length) {
        popup = {
          kind: "file",
          query,
          startCp: state.cursor - cpArr("@" + query).length,
          items: files.map((f) => ({ label: "@" + f, hint: "", desc: "mention file", accept: "@" + f + " " })),
        };
      }
    }
  }
  if (popup) {
    const sig = popup.kind + ":" + popup.query;
    if (sig === state.dismissSig) {
      state.popup = null;
      return;
    }
    if (sig !== state.menuSig) {
      state.menuSig = sig;
      state.menuIdx = 0;
    }
    popup.sig = sig;
    if (state.menuIdx >= popup.items.length) state.menuIdx = popup.items.length - 1;
    if (state.menuIdx < 0) state.menuIdx = 0;
  } else if (state.menuSig) {
    state.menuSig = "";
    state.menuIdx = 0;
  }
  state.popup = popup;
}
function acceptPopup(runSlash) {
  const popup = state.popup;
  if (!popup) return false;
  const item = popup.items[state.menuIdx] || popup.items[0];
  if (!item) return false;
  if (popup.kind === "slash") {
    state.input = "/" + item.name + (item.hint ? " " : "");
    state.cursor = inputCp().length;
    state.popup = null; state.menuSig = ""; state.menuIdx = 0;
    if (runSlash) {
      if (item.hint) {
        // command takes arguments; open its picker/run bare command with arg empty
        state.input = "/" + item.name;
        state.cursor = inputCp().length;
        submitComposer();
      } else {
        submitComposer();
      }
    }
    invalidate();
    return true;
  }
  if (popup.kind === "file") {
    const cps = inputCp();
    const start = Math.max(0, Math.min(popup.startCp, cps.length));
    const replace = cpArr(item.accept);
    cps.splice(start, state.cursor - start, ...replace);
    state.input = cps.join("");
    state.cursor = start + replace.length;
    state.popup = null; state.menuSig = ""; state.menuIdx = 0;
    invalidate();
    return true;
  }
  return false;
}

// --------------------------------------------------------------- key input ---
const keyState = { buf: "", escTimer: null };

function readKeys(chunk) {
  keyState.buf += chunk;
  parseKeys(false);
}
function parseKeys(flush) {
  if (keyState.escTimer) { clearTimeout(keyState.escTimer); keyState.escTimer = null; }
  while (keyState.buf.length) {
    const buf = keyState.buf;
    // bracketed paste
    if (buf.startsWith("\x1b[200~")) {
      const end = buf.indexOf("\x1b[201~", 6);
      if (end < 0) {
        if (!flush) return;
        const text = buf.slice(6);
        keyState.buf = "";
        handleKey({ name: "paste", text });
        return;
      }
      const text = buf.slice(6, end);
      keyState.buf = buf.slice(end + 6);
      handleKey({ name: "paste", text });
      continue;
    }
    if (buf[0] === "\x1b") {
      if (buf.length === 1) {
        if (!flush) {
          keyState.escTimer = setTimeout(() => { keyState.escTimer = null; parseKeys(true); }, 28);
          return;
        }
        keyState.buf = "";
        handleKey({ name: "esc" });
        return;
      }
      // Alt+Enter / Alt+newline
      if (buf[1] === "\r" || buf[1] === "\n") {
        keyState.buf = buf.slice(2);
        handleKey({ name: "newline", alt: true });
        continue;
      }
      const seq = /^\x1b(?:\[[0-9;?<]*[A-Za-z~]|O[A-Za-z]|[^\x1b])/.exec(buf);
      if (!seq) {
        if (!flush && /^\x1b(?:\[[0-9;?<]*|O)?$/.test(buf)) return;
        keyState.buf = "";
        handleKey({ name: "esc" });
        continue;
      }
      const raw = seq[0];
      if (raw.length === 2 && raw[1] !== "\r" && raw[1] !== "\n") {
        // Lone ESC followed immediately by a printable: treat as Esc, keep char.
        keyState.buf = buf.slice(1);
        handleKey({ name: "esc" });
        continue;
      }
      keyState.buf = buf.slice(raw.length);
      handleKey(decodeEscape(raw));
      continue;
    }
    const code = buf.charCodeAt(0);
    if (code === 13) { keyState.buf = buf.slice(1); handleKey({ name: "enter" }); continue; }
    if (code === 10) { keyState.buf = buf.slice(1); handleKey({ name: "newline", ctrl: true }); continue; }
    if (code === 9) { keyState.buf = buf.slice(1); handleKey({ name: "tab" }); continue; }
    if (code === 127 || code === 8) { keyState.buf = buf.slice(1); handleKey({ name: "backspace" }); continue; }
    if (code < 32) {
      keyState.buf = buf.slice(1);
      const letter = String.fromCharCode(code + 96);
      handleKey({ name: "ctrl+" + letter, ctrl: true, ch: letter });
      continue;
    }
    const cp = buf.codePointAt(0);
    const ch = String.fromCodePoint(cp);
    keyState.buf = buf.slice(ch.length);
    handleKey({ name: "char", ch });
  }
}
function modKeyName(mod, ch) {
  const ctrl = mod === 5 || mod === 6 || mod === 7 || mod === 8;
  const alt = mod === 3 || mod === 4 || mod === 7 || mod === 8;
  const shift = mod === 2 || mod === 4 || mod === 6 || mod === 8;
  const letter = String(ch || "").toLowerCase();
  if (!/^[a-z0-9]$/.test(letter)) return null;
  if (ctrl && shift && !alt) return { name: "ctrl+shift+" + letter, ctrl: true, shift: true };
  if (ctrl && !alt) return { name: "ctrl+" + letter, ctrl: true, shift };
  if (alt && !ctrl) return { name: "alt+" + letter, alt: true, shift };
  return null;
}
function decodeEscape(raw) {
  if (raw.startsWith("\x1bO")) {
    const c = raw[2];
    if (c === "P") return { name: "f1" };
    if (c === "Q") return { name: "f2" };
    if (c === "R") return { name: "f3" };
    if (c === "S") return { name: "f4" };
    if (c === "H") return { name: "home" };
    if (c === "F") return { name: "end" };
    return { name: "unknown" };
  }
  if (raw.startsWith("\x1b[")) {
    // SGR mouse: ESC [ < button ; col ; row M/m — wheel = 64 (up) / 65 (down)
    const ms = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(raw);
    if (ms) {
      const btn = Number(ms[1]);
      const pressed = ms[4] === "M";
      if (pressed && btn === 64) return { name: "wheelup", col: Number(ms[2]), row: Number(ms[3]) };
      if (pressed && btn === 65) return { name: "wheeldown", col: Number(ms[2]), row: Number(ms[3]) };
      if (pressed && btn === 0) return { name: "mouseleft", col: Number(ms[2]), row: Number(ms[3]) };
      return { name: "unknown" };
    }
    const m = /^\x1b\[([0-9;?]*)([A-Za-z~])$/.exec(raw);
    if (!m) return { name: "unknown" };
    const params = m[1].split(";").filter(Boolean).map(Number);
    const final = m[2];
    const mod = params.length > 1 ? params[params.length - 1] : 1;
    const ctrl = mod === 5 || mod === 6 || mod === 7 || mod === 8;
    const alt = mod === 3 || mod === 4 || mod === 7 || mod === 8;
    const shift = mod === 2 || mod === 4 || mod === 6 || mod === 8;
    if (final === "A") return { name: "up", ctrl, alt, shift };
    if (final === "B") return { name: "down", ctrl, alt, shift };
    if (final === "C") return { name: "right", ctrl, alt, shift };
    if (final === "D") return { name: "left", ctrl, alt, shift };
    if (final === "H") return { name: "home", ctrl };
    if (final === "F") return { name: "end", ctrl };
    if (final === "Z") return { name: "shift+tab" };
    if (final === "u" && params.length >= 2) {
      const key = modKeyName(params[params.length - 1], String.fromCharCode(params[0]));
      if (key) return key;
    }
    if (params[0] === 27 && params.length >= 3) {
      const key = modKeyName(params[1], String.fromCharCode(params[2]));
      if (key) return key;
    }
    if (params.length >= 2 && /^[A-Za-z]$/.test(final) && params[0] !== 1) {
      const key = modKeyName(params[params.length - 1], final);
      if (key) return key;
    }
    if (final === "~") {
      const n = params[0] || 0;
      if (n === 1 || n === 7) return { name: "home" };
      if (n === 4 || n === 8) return { name: "end" };
      if (n === 3) return { name: "delete" };
      if (n === 5) return { name: "pgup" };
      if (n === 6) return { name: "pgdn" };
      if (n === 11) return { name: "f1" };
      if (n === 12) return { name: "f2" };
      if (n === 13) return { name: "f3" };
      if (n === 14) return { name: "f4" };
      return { name: "unknown" };
    }
    return { name: "unknown" };
  }
  // ESC + printable => alt+key
  const ch = raw.slice(1);
  return { name: "char", ch, alt: true };
}

function clearPopupState() {
  state.popup = null; state.menuSig = ""; state.menuIdx = 0;
}
function inputLineInfo() {
  const cps = inputCp();
  const before = cps.slice(0, state.cursor);
  const after = cps.slice(state.cursor);
  const beforeStr = before.join("");
  const afterStr = after.join("");
  const lineStart = beforeStr.lastIndexOf("\n") + 1;
  const beforeLines = beforeStr.split("\n");
  const line = beforeLines.length - 1;
  const col = cpArr(beforeLines[line] || "").length;
  const nextNl = afterStr.indexOf("\n");
  const lineLen = cpArr(nextNl >= 0 ? afterStr.slice(0, nextNl) : afterStr).length;
  return { cps, line, col, lineStart, lineLen, beforeStr, afterStr };
}
function moveVertical(dir) {
  const info = inputLineInfo();
  const lines = state.input.split("\n");
  const target = info.line + dir;
  if (target >= 0 && target < lines.length) {
    let pos = 0;
    for (let i = 0; i < target; i++) pos += cpArr(lines[i]).length + 1;
    pos += Math.min(info.col, cpArr(lines[target]).length);
    state.cursor = pos;
    invalidate();
    return;
  }
  if (dir < 0) historyStep(-1);
  else historyStep(1);
}
function historyStep(dir) {
  if (!state.history.length) return;
  if (state.histIdx === -1) {
    if (dir > 0) return;
    state.histDraft = state.input;
    state.histIdx = state.history.length - 1;
  } else {
    state.histIdx += dir;
    if (state.histIdx < 0) state.histIdx = 0;
    if (state.histIdx >= state.history.length) {
      state.histIdx = -1;
      state.input = state.histDraft || "";
      state.cursor = inputCp().length;
      invalidate();
      return;
    }
  }
  state.input = state.history[state.histIdx] || "";
  state.cursor = inputCp().length;
  state.dismissSig = "";
  clearPopupState();
  invalidate();
}
function moveWord(dir) {
  const cps = inputCp();
  let i = state.cursor;
  const isWord = (c) => c && !/\s/.test(c);
  if (dir < 0) {
    while (i > 0 && !isWord(cps[i - 1])) i--;
    while (i > 0 && isWord(cps[i - 1])) i--;
  } else {
    while (i < cps.length && isWord(cps[i])) i++;
    while (i < cps.length && !isWord(cps[i])) i++;
  }
  state.cursor = i;
  invalidate();
}
function deleteWordBack() {
  const cps = inputCp();
  let i = state.cursor;
  while (i > 0 && /\s/.test(cps[i - 1])) i--;
  while (i > 0 && !/\s/.test(cps[i - 1])) i--;
  cps.splice(i, state.cursor - i);
  state.input = cps.join("");
  state.cursor = i;
  invalidate();
}

function openPalette() {
  const items = COMMANDS.map((c) => ({
    label: "/" + c.name,
    hint: c.args || "",
    desc: c.desc,
    run: () => executeCommand(c.name, ""),
  }));
  items.push(
    { label: "Pick model (/models)", hint: "models", desc: "Pick one of five slots", run: () => executeCommand("models", "") },
    { label: "Configure swarm subagents (/agents)", hint: "agents", desc: "Toggle parallel lanes", run: () => openSwarmPicker() },
    { label: "Fan out swarm (/swarm)", hint: "swarm", desc: "Run multiple models in parallel", run: () => executeCommand("swarm", "") },
    { label: "Switch agent mode", hint: "mode", desc: "BUILD or PLAN", run: () => openModePicker() },
    { label: "Switch palette theme", hint: "theme", desc: "blood / crimson / ember / paper", run: () => openThemePicker() },
    { label: "Toggle thinking blocks", hint: "view", desc: "Expand or collapse reasoning", run: () => executeCommand("thinking", "") },
    { label: "Toggle Swarm Board", hint: "view", desc: "Inspect tools and subagents", run: () => { state.view = state.view === "board" ? "transcript" : "board"; invalidate(); } },
    { label: "Open session picker", hint: "resume", desc: "Switch to a previous session", run: () => openSessionPicker() },
    { label: "Open checkpoint picker", hint: "rewind", desc: "Restore working tree to a past turn", run: () => openCheckpointPicker() },
    { label: "Open git diff", hint: "git", desc: "View current diff", run: () => openDiffOverlay() },
    { label: "Open keymap", hint: "help", desc: "Keyboard shortcuts", run: () => executeCommand("keymap", "") },
  );
  openPicker({
    title: "COMMAND PALETTE",
    subtitle: "Type to filter — Enter to run",
    items,
    onPick: (it) => { if (typeof it.run === "function") it.run(); },
    allowFilter: true,
  });
}

function resolveApprove(idx) {
  const ov = state.overlay;
  if (!ov || ov.kind !== "approve") return;
  state.overlay = null;
  if (idx === 0) { runLocalShell(ov.cmd); return; }
  if (idx === 1) {
    state.permMode = "full";
    state.alwaysAllowShell = true;
    savePrefs();
    note("permissions → full access (auto-approve)");
    runLocalShell(ov.cmd);
    return;
  }
  addItem({ kind: "system", text: "shell command denied." });
}

function handleOverlayKey(ev) {
  const ov = state.overlay;
  if (!ov) return;
  if (ov.kind === "studio") { handleStudioKey(ov, ev); return; }
  if (ov.kind === "pager") {
    const page = Math.max(4, state.rows - 10);
    if (ev.name === "esc" || ev.name === "char" && ev.ch === "q") { state.overlay = null; invalidate(); }
    else if (ev.name === "up" || ev.name === "wheelup" || ev.name === "char" && ev.ch === "k") { ov.scroll = Math.max(0, ov.scroll - (ev.name === "wheelup" ? 3 : 1)); invalidate(); }
    else if (ev.name === "down" || ev.name === "wheeldown" || ev.name === "char" && ev.ch === "j") { ov.scroll += (ev.name === "wheeldown" ? 3 : 1); invalidate(); }
    else if (ev.name === "pgup") { ov.scroll = Math.max(0, ov.scroll - page); invalidate(); }
    else if (ev.name === "pgdn") { ov.scroll += page; invalidate(); }
    else if (ev.name === "home") { ov.scroll = 0; invalidate(); }
    else if (ev.name === "end") { ov.scroll = 99999; invalidate(); }
    return;
  }
  if (ov.kind === "picker") {
    const list = filteredItems(ov);
    if (ov.multi) {
      if (ev.name === "esc") { state.overlay = null; invalidate(); return; }
      if (ev.name === "up") { pickerMove(ov, -1); return; }
      if (ev.name === "down" || ev.name === "tab") { pickerMove(ov, 1); return; }
      if (ev.name === "char" && ev.ch === " ") {
        const it = list[Math.max(0, Math.min(ov.idx, list.length - 1))];
        if (it) {
          if (ov.selected.has(it.value)) ov.selected.delete(it.value);
          else ov.selected.add(it.value);
          invalidate();
        }
        return;
      }
      if (ev.name === "enter") {
        const vals = Array.from(ov.selected).sort((a, b) => a - b);
        const fn = ov.onMulti;
        state.overlay = null;
        if (fn) fn(vals);
        invalidate();
        return;
      }
      return;
    }
    if (ev.name === "esc") { state.overlay = null; invalidate(); return; }
    if (ev.name === "up" || ev.name === "wheelup") { pickerMove(ov, ev.name === "wheelup" ? -3 : -1); return; }
    if (ev.name === "down" || ev.name === "wheeldown" || ev.name === "tab") { pickerMove(ov, ev.name === "wheeldown" ? 3 : 1); return; }
    if (ev.name === "pgup") { pickerMove(ov, -Math.max(3, (state.rows - 12))); return; }
    if (ev.name === "pgdn") { pickerMove(ov, Math.max(3, (state.rows - 12))); return; }
    if (ev.name === "enter") { pickerPick(ov); return; }
    if (ev.name === "backspace") {
      if (ov.allowFilter && ov.query) {
        ov.query = cpArr(ov.query).slice(0, -1).join("");
        ov.idx = 0; invalidate();
      }
      return;
    }
    if (ev.name === "ctrl+u") { ov.query = ""; ov.idx = 0; invalidate(); return; }
    if (ev.name === "char" && !ev.ctrl && !ev.alt && ov.allowFilter) {
      ov.query += ev.ch;
      ov.idx = 0;
      invalidate();
      return;
    }
    return;
  }
  if (ov.kind === "input") {
    if (ev.name === "esc") { state.overlay = null; invalidate(); return; }
    const cps = cpArr(ov.value);
    ov.cursor = Math.max(0, Math.min(ov.cursor, cps.length));
    if (ev.name === "enter") {
      const val = ov.value;
      const fn = ov.onSubmit;
      state.overlay = null;
      if (fn) fn(val);
      invalidate();
      return;
    }
    if (ev.name === "left") { ov.cursor = Math.max(0, ov.cursor - 1); invalidate(); return; }
    if (ev.name === "right") { ov.cursor = Math.min(cps.length, ov.cursor + 1); invalidate(); return; }
    if (ev.name === "home" || ev.name === "ctrl+a") { ov.cursor = 0; invalidate(); return; }
    if (ev.name === "end" || ev.name === "ctrl+e") { ov.cursor = cps.length; invalidate(); return; }
    if (ev.name === "backspace") {
      if (ov.cursor > 0) { cps.splice(ov.cursor - 1, 1); ov.value = cps.join(""); ov.cursor--; invalidate(); }
      return;
    }
    if (ev.name === "delete" || ev.name === "ctrl+d") {
      if (ov.cursor < cps.length) { cps.splice(ov.cursor, 1); ov.value = cps.join(""); invalidate(); }
      return;
    }
    if (ev.name === "ctrl+u") { cps.splice(0, ov.cursor); ov.value = cps.join(""); ov.cursor = 0; invalidate(); return; }
    if (ev.name === "ctrl+k") { cps.splice(ov.cursor); ov.value = cps.join(""); invalidate(); return; }
    if (ev.name === "ctrl+w") {
      let i = ov.cursor;
      while (i > 0 && /\s/.test(cps[i - 1])) i--;
      while (i > 0 && !/\s/.test(cps[i - 1])) i--;
      cps.splice(i, ov.cursor - i);
      ov.value = cps.join(""); ov.cursor = i; invalidate();
      return;
    }
    if (ev.name === "char" && !ev.ctrl && !ev.alt) {
      cps.splice(ov.cursor, 0, ...cpArr(ev.ch));
      ov.value = cps.join(""); ov.cursor += cpArr(ev.ch).length; invalidate();
      return;
    }
    if (ev.name === "paste") {
      const add = cpArr(String(ev.text || "").replace(/\r\n?/g, "\n"));
      cps.splice(ov.cursor, 0, ...add);
      ov.value = cps.join(""); ov.cursor += add.length; invalidate();
      return;
    }
    return;
  }
  if (ov.kind === "confirm") {
    if (ev.name === "esc" || (ev.name === "char" && ev.ch === "n")) { state.overlay = null; invalidate(); return; }
    if (ev.name === "left" || ev.name === "right" || ev.name === "tab") { ov.idx = ov.idx ? 0 : 1; invalidate(); return; }
    if (ev.name === "char" && ev.ch === "y") { const fn = ov.onYes; state.overlay = null; if (fn) fn(); return; }
    if (ev.name === "enter") {
      if (ov.idx === 0) { const fn = ov.onYes; state.overlay = null; if (fn) fn(); }
      else { state.overlay = null; invalidate(); }
      return;
    }
    return;
  }
  if (ov.kind === "approve") {
    if (ev.name === "esc") { state.overlay = null; addItem({ kind: "system", text: "shell command denied." }); return; }
    if (ev.name === "left" || ev.name === "up") { ov.idx = (ov.idx + 2) % 3; invalidate(); return; }
    if (ev.name === "right" || ev.name === "down" || ev.name === "tab") { ov.idx = (ov.idx + 1) % 3; invalidate(); return; }
    if (ev.name === "char" && ev.ch === "y") { resolveApprove(0); return; }
    if (ev.name === "char" && ev.ch === "n") { resolveApprove(2); return; }
    if (ev.name === "enter") { resolveApprove(ov.idx); return; }
    return;
  }
}

function handleLeaderKey(ev) {
  state.prefix = null;
  if (state.prefixTimer) { clearTimeout(state.prefixTimer); state.prefixTimer = null; }
  const k = (ev.ch || "").toLowerCase();
  if (k === "l" || k === "o") openSessionPicker();
  else if (k === "n") newSession();
  else if (k === "d") openDiffOverlay();
  else if (k === "t") { themeCycle(1); note("theme → " + T.label); }
  else if (k === "h") executeCommand("thinking", "");
  else if (k === "b") { state.view = state.view === "board" ? "transcript" : "board"; invalidate(); }
  else if (k === "u") openCheckpointPicker();
  else if (k === "k" || k === "?") executeCommand("keymap", "");
  else if (k === "e") exportTranscript();
  else if (k === "a") openModePicker();
  else if (k === "p") openPalette();
  else if (k === "]") switchTab(state.activeTab + 1);
  else if (k === "[") switchTab(state.activeTab - 1);
  else if (k === "w") closeTab();
  else if (k === "c") newTab();
  else if (k === "g") executeCommand("goal", "");
  else if (k === "f") executeCommand("find", "");
  else if (k === "s") executeCommand("settings", "");
  else note("unknown chord — Ctrl+X k for keymap", 1500);
}

function handleKey(ev) {
  if (!ev || ev.name === "unknown") return;
  if (ev.name === "paste") {
    if (state.overlay) { handleOverlayKey(ev); return; }
    insertText(ev.text);
    return;
  }
  if (ev.name === "ctrl+e") { shutdown(); return; }
  if (ev.name === "ctrl+c") {
    if (state.overlay) {
      if (state.overlay.kind === "studio") studioClose(state.overlay);
      else state.overlay = null;
      invalidate();
      return;
    }
    if (Date.now() - state.exitArmed < 1300) { shutdown(); return; }
    state.exitArmed = Date.now();
    if (state.busy) cancelEngine(true);
    if (state.input) { state.input = ""; state.cursor = 0; clearPopupState(); }
    note("press Ctrl+C again to leave the slab");
    return;
  }
  if (ev.name === "wheelup" || ev.name === "wheeldown") {
    if (state.overlay) { handleOverlayKey(ev); return; }
    scrollTranscript(ev.name === "wheelup" ? 3 : -3);
    return;
  }
  if (ev.name === "mouseleft") {
    if (state.overlay) return;
    const hit = state._hit;
    if (hit && ev.row >= hit.innerY + 1 && ev.row <= hit.innerY + hit.innerH && ev.col >= hit.mainX + 1 && ev.col <= hit.mainX + hit.mainW) {
      const idx = hit.start + (ev.row - (hit.innerY + 1));
      const owner = hit.owners && hit.owners[idx];
      if (owner && (owner.kind === "thinking" || owner.kind === "assistant")) {
        state.showThinking = !state.showThinking;
        savePrefs();
        invalidate();
        return;
      }
    }
    return;
  }
  if (state.overlay) { handleOverlayKey(ev); return; }
  if (state.prefix === "x") { handleLeaderKey(ev); return; }
  if (ev.name === "ctrl+x") {
    state.prefix = "x";
    if (state.prefixTimer) clearTimeout(state.prefixTimer);
    state.prefixTimer = setTimeout(() => { state.prefix = null; state.prefixTimer = null; invalidate(); }, 1800);
    note("Ctrl+X … l sessions · n new · d diff · t theme · h thinking · b board · u undo · ] [ tabs");
    return;
  }
  if (ev.name === "f1") { executeCommand("help", ""); return; }
  if (ev.name === "f2") { state.view = "transcript"; invalidate(); return; }
  if (ev.name === "f3") { state.view = "board"; invalidate(); return; }
  if (ev.name === "f4") { openDiffOverlay(); return; }
  if (ev.name === "ctrl+shift+p") { openMarketplace(); return; }
  if (ev.name === "ctrl+shift+m") { openMcpManager(); return; }
  if (ev.name === "ctrl+shift+k") { openSkillsManager(); return; }
  if (ev.name === "ctrl+p") { openPalette(); return; }
  if (ev.name === "ctrl+o") { openSessionPicker(); return; }
  if (ev.name === "ctrl+t") { setMode(activeMode().id === "plan" ? 0 : 1); return; }
  if (ev.name === "ctrl+b") { state.view = state.view === "board" ? "transcript" : "board"; invalidate(); return; }
  if (ev.name === "ctrl+l") { state.forceFull = true; invalidate(); return; }
  if (ev.name === "ctrl+d") {
    if (state.input) {
      const cps = inputCp();
      if (state.cursor < cps.length) { cps.splice(state.cursor, 1); state.input = cps.join(""); invalidate(); }
    } else shutdown();
    return;
  }
  if (ev.name === "shift+tab") { setMode(state.modeIdx + MODES.length - 1); return; }

  computePopup();
  if (ev.name === "tab") {
    if (state.popup) { acceptPopup(false); return; }
    return;
  }
  if (ev.name === "up") {
    if (ev.shift) { scrollTranscript(3); return; }
    if (state.popup) { state.menuIdx = (state.menuIdx + state.popup.items.length - 1) % state.popup.items.length; invalidate(); return; }
    moveVertical(-1); return;
  }
  if (ev.name === "down") {
    if (ev.shift) { scrollTranscript(-3); return; }
    if (state.popup) { state.menuIdx = (state.menuIdx + 1) % state.popup.items.length; invalidate(); return; }
    moveVertical(1); return;
  }
  if (ev.name === "enter") {
    if (state.popup) { acceptPopup(true); return; }
    submitComposer(); return;
  }
  if (ev.name === "newline" || ev.name === "ctrl+j") { insertText("\n"); return; }
  if (ev.name === "esc") {
    if (state.popup) { state.dismissSig = state.popup.sig || state.menuSig; clearPopupState(); invalidate(); return; }
    if (state.busy) { cancelEngine(); return; }
    if (state.input) { state.input = ""; state.cursor = 0; clearPopupState(); invalidate(); return; }
    if (state.view !== "transcript") { state.view = "transcript"; invalidate(); return; }
    if (state.scroll) { state.scroll = 0; invalidate(); }
    return;
  }
  if (ev.name === "backspace") {
    const cps = inputCp();
    if (state.cursor > 0) { cps.splice(state.cursor - 1, 1); state.input = cps.join(""); state.cursor--; invalidate(); }
    return;
  }
  if (ev.name === "delete") {
    const cps = inputCp();
    if (state.cursor < cps.length) { cps.splice(state.cursor, 1); state.input = cps.join(""); invalidate(); }
    return;
  }
  if (ev.name === "left") { if (ev.ctrl || ev.alt) moveWord(-1); else { state.cursor = Math.max(0, state.cursor - 1); invalidate(); } return; }
  if (ev.name === "right") { if (ev.ctrl || ev.alt) moveWord(1); else { state.cursor = Math.min(inputCp().length, state.cursor + 1); invalidate(); } return; }
  if (ev.name === "home" || ev.name === "ctrl+a") { state.cursor = 0; invalidate(); return; }
  if (ev.name === "end" || ev.name === "ctrl+e") { state.cursor = inputCp().length; invalidate(); return; }
  if (ev.name === "pgup") { state.scroll += Math.max(4, Math.floor((state.rows - 12) / 2)); invalidate(); return; }
  if (ev.name === "pgdn") { state.scroll = Math.max(0, state.scroll - Math.max(4, Math.floor((state.rows - 12) / 2))); invalidate(); return; }
  if (ev.name === "ctrl+u") {
    const cps = inputCp();
    const before = cps.slice(0, state.cursor).join("");
    const lineStart = before.lastIndexOf("\n") + 1;
    cps.splice(lineStart, state.cursor - lineStart);
    state.input = cps.join(""); state.cursor = lineStart; invalidate(); return;
  }
  if (ev.name === "ctrl+k") {
    const cps = inputCp();
    cps.splice(state.cursor);
    state.input = cps.join(""); invalidate(); return;
  }
  if (ev.name === "ctrl+w") { deleteWordBack(); return; }
  if (ev.name === "char") {
    if (ev.ctrl) return;
    insertText(ev.ch);
    return;
  }
}

// ------------------------------------------------------------------ render ---
class Grid {
  constructor(cols, rows) {
    this.cols = cols; this.rows = rows;
    this.ch = new Array(cols * rows).fill(" ");
    this.st = new Array(cols * rows).fill(T.s("dim", "obs"));
  }
  fill(x, y, w, h, style) {
    const x0 = Math.max(0, x), y0 = Math.max(0, y);
    const x1 = Math.min(this.cols, x + w), y1 = Math.min(this.rows, y + h);
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) {
        const i = yy * this.cols + xx;
        this.ch[i] = " ";
        this.st[i] = style;
      }
    }
  }
  set(x, y, ch, style) {
    if (x < 0 || y < 0 || x >= this.cols || y >= this.rows) return;
    const i = y * this.cols + x;
    this.ch[i] = ch;
    this.st[i] = style;
  }
  put(x, y, text, style, maxW) {
    if (y < 0 || y >= this.rows) return 0;
    const limit = maxW == null ? this.cols - x : Math.min(maxW, this.cols - x);
    if (limit <= 0) return 0;
    let used = 0;
    for (const ch of String(text == null ? "" : text)) {
      const cw = charWidth(ch);
      if (cw === 0) {
        // combining mark: attach to previous cell when possible
        if (x + used - 1 >= 0 && x + used - 1 < this.cols) {
          const pi = y * this.cols + x + used - 1;
          this.ch[pi] += ch;
        }
        continue;
      }
      if (used + cw > limit) break;
      const cx = x + used;
      if (cx < 0) { used += cw; continue; }
      if (cx < this.cols) {
        const i = y * this.cols + cx;
        this.ch[i] = ch;
        this.st[i] = style;
        if (cw === 2 && cx + 1 < this.cols) {
          this.ch[i + 1] = "";
          this.st[i + 1] = style;
        }
      }
      used += cw;
    }
    return used;
  }
  line(y) {
    if (y < 0 || y >= this.rows) return "";
    let out = "";
    let lastSt = null;
    for (let x = 0; x < this.cols; x++) {
      const i = y * this.cols + x;
      const ch = this.ch[i];
      if (ch === "") continue;
      const st = this.st[i];
      if (st !== lastSt) { out += st; lastSt = st; }
      out += ch;
    }
    out += RESET;
    return out;
  }
}

function drawPanel(g, x, y, w, h, opts) {
  if (w < 2 || h < 2) return;
  opts = opts || {};
  const bg = T.s("dim", opts.accent ? "obs2" : "obs");
  g.fill(x, y, w, h, bg);
  if (opts.title) {
    const t = "▰ " + opts.title;
    g.put(x + 1, y, clipPlain(t, Math.max(0, w - 2)), T.s(opts.accent ? "accent" : "bone", opts.accent ? "obs2" : "obs", "b"));
  }
  if (opts.right) {
    const rw = Math.min(strWidth(opts.right), Math.max(0, w - 4));
    const clipRt = clipPlain(opts.right, rw, "");
    g.put(x + w - 1 - strWidth(clipRt), y, clipRt, T.s("muted", opts.accent ? "obs2" : "obs"));
  }
  if (opts.bottomLeft) {
    g.put(x + 1, y + h - 1, clipPlain(opts.bottomLeft, Math.max(0, w - 2)), T.s("muted", opts.accent ? "obs2" : "obs"));
  }
  if (opts.bottomRight) {
    const bw = Math.max(0, w - 4);
    const clipBt = clipPlain(opts.bottomRight, bw, "");
    g.put(x + w - 1 - strWidth(clipBt), y + h - 1, clipBt, T.s("faint", opts.accent ? "obs2" : "obs"));
  }
}

function span(text, fg, bg, attr) { return { t: String(text == null ? "" : text), st: T.s(fg || "bone", bg || "obs", attr || "") }; }
function lineWidth(spans) { let w = 0; for (const s of spans) w += strWidth(s.t); return w; }
function padSpans(spans, width, style) {
  const out = spans.slice();
  const w = lineWidth(out);
  if (w < width) out.push({ t: " ".repeat(width - w), st: style });
  return out;
}

function wrapSpans(spans, width) {
  const maxW = Math.max(2, width);
  const lines = [];
  let cur = [], curW = 0;
  const pushLine = () => { lines.push(cur); cur = []; curW = 0; };
  const append = (t, st) => {
    if (!t) return;
    const last = cur[cur.length - 1];
    if (last && last.st === st) last.t += t;
    else cur.push({ t, st });
    curW += strWidth(t);
  };
  for (const sp of spans) {
    const st = sp.st;
    const parts = String(sp.t).split("\n");
    parts.forEach((part, pi) => {
      if (pi > 0) pushLine();
      if (!part) return;
      // split into words + whitespace to wrap cleanly
      const tokens = part.split(/(\s+)/);
      for (const tok of tokens) {
        if (!tok) continue;
        const tw = strWidth(tok);
        if (/^\s+$/.test(tok)) {
          if (curW === 0) continue;
          if (curW + 1 > maxW) { pushLine(); continue; }
          append(" ", st);
          continue;
        }
        if (curW + tw > maxW && curW > 0) pushLine();
        if (tw > maxW) {
          let buf = "", bw = 0;
          for (const ch of tok) {
            const cw = charWidth(ch) || 1;
            if (curW + bw + cw > maxW && (curW + bw) > 0) {
              if (buf) { append(buf, st); buf = ""; bw = 0; }
              pushLine();
            }
            buf += ch; bw += cw;
          }
          if (buf) append(buf, st);
        } else {
          append(tok, st);
        }
      }
    });
  }
  pushLine();
  return lines.length ? lines : [[]];
}

// ------------------------------------------------------------------ markdown ---
function inlineSpans(text, baseFg, baseBg, baseAttr) {
  const clean = stripAnsi(String(text == null ? "" : text)).replace(/\t/g, "  ");
  const fg = baseFg || "bone";
  const bg = baseBg || "obs";
  const attr = baseAttr || "";
  const out = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\n]+\*|\[[^\]]+\]\([^)]+\))/g;
  let last = 0, m;
  while ((m = re.exec(clean))) {
    if (m.index > last) out.push(span(clean.slice(last, m.index), fg, bg, attr));
    const tok = m[0];
    if (tok.startsWith("**")) out.push(span(tok.slice(2, -2), "bone", bg, "b"));
    else if (tok.startsWith("`")) out.push(span(tok.slice(1, -1), "accent", "obs3", "b"));
    else if (tok.startsWith("*")) out.push(span(tok.slice(1, -1), fg, bg, attr + "i"));
    else {
      const mm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
      if (mm) {
        out.push(span(mm[1], "bone", bg, "u"));
        out.push(span(" " + mm[2], "muted", bg));
      } else out.push(span(tok, fg, bg, attr));
    }
    last = m.index + tok.length;
  }
  if (last < clean.length) out.push(span(clean.slice(last), fg, bg, attr));
  return out.length ? out : [span("", fg, bg, attr)];
}

function markdownLines(text, width, baseFg) {
  const src = stripAnsi(String(text == null ? "" : text)).replace(/\r/g, "").split("\n");
  const out = [];
  let inCode = false;
  for (const raw of src) {
    if (/^\s*```/.test(raw)) { inCode = !inCode; continue; }
    if (inCode) {
      const wrapped = wrapSpans([span(raw || " ", "dim", "obs2")], width);
      for (const ln of wrapped) out.push(padSpans(ln, width, T.s("dim", "obs2")));
      continue;
    }
    if (!raw.trim()) { out.push([]); continue; }
    if (/^\s*(?:---|\*\*\*|___)\s*$/.test(raw)) {
      out.push([]);
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(raw);
    const bullet = /^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/.exec(raw);
    const quote = /^\s*>\s?(.*)$/.exec(raw);
    let spans;
    if (heading) {
      spans = [span("▰ ", "accent", "obs", "b"), ...inlineSpans(heading[2], "bone", "obs", "b")];
    } else if (bullet) {
      spans = [span("  • ", "accent", "obs", "b"), ...inlineSpans(bullet[2], baseFg || "bone", "obs")];
    } else if (quote) {
      spans = [span("  ┊ ", "accent", "obs"), ...inlineSpans(quote[1], "muted", "obs", "i")];
    } else {
      spans = inlineSpans(raw, baseFg || "bone", "obs");
    }
    for (const ln of wrapSpans(spans, width)) out.push(ln);
  }
  return out;
}

// -------------------------------------------------------------- transcript ---
function toolCardLines(item, width) {
  const w = Math.max(16, width);
  const bg = "obs2";
  const rows = [];
  const add = (spans) => rows.push(padSpans(spans, w, T.s("dim", bg)));
  const status = item.status || "completed";
  const stColor = status === "completed" ? "ok" : status === "running" || status === "pending" ? "accent" : "warn";
  const statusMark = status === "completed" ? "●" : status === "running" || status === "pending" ? "◌" : "✕";
  const dur = item.ms ? " · " + fmtDur(item.ms) : "";
  const titleSpans = [
    span("▌ ", "accent", bg, "b"),
    span("⚙ ", "accent", bg, "b"),
    ...(item.lane ? [span("[" + item.lane + "] ", "accent", bg, "b")] : []),
    span(sanitize(item.name || "tool"), "bone", bg, "b"),
    span("  " + statusMark + " " + status, stColor, bg, "b"),
    span(dur, "muted", bg),
    span(item.exit != null && item.exit !== 0 ? " · exit " + item.exit : "", "warn", bg),
  ];
  add(titleSpans);
  const input = sanitize(stripAnsi(String(item.input || ""))).replace(/\r/g, "").trim();
  if (input) {
    const inLines = [];
    for (const ln of input.split("\n").slice(0, 4)) inLines.push(ln);
    const wrapped = [];
    for (const ln of inLines) for (const part of wrapSpans([span(ln, "dim", bg)], Math.max(8, w - 5))) wrapped.push(part);
    let first = true;
    for (const part of wrapped.slice(0, 5)) {
      add([span("▌ ", "accent", bg), span(first ? "  $ " : "    ", "accentDeep", bg, "b"), ...part]);
      first = false;
    }
  }
  let output = sanitize(stripAnsi(String(item.output || ""))).replace(/\r/g, "");
  if (output.trim()) {
    const outLines = output.split("\n");
    while (outLines.length && !outLines[outLines.length - 1].trim()) outLines.pop();
    const maxOut = status === "running" ? 6 : 12;
    const slice = outLines.length > maxOut ? outLines.slice(-maxOut) : outLines;
    let shown = 0;
    for (const ln of slice) {
      if (shown >= 14) break;
      let fg = "dim";
      if (/^(diff --git|index |--- |\+\+\+ )/.test(ln)) fg = "muted";
      else if (/^@@/.test(ln)) fg = "accent";
      else if (/^\+/.test(ln)) fg = "ok";
      else if (/^-/.test(ln)) fg = "accent";
      const wrapped = wrapSpans([span(ln, fg, bg)], Math.max(8, w - 4));
      for (const part of wrapped) {
        if (shown >= 14) break;
        add([span("▌ ", "accentDeep", bg), span("  ", "faint", bg), ...part]);
        shown++;
      }
    }
    if (outLines.length > maxOut) add([span("▌ ", "accentDeep", bg), span("  … +" + (outLines.length - maxOut) + " earlier line(s)", "muted", bg, "i")]);
  } else if (status === "running") {
    add([span("▌ ", "accentDeep", bg), span("  working…", "muted", bg, "i")]);
  }
  rows.push([]);
  return rows;
}

function splashLines(width) {
  const w = Math.max(30, width);
  const rows = [];
  const push = (spans) => rows.push(spans);
  push([]);
  push([span("  ▰▰▰  ", "accent", "obs", "b"), span("M O R G U E", "bone", "obs", "b"), span("   " + TAGLINE, "muted", "obs", "i")]);
  push([span("  Slab awake. ", "bone", "obs", "b"), span("Type a message, or / commands.", "muted", "obs")]);
  push([]);
  push([span("  DRIVE IT", "faint", "obs", "b")]);
  push([span("  /commands", "accent", "obs"), span("  ", "faint", "obs"), span("@ file", "accent", "obs"), span("  ", "faint", "obs"), span("! shell", "accent", "obs"), span("  ", "faint", "obs"), span("Ctrl+P palette", "dim", "obs")]);
  push([span("  /models model", "dim", "obs"), span("  ", "faint", "obs"), span("/swarm agents", "dim", "obs"), span("  ", "faint", "obs"), span("Shift+Tab mode", "dim", "obs"), span("  ", "faint", "obs"), span("F3 board", "dim", "obs")]);
  push([]);
  push([span("  " + (state.git.repo ? "git " + state.git.branch + " · " + state.git.dirty + " changed" : "no git worktree"), "faint", "obs"), span("   " + state.cwd, "faint", "obs")]);
  return rows;
}

function buildTranscriptLines(width, offsets, owners) {
  const rows = [];
  const push = (spans, owner) => { rows.push(spans); if (owners) owners.push(owner || null); };
  if (!state.items.length) {
    const splash = splashLines(width);
    for (const ln of splash) push(ln, null);
    return rows;
  }
  const gutter = (ln, fg) => [span("  " + (fg === "accent" ? "▌ " : "  "), fg || "faint", "obs"), ...ln];
  const bodyW = Math.max(10, width - 4);
  for (const item of state.items) {
    if (offsets) offsets.set(item, rows.length);
    if (item.kind === "user") {
      push([], item);
      push([
        span("  ", "faint", "obs"),
        span(" YOU ", "white", "accent", "b"),
        span("  " + fmtClock(new Date(item.ts || Date.now())), "faint", "obs"),
      ], item);
      const lines = wrapSpans([span(stripAnsi(item.text || ""), "bone", "obs")], bodyW);
      for (const ln of lines) push(gutter(ln, "accent"), item);
    } else if (item.kind === "assistant") {
      push([], item);
      const head = [
        span("  ", "faint", "obs"),
        span(" MORGUE ", "obs", "bone", "b"),
        span(" " + (item.slot || activeSlotDisplay()), "accent", "obs", "b"),
        ...(item.lane ? [span("  " + item.lane + " ", "white", "accent", "b")] : []),
        span(item.live ? "  ● streaming" : "  " + fmtClock(new Date(item.ts || Date.now())), item.live ? "accent" : "faint", "obs"),
      ];
      push(head, item);
      const md = markdownLines(sanitize(item.text || ""), bodyW, "dim");
      for (const ln of md) push(gutter(ln, "faint"), item);
    } else if (item.kind === "thinking") {
      const text = sanitize(stripAnsi(item.text || "")).trim();
      const chars = text.length;
      if (!state.showThinking) {
        const first = text.split("\n").map((x) => x.trim()).find(Boolean) || "";
        push([span("  ◇ THOUGHT", "accentDeep", "obs", "b"), ...(item.lane ? [span(" " + item.lane + " ", "white", "accent", "b")] : []), span("  " + chars + " chars · tap to expand", "faint", "obs"), span(first ? " · " + clipPlain(first, Math.max(10, width - 40)) : "", "muted", "obs", "i")], item);
      } else {
        push([span("  ◆ THOUGHT", "accent", "obs", "b"), span("  " + chars + " chars · tap to collapse", "faint", "obs")], item);
        const lines = wrapSpans([span(text, "muted", "obs", "i")], bodyW);
        for (const ln of lines) push([span("  ┊ ", "faint", "obs"), ...ln], item);
      }
    } else if (item.kind === "tool") {
      push([], item);
      const cardW = Math.max(20, width - 2);
      const card = toolCardLines(item, cardW);
      for (const ln of card) {
        if (!ln.length) { push([], item); continue; }
        push([span("  ", "faint", "obs"), ...ln], item);
      }
    } else if (item.kind === "system") {
      const lines = wrapSpans([span(sanitize(stripAnsi(item.text || "")), "muted", "obs")], bodyW);
      for (const ln of lines) push([span("  · ", "faint", "obs"), ...ln], item);
    } else if (item.kind === "error") {
      push([], item);
      const lines = wrapSpans([span("! " + sanitize(stripAnsi(item.text || "")), "bone", "obs")], bodyW);
      for (const ln of lines) push([span("  ", "accent", "obs", "b"), ...ln], item);
    }
  }
  if (state.busy) {
    push([]);
    const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    const el = fmtDur(Date.now() - (state.startedAt || Date.now()));
    const phase = state.phase === "tool" ? "working the slab" : "consulting the slab";
    push([
      span("  " + frames[state.spinner % frames.length] + " ", "accent", "obs", "b"),
      span(phase + "… ", "muted", "obs", "i"),
      span(el + " ", "faint", "obs"),
      span("· Esc to cut", "faint", "obs"),
    ]);
  }
  return rows;
}

function drawSpans(g, x, y, spans, limit) {
  let used = 0;
  const max = limit == null ? g.cols - x : Math.min(limit, g.cols - x);
  for (const sp of spans) {
    if (used >= max) break;
    const n = g.put(x + used, y, sp.t, sp.st, max - used);
    used += n;
    if (n < strWidth(sp.t)) break;
  }
  return used;
}

function sectionTitle(spans, text) {
  spans.push([span(text.toUpperCase(), "faint", "obs", "b")]);
}

function buildSidebarLines(width) {
  const lines = [];
  const p = (arr) => lines.push(arr);
  p([span("mode", "faint", "obs", "b")]);
  p([span("▸ ", "accent", "obs", "b"), span(activeMode().label + " ", "bone", "obs", "b"), span("· " + activeMode().cap, "muted", "obs")]);
  for (const ln of wrapPlain(activeMode().desc, Math.max(8, width - 2))) p([span("  " + ln, "faint", "obs", "i")]);
  p([]);
  p([span("repo", "faint", "obs", "b")]);
  if (state.git.repo) {
    p([span("  ⎇ " + (state.git.branch || "HEAD"), "bone", "obs"), span("  " + state.git.dirty + " changed", state.git.dirty ? "warn" : "faint", "obs")]);
  } else {
    p([span("  not a git worktree", "muted", "obs", "i")]);
  }
  p([span("  " + clipPlain(state.cwd, Math.max(8, width - 2)), "faint", "obs")]);
  p([]);
  p([span("session", "faint", "obs", "b")]);
  if (state.sessionPinned) {
    for (const ln of wrapPlain("◆ " + sanitize(state.sessionPinned), Math.max(10, width - 2))) p([span("  " + ln, "accent", "obs", "b")]);
    p([span("  ◈ " + (state.sessionID ? sessionAlias(state.sessionID, 16) : "fresh slab"), "bone", "obs", "i")]);
  } else {
    p([span("  " + (state.sessionID ? sessionAlias(state.sessionID, 18) : "fresh slab"), state.sessionID ? "bone" : "muted", "obs")]);
    if (state.sessionTitle) {
      for (const ln of wrapPlain(sanitize(state.sessionTitle), Math.max(10, width))) p([span("  " + ln, "muted", "obs", "i")]);
    }
  }
  p([]);
  p([span("state", "faint", "obs", "b")]);
  p([span("  turns  ", "muted", "obs"), span(String(state.turns).padEnd(5), "bone", "obs"), span("tools  ", "muted", "obs"), span(String(state.toolCount), "bone", "obs")]);
  p([span("  queue  ", "muted", "obs"), span(String(state.queue.length), state.queue.length ? "accent" : "bone", "obs")]);
  if (state.checkpoint) p([span("  checkpoint saved " + fmtDur(Date.now() - state.checkpoint.ts) + " ago", "faint", "obs")]);
  if (state.goal) {
    p([]);
    p([span("goal", "faint", "obs", "b")]);
    p([span("  ◎ " + (state.goal.status || "active"), state.goal.status === "paused" ? "warn" : "accent", "obs", "b")]);
    for (const ln of wrapPlain(sanitize(state.goal.objective || ""), Math.max(8, width - 2)).slice(0, 3)) p([span("  " + ln, "muted", "obs", "i")]);
  }
  if (state.todos.length) {
    p([]);
    const done = state.todos.filter((t) => t.status === "completed").length;
    p([span("todo", "faint", "obs", "b"), span("  " + done + "/" + state.todos.length, "faint", "obs")]);
    for (const t of state.todos.slice(0, 7)) {
      const mark = t.status === "completed" ? "●" : t.status === "in_progress" ? "◌" : "○";
      const col = t.status === "completed" ? "ok" : t.status === "in_progress" ? "accent" : "muted";
      p([span("  " + mark + " ", col, "obs", "b"), span(clipPlain(t.content, Math.max(6, width - 4)), t.status === "completed" ? "faint" : "bone", "obs")]);
    }
    if (state.todos.length > 7) p([span("  … +" + (state.todos.length - 7) + " more", "faint", "obs", "i")]);
  }
  if (state.mcps.length) {
    p([]);
    p([span("mcp", "faint", "obs", "b")]);
    for (const m of state.mcps.slice(0, 4)) p([span("  · " + clipPlain(m.label, Math.max(6, width - 4)), "muted", "obs")]);
  }
  p([]);
  p([span("/models", "accent", "obs"), span(" pick model", "faint", "obs")]);
  p([span("/swarm", "accent", "obs"), span(" fan out agents", "faint", "obs")]);
  p([span("^P", "accent", "obs"), span(" palette  ", "faint", "obs"), span("^O", "accent", "obs"), span(" sessions", "faint", "obs")]);
  return lines;
}

function buildRightSidebarLines(width) {
  const lines = [];
  const p = (arr) => lines.push(arr);
  const tools = state.items.filter((i) => i.kind === "tool");
  p([span("tools / subagents", "faint", "obs", "b")]);
  if (!tools.length) {
    p([span("  no tools yet", "muted", "obs", "i")]);
    p([span("  calls appear here live", "faint", "obs", "i")]);
  } else {
    for (const t of tools.slice(-8).reverse()) {
      const stColor = t.status === "running" || t.status === "pending" ? "accent" : t.status === "completed" ? "ok" : "warn";
      const mark = t.status === "running" || t.status === "pending" ? "◌" : t.status === "completed" ? "●" : "✕";
      const sub = /(?:^|_)(agent|task|subagent|delegate|swarm)(?:$|_)/i.test(t.name || "");
      p([span("  " + mark + " ", stColor, "obs", "b"), span(clipPlain((t.lane ? "[" + t.lane + "] " : "") + (t.name || "tool"), Math.max(6, width - 4)), "bone", "obs"), sub ? span(" SWARM", "accent", "obs", "b") : span("", "obs", "obs")]);
      p([span("    " + clipPlain(t.input || t.status || "", Math.max(6, width - 4)), "faint", "obs")]);
      if (t.ms) p([span("    " + fmtDur(t.ms) + " · " + t.status, "faint", "obs", "i")]);
    }
  }
  p([]);
  p([span("activity", "faint", "obs", "b")]);
  p([span("  status  ", "muted", "obs"), span(state.busy ? "streaming " + fmtDur(Date.now() - state.startedAt) : "idle", state.busy ? "accent" : "bone", "obs")]);
  p([span("  turns   ", "muted", "obs"), span(String(state.turns), "bone", "obs"), span("   tools  ", "muted", "obs"), span(String(state.toolCount), "bone", "obs")]);
  p([span("  queue   ", "muted", "obs"), span(String(state.queue.length), state.queue.length ? "accent" : "bone", "obs")]);
  p([span("  tasks   ", "muted", "obs"), span(String((state.tasks || []).filter((t) => t.status === "running").length), "bone", "obs"), span("  router ", "muted", "obs"), span(state.routerMode || "manual", state.routerMode === "auto" ? "accent" : "bone", "obs")]);
  p([span("  view    ", "muted", "obs"), span(state.view + (state.minimal ? " · minimal" : ""), "bone", "obs")]);
  p([]);
  p([span("checkpoint", "faint", "obs", "b")]);
  if (state.checkpoint) {
    p([span("  saved " + new Date(state.checkpoint.ts).toLocaleTimeString(), "bone", "obs")]);
    p([span("  " + clipPlain(state.checkpoint.prompt || "", Math.max(8, width - 4)), "muted", "obs", "i")]);
  } else {
    p([span("  none yet", "muted", "obs", "i")]);
  }
  p([span("  ^X U or /checkpoints", "faint", "obs")]);
  p([]);
  p([span("swarm board", "faint", "obs", "b")]);
  p([span("  F3 / ^B toggle full board", "muted", "obs")]);
  p([span("  F2 back to transcript", "muted", "obs")]);
  p([span("  F4 git diff viewer", "muted", "obs")]);
  p([span("  ^X H expands thoughts", "muted", "obs")]);
  return lines;
}

function buildBoardLines(width) {
  const lines = [];
  const tools = state.items.filter((i) => i.kind === "tool");
  const running = tools.filter((t) => t.status === "running" || t.status === "pending").length;
  lines.push([
    span("▰ SWARM BOARD", "accent", "obs", "b"),
    span("   active " + running + "   tools " + tools.length + "   turns " + state.turns, "muted", "obs"),
  ]);
  if (state.lanes.length) {
    lines.push([]);
    lines.push([span("SUBAGENTS", "faint", "obs", "b")]);
    for (const ln of state.lanes) {
      const working = ln.phase === "tool";
      const stLabel = ln.status === "running" ? (working ? "◌ working " : "◌ thinking ") : (ln.status === "completed" ? "● completed " : ln.status === "failed" ? "✕ failed " : ln.status === "cancelled" ? "○ cancelled " : "○ " + ln.status + " ");
      const tok = Math.ceil(String(ln.text || "").length / 4);
      lines.push([
        span("  " + ln.id + " ", "accent", "obs", "b"),
        span(slotDisplay(ln.slotIdx).padEnd(9), "bone", "obs", "b"),
        span(stLabel, ln.status === "failed" ? "warn" : working ? "accent" : "warn", "obs"),
        span("· " + ln.tools + " tools · ~" + tok + " tok · " + fmtDur(Date.now() - ln.started), "muted", "obs"),
      ]);
    }
  }
  if (!tools.length) {
    lines.push([]);
    lines.push([span("  No tool calls yet.", "muted", "obs", "i")]);
    lines.push([span("  When the slab reaches for shell, patch, search or a subagent,", "faint", "obs")]);
    lines.push([span("  its card lands here with status, timing and output.", "faint", "obs")]);
    return lines;
  }
  for (const t of tools.slice(-40)) {
    lines.push([]);
    const cardW = Math.max(20, width - 2);
    const card = toolCardLines(t, cardW);
    for (const ln of card) {
      if (!ln.length) { lines.push([]); continue; }
      lines.push([span("  ", "faint", "obs"), ...ln]);
    }
  }
  return lines;
}

function composeVisual(text, cursor, width) {
  const lines = [{ text: "", width: 0 }];
  const cps = cpArr(text);
  let line = 0, col = 0, idx = 0;
  let cursorPos = { line: 0, col: 0 };
  const ensure = (n) => { while (lines.length <= n) lines.push({ text: "", width: 0 }); };
  for (const ch of cps) {
    if (idx === cursor) cursorPos = { line, col };
    if (ch === "\n") {
      line++; ensure(line); col = 0; idx++;
      continue;
    }
    const cw = charWidth(ch) || 1;
    if (col + cw > width) { line++; ensure(line); col = 0; }
    lines[line].text += ch;
    lines[line].width += cw;
    col += cw;
    idx++;
  }
  if (idx === cursor) cursorPos = { line, col };
  return { lines, cursorPos };
}
function charAtWidth(text, targetCol) {
  let col = 0;
  for (const ch of text) {
    const cw = charWidth(ch) || 1;
    if (col === targetCol) return ch;
    if (col > targetCol) break;
    col += cw;
  }
  return " ";
}

function buildTopBarSpans(cols) {
  const words = [];
  const left = [];
  left.push(span(" ▰ ", "accent", "obs2", "b"));
  left.push(span(" MORGUE ", "white", "accent", "b"));
  if (cols >= 104) {
    left.push(span(" " + TAGLINE + " ", "muted", "obs2"));
    left.push(span(" · ", "faint", "obs2"));
  }
  left.push(span(" " + clipPlain(path.basename(state.cwd) || state.cwd, 22), "bone", "obs2"));
  if (state.git.repo) {
    left.push(span("  ⎇ ", "faint", "obs2"));
    left.push(span(state.git.branch || "HEAD", "accent", "obs2", "b"));
    if (state.git.dirty) left.push(span(" *" + state.git.dirty, "warn", "obs2", "b"));
  }
  if (activeMode().id === "plan") left.push(span("  PLAN", "accent", "obs2", "b"));
  if (state.tabs.length > 1) left.push(span("  tab " + (state.activeTab + 1) + "/" + state.tabs.length, "accent", "obs2", "b"));
  const right = [];
  if (state.sessionPinned) {
    right.push(span("◆ " + clipPlain(sanitize(state.sessionPinned), 22) + " ", "accent", "obs2", "b"));
    right.push(span("◈" + (state.sessionID ? sessionAlias(state.sessionID, 10) : "fresh") + " ", "bone", "obs2", "i"));
  } else {
    right.push(span((state.sessionTitle ? clipPlain(sanitize(state.sessionTitle), 30) : (state.sessionID ? sessionAlias(state.sessionID, 14) : "fresh slab")) + " ", "muted", "obs2"));
  }
  right.push(span(" " + fmtClock(new Date()) + " ", "bone", "obs2", "b"));
  const rw = lineWidth(right);
  const lwAvail = Math.max(0, cols - rw - 2);
  const lspan = [];
  let used = 0;
  for (const sp of left) {
    if (used >= lwAvail) break;
    const t = clipPlain(sp.t, lwAvail - used, "");
    lspan.push({ t, st: sp.st });
    used += strWidth(t);
  }
  if (used < cols - rw) lspan.push({ t: " ".repeat(cols - rw - used), st: T.s("muted", "obs2") });
  return [...lspan, ...right];
}

function buildFooterSpans(cols) {
  const left = [];
  const busy = state.busy || state.runningShells > 0;
  left.push(span(" ▰ ", "accent", "obs2", "b"));
  left.push(span(busy ? " " + ["⠋","⠙","⠹","⠸","⠼","⠴","⠦","⠧","⠇","⠏"][state.spinner % 10] + " streaming " + fmtDur(Date.now() - state.startedAt) : " ready", busy ? "accent" : "bone", "obs2", "b"));
  left.push(span("  ·  " + activeMode().label, "muted", "obs2", "b"));
  if (state.queue.length) left.push(span("  ·  queue " + state.queue.length, "warn", "obs2", "b"));
  if (state.goal) left.push(span("  ·  ◎ " + (state.goal.status || "active"), state.goal.status === "paused" ? "warn" : "accent", "obs2", "b"));
  if (state.checkpoint && !busy && cols >= 100) left.push(span("  ·  ckpt " + new Date(state.checkpoint.ts).toLocaleTimeString(), "faint", "obs2"));
  if (state.statusNote && Date.now() < state.statusNoteUntil) {
    left.push(span("  ·  ", "faint", "obs2"));
    left.push(span(state.statusNote, "bone", "obs2", "b"));
  }
  if (state.prefix === "x") left.push(span("  ·  ^X chord waiting…", "accent", "obs2", "b"));
  let hint = " ^P palette  ^O sessions  ^X leader  F1 help ";
  if (cols < 96) hint = " ^P pal  ^O sess  ^X key  F1 ";
  if (cols < 66) hint = " ^P  ^O  ^X  F1 ";
  const right = [span(hint, "muted", "obs2")];
  const rw = lineWidth(right);
  const avail = Math.max(0, cols - rw);
  const out = [];
  let used = 0;
  for (const sp of left) {
    if (used >= avail) break;
    const room = avail - used;
    const t = clipPlain(sp.t, room, room > 4 ? "…" : "");
    out.push({ t, st: sp.st });
    used += strWidth(t);
  }
  while (used < avail) { out.push({ t: " ", st: T.s("muted", "obs2") }); used++; }
  return [...out, ...right];
}

function drawPopup(g, mainX, mainW, composerY) {
  const pop = state.popup;
  if (!pop || !pop.items.length) return;
  const maxItems = Math.min(pop.items.length, 8);
  const w = Math.min(Math.max(40, mainW - 8), 82);
  const h = maxItems + 2;
  const x = Math.max(0, Math.min(mainX + 2, g.cols - w));
  const y = Math.max(1, composerY - h);
  const title = pop.kind === "slash" ? "COMMANDS /" + pop.query : "FILES @" + pop.query;
  const rightHint = pop.kind === "slash" ? "Tab fill · Enter run" : "Tab/Enter insert";
  drawPanel(g, x, y, w, h, { title, right: rightHint, accent: true });
  const innerW = w - 2;
  let start = 0;
  if (pop.items.length > maxItems) {
    start = Math.max(0, Math.min(state.menuIdx - Math.floor(maxItems / 2), pop.items.length - maxItems));
  }
  for (let i = 0; i < maxItems; i++) {
    const it = pop.items[start + i];
    if (!it) break;
    const selected = (start + i) === state.menuIdx;
    const bg = selected ? "accent" : "obs";
    const labelSt = selected ? T.s("white", bg, "b") : T.s("bone", bg, "b");
    const hintSt = selected ? T.s("white", bg) : T.s("muted", bg);
    const descSt = selected ? T.s("white", bg, "d") : T.s("faint", bg);
    const label = clipPlain(it.label, Math.min(30, innerW - 2));
    const labelW = Math.max(18, Math.min(28, innerW - 24));
    const hintText = it.hint ? " " + it.hint : "";
    const line = padSpans([
      span(" " + label, selected ? "white" : "bone", bg, "b"),
      span(" ".repeat(Math.max(1, labelW - strWidth(label))), "obs", bg),
      span(" " + (it.hint || ""), selected ? "white" : "accent", bg),
      span("  " + (it.desc || ""), selected ? "white" : "faint", bg, selected ? "" : "i"),
    ], innerW, T.s(selected ? "white" : "dim", bg));
    drawSpans(g, x + 1, y + 1 + i, line, innerW);
  }
}

function drawComposer(g, cols, y, vis, maxLines) {
  const visibleCount = Math.max(1, Math.min(vis.lines.length, maxLines || 6));
  const boxH = visibleCount + 2;
  let hintL = "Enter send · Alt+Enter newline · Esc cancel/clear";
  let hintR = "Tab complete · ^X chord";
  if (cols < 104) { hintL = "Enter send · Alt+Enter newline · Esc"; hintR = "Tab complete · ^X"; }
  if (cols < 76) { hintL = "Enter send · Alt+Enter newline"; hintR = ""; }
  if (cols < 58) { hintL = "Enter send · Alt+Enter"; }
  drawPanel(g, 0, y, cols, boxH, {
    title: "PROMPT",
    right: activeSlotDisplay() + (state.lanes.length ? " +" + state.lanes.length + " swarm" : "") + " · " + activeMode().label + (state.busy ? " · streaming" : state.runningShells ? " · shell" : ""),
    bottomLeft: hintL,
    bottomRight: hintR,
    accent: state.busy,
  });
  const textX = 3;
  const textW = Math.max(8, cols - 4);
  const cursorLine = vis.cursorPos.line;
  const start = Math.max(0, Math.min(cursorLine - Math.floor(visibleCount / 2), Math.max(0, totalVisualLines(vis) - visibleCount)));
  const shown = vis.lines.slice(start, start + visibleCount);
  if (!state.input) {
    g.put(textX + 1, y + 1, "Ask the slab — or /command · @ file · ! shell", T.s("faint", "obs", "i"), textW - 1);
    g.put(1, y + 1, "▸", T.s("accent", "obs", "b"));
    g.set(textX, y + 1, " ", T.s("obs", "bone", "b"));
    return;
  }
  for (let i = 0; i < shown.length; i++) {
    const ln = shown[i];
    const rowY = y + 1 + i;
    if (i === 0) g.put(1, rowY, "▸", T.s("accent", "obs", "b"));
    else g.put(1, rowY, " ", T.s("faint", "obs"));
    g.put(textX, rowY, ln.text, T.s("bone", "obs"));
  }
  const cursorVisLine = cursorLine - start;
  if (cursorVisLine >= 0 && cursorVisLine < shown.length) {
    const lineObj = shown[cursorVisLine];
    const ch = charAtWidth(lineObj.text, vis.cursorPos.col);
    const cx = textX + vis.cursorPos.col;
    const chW = charWidth(ch);
    g.set(cx, y + 1 + cursorVisLine, chW > 1 ? " " : ch, T.s("obs", "bone", "b"));
    if (chW > 1 && cx + 1 < cols - 1) g.set(cx + 1, y + 1 + cursorVisLine, " ", T.s("obs", "bone", "b"));
  }
}
function totalVisualLines(vis) { return vis.lines.length; }

function drawPagerOverlay(g, cols, rows, ov) {
  const w = Math.min(cols - 4, 118);
  const h = Math.min(rows - 4, Math.max(10, rows - 4));
  const x = Math.floor((cols - w) / 2);
  const y = Math.max(1, Math.floor((rows - h) / 2));
  const innerW = w - 2, innerH = h - 2;
  const lines = pagerLines(ov, innerW);
  const maxScroll = Math.max(0, lines.length - innerH);
  ov.scroll = Math.max(0, Math.min(ov.scroll, maxScroll));
  drawPanel(g, x, y, w, h, {
    title: ov.title,
    right: (Math.min(lines.length, ov.scroll + innerH) || 0) + "/" + lines.length,
    bottomLeft: "↑↓ scroll · PgUp/PgDn · Home/End · Esc close",
    accent: true,
  });
  for (let i = 0; i < innerH; i++) {
    const ln = lines[ov.scroll + i];
    if (ln == null) break;
    let st = T.s("dim", "obs");
    if (/^diff --git/.test(ln)) st = T.s("accent", "obs", "b");
    else if (/^(\+\+\+|---|index )/.test(ln)) st = T.s("bone", "obs", "b");
    else if (/^@@/.test(ln)) st = T.s("accent", "obs", "b");
    else if (/^\+/.test(ln)) st = T.s("ok", "obs");
    else if (/^-/.test(ln)) st = T.s("accent", "obs");
    else if (/^▰/.test(ln)) st = T.s("accent", "obs", "b");
    else if (/^\/[a-z]/.test(ln)) st = T.s("bone", "obs");
    g.put(x + 1, y + 1 + i, clipPlain(ln, innerW, ""), st, innerW);
  }
}

function drawPickerOverlay(g, cols, rows, ov) {
  const list = filteredItems(ov);
  const w = Math.min(cols - 6, 86);
  const innerW = w - 2;
  const maxRows = Math.min(Math.max(3, list.length), Math.max(4, rows - 9));
  const h = Math.min(rows - 4, maxRows + 3);
  const x = Math.floor((cols - w) / 2);
  const y = Math.max(1, Math.floor((rows - h) / 2));
  drawPanel(g, x, y, w, h, {
    title: ov.title,
    right: list.length + "/" + ov.items.length,
    bottomLeft: ov.multi ? "↑↓ move · Space toggle · Enter save · Esc close" : "↑↓ move · PgUp/PgDn · Enter select · Esc close",
    bottomRight: ov.allowFilter ? "type to filter" : "",
    accent: true,
  });
  const queryRow = y + 1;
  g.fill(x + 1, queryRow, innerW, 1, T.s("dim", "obs"));
  drawSpans(g, x + 2, queryRow, [
    span("▸ ", "accent", "obs", "b"),
    span(ov.multi ? (ov.subtitle || "Space toggles · Enter saves") + " · " + ov.selected.size + " selected" : (ov.query || ov.subtitle || "type to filter…"), ov.query ? "bone" : "muted", "obs", ov.query ? "" : "i"),
  ], innerW - 2);
  const listY = y + 2;
  const listH = h - 3;
  if (!list.length) {
    g.put(x + 2, listY, clipPlain(ov.emptyText || "no matches", innerW - 2), T.s("muted", "obs", "i"), innerW - 2);
    return;
  }
  const active = list[Math.max(0, Math.min(ov.idx, list.length - 1))];
  const labelW = Math.min(Math.max(18, Math.min(36, Math.floor(innerW * 0.44))), innerW - 6);
  let start = 0;
  if (list.length > listH) {
    start = Math.max(0, Math.min(ov.idx - Math.floor(listH / 2), list.length - listH));
  }
  for (let i = 0; i < listH; i++) {
    const idx = start + i;
    const it = list[idx];
    if (!it) break;
    const selected = idx === ov.idx;
    const bg = selected ? "accent" : "obs";
    const multi = !!ov.multi;
    const box = multi ? (ov.selected.has(it.value) ? "[x] " : "[ ] ") : "";
    const lead = multi ? " " : (selected ? " ▸ " : "   ");
    const label = clipPlain(String(it.label || ""), Math.max(4, labelW - 2 - strWidth(lead) - strWidth(box)));
    const prefix = lead + box;
    const spans = [
      span(prefix + label, multi ? (ov.selected.has(it.value) ? "accent" : "bone") : (selected ? "white" : "bone"), bg, "b"),
      span(" ".repeat(Math.max(1, labelW - strWidth(prefix + label))), "obs", bg),
    ];
    if (it.hint) spans.push(span(" " + it.hint + " ", selected ? "white" : "accent", bg));
    spans.push(span(" " + clipPlain(String(it.desc || ""), Math.max(4, innerW - labelW - strWidth(it.hint || "") - 4)), selected ? "white" : "faint", bg, selected ? "" : "i"));
    const full = padSpans(spans, innerW, T.s(selected ? "white" : "dim", bg));
    drawSpans(g, x + 1, listY + i, full, innerW);
  }
}

function renderOverlay(g, cols, rows) {
  const ov = state.overlay;
  if (!ov) return;
  // modal backdrop wipes the workspace so nothing peeks around the panel
  g.fill(0, 1, cols, Math.max(0, rows - 2), T.s("dim", "obs"));
  if (ov.kind === "studio") return drawStudioOverlay(g, cols, rows, ov);
  if (ov.kind === "pager") return drawPagerOverlay(g, cols, rows, ov);
  if (ov.kind === "picker") return drawPickerOverlay(g, cols, rows, ov);
  if (ov.kind === "input") {
    const w = Math.min(cols - 6, 82);
    const innerW = w - 2;
    const h = 9;
    const x = Math.floor((cols - w) / 2);
    const y = Math.max(1, Math.floor((rows - h) / 2));
    drawPanel(g, x, y, w, h, {
      title: ov.title,
      right: "input",
      bottomLeft: "Enter confirm · Esc cancel · ←/→ move",
      accent: true,
    });
    if (ov.subtitle) {
      for (let i = 0; i < 2; i++) {
        const part = wrapPlain(ov.subtitle, innerW - 4)[i];
        if (part) g.put(x + 2, y + 1 + i, clipPlain(part, innerW - 4), T.s("muted", "obs", "i"), innerW - 4);
      }
    }
    const inputY = y + 4;
    g.fill(x + 1, inputY, innerW, 1, T.s("dim", "obs2"));
    const cps = cpArr(ov.value);
    let cur = Math.max(0, Math.min(ov.cursor, cps.length));
    const avail = Math.max(4, innerW - 4);
    let start = 0;
    let before = cps.slice(0, cur).join("");
    while (strWidth(before) > avail - 1 && start < cur) {
      start++;
      before = cps.slice(start, cur).join("");
    }
    const shown = cps.slice(start).join("");
    const upTo = cps.slice(start, cur).join("");
    const cx = x + 2 + strWidth(upTo);
    g.put(x + 2, inputY, clipPlain(shown, avail, ""), T.s("bone", "obs2"), avail);
    if (cx < x + 2 + avail) {
      const ch = cps[cur] != null ? cps[cur] : " ";
      g.put(cx, inputY, ch, T.s("obs", "bone", "b"), 1);
    }
    return;
  }
  if (ov.kind === "confirm") {
    const w = Math.min(cols - 6, 74);
    const innerW = w - 2;
    const msgLines = [];
    for (const raw of ov.message.split("\n")) {
      if (!raw) { msgLines.push(""); continue; }
      for (const p of wrapPlain(raw, innerW - 4)) msgLines.push(p);
    }
    const h = Math.min(rows - 4, msgLines.length + 6);
    const x = Math.floor((cols - w) / 2);
    const y = Math.max(1, Math.floor((rows - h) / 2));
    drawPanel(g, x, y, w, h, { title: ov.title, bottomLeft: "←/→ choose · Enter confirm · Esc cancel", accent: true });
    for (let i = 0; i < Math.min(msgLines.length, h - 5); i++) {
      g.put(x + 2, y + 1 + i, clipPlain(msgLines[i], innerW - 3, ""), T.s(i < 2 ? "bone" : "muted", "obs"), innerW - 3);
    }
    const btnY = y + h - 3;
    const opt = (label, on) => span("  " + label + "  ", on ? "white" : "dim", on ? "accent" : "obs", on ? "b" : "");
    const yes = opt("Confirm", ov.idx === 0);
    const no = opt("Cancel", ov.idx === 1);
    const total = strWidth(yes.t) + strWidth(no.t) + 2;
    let bx = x + Math.floor((w - total) / 2);
    drawSpans(g, bx, btnY, [yes, span("  ", "faint", "obs"), no]);
    return;
  }
  if (ov.kind === "approve") {
    const w = Math.min(cols - 6, 80);
    const innerW = w - 2;
    const cmdLines = wrapPlain(ov.cmd, innerW - 4).slice(0, 5);
    const h = Math.min(rows - 4, cmdLines.length + 9);
    const x = Math.floor((cols - w) / 2);
    const y = Math.max(1, Math.floor((rows - h) / 2));
    drawPanel(g, x, y, w, h, {
      title: ov.title,
      right: "destructive pattern",
      bottomLeft: "↑↓ choose · y allow · n deny · Enter confirm · Esc deny",
      accent: true,
    });
    g.put(x + 2, y + 1, "This shell command looks destructive. Run it?", T.s("bone", "obs"), innerW - 3);
    for (let i = 0; i < cmdLines.length; i++) {
      const rowY = y + 3 + i;
      g.fill(x + 2, rowY, innerW - 3, 1, T.s("dim", "obs2"));
      g.put(x + 3, rowY, "$ " + cmdLines[i], T.s("bone", "obs2", "b"), innerW - 6);
    }
    const optY = y + 4 + cmdLines.length;
    ov.options.forEach((label, i) => {
      const on = i === ov.idx;
      const row = padSpans([
        span((on ? " ▸ " : "   ") + label, on ? "white" : "bone", on ? "accent" : "obs", on ? "b" : ""),
      ], innerW, T.s(on ? "white" : "dim", on ? "accent" : "obs"));
      drawSpans(g, x + 1, optY + i, row, innerW);
    });
    return;
  }
}

// ------------------------------------------------------------------ layout ---
let prevFrame = [];
let flushing = false;

function drawSidebar(g, x, y, w, h, lines) {
  const innerW = w - 2;
  const innerH = h - 3;
  const max = Math.min(lines.length, innerH);
  for (let i = 0; i < max; i++) drawSpans(g, x + 1, y + 2 + i, lines[i], innerW);
}

function render() {
  if (flushing || state.suspended) return;
  flushing = true;
  try {
    const cols = Math.max(20, process.stdout.columns || 100);
    const rows = Math.max(6, process.stdout.rows || 30);
    state.cols = cols;
    state.rows = rows;
    computePopup();
    const g = new Grid(cols, rows);
    if (cols < 50 || rows < 12) {
      g.fill(0, 0, cols, rows, T.s("obs", "obs"));
      const msg = "MORGUE needs at least 46x12 — resize the terminal";
      g.put(Math.max(0, Math.floor((cols - strWidth(msg)) / 2)), Math.floor(rows / 2), clipPlain(msg, cols), T.s("accent", "obs", "b"));
      flushGrid(g);
      return;
    }
    refreshGit();
    const minimal = !!state.minimal;
    // top bar
    g.fill(0, 0, cols, 1, T.s("dim", "obs2"));
    if (minimal) {
      const mb = "◈ MORGUE " + VERSION + "  " + activeSlotDisplay() + " · " + activeSlot().cap +
        (state.routerMode === "auto" ? " · router auto" : "") +
        (state.busy ? " · ◌ working" : "") +
        (state.sessionPinned ? " · ◆ " + state.sessionPinned : "");
      drawSpans(g, 0, 0, [span(" " + clipPlain(mb, cols - 2), state.busy ? "accent" : "bone", "obs2", "b")], cols);
    } else {
      drawSpans(g, 0, 0, buildTopBarSpans(cols), cols);
    }
    // composer visual + layout
    const textW = Math.max(8, cols - (minimal ? 2 : 4));
    const vis = composeVisual(state.input, state.cursor, textW);
    const maxComposerLines = Math.min(6, Math.max(1, Math.floor((rows - 5) / 4)));
    const visCount = Math.min(vis.lines.length, maxComposerLines);
    const composerH = minimal ? visCount : visCount + 2;
    const topH = 1, footerH = 1;
    const workspaceH = Math.max(4, rows - topH - footerH - composerH);
    const leftW = minimal ? 0 : cols >= 80 ? (cols >= 152 ? 27 : cols >= 108 ? 24 : 22) : 0;
    const rightW = minimal ? 0 : cols >= 142 ? 30 : 0;
    const mainX = leftW;
    const mainW = Math.max(20, cols - leftW - rightW);
    const innerX = minimal ? mainX : mainX + 1;
    const innerY = minimal ? 1 : 2;
    const innerW = minimal ? mainW : mainW - 2;
    const innerH = Math.max(1, minimal ? workspaceH : workspaceH - 2);

    // left sidebar
    if (leftW) {
      drawPanel(g, 0, 1, leftW, workspaceH, { title: "WORKSPACE" });
      drawSidebar(g, 0, 1, leftW, workspaceH, buildSidebarLines(leftW - 2));
    }
    // right sidebar
    if (rightW) {
      drawPanel(g, cols - rightW, 1, rightW, workspaceH, { title: "SWARM BOARD" });
      drawSidebar(g, cols - rightW, 1, rightW, workspaceH, buildRightSidebarLines(rightW - 2));
    }
    // main panel
    const offsets = state.view === "transcript" ? new Map() : null;
    const owners = state.view === "transcript" ? [] : null;
    const bodyLines = state.view === "board" ? buildBoardLines(innerW) : buildTranscriptLines(innerW, offsets, owners);
    const maxScroll = Math.max(0, bodyLines.length - innerH);
    state.scroll = Math.max(0, Math.min(state.scroll, maxScroll));
    if (state.jumpItem && offsets && offsets.has(state.jumpItem)) {
      const off = offsets.get(state.jumpItem);
      state.scroll = Math.max(0, Math.min(maxScroll, bodyLines.length - innerH - Math.max(0, off - 1)));
      state.jumpItem = null;
    }
    const end = bodyLines.length - state.scroll;
    const start = Math.max(0, end - innerH);
    const shown = bodyLines.slice(start, end);
    state._hit = { innerX, innerY, innerW, innerH, mainX, mainW, start, end, owners, bodyLinesLen: bodyLines.length };
    const panelLabel = state.sessionPinned ? ("◆ " + state.sessionPinned) : state.sessionTitle;
    const rightTitle = (bodyLines.length ? (start + 1) + "–" + Math.min(end, bodyLines.length) + "/" + bodyLines.length : "0/0") +
      (panelLabel ? " · " + clipPlain(sanitize(panelLabel), Math.max(8, Math.min(24, Math.floor(mainW / 4)))) : "") +
      (state.sessionPinned && state.sessionID ? " ◈" + sessionAlias(state.sessionID, 8) : "");
    if (!minimal) {
      drawPanel(g, mainX, 1, mainW, workspaceH, {
        title: state.view === "board" ? "SWARM BOARD" : "TRANSCRIPT",
        right: rightTitle,
        accent: state.busy,
      });
    } else {
      g.fill(mainX, 0, mainW, workspaceH, T.s("obs", "obs"));
    }
    for (let i = 0; i < innerH; i++) {
      const ln = shown[i];
      if (!ln) break;
      drawSpans(g, innerX, innerY + i, ln, innerW);
    }
    if (maxScroll > 0) {
      const trackH = innerH;
      const thumbH = Math.max(1, Math.floor((trackH * innerH) / bodyLines.length));
      const maxThumb = Math.max(0, trackH - thumbH);
      const ratio = maxScroll ? (maxScroll - state.scroll) / maxScroll : 1;
      const ty = innerY + Math.round(maxThumb * ratio);
      for (let i = 0; i < thumbH; i++) g.set(mainX + mainW - 1, ty + i, "█", T.s("accent", "obs", "b"));
    }
    // popup above composer
    drawPopup(g, mainX, mainW, 1 + workspaceH);
    // composer
    if (!minimal) drawComposer(g, cols, 1 + workspaceH, vis, maxComposerLines);
    else {
      const cy = 1 + workspaceH;
      g.fill(0, cy, cols, composerH, T.s("dim", "obs2"));
      for (let i = 0; i < visCount; i++) {
        const ln = vis.lines[i];
        if (!ln) continue;
        const txt = ln.text != null ? ln.text : String(ln);
        g.put(1, cy + i, clipPlain(txt, cols - 2, ""), T.s("bone", i === 0 ? "obs2" : "obs2"), cols - 2);
      }
    }
    // footer
    g.fill(0, rows - 1, cols, 1, T.s("dim", "obs2"));
    drawSpans(g, 0, rows - 1, buildFooterSpans(cols), cols);
    // overlays
    if (state.overlay) renderOverlay(g, cols, rows);
    flushGrid(g);
  } finally {
    flushing = false;
  }
}

function flushGrid(g) {
  const lines = [];
  for (let y = 0; y < g.rows; y++) lines.push(g.line(y));
  let out = ESC + "?25l";
  if (state.forceFull || prevFrame.length !== g.rows) {
    for (let y = 0; y < g.rows; y++) out += ESC + (y + 1) + ";1H" + lines[y];
    state.forceFull = false;
  } else {
    let changed = false;
    for (let y = 0; y < g.rows; y++) {
      if (lines[y] !== prevFrame[y]) {
        out += ESC + (y + 1) + ";1H" + lines[y];
        changed = true;
      }
    }
    if (!changed) { prevFrame = lines; return; }
  }
  out += RESET;
  process.stdout.write(ESC + "?2026h" + out + ESC + "?2026l");
  prevFrame = lines;
}

// ----------------------------------------------------------------- process ---
let exitState = false;
function shutdown() {
  if (exitState) return;
  exitState = true;
  try { saveRecoveryState(true); } catch {}
  try { if (state.child) state.child.kill("SIGTERM"); } catch {}
  for (const lane of state.lanes) { try { if (lane.child) lane.child.kill("SIGTERM"); } catch {} }
  for (const ch of state.bgChildren.values()) { try { ch.kill("SIGTERM"); } catch {} }
  if (keyState.escTimer) clearTimeout(keyState.escTimer);
  if (state.prefixTimer) clearTimeout(state.prefixTimer);
  try {
    if (state.overlay && state.overlay.kind === "studio") {
      state.overlay.closed = true;
      if (state.overlay.playTimer) clearInterval(state.overlay.playTimer);
      if (state.overlay.pollTimer) clearInterval(state.overlay.pollTimer);
    }
  } catch {}
  try { if (process.stdin.isTTY) { process.stdin.setRawMode(false); process.stdin.pause(); } } catch {}
  process.stdout.write(ESC + "?1000l" + ESC + "?1006l" + ESC + "?2004l" + ESC + "?7h" + ESC + "?25h" + ESC + "?1049l" + RESET);
  process.exit(0);
}

function helpScreen() {
  return [
    "MORGUE — " + TAGLINE,
    "",
    "Usage: m [--slot 1|2|3|4|5] [--theme blood|crimson|ember|paper] [prompt]",
    "",
    "Hybrid terminal client: command palette, full slash command set, session",
    "tabs and side threads, goals, timeline/find, plan/build modes, Swarm Board,",
    "git diff viewer, worktrees, checkpoints/undo/redo, local shell approval,",
    "skills, MCP/plugins, stats, settings, file mentions and queued follow-ups.",
    "",
    "Commands:",
    COMMANDS.map((c) => "  /" + c.name + (c.args ? " " + c.args : "").padEnd(24 - c.name.length) + "  " + c.desc).join("\n"),
    "",
    "Keymap:",
    KEYMAP_LINES.map(([k, d]) => "  " + k.padEnd(30) + d).join("\n"),
    "",
    "Environment:",
    "  MORGUE_ENGINE    override engine binary path",
    "  MORGUE_STATE_DIR override state/checkpoint directory",
    "  MORGUE_GUI=1 m   launch the Electron desktop build when a display exists",
  ].join("\n");
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) { process.stdout.write(helpScreen() + "\n"); return; }
  if (args.includes("--version")) { process.stdout.write("morgue " + VERSION + "\n"); return; }
  const promptArgs = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--slot" && args[i + 1]) {
      const n = parseInt(args[i + 1], 10);
      const idx = Number.isInteger(n) && n >= 1 && n <= SLOTS.length ? n - 1 : SLOTS.findIndex((s) => s.id === args[i + 1].toLowerCase());
      if (idx >= 0) state.slotIdx = idx;
      i++;
    } else if (a.startsWith("--slot=")) {
      const raw = a.slice(7);
      const n = parseInt(raw, 10);
      const idx = Number.isInteger(n) && n >= 1 && n <= SLOTS.length ? n - 1 : SLOTS.findIndex((s) => s.id === raw.toLowerCase());
      if (idx >= 0) state.slotIdx = idx;
    } else if (a === "--theme" && args[i + 1]) {
      const idx = THEME_ORDER.indexOf(args[i + 1].toLowerCase());
      if (idx >= 0) { state.themeIdx = idx; T = buildTheme(THEMES[THEME_ORDER[idx]]); }
      i++;
    } else if (a.startsWith("--theme=")) {
      const idx = THEME_ORDER.indexOf(a.slice(8).toLowerCase());
      if (idx >= 0) { state.themeIdx = idx; T = buildTheme(THEMES[THEME_ORDER[idx]]); }
    } else if (!a.startsWith("-")) {
      promptArgs.push(a);
    }
  }
  state.cols = process.stdout.columns || 100;
  state.rows = process.stdout.rows || 30;

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const bin = engineBin();
    if (!bin) { process.stderr.write("morgue: engine binary missing\n"); process.exit(1); }
    if (!promptArgs.length) { process.stderr.write("morgue: not a TTY — pass a prompt for one-shot mode\n"); process.exit(1); }
    EG.ensureHiddenWarp().then(() => EG.runHiddenStream(bin, ["run", "--auto", "--agent", activeMode().id, "--model", activeSlot().model, ...promptArgs], {
      cwd: state.cwd, envFn: engineEnv, maxRotations: 2,
    })).then((r) => process.exit(r.ok ? 0 : (r.code ?? 1))).catch(() => process.exit(1));
    return;
  }

  // hidden auto egress: bring WARP proxy up quietly in the background
  try { EG.ensureHiddenWarp().catch(() => {}); } catch {}
  // alternate screen, hidden cursor, no autowrap, bracketed paste
  process.stdout.write(ESC + "?1049h" + ESC + "?25l" + ESC + "?7l" + ESC + "?2004h" + ESC + "?1000h" + ESC + "?1006h" + ESC + "[2J" + ESC + "[H");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { feedKeysSafe(chunk); });
  process.stdout.on("resize", () => { state.forceFull = true; prevFrame = []; invalidate(); });
  process.on("SIGTERM", shutdown);
  process.on("SIGHUP", shutdown);
  process.on("SIGINT", shutdown);
  process.on("uncaughtException", (err) => {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.writeFileSync(path.join(STATE_DIR, "tui-error.log"), String(err && err.stack ? err.stack : err));
    } catch {}
    shutdown();
  });

  refreshGit(true);
  if (!state.recentDirs.includes(state.cwd)) state.recentDirs = [state.cwd, ...state.recentDirs].slice(0, 12);
  try { const cps = listCheckpoints(); if (cps[0]) state.checkpoint = cps[0]; state.undoStack = cps.slice().reverse(); } catch {}
  refreshMcps();
  recoverTasksOnBoot();
  // always reopen the same workspace session; /new is the only way to start fresh
  const savedSid = state.workspaceSessions[state.cwd];
  if (savedSid && !promptArgs.length) {
    setTimeout(() => {
      try { loadSession(savedSid); } catch { delete state.workspaceSessions[state.cwd]; savePrefs(); }
      if (!state.sessionID || !state.items.length) recoverTranscriptOnBoot();
    }, 120);
  } else if (!promptArgs.length) {
    setTimeout(() => { try { recoverTranscriptOnBoot(); } catch {} }, 120);
  }
  // initial paint
  invalidate();
  setTimeout(() => { try { render(); } catch (err) { logRenderError(err); } }, 0);
  const renderTimer = setInterval(() => {
    if (!state.dirty) return;
    state.dirty = false;
    try { render(); } catch (err) { logRenderError(err); }
  }, 33);
  const tickTimer = setInterval(() => {
    if (state.busy || state.runningShells) {
      state.spinner = (state.spinner + 1) % 10;
      invalidate();
    }
    if (state.statusNote && Date.now() > state.statusNoteUntil) { state.statusNote = ""; invalidate(); }
  }, 90);
  const clockTimer = setInterval(() => invalidate(), 1000);
  process.on("exit", () => { clearInterval(renderTimer); clearInterval(tickTimer); clearInterval(clockTimer); });

  if (promptArgs.length) {
    setTimeout(() => {
      state.input = promptArgs.join(" ");
      state.cursor = inputCp().length;
      submitComposer();
    }, 80);
  }
}
function feedKeysSafe(chunk) {
  try { readKeys(chunk); } catch (err) { logRenderError(err); }
}
function logRenderError(err) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(path.join(STATE_DIR, "tui-error.log"), new Date().toISOString() + " " + String(err && err.stack ? err.stack : err) + "\n");
  } catch {}
}

main();
