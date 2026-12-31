#!/usr/bin/env node
// MORGUE TUI — Blood-inspired obsidian / bone / blood terminal client.
//
// Talks to the bundled OpenCode engine through `opencode-cli run --format json`.
// The renderer only ever sees capability slots; real identities stay internal.
import { spawn, spawnSync } from "node:child_process";
import process from "node:process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ESC = "\x1b[";
const RESET = ESC + "0m";

// 24-bit palette — obsidian #090909 / bone #F4F2EE / blood #DC1F3A
const C = {
  obs: ESC + "48;2;9;9;9m",
  obs2: ESC + "48;2;17;17;16m",
  obs3: ESC + "48;2;24;24;22m",
  bone: ESC + "38;2;244;242;238m",
  boneBg: ESC + "48;2;244;242;238m" + ESC + "38;2;9;9;9m",
  dim: ESC + "38;2;201;197;189m",
  muted: ESC + "38;2;140;136;127m",
  faint: ESC + "38;2;92;88;81m",
  blood: ESC + "38;2;220;31;58m",
  bloodBg: ESC + "48;2;220;31;58m" + ESC + "38;2;255;255;255m",
  white: ESC + "38;2;255;255;255m",
  bold: ESC + "1m",
  off: ESC + "22m",
};

const SLOTS = [
  { id: "scribe", label: "SCRIBE", capability: "Fast drafting", tagline: "Cut the first pass", model: "opencode/big-pickle" },
  { id: "oracle", label: "ORACLE", capability: "Deep reasoning", tagline: "Interrogate the hard cases", model: "opencode/deepseek-v4.1-flash-free" },
  { id: "senate", label: "SENATE", capability: "Long context", tagline: "Hold the whole file", model: "opencode/crux-alpha-free" },
  { id: "muse", label: "MUSE", capability: "Vision + creative", tagline: "See what is missing", model: "opencode/nemotron-3.5-super-vl-free" },
  { id: "courier", label: "COURIER", capability: "Quick replies", tagline: "Short rope, tight turn", model: "opencode/mimo-v2.6-flash-free" },
];

// ------------------------------------------------------------------ engine ---
function engineBin() {
  if (process.env.MORGUE_ENGINE && fs.existsSync(process.env.MORGUE_ENGINE)) return process.env.MORGUE_ENGINE;
  const candidates = [
    "/usr/local/lib/arcode/desktop-pkg/resources/opencode-cli",
    path.join(os.homedir(), ".local/lib/arcode/desktop-pkg/resources/opencode-cli"),
    path.join(process.cwd(), "build/linux/arcode/desktop-pkg/resources/opencode-cli"),
    path.join(os.homedir(), ".local/share/morgue-src/build/linux/arcode/desktop-pkg/resources/opencode-cli"),
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  try {
    const r = spawnSync("which", ["opencode"], { encoding: "utf8" });
    const p = (r.stdout || "").trim();
    if (p && fs.existsSync(p)) return p;
  } catch {}
  return null;
}

// ------------------------------------------------------------------- state ---
const state = {
  input: "",
  cursor: 0,
  history: [],
  histIdx: -1,
  messages: [], // { role, text, live? }
  slotIdx: 1,
  sessionID: null,
  busy: false,
  phase: "idle",
  spinner: 0,
  spinnerTimer: null,
  elapsedTimer: null,
  startedAt: 0,
  scroll: 0,
  dirty: true,
  pulse: 0,
  pulseTimer: null,
  child: null,
  cwd: process.cwd(),
};

function invalidate() { state.dirty = true; }

// ------------------------------------------------------------- text helpers ---
function stripAnsi(s) { return String(s).replace(/\x1b\[[0-9;]*m/g, ""); }
function visible(s) { return [...stripAnsi(s)].length; }
function chars(s) { return [...stripAnsi(s)]; }
function padEnd(s, w) {
  const len = visible(s);
  return len >= w ? clip(s, w) : s + " ".repeat(w - len);
}
function clip(s, w) {
  const c = chars(s);
  return c.length <= w ? s : c.slice(0, Math.max(0, w - 1)).join("") + "…";
}
function wrapPlain(text, width) {
  const w = Math.max(12, width);
  const out = [];
  for (const raw of String(text == null ? "" : text).replace(/\r/g, "").replace(/\t/g, "  ").split("\n")) {
    if (!raw) { out.push(""); continue; }
    const tokens = raw.split(/(\s+)/);
    let line = "";
    let len = 0;
    for (const tok of tokens) {
      if (!tok) continue;
      if (/^\s+$/.test(tok)) {
        if (len === 0) continue;
        if (len + tok.length > w) { out.push(line); line = ""; len = 0; continue; }
        line += " "; len += 1;
        continue;
      }
      if (len + tok.length > w && len > 0) {
        out.push(line);
        line = ""; len = 0;
      }
      if (tok.length > w) {
        for (const ch of tok) {
          if (len >= w) { out.push(line); line = ""; len = 0; }
          line += ch; len += 1;
        }
      } else {
        line += tok; len += tok.length;
      }
    }
    out.push(line);
  }
  return out;
}

function termSize() {
  const cols = Math.max(62, Math.min(process.stdout.columns || 100, 220));
  const rows = Math.max(18, process.stdout.rows || 32);
  return { cols, rows };
}

// A tiny row renderer so columns line up with ANSI colors inside.
function cellRow(text, width, bg) {
  const t = padEnd(text, width);
  return (bg || C.obs) + t + RESET;
}

// ------------------------------------------------------------------ render ---
function render() {
  const { cols, rows } = termSize();
  const sidebarW = cols >= 96 ? 27 : 0;
  const mainW = cols - sidebarW;
  const sidebarH = rows;

  // main layout column widths
  const panelW = mainW - 2;
  const innerW = Math.max(20, panelW - 2);
  const headerH = 5;
  const inputH = 4;
  const statusH = 1;
  const transcriptH = Math.max(4, rows - headerH - inputH - statusH);

  const slot = SLOTS[state.slotIdx];
  const t = new Date();
  const clock = [t.getHours(), t.getMinutes(), t.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");

  // ---- build transcript lines (already wrapped, colored) ----
  const tr = [];
  const trW = innerW - 4;
  if (state.messages.length === 0) {
    tr.push("");
    tr.push(C.obs + "  " + C.blood + "▰▰" + C.boneBg + " MORGUE " + RESET + C.obs + " " + C.muted + "where dead code wakes up" + RESET);
    tr.push("");
    tr.push(C.obs + "  " + C.faint + "────────────────────────────────────────────────────────────" + RESET);
    tr.push("");
    tr.push(C.obs + "  " + C.bone + "Slab awake." + C.muted + " Type a message and press Enter." + RESET);
    tr.push(C.obs + "  " + C.muted + "Five capability slots are wired. Real identities stay sealed." + RESET);
    tr.push("");
    tr.push(C.obs + "  " + C.blood + "/slots" + C.obs + "   " + C.faint + "list slots" + C.obs + "    " + C.blood + "/model" + C.obs + "   " + C.faint + "cycle slot" + C.obs + "    " + C.blood + "/new" + C.obs + "   " + C.faint + "reset session" + RESET);
    tr.push("");
  }
  for (const m of state.messages) {
    if (m.role === "user") {
      tr.push("");
      const label = C.obs + "  " + C.bloodBg + C.bold + " YOU " + RESET + C.obs + " " + C.faint + "›".repeat(3) + RESET;
      tr.push(label);
      for (const ln of wrapPlain(m.text, trW)) {
        tr.push(C.obs + "  " + C.blood + "│ " + C.obs + C.bone + ln + RESET);
      }
    } else if (m.role === "assistant") {
      tr.push("");
      const liveTag = m.live ? C.obs + " " + C.blood + "●" + RESET : "";
      tr.push(C.obs + "  " + C.boneBg + C.bold + " MORGUE " + RESET + C.obs + " " + C.faint + "──" + C.blood + " response " + C.faint + "──" + liveTag + RESET);
      const lines = wrapPlain(m.text || "", trW);
      if (!lines.length) lines.push("");
      for (const ln of lines) {
        tr.push(C.obs + "  " + C.faint + "│ " + C.obs + C.dim + ln + RESET);
      }
    } else if (m.role === "system") {
      tr.push("");
      for (const ln of wrapPlain(m.text, trW)) {
        tr.push(C.obs + "  " + C.faint + "· " + C.obs + C.muted + ln + RESET);
      }
    } else if (m.role === "error") {
      tr.push("");
      for (const ln of wrapPlain(m.text, trW)) {
        tr.push(C.obs + "  " + C.blood + "! " + C.obs + C.dim + ln + RESET);
      }
    }
  }
  if (state.busy) {
    const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    const el = ((Date.now() - state.startedAt) / 1000).toFixed(1);
    const label = state.phase === "tool" ? "working the slab" : "consulting the slab";
    tr.push("");
    tr.push(C.obs + "  " + C.blood + frames[state.spinner % frames.length] + " " + C.muted + label + "… " + C.faint + el + "s" + RESET);
  }

  const maxScroll = Math.max(0, tr.length - transcriptH);
  state.scroll = Math.max(0, Math.min(state.scroll, maxScroll));
  const end = tr.length - state.scroll;
  const start = Math.max(0, end - transcriptH);
  const shown = tr.slice(start, end);
  while (shown.length < transcriptH) shown.push(C.obs + "");

  // ---- main column rows ----
  const mainRows = [];

  // header block (5 rows)
  const brand = C.bloodBg + C.bold + " MORGUE " + RESET + C.obs + " " + C.muted + "where dead code wakes up" + RESET;
  const headRight = C.muted + clock + C.faint + " · " + C.obs + C.bone + slot.label + C.obs + C.muted + " · " + slot.capability + " " + RESET;
  const gap1 = Math.max(1, innerW - visible(brand) - visible(headRight));
  mainRows.push(C.obs + C.faint + "┌" + "─".repeat(innerW) + "┐" + RESET);
  mainRows.push(C.obs + C.faint + "│" + RESET + cellRow(" " + brand + " ".repeat(gap1) + headRight + " ", innerW) + C.obs + C.faint + "│" + RESET);
  const sess = state.sessionID ? state.sessionID.slice(0, 18) : "new";
  const subL = " " + C.blood + "SESSION " + C.obs + C.bone + sess + C.obs + C.muted + "   " + C.faint + "cwd " + C.obs + C.muted + clip(path.basename(state.cwd) || state.cwd, 22) + RESET;
  const subR = C.muted + (state.busy ? "BUSY" : "IDLE") + C.obs + C.faint + " · stream " + C.obs + C.blood + (state.sessionID ? "live" : "ready") + " " + RESET;
  const gap2 = Math.max(1, innerW - visible(subL) - visible(subR));
  mainRows.push(C.obs + C.faint + "│" + RESET + cellRow(subL + " ".repeat(gap2) + subR, innerW) + C.obs + C.faint + "│" + RESET);
  mainRows.push(C.obs + C.faint + "├" + "─".repeat(innerW) + "┤" + RESET);

  // transcript rows
  for (const row of shown) {
    mainRows.push(C.obs + C.faint + "│" + RESET + cellRow(row, innerW) + C.obs + C.faint + "│" + RESET);
  }

  // input box
  mainRows.push(C.obs + C.faint + "├" + "─".repeat(innerW) + "┤" + RESET);
  const prompt = C.obs + " " + C.blood + C.bold + "▸ " + RESET;
  const avail = innerW - 4;
  let inputContent;
  if (state.busy) {
    inputContent = C.obs + " " + C.blood + "▸ " + C.obs + C.faint + "slab is busy — wait for the turn to close" + RESET;
  } else {
    const cp = [...state.input];
    const startC = Math.max(0, cp.length > avail ? cp.length - avail : 0);
    const before = cp.slice(startC, state.cursor).join("");
    const curCh = cp[state.cursor] || " ";
    const after = cp.slice(state.cursor + (cp[state.cursor] ? 1 : 0)).join("");
    inputContent = prompt + C.obs + C.bone + before + C.bloodBg + curCh + RESET + C.obs + C.bone + after + RESET;
  }
  mainRows.push(C.obs + C.faint + "│" + RESET + cellRow(inputContent, innerW) + C.obs + C.faint + "│" + RESET);
  const hintL = " " + C.faint + "enter send  ·  ↑↓ history  ·  /slots  ·  /model  ·  ^C quit" + RESET;
  mainRows.push(C.obs + C.faint + "│" + RESET + cellRow(hintL, innerW) + C.obs + C.faint + "│" + RESET);
  mainRows.push(C.obs + C.faint + "└" + "─".repeat(innerW) + "┘" + RESET);

  // status line
  const statusLeft = C.obs + " " + C.blood + "MORGUE" + C.obs + C.faint + " · " + C.muted + (state.busy ? "streaming" : "slab ready") + C.obs + C.faint + " · slot " + C.obs + C.bone + slot.label + C.obs + C.faint + " · " + C.obs + C.muted + (state.sessionID || "no session") + RESET;
  const statusRight = C.obs + C.faint + " obsidian/bone/blood " + C.obs + C.muted + clock + " " + RESET;
  const statusGap = Math.max(1, (mainW - 1) - visible(statusLeft) - visible(statusRight));
  mainRows.push(padEnd(statusLeft, 0) + " ".repeat(statusGap) + statusRight + C.obs + RESET);

  // ---- sidebar (when wide) ----
  let sideRows = [];
  if (sidebarW > 0) {
    const sw = sidebarW - 2; // inner width after two border cells
    const row = (content) => C.obs + C.faint + "│" + RESET + cellRow(content, sw) + C.obs + C.faint + "│" + RESET;
    const blank = () => row(" ".repeat(sw));
    sideRows.push(C.obs + C.faint + "┌" + "─".repeat(sw) + "┐" + RESET);
    sideRows.push(row(" " + C.bloodBg + C.bold + " M  " + RESET + C.obs + C.blood + "▰" + RESET));
    sideRows.push(row(" " + C.boneBg + C.bold + " MORGUE " + RESET));
    sideRows.push(row(" " + C.muted + "where dead code wakes up" + RESET));
    sideRows.push(C.obs + C.faint + "├" + "─".repeat(sw) + "┤" + RESET);
    sideRows.push(row(" " + C.faint + "CAPABILITY SLOTS" + RESET));
    sideRows.push(blank());
    SLOTS.forEach((s, i) => {
      const active = i === state.slotIdx;
      const dot = active ? C.blood + "▸" : C.faint + "·";
      const name = active ? C.bloodBg + C.bold + " " + s.label + " " + RESET : C.obs + C.bone + s.label + C.obs;
      sideRows.push(row(" " + dot + " " + name));
      const cap = "   " + (active ? C.dim : C.faint) + s.capability;
      sideRows.push(row(cap));
      if (active) sideRows.push(row("   " + C.muted + s.tagline));
      sideRows.push(blank());
    });
    sideRows.push(C.obs + C.faint + "├" + "─".repeat(sw) + "┤" + RESET);
    const ready = SLOTS.length;
    sideRows.push(row(" " + C.faint + "SYSTEM" + RESET));
    sideRows.push(row(" " + C.muted + "slots    " + C.obs + C.bone + String(ready) + " / 5 ready"));
    sideRows.push(row(" " + C.muted + "engine   " + C.obs + C.blood + (state.busy ? "busy" : "online")));
    sideRows.push(row(" " + C.muted + "cwd      " + C.obs + C.bone + clip(path.basename(state.cwd) || "/", 14)));
    sideRows.push(row(" " + C.muted + "vault    " + C.obs + C.bone + "sealed"));
    sideRows.push(blank());
    sideRows.push(row(" " + C.faint + "/help for commands" + RESET));
    while (sideRows.length < sidebarH - 1) sideRows.push(blank());
    sideRows = sideRows.slice(0, sidebarH - 1);
    sideRows.push(C.obs + C.faint + "└" + "─".repeat(sw) + "┘" + RESET);
  }

  // ---- compose full frame ----
  let out = ESC + "?25l" + ESC + "H";
  for (let r = 0; r < rows; r++) {
    let line;
    if (sidebarW > 0) {
      const left = sideRows[r] || (C.obs + C.faint + "│" + cellRow("", sidebarW - 1) + C.obs + C.faint + "│" + RESET);
      let right = mainRows[r] || (C.obs + " ".repeat(mainW) + RESET);
      right = padEnd(right, mainW);
      line = left + right;
    } else {
      line = padEnd(mainRows[r] || (C.obs + " ".repeat(cols) + RESET), cols);
    }
    out += line + (r < rows - 1 ? "\n" : "");
  }
  out += ESC + "?25h";
  process.stdout.write(out);
}

// ------------------------------------------------------------------ timers ---
function tick() {
  if (state.busy) {
    state.spinner = (state.spinner + 1) % 10;
    invalidate();
  }
}
function startBusy(phase) {
  state.busy = true;
  state.phase = phase || "think";
  state.startedAt = Date.now();
  state.spinner = 0;
  state.spinnerTimer = setInterval(tick, 90);
  state.elapsedTimer = setInterval(invalidate, 120);
  invalidate();
}
function stopBusy() {
  state.busy = false;
  state.phase = "idle";
  if (state.spinnerTimer) clearInterval(state.spinnerTimer);
  if (state.elapsedTimer) clearInterval(state.elapsedTimer);
  state.spinnerTimer = null;
  state.elapsedTimer = null;
  state.child = null;
  invalidate();
}

// ---------------------------------------------------------------- messages ---
function pushMessage(role, text) {
  state.messages.push({ role, text: String(text == null ? "" : text) });
  if (state.messages.length > 120) state.messages.splice(0, state.messages.length - 120);
  state.scroll = 0;
  invalidate();
}

// ------------------------------------------------------------------- engine ---
function runEngine(prompt) {
  const bin = engineBin();
  if (!bin) {
    pushMessage("error", "engine binary missing — reinstall with the curl one-liner");
    stopBusy();
    return;
  }
  const slot = SLOTS[state.slotIdx];
  const args = ["run", "--format", "json", "--model", slot.model];
  if (state.sessionID) args.push("--session", state.sessionID);
  args.push(prompt);

  const env = { ...process.env };
  // The service owns egress; strip socks proxies that opencode rejects.
  for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
    if (/^socks/i.test(env[k] || "")) delete env[k];
  }

  let child;
  try {
    child = spawn(bin, args, { cwd: state.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    stopBusy();
    pushMessage("error", "failed to start engine: " + (err && err.message ? err.message : String(err)));
    return;
  }
  state.child = child;
  startBusy("think");

  let outBuf = "";
  let errBuf = "";
  let liveMsg = null;
  let sawError = "";
  let gotText = false;

  const handleEvent = (line) => {
    if (!line.trim()) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.sessionID && !state.sessionID) state.sessionID = ev.sessionID;
    if (ev.part && ev.part.sessionID && !state.sessionID) state.sessionID = ev.part.sessionID;
    if (ev.type === "tool" || (ev.part && ev.part.type === "tool")) {
      state.phase = "tool";
      invalidate();
    } else if (ev.type === "text" && ev.part && typeof ev.part.text === "string") {
      if (!liveMsg) {
        liveMsg = { role: "assistant", text: "", live: true };
        state.messages.push(liveMsg);
      }
      // handle cumulative vs delta styles defensively
      const chunk = ev.part.text;
      if (chunk.startsWith(liveMsg.text)) liveMsg.text = chunk;
      else liveMsg.text += chunk;
      gotText = true;
      state.scroll = 0;
      invalidate();
    } else if (ev.type === "error") {
      sawError = (ev.error && ((ev.error.data && ev.error.data.message) || ev.error.message)) || ev.message || "engine error";
    } else if (ev.type === "step_finish") {
      state.phase = "think";
      invalidate();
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
    errBuf = (errBuf + chunk.toString("utf8")).slice(-3000);
  });
  child.on("error", (err) => {
    stopBusy();
    pushMessage("error", "engine spawn failed: " + (err && err.message ? err.message : String(err)));
  });
  child.on("close", (code) => {
    if (outBuf.trim()) handleEvent(outBuf.trim());
    if (liveMsg) liveMsg.live = false;
    stopBusy();
    const cleaned = liveMsg ? liveMsg.text.trim() : "";
    if (cleaned) {
      liveMsg.text = cleaned;
      invalidate();
    } else if (sawError) {
      pushMessage("error", "refused: " + sawError.replace(/\s+/g, " ").slice(0, 260));
    } else if (code !== 0) {
      const last = stripAnsi(errBuf).split("\n").map((l) => l.trim()).filter(Boolean).slice(-1)[0] || "";
      pushMessage("error", "engine exited " + code + (last ? " — " + last.slice(0, 200) : ""));
    } else if (!gotText) {
      pushMessage("system", "(empty response)");
    }
  });
}

// ----------------------------------------------------------------- commands ---
const HELP = [
  "/help              show this help",
  "/slots             list the 5 capability slots",
  "/model [slot]      switch slot (scribe, oracle, senate, muse, courier)",
  "/new               start a fresh session",
  "/clear             clear the transcript",
  "/quit              leave the slab",
].join("\n");

function handleSubmit() {
  const text = state.input.trim();
  state.input = "";
  state.cursor = 0;
  if (!text) return;
  if (state.history[state.history.length - 1] !== text) state.history.push(text);
  state.histIdx = -1;

  if (text === "/quit" || text === "/exit") { shutdown(); return; }
  if (text === "/help") { pushMessage("system", HELP); return; }
  if (text === "/clear") { state.messages = []; state.scroll = 0; invalidate(); return; }
  if (text === "/new") {
    state.sessionID = null;
    state.messages = [];
    pushMessage("system", "new session opened on the slab.");
    return;
  }
  if (text === "/slots") {
    pushMessage(
      "system",
      SLOTS.map((s, i) => (i === state.slotIdx ? "▸ " : "  ") + s.label.padEnd(9) + " — " + s.capability + " · " + s.tagline).join("\n")
    );
    return;
  }
  if (text.startsWith("/model")) {
    const arg = text.slice(6).trim().toLowerCase();
    if (!arg) {
      state.slotIdx = (state.slotIdx + 1) % SLOTS.length;
    } else {
      const idx = SLOTS.findIndex((s) => s.id === arg || s.label.toLowerCase() === arg);
      if (idx < 0) {
        pushMessage("error", "unknown slot. use: scribe, oracle, senate, muse, courier");
        return;
      }
      state.slotIdx = idx;
    }
    const s = SLOTS[state.slotIdx];
    pushMessage("system", "slot → " + s.label + " · " + s.capability);
    return;
  }
  if (text.startsWith("/")) {
    pushMessage("error", "unknown command. /help for the list.");
    return;
  }
  pushMessage("user", text);
  runEngine(text);
}

// -------------------------------------------------------------------- input ---
let rawSetup = false;
function setupInput() {
  if (rawSetup || !process.stdin.isTTY) return;
  rawSetup = true;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  let escBuf = "";
  process.stdin.on("data", (data) => {
    let i = 0;
    if (escBuf) { data = escBuf + data; escBuf = ""; }
    while (i < data.length) {
      const rest = data.slice(i);
      const ch = data[i];
      const code = data.charCodeAt(i);

      if (code === 3) { shutdown(); return; } // Ctrl+C
      if (code === 4) { // Ctrl+D
        if (state.input) { state.input = ""; state.cursor = 0; invalidate(); }
        else shutdown();
        return;
      }

      // escape sequences
      if (ch === "\x1b") {
        const seq = /^\x1b(\[[0-9;?]*[A-Za-z~]|O[A-Za-z])/.exec(rest);
        if (!seq) {
          if (rest.length === 1) { escBuf = rest; return; }
          i += 1;
          continue;
        }
        const s = seq[0];
        i += s.length;
        if (s === "\x1b[A") { // up
          if (state.history.length) {
            state.histIdx = state.histIdx < 0 ? state.history.length - 1 : Math.max(0, state.histIdx - 1);
            state.input = state.history[state.histIdx] || "";
            state.cursor = [...state.input].length;
            invalidate();
          }
        } else if (s === "\x1b[B") { // down
          if (state.histIdx >= 0) {
            state.histIdx++;
            if (state.histIdx >= state.history.length) { state.histIdx = -1; state.input = ""; }
            else state.input = state.history[state.histIdx] || "";
            state.cursor = [...state.input].length;
            invalidate();
          }
        } else if (s === "\x1b[C") {
          state.cursor = Math.min([...state.input].length, state.cursor + 1);
          invalidate();
        } else if (s === "\x1b[D") {
          state.cursor = Math.max(0, state.cursor - 1);
          invalidate();
        } else if (s === "\x1b[H" || s === "\x1b[1~") {
          state.cursor = 0; invalidate();
        } else if (s === "\x1b[F" || s === "\x1b[4~") {
          state.cursor = [...state.input].length; invalidate();
        } else if (s === "\x1b[3~") { // delete
          const cp = [...state.input];
          if (state.cursor < cp.length) { cp.splice(state.cursor, 1); state.input = cp.join(""); invalidate(); }
        } else if (s === "\x1b[5~" || s === "\x1b[6~") {
          state.scroll = Math.max(0, state.scroll + (s === "\x1b[5~" ? 6 : -6));
          invalidate();
        } else if (s === "\x1b[Z") { // shift-tab cycles slot backwards
          state.slotIdx = (state.slotIdx + SLOTS.length - 1) % SLOTS.length;
          invalidate();
        }
        continue;
      }

      // paste chunks arrive as multiple chars without escape; process char by char
      i += 1;

      if (ch === "\r" || ch === "\n") {
        if (!state.busy) handleSubmit();
        invalidate();
        continue;
      }
      if (code === 127 || code === 8) {
        const cp = [...state.input];
        if (state.cursor > 0) {
          cp.splice(state.cursor - 1, 1);
          state.input = cp.join("");
          state.cursor -= 1;
          invalidate();
        }
        continue;
      }
      if (code === 9) { // tab cycles slot
        state.slotIdx = (state.slotIdx + 1) % SLOTS.length;
        invalidate();
        continue;
      }
      if (code === 21) { // ctrl+u
        const cp = [...state.input];
        state.input = cp.slice(state.cursor).join("");
        state.cursor = 0;
        invalidate();
        continue;
      }
      if (code === 12) { invalidate(); continue; }
      if (code === 1) { state.cursor = 0; invalidate(); continue; } // ctrl+a
      if (code === 5) { state.cursor = [...state.input].length; invalidate(); continue; } // ctrl+e
      if (code < 32) continue;

      const cp = [...state.input];
      cp.splice(state.cursor, 0, ch);
      state.input = cp.join("");
      state.cursor += 1;
      invalidate();
    }
  });
}

// ------------------------------------------------------------------ process ---
function shutdown() {
  if (state.child) { try { state.child.kill("SIGTERM"); } catch {} }
  if (state.spinnerTimer) clearInterval(state.spinnerTimer);
  if (state.elapsedTimer) clearInterval(state.elapsedTimer);
  if (state.pulseTimer) clearInterval(state.pulseTimer);
  try { if (process.stdin.isTTY) process.stdin.setRawMode(false); } catch {}
  // leave alternate screen and restore cursor
  process.stdout.write(ESC + "?25h" + ESC + "?1049l" + RESET);
  process.exit(0);
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write("MORGUE — where dead code wakes up\n\nUsage: m\n\nIn-session commands:\n" + HELP + "\n");
    return;
  }
  if (args.includes("--version")) {
    process.stdout.write("morgue 1.0.0\n");
    return;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    const bin = engineBin();
    if (!bin) { process.stderr.write("morgue: engine missing\n"); process.exit(1); }
    const model = process.env.MORGUE_MODEL || SLOTS[1].model;
    const r = spawn(bin, ["run", "--model", model, ...args], { stdio: "inherit", cwd: state.cwd });
    r.on("close", (code) => process.exit(code ?? 0));
    return;
  }

  process.stdout.write(ESC + "?1049h");
  setupInput();
  process.stdout.on("resize", () => { invalidate(); try { render(); } catch {} });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGWINCH", () => { invalidate(); });

  state.pulseTimer = setInterval(() => {
    state.pulse = (state.pulse + 1) % 60;
    if (state.busy) invalidate();
  }, 1000);

  const loop = setInterval(() => {
    if (!state.dirty) return;
    state.dirty = false;
    try { render(); } catch (err) {
      try { fs.writeFileSync(path.join(os.tmpdir(), "morgue-tui-error.log"), String(err && err.stack || err)); } catch {}
    }
  }, 30);
  process.on("exit", () => { clearInterval(loop); });
  invalidate();
}

main();
