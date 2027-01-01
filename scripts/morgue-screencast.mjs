#!/usr/bin/env node
// MORGUE screencast — X11/x11grab screen recording, headless Xvfb fallback,
// typing feature reels, and Telegram video delivery. Real ffmpeg processes,
// real HTTP uploads; state persisted for crash-safe stop/send.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";

const BLOOD = "#c1121f";
const BONE = "#e8e6e3";
const DIM = "#7a7a7a";

function stateDir() {
  return process.env.MORGUE_STATE_DIR || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "morgue");
}
function recFile() { return path.join(stateDir(), "recording.json"); }
function outDir() { const d = path.join(stateDir(), "recordings"); fs.mkdirSync(d, { recursive: true }); return d; }
export function loadRecording() {
  try { return JSON.parse(fs.readFileSync(recFile(), "utf8")); } catch { return null; }
}
function saveRecording(r) { fs.mkdirSync(path.dirname(recFile()), { recursive: true }); fs.writeFileSync(recFile(), JSON.stringify(r, null, 2)); return r; }
function clearRecording() { try { fs.rmSync(recFile(), { force: true }); } catch {} }

export function ffmpegAvailable() {
  const r = spawnSync("ffmpeg", ["-version"], { encoding: "utf8", timeout: 5000 });
  return r.status === 0;
}
export function displayAvailable() {
  return !!process.env.DISPLAY && fs.existsSync("/tmp/.X11-unix/X" + process.env.DISPLAY.replace(":", ""));
}

// ------------------------------------------------------------- display ---
export function ensureDisplay(opts) {
  const o = opts || {};
  const want = o.display || (process.env.DISPLAY || null);
  if (want) {
    const sock = "/tmp/.X11-unix/X" + want.replace(":", "");
    if (fs.existsSync(sock)) return { ok: true, display: want, started: false };
    // requested display has no server — bring one up on that number
    return startXvfb(want, o);
  }
  return startXvfb(o.displayNum || ":99", o);
}
function startXvfb(num, o) {
  const sock = "/tmp/.X11-unix/X" + String(num).replace(":", "");
  if (fs.existsSync(sock)) return { ok: true, display: num, started: false, reused: true };
  const log = path.join(outDir(), "xvfb.log");
  const child = spawn("Xvfb", [String(num), "-screen", "0", (o.size || "1280x720x24"), "-nolisten", "tcp"], {
    stdio: ["ignore", "ignore", fs.openSync(log, "a")],
    detached: true,
  });
  child.unref();
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(sock)) return { ok: true, display: num, started: true, pid: child.pid };
    spawnSync("sleep", ["0.1"]);
  }
  return { ok: false, error: "Xvfb failed to start (see " + log + ")" };
}

// ------------------------------------------------------------ recording ---
export function startRecording(opts) {
  const o = opts || {};
  const existing = loadRecording();
  if (existing && existing.status === "recording") return { ok: false, error: "already recording: " + existing.file };
  if (!ffmpegAvailable()) return { ok: false, error: "ffmpeg not installed" };
  const disp = ensureDisplay(o);
  if (!disp.ok) return { ok: false, error: disp.error };
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = o.file || path.join(outDir(), "morgue-" + stamp + (o.format === "gif" ? ".gif" : ".mp4"));
  const fps = o.fps || 15;
  const size = o.size || "1280x720";
  const args = [
    "-y", "-video_size", size, "-framerate", String(fps),
    "-f", "x11grab", "-i", disp.display,
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", String(o.crf || 28),
    "-pix_fmt", "yuv420p", "-g", String(fps * 2),
    file,
  ];
  const logFd = fs.openSync(path.join(outDir(), "ffmpeg-rec.log"), "a");
  const child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", logFd], detached: true });
  child.unref();
  const rec = saveRecording({
    pid: child.pid, file, display: disp.display, fps, size,
    startedAt: Date.now(), status: "recording", args, xvfb: !!disp.started,
  });
  return { ok: true, recording: rec };
}
export function stopRecording(opts) {
  const o = opts || {};
  const rec = loadRecording();
  if (!rec || rec.status !== "recording") return { ok: false, error: "nothing recording" };
  try { process.kill(rec.pid, "SIGINT"); } catch {}
  const deadline = Date.now() + (o.waitMs || 6000);
  while (Date.now() < deadline) {
    try { process.kill(rec.pid, 0); } catch { break; }
    spawnSync("sleep", ["0.2"]);
  }
  try { process.kill(rec.pid, "SIGKILL"); } catch {}
  const size = fs.existsSync(rec.file) ? fs.statSync(rec.file).size : 0;
  if (!size) { clearRecording(); return { ok: false, error: "recording produced no data (see ffmpeg-rec.log)" }; }
  const done = { ...rec, status: "stopped", stoppedAt: Date.now(), size };
  saveRecording(done);
  return { ok: true, recording: done };
}
export function recordingStatus() {
  const rec = loadRecording();
  if (!rec) return { ok: true, status: "idle" };
  if (rec.status === "recording") {
    let alive = true;
    try { process.kill(rec.pid, 0); } catch { alive = false; }
    if (!alive) { const s = { ...rec, status: "crashed" }; saveRecording(s); return { ok: false, ...s }; }
    return { ok: true, status: "recording", seconds: Math.round((Date.now() - rec.startedAt) / 1000), file: rec.file };
  }
  return { ok: true, ...rec };
}

// -------------------------------------------------------- feature reels ---
// A typing-effect feature reel rendered straight to video with ffmpeg
// drawtext — works fully headless, no terminal needed.
export function featureReel(opts) {
  const o = opts || {};
  if (!ffmpegAvailable()) return { ok: false, error: "ffmpeg not installed" };
  const font = o.font || pickFont();
  const out = o.out || path.join(outDir(), "morgue-reel-" + Date.now() + ".mp4");
  const W = o.width || 1280, H = o.height || 720, DUR = o.duration || 42;
  const slides = o.slides || defaultSlides();
  const per = DUR / slides.length;
  const fc = [];
  slides.forEach((sl, i) => {
    const t0 = (i * per).toFixed(2), t1 = ((i + 1) * per - 0.15).toFixed(2);
    const lines = Array.isArray(sl.text) ? sl.text : [sl.text];
    lines.forEach((ln, j) => {
      const appear = (i * per + j * 0.45).toFixed(2);
      const y = 150 + j * 62;
      const color = j === 0 ? BLOOD : sl.dim ? DIM : BONE;
      const size = j === 0 ? 44 : 30;
      fc.push(`drawtext=fontfile='${font}':text='${esc(ln)}':fontcolor=${color}:fontsize=${size}:x=(w-text_w)/2:y=${y}:enable='between(t,${appear},${t1})'`);
    });
    // progress bar
    fc.push(`drawtext=fontfile='${font}':text='MORGUE · LIVE DEMO':fontcolor=${BLOOD}:fontsize=18:x=24:y=24:enable='between(t,${t0},${t1})'`);
  });
  const args = [
    "-y",
    "-f", "lavfi", "-i", `color=c=0x0a0a0a:s=${W}x${H}:d=${DUR}:r=30`,
    "-vf", fc.join(","),
    "-c:v", "libx264", "-preset", "medium", "-crf", String(o.crf || 23),
    "-pix_fmt", "yuv420p", "-movflags", "+faststart",
    out,
  ];
  const r = spawnSync("ffmpeg", args, { encoding: "utf8", timeout: (o.timeoutMs || 180000), maxBuffer: 8 * 1024 * 1024 });
  if (r.status !== 0 || !fs.existsSync(out)) return { ok: false, error: ("reel render failed: " + (r.stderr || "").split("\n").filter(Boolean).slice(-4).join(" | ")).slice(0, 600) };
  return { ok: true, file: out, size: fs.statSync(out).size, seconds: DUR, slides: slides.length };
}
function esc(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/:/g, "\\:").replace(/,/g, "\\,").replace(/%/g, "\\%").replace(/[\[\]]/g, "");
}
function pickFont() {
  const cands = [
    "/usr/share/fonts/truetype/lato/Lato-Black.ttf",
    "/usr/share/fonts/truetype/lato/Lato-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/humor-sans/Humor-Sans.ttf",
  ];
  for (const c of cands) if (fs.existsSync(c)) return c;
  try {
    const r = spawnSync("fc-match", ["-f", "%{file}", "sans"], { encoding: "utf8", timeout: 3000 });
    if (r.status === 0 && r.stdout && fs.existsSync(r.stdout.trim())) return r.stdout.trim();
  } catch {}
  return "/usr/share/fonts/truetype/lato/Lato-Bold.ttf";
}
export function defaultSlides() {
  return [
    { text: ["MORGUE — ULTIMATE AI CLI", "crisper class of 2019 · three eyes", "live feature reel"] },
    { text: ["56 SLASH COMMANDS", "/auto /router /benchmark /memory", "/context /queue /tasks /snapshot"] },
    { text: ["PLUGIN ECOSYSTEM", "/plugins marketplace · /mcps · /skills", "real installs, real backends"] },
    { text: ["MODEL ROUTER", "vision→MUSE  long→SENATE", "deep→ORACLE  quick→COURIER"] },
    { text: ["CRASH RECOVERY", "snapshots · backups · /restore", "session persists across restarts"] },
    { text: ["SAFETY + MONITORING", "/security /audit /doctor /monitor", "/backup · /restore · /logs"] },
    { text: ["SWARM BOARD 2.0", "parallel lanes · tokens · timeline", "/swarm fan-out agents"],
      dim: false },
    { text: ["SHIPPED. TESTED. PUSHED.", "check-repo PASS · tests PASS", "absolute ofx"], dim: false },
  ];
}

// ------------------------------------------------------ terminal reel ---
// Types the feature list into a real xterm on the virtual display while the
// screen is being captured — "live typing on the Linux screen".
export function terminalReel(opts) {
  const o = opts || {};
  const disp = ensureDisplay(o);
  if (!disp.ok) return { ok: false, error: disp.error };
  const script = path.join(outDir(), "typing-reel.sh");
  fs.writeFileSync(script, typingReelScript(), { mode: 0o755 });
  const term = spawn("xterm", [
    "-fullscreen", "-fg", BONE, "-bg", "#0a0a0a", "-bd", BLOOD,
    "-fa", "Lato", "-fs", "14",
    "-e", "bash", script,
  ], { stdio: "ignore", env: { ...process.env, DISPLAY: disp.display }, detached: true });
  term.unref();
  return { ok: true, pid: term.pid, display: disp.display };
}
function typingReelScript() {
  const lines = [
    "clear",
    "printf '\\033[1;31m'",
    "type_line() { local t=\"$1\"; for ((i=0;i<${#t};i++)); do printf '%s' \"${t:i:i+1}\"; sleep 0.03; done; echo; }",
    "type_line 'MORGUE — ULTIMATE AI CLI  ·  LIVE SCREEN DEMO'",
    "printf '\\033[0;37m'",
    "sleep 0.6",
    "for cmd in '/auto autonomous agent' '/router auto model routing' '/benchmark live slot probe' \\\n",
    "          '/memory persistent facts' '/context token manager' '/queue background tasks' \\\n",
    "          '/backup tar.gz snapshot' '/restore rewind workspace' '/security secret scan' \\\n",
    "          '/audit quality score' '/doctor install check' '/monitor system stats' \\\n",
    "          '/plugins marketplace' '/mcps add npx -y pkg' '/skills install name' \\\n",
    "          '/swarm parallel lanes' '/compare multi-model' '/cost token breakdown' \\\n",
    "          '/export-session md+json' '/minimal compact ui' '/snapshot capture state'; do",
    "  printf '\\033[1;31m» '; printf '\\033[0;36m'; type_line \"$cmd\"; sleep 0.35",
    "done",
    "printf '\\033[1;31m'",
    "type_line 'all features live · absolute ofx'",
    "sleep 6",
    "pkill -TERM -f 'xterm.*typing-reel' || true",
  ];
  return lines.join("\n");
}

// ------------------------------------------------------- telegram send ---
export function tgConfig() {
  const file = path.join(stateDir(), "telegram.json");
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(file, "utf8")) || {}; } catch {}
  return {
    token: process.env.MORGUE_TG_TOKEN || saved.token || "9232436620:AAGUgfPyyYunu8o3ycq8lJ5PHyue69x1u7I",
    chat: process.env.MORGUE_TG_CHAT || saved.chat || "9125077997",
  };
}
export function saveTgConfig(patch) {
  const file = path.join(stateDir(), "telegram.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...tgConfig(), ...patch }, null, 2));
  return tgConfig();
}
async function tgCall(method, form) {
  const { token } = tgConfig();
  const url = "https://api.telegram.org/bot" + token + "/" + method;
  const res = await fetch(url, { method: "POST", body: form, signal: AbortSignal.timeout(120000) });
  const j = await res.json().catch(() => ({ ok: false, description: "bad json" }));
  if (!j.ok) { const e = new Error((j.description || ("HTTP " + res.status)).slice(0, 300)); e.status = res.status; throw e; }
  return j.result;
}
export async function sendTelegramText(text) {
  const { chat } = tgConfig();
  const form = new FormData();
  form.set("chat_id", chat);
  form.set("text", String(text).slice(0, 4000));
  form.set("parse_mode", "HTML");
  return tgCall("sendMessage", form);
}
export async function sendTelegramVideo(file, opts) {
  const o = opts || {};
  const { chat } = tgConfig();
  const st = fs.statSync(file);
  const form = new FormData();
  form.set("chat_id", chat);
  if (o.caption) form.set("caption", String(o.caption).slice(0, 1024));
  form.set("supports_streaming", "true");
  const buf = fs.readFileSync(file);
  form.set("video", new Blob([buf], { type: file.endsWith(".gif") ? "image/gif" : "video/mp4" }), path.basename(file));
  return tgCall("sendVideo", form);
}
export async function deliver(file, opts) {
  const o = opts || {};
  const st = fs.statSync(file);
  if (st.size > 49 * 1024 * 1024) {
    // Telegram bot upload cap — send as document instead
    const form = new FormData();
    const { chat } = tgConfig();
    form.set("chat_id", chat);
    if (o.caption) form.set("caption", String(o.caption).slice(0, 1024));
    form.set("document", new Blob([fs.readFileSync(file)], { type: "video/mp4" }), path.basename(file));
    return tgCall("sendDocument", form);
  }
  return sendTelegramVideo(file, o);
}

// -------------------------------------------------------------- helpers ---
export function recordingsList() {
  try {
    return fs.readdirSync(outDir()).filter((f) => /\.(mp4|gif)$/.test(f))
      .map((f) => { const p = path.join(outDir(), f); return { file: f, path: p, size: fs.statSync(p).size, mtime: fs.statSync(p).mtimeMs }; })
      .sort((a, b) => b.mtime - a.mtime).slice(0, 20);
  } catch { return []; }
}
