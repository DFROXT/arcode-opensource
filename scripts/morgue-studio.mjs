#!/usr/bin/env node
// MORGUE CINEMA STUDIO — the special edit mode.
//
// One style, three surfaces:
//   editor   → full TUI editing overlay (`/studio`): truecolor live preview,
//              timeline + SFX waveform, per-scene headlines/accents/SFX
//              gain/mute, project persistence, background render queue
//   explain  → 30s fully animated motion-graphics explainer (6 scenes, 12 SFX
//              types, Gemini TTS voiceover, ducked music bed, film finish)
//   cine     → cinematic edit of any clip (title cards, grain, drift pan, flash
//              cuts, SFX, optional TTS + music, full-length audio)
//
// CLI: node scripts/morgue-studio.mjs style|status|project|preview|render|list|send|explain [text]|cine <file>
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync, spawn } from "node:child_process";
import * as EX from "./morgue-explainer.mjs";
import * as CINE from "./morgue-cinematic.mjs";
import * as DEMO from "./morgue-demo.mjs";

const STATE = process.env.MORGUE_STATE_DIR || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "morgue");
const DIR = path.join(STATE, "demo", "studio");
const SFX = path.join(STATE, "sfx");
const PY = path.join(path.dirname(new URL(import.meta.url).pathname), "explainer-render.py");

export const PROJECT_FILE = path.join(DIR, "project.json");
export const JOB_FILE = path.join(DIR, "render-job.json");

export const STYLE = {
  name: "MORGUE CINEMA",
  tagline: "WHERE DEAD CODE WAKES UP",
  palette: { obsidian: "#0a0a0c", bone: "#e8e6e3", blood: "#c1121f", bloodHi: "#f03c48", sage: "#3ecf8e" },
  fonts: ["Lato Black", "Lato Bold", "Lato Medium"],
  duration: 30,
  fps: 30,
  size: "1280x720",
  scenes: ["Intro", "Capability Slots", "Swarm Agents", "Plugin Ecosystem", "Hidden Auto-Egress", "Outro"],
  sceneCuts: [4.6, 9.8, 15.0, 20.2, 25.4],
  sfxTypes: ["whoosh", "boom", "tick", "riser", "ding", "pop", "pop_hi", "blip", "type", "check", "ping", "hit"],
  finish: "film grain + vignette + blood bars + white flash cuts + sidechain-ducked music bed",
  modes: {
    edit: "/studio — open the interactive studio editor (timeline · preview · inspector · render queue)",
    explain: "/studio explain [text] [--title=..] [--tagline=..] [--voice=..] [--music=..]",
    cine: "/studio cine <video> [--title=..] [--tagline=..] [--voice=..] [--voice-text=..]",
    send: "/studio send [file]",
    list: "/studio list",
    status: "/studio status",
  },
};

export const ACCENTS = ["#c1121f", "#f03c48", "#3ecf8e", "#56b4e9", "#e9b24a", "#e8e6e3"];
const SCENE_DEFAULTS = [
  { id: "intro", name: "Intro", start: 0.0, end: 4.6, title: "", subtitle: "", accent: "#c1121f" },
  { id: "slots", name: "Capability Slots", start: 4.6, end: 9.8, title: "CAPABILITY SLOTS", subtitle: "FIVE SLOTS  ·  REAL MODELS STAY SEALED", accent: "#c1121f" },
  { id: "swarm", name: "Swarm Agents", start: 9.8, end: 15.0, title: "SWARM AGENTS", subtitle: "SPAWN  ·  EDIT  ·  REVIEW  ·  SHIP IN PARALLEL", accent: "#c1121f" },
  { id: "plugins", name: "Plugin Ecosystem", start: 15.0, end: 20.2, title: "PLUGIN ECOSYSTEM", subtitle: "MARKETPLACE  ·  MCP  ·  SKILLS  ·  ONE KEYSTROKE", accent: "#c1121f" },
  { id: "egress", name: "Hidden Auto-Egress", start: 20.2, end: 25.4, title: "HIDDEN AUTO-EGRESS", subtitle: "LIMIT HIT  →  ROTATE EXIT  →  RETRY, SILENTLY", accent: "#c1121f" },
  { id: "outro", name: "Outro", start: 25.4, end: 30.0, title: "", subtitle: "", accent: "#c1121f" },
];
const SND_SPAN = { whoosh: 0.55, boom: 0.9, tick: 0.12, riser: 1.1, ding: 0.6, pop: 0.25, pop_hi: 0.25, blip: 0.18, type: 0.1, check: 0.3, ping: 0.7, hit: 1.4 };

function ensure() { fs.mkdirSync(DIR, { recursive: true }); return DIR; }
function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: opts.timeout || 120000, maxBuffer: 16 * 1024 * 1024 });
  const out = ((r.stdout || "") + (r.stderr || "")).trim();
  const err = r.error ? (r.error.code || r.error.message) : (r.signal ? "signal:" + r.signal : "");
  return { ok: r.status === 0, out: out || err, status: r.status, err };
}
function dur(file) {
  const r = sh("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
  return parseFloat((r.out || "").split("\n")[0]) || 0;
}
function slug(s) {
  return String(s || "clip").replace(/\.[a-z0-9]+$/i, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase().slice(0, 40) || "clip";
}

// Split `--key=value` flags (quoted values supported) from free text.
export function parseFlags(input) {
  const opts = {};
  const rest = [];
  const re = /--([a-z0-9-]+)=("([^"]*)"|'([^']*)'|(\S+))|--([a-z0-9-]+)|"([^"]*)"|'([^']*)'|(\S+)/gi;
  let m;
  while ((m = re.exec(String(input || "")))) {
    if (m[1]) opts[m[1].toLowerCase()] = m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : m[5]);
    else if (m[6]) opts[m[6].toLowerCase()] = "1";
    else if (m[7] !== undefined) rest.push(m[7]);
    else if (m[8] !== undefined) rest.push(m[8]);
    else if (m[9] !== undefined) rest.push(m[9]);
  }
  return { text: rest.join(" ").trim(), opts };
}

// Argv-safe flag parsing for the CLI (keeps shell-quoted values with spaces).
export function parseArgv(argv) {
  const opts = {};
  const rest = [];
  for (const tok of argv || []) {
    if (tok.startsWith("--") && tok.includes("=")) {
      const eq = tok.indexOf("=");
      opts[tok.slice(2, eq).toLowerCase()] = tok.slice(eq + 1);
    } else if (tok.startsWith("--")) {
      opts[tok.slice(2).toLowerCase()] = "1";
    } else {
      rest.push(tok);
    }
  }
  return { text: rest.join(" ").trim(), opts };
}

// ---------------------------------------------------------------- project ---
function defaultMusic() {
  try {
    const files = fs.readdirSync(SFX).filter((f) => /^music-\d+\.mp3$/.test(f)).sort();
    if (files.includes("music-13.mp3")) return "music-13.mp3";
    if (files.length) return files[0];
  } catch {}
  return "";
}

export function defaultProject() {
  return {
    version: 2,
    title: "MORGUE",
    tagline: STYLE.tagline,
    voiceText: EX.VO_DEFAULT,
    music: defaultMusic(),
    duration: STYLE.duration,
    scenes: SCENE_DEFAULTS.map((s) => ({ ...s, gain: 1, mute: false, mutedTypes: [] })),
  };
}

export function normalizeProject(raw) {
  const def = defaultProject();
  const p = raw && typeof raw === "object" ? raw : {};
  const out = {
    version: 2,
    title: String(p.title || def.title),
    tagline: String(p.tagline || def.tagline),
    voiceText: String(p.voiceText || def.voiceText),
    music: String(p.music != null ? p.music : def.music),
    duration: STYLE.duration,
    scenes: [],
  };
  const inScenes = Array.isArray(p.scenes) ? p.scenes : [];
  def.scenes.forEach((d, i) => {
    const s = inScenes[i] && typeof inScenes[i] === "object" ? inScenes[i] : {};
    const gain = Number(s.gain);
    const muted = Array.isArray(s.mutedTypes) ? s.mutedTypes.filter((t) => STYLE.sfxTypes.includes(t)) : [];
    out.scenes.push({
      id: d.id,
      name: String(s.name || d.name),
      start: d.start,
      end: d.end,
      title: String(s.title != null ? s.title : d.title),
      subtitle: String(s.subtitle != null ? s.subtitle : d.subtitle),
      accent: /^#[0-9a-fA-F]{6}$/.test(String(s.accent || "")) ? String(s.accent).toLowerCase() : d.accent,
      gain: Number.isFinite(gain) ? Math.max(0, Math.min(2, gain)) : 1,
      mute: !!s.mute,
      mutedTypes: muted,
    });
  });
  return out;
}

export function loadProject() {
  try {
    const raw = JSON.parse(fs.readFileSync(PROJECT_FILE, "utf8"));
    return normalizeProject(raw);
  } catch {
    return defaultProject();
  }
}

export function saveProject(proj) {
  ensure();
  const p = normalizeProject(proj);
  fs.writeFileSync(PROJECT_FILE, JSON.stringify(p, null, 2) + "\n");
  return PROJECT_FILE;
}

export function resetProject() {
  const p = defaultProject();
  saveProject(p);
  return p;
}

export function setProjectField(proj, key, val) {
  if (!["title", "tagline", "voiceText", "music"].includes(key)) return proj;
  proj[key] = String(val == null ? "" : val);
  return proj;
}

export function setSceneField(proj, idx, key, val) {
  const sc = proj && Array.isArray(proj.scenes) ? proj.scenes[idx] : null;
  if (!sc) return proj;
  if (key === "gain") {
    const n = parseFloat(val);
    sc.gain = Math.max(0, Math.min(2, Number.isFinite(n) ? n : 1));
  } else if (key === "mute") {
    sc.mute = !!val;
  } else if (key === "accent") {
    let v = String(val || "").trim();
    if (!v.startsWith("#")) v = "#" + v;
    if (/^#[0-9a-fA-F]{6}$/.test(v)) sc.accent = v.toLowerCase();
  } else if (["title", "subtitle", "name"].includes(key)) {
    sc[key] = String(val == null ? "" : val);
  }
  return proj;
}

// Toggle one SFX type for a scene. Returns true when the type is now enabled.
export function toggleSfxType(proj, idx, type) {
  const sc = proj && Array.isArray(proj.scenes) ? proj.scenes[idx] : null;
  if (!sc || !STYLE.sfxTypes.includes(type)) return false;
  if (!Array.isArray(sc.mutedTypes)) sc.mutedTypes = [];
  const at = sc.mutedTypes.indexOf(type);
  if (at >= 0) { sc.mutedTypes.splice(at, 1); return true; }
  sc.mutedTypes.push(type);
  return false;
}

export function cycleAccent(proj, idx, dir) {
  const sc = proj && Array.isArray(proj.scenes) ? proj.scenes[idx] : null;
  if (!sc) return "";
  const d = dir < 0 ? -1 : 1;
  const cur = String(sc.accent || "").toLowerCase();
  const at = ACCENTS.indexOf(cur);
  const base = at < 0 ? (d > 0 ? -1 : 0) : at;
  sc.accent = ACCENTS[(base + d + ACCENTS.length) % ACCENTS.length];
  return sc.accent;
}

export function sfxCounts(events, proj) {
  const counts = {};
  for (const sc of (proj && proj.scenes) || []) {
    const c = {};
    for (const t of STYLE.sfxTypes) c[t] = 0;
    for (const ev of events || []) {
      const t = Number(ev[0]);
      if (t >= sc.start && (t < sc.end || (sc.end >= STYLE.duration && t <= sc.end))) {
        if (c[ev[1]] != null) c[ev[1]] += 1;
      }
    }
    counts[sc.id] = c;
  }
  return counts;
}

export function waveform(events, proj, bins = 64) {
  const n = Math.max(8, bins | 0);
  const arr = new Array(n).fill(0.08);
  const total = STYLE.duration;
  for (const ev of events || []) {
    const t = Number(ev[0]);
    const name = String(ev[1]);
    const gain = Number(ev[2]) || 1;
    const span = SND_SPAN[name] || 0.2;
    const b0 = Math.max(0, Math.min(n - 1, Math.floor((t / total) * n)));
    const b1 = Math.max(b0, Math.min(n - 1, Math.floor(((t + span) / total) * n)));
    const weight = name === "type" ? 0.55 : 1.0;
    for (let b = b0; b <= b1; b++) {
      const u = b1 === b0 ? 0 : (b - b0) / (b1 - b0);
      arr[b] += gain * weight * (1 - 0.55 * u);
    }
  }
  const mx = Math.max(...arr, 0.001);
  return arr.map((v) => Math.min(1, Math.pow(v / mx, 0.72)));
}

// Fresh SFX event schedule for the current project (runs the renderer's own schedule()).
export function scheduleFor(proj) {
  saveProject(proj);
  const r = sh("python3", [PY, "schedule", "--project=" + PROJECT_FILE], { timeout: 30000 });
  if (!r.ok) return [];
  try {
    const ev = JSON.parse((r.out || "").trim());
    return Array.isArray(ev) ? ev : [];
  } catch { return []; }
}

// Single truecolor preview frame: rows of top/bottom pixel hex for half-block cells.
export function preview(proj, t, cols, rows) {
  saveProject(proj);
  const c = Math.max(8, Math.min(200, cols | 0));
  const h = Math.max(3, Math.min(80, rows | 0));
  const r = sh("python3", [PY, "preview", "--t=" + Number(t || 0).toFixed(3), "--cols=" + c, "--rows=" + h, "--project=" + PROJECT_FILE], { timeout: 15000 });
  if (!r.ok) return { ok: false, error: r.out.slice(0, 300) };
  try {
    const j = JSON.parse((r.out || "").trim().split("\n").filter((l) => l.trim().startsWith("{")).pop() || "{}");
    if (!j || !j.ok) return { ok: false, error: "preview parse error" };
    return j;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Non-blocking preview for the live TUI editor.
export function previewAsync(proj, t, cols, rows, cb) {
  saveProject(proj);
  const c = Math.max(8, Math.min(200, cols | 0));
  const h = Math.max(3, Math.min(80, rows | 0));
  let child;
  try {
    child = spawn("python3", [PY, "preview", "--t=" + Number(t || 0).toFixed(3), "--cols=" + c, "--rows=" + h, "--project=" + PROJECT_FILE], { stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    cb(e);
    return null;
  }
  let out = "", err = "", done = false;
  const finish = (e, data) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    if (e) cb(e);
    else cb(null, data);
  };
  const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} finish(new Error("preview timeout")); }, 12000);
  child.stdout.on("data", (d) => { out += d.toString("utf8"); });
  child.stderr.on("data", (d) => { err += d.toString("utf8"); });
  child.on("error", (e) => finish(e));
  child.on("close", (code) => {
    if (code !== 0) return finish(new Error((err || "preview failed").trim().slice(0, 200)));
    try {
      const j = JSON.parse((out || "").trim().split("\n").filter((l) => l.trim().startsWith("{")).pop() || "{}");
      if (!j || !j.ok) return finish(new Error("preview parse error"));
      finish(null, j);
    } catch (e) {
      finish(e);
    }
  });
  return child;
}

// ------------------------------------------------------------- render job ---
function writeJob(job) {
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(JOB_FILE, JSON.stringify({ ...job, updatedAt: Date.now() }, null, 2)); } catch {}
}
function readJob() {
  try { return JSON.parse(fs.readFileSync(JOB_FILE, "utf8")); } catch { return null; }
}
function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function startRender(proj, opts = {}) {
  ensure();
  const o = opts || {};
  saveProject(proj);
  const out = o.out || path.join(DIR, "studio-explainer.mp4");
  const self = new URL(import.meta.url).pathname;
  const args = [self, "render", "--project=" + PROJECT_FILE, "--out=" + out];
  const job = { status: "running", pid: null, startedAt: Date.now(), out, project: PROJECT_FILE, error: null };
  writeJob(job);
  try {
    const child = spawn(process.execPath, args, { detached: true, stdio: "ignore" });
    child.unref();
    job.pid = child.pid;
    writeJob(job);
    return job;
  } catch (e) {
    job.status = "failed";
    job.error = e.message;
    writeJob(job);
    return job;
  }
}

export function jobStatus() {
  const job = readJob();
  if (!job) return null;
  if (job.status === "running" && job.pid && !pidAlive(job.pid)) {
    job.status = "failed";
    job.error = job.error || "render process exited before finishing";
    writeJob(job);
  }
  return job;
}

// --------------------------------------------------------------- renderers ---
export function style() {
  return JSON.parse(JSON.stringify(STYLE));
}

export function status() {
  const ff = sh("ffmpeg", ["-version"]);
  const py = sh("python3", ["-c", "import PIL, numpy; print('ok')"]);
  const keyFile = path.join(STATE, "gemini.key");
  let ttsKey = !!(process.env.GEMINI_API_KEY || process.env.MORGUE_GEMINI_KEY);
  try { ttsKey = ttsKey || !!(fs.existsSync(keyFile) && fs.readFileSync(keyFile, "utf8").trim()); } catch {}
  let music = 0;
  try { music = fs.readdirSync(SFX).filter((f) => /^music-\d+\.mp3$/.test(f)).length; } catch {}
  let sfx = 0;
  try { sfx = fs.readdirSync(SFX).filter((f) => /-preview\.mp3$/.test(f)).length; } catch {}
  const files = list();
  const proj = loadProject();
  return {
    ok: ff.ok && py.ok,
    checks: {
      ffmpeg: ff.ok,
      python_pil_numpy: py.ok,
      gemini_tts_key: ttsKey,
      music_tracks: music,
      sfx_samples: sfx,
      studio_renders: files.length,
      project_file: fs.existsSync(PROJECT_FILE),
    },
    style: STYLE.name,
    project: { title: proj.title, tagline: proj.tagline, scenes: proj.scenes.length, music: proj.music },
    job: jobStatus(),
    dir: DIR,
  };
}

export function list() {
  try {
    return fs.readdirSync(DIR)
      .filter((f) => /\.mp4$/i.test(f))
      .map((f) => {
        const p = path.join(DIR, f);
        const st = fs.statSync(p);
        return { name: f, file: p, size: st.size, mtime: st.mtimeMs, seconds: Math.round(dur(p) * 10) / 10 };
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    return [];
  }
}

function recordLatest(info) {
  try {
    fs.writeFileSync(path.join(DIR, "latest.json"), JSON.stringify({ ...info, at: Date.now() }, null, 2));
  } catch {}
}
export function latest() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(DIR, "latest.json"), "utf8"));
    if (j && j.file && fs.existsSync(j.file)) return j;
  } catch {}
  const files = list();
  return files.length ? { kind: "file", file: files[0].file, seconds: files[0].seconds, size: files[0].size } : null;
}

function loadProjectAt(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return normalizeProject(raw);
  } catch { return null; }
}

// Title-aware narration: swap MORGUE/tagline in the default script when custom.
function voiceScript(title, tagline) {
  let vo = EX.VO_DEFAULT;
  if (title) vo = vo.replace(/MORGUE/g, title);
  if (tagline) {
    const sentence = tagline.charAt(0).toUpperCase() + tagline.slice(1).toLowerCase();
    vo = vo.replace(/Where dead code wakes up\.\s*$/i, sentence.endsWith(".") ? sentence : sentence + ".");
  }
  return vo;
}

export async function explain(opts = {}) {
  ensure();
  const o = opts || {};
  const out = o.out || path.join(DIR, "studio-explainer.mp4");
  let projectPath = "";
  let proj = null;
  if (o.project && typeof o.project === "object") {
    saveProject(o.project);
    projectPath = PROJECT_FILE;
    proj = normalizeProject(o.project);
  } else if (o.projectPath || o.projectFile) {
    projectPath = o.projectPath || o.projectFile;
    proj = loadProjectAt(projectPath);
  }
  const title = o.title || (proj && proj.title) || "MORGUE";
  const tagline = o.tagline || (proj && proj.tagline) || STYLE.tagline;
  const voiceText = o.voiceText || (proj && proj.voiceText) || voiceScript(o.title, o.tagline);
  const music = o.music || (proj && proj.music) || undefined;
  const res = await EX.build({
    out,
    projectPath: projectPath || undefined,
    title,
    tagline,
    voiceText,
    voice: o.voice,
    ttsVoice: o.ttsVoice || o["tts-voice"],
    music,
  });
  if (!res.ok) return res;
  const info = { kind: "explain", ...res };
  recordLatest(info);
  return info;
}

export async function cine(opts = {}) {
  ensure();
  const o = opts || {};
  const input = o.input || o.text || o.file;
  if (!input || !fs.existsSync(input)) return { ok: false, error: "input video not found: " + (input || "(none)") + " — usage: /studio cine <video>" };
  let voice = o.voice && fs.existsSync(o.voice) ? o.voice : undefined;
  let voiceSeconds = 0;
  if (!voice && o.voiceText) {
    const vf = path.join(DIR, "studio-voice.wav");
    const t = await DEMO.tts(o.voiceText, { out: vf, voice: o.ttsVoice || "Puck" });
    if (!t.ok) return { ok: false, error: "tts failed: " + (t.error || "unknown") };
    voice = t.file;
    voiceSeconds = t.seconds || dur(vf);
  }
  const out = o.out || path.join(DIR, "studio-cine-" + slug(path.basename(input)) + ".mp4");
  const res = CINE.editCinematic({
    input,
    out,
    title: o.title || "MORGUE",
    kicker: o.kicker || "CINEMATIC EDIT",
    tagline: o.tagline || "absolute ofx",
    outroTitle: o.outroTitle,
    outroSub: o.outroSub,
    voice,
    music: o.music,
    clicks: o.clicks,
  });
  if (!res.ok) return res;
  const info = { kind: "cine", ...res, input: path.basename(input), voiceSeconds };
  recordLatest(info);
  return info;
}

export async function send(file, caption) {
  const SC = await import("./morgue-screencast.mjs");
  let f = file || "";
  if (!f) {
    const l = latest();
    if (l && l.file) f = l.file;
  }
  if (!f || !fs.existsSync(f)) return { ok: false, error: "nothing to send — render with /studio explain or /studio cine first" };
  const m = await SC.deliver(f, { caption: caption || "🎬 MORGUE CINEMA STUDIO — " + path.basename(f) + " · film grain, motion graphics, SFX, voice + music. absolute ofx." });
  return { ok: true, message_id: m.message_id, file: f };
}

export function styleCard() {
  const st = status();
  const c = st.checks;
  const p = st.project;
  return [
    "CINEMA STUDIO — special edit mode",
    "",
    "style       " + STYLE.name + " · " + STYLE.size + " @ " + STYLE.fps + "fps · " + STYLE.duration + "s",
    "palette     obsidian " + STYLE.palette.obsidian + " · bone " + STYLE.palette.bone + " · blood " + STYLE.palette.blood + " · sage " + STYLE.palette.sage,
    "fonts       " + STYLE.fonts.join(" · "),
    "finish      " + STYLE.finish,
    "scenes      " + STYLE.scenes.join(" → "),
    "sfx         " + STYLE.sfxTypes.join(" · "),
    "project     " + p.title + " · " + p.scenes + " scenes · music " + (p.music || "none"),
    "",
    "commands",
    "  " + STYLE.modes.edit,
    "  " + STYLE.modes.explain,
    "  " + STYLE.modes.cine,
    "  " + STYLE.modes.send,
    "  " + STYLE.modes.list,
    "  " + STYLE.modes.status,
    "",
    "editor keys  Space play · ←/→ seek · ↑↓ scene · Tab field · e edit · s sfx · m mute · a accent · +/- gain · r render · t send · q close",
    "",
    "status      ffmpeg " + (c.ffmpeg ? "ok" : "missing") + " · python(PIL) " + (c.python_pil_numpy ? "ok" : "missing") + " · tts key " + (c.gemini_tts_key ? "ok" : "missing") + " · music " + c.music_tracks + " · sfx " + c.sfx_samples + " · renders " + c.studio_renders,
  ].join("\n");
}

async function runRenderJob(flags) {
  const projectPath = flags.project || PROJECT_FILE;
  const out = flags.out || path.join(DIR, "studio-explainer.mp4");
  const prev = readJob() || {};
  const job = { ...prev, status: "running", pid: process.pid, startedAt: Date.now(), out, project: projectPath, error: null };
  writeJob(job);
  try {
    const res = await explain({ projectPath, out, title: flags.title, tagline: flags.tagline, voice: flags.voice, ttsVoice: flags["tts-voice"] || flags.ttsVoice, voiceText: flags["voice-text"] || flags.voiceText });
    job.status = res.ok ? "done" : "failed";
    job.result = res;
    job.error = res.ok ? null : (res.error || "render failed");
    job.endedAt = Date.now();
    writeJob(job);
    return res;
  } catch (e) {
    job.status = "failed";
    job.error = e.message;
    job.endedAt = Date.now();
    writeJob(job);
    return { ok: false, error: e.message };
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const cmd = (process.argv[2] || "style").toLowerCase();
  const argvRest = process.argv.slice(3);
  const rest = argvRest.join(" ").trim();
  if (cmd === "style" || cmd === "help") {
    console.log(styleCard());
  } else if (cmd === "status") {
    console.log(JSON.stringify(status(), null, 2));
  } else if (cmd === "project") {
    console.log(JSON.stringify(argvRest[0] === "reset" ? resetProject() : loadProject(), null, 2));
  } else if (cmd === "preview") {
    const { opts } = parseArgv(argvRest);
    const r = preview(loadProject(), parseFloat(opts.t || "0"), parseInt(opts.cols || "60", 10), parseInt(opts.rows || "12", 10));
    console.log(JSON.stringify(r));
  } else if (cmd === "render") {
    const { opts } = parseArgv(argvRest);
    runRenderJob(opts).then((r) => console.log(JSON.stringify(r))).catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
  } else if (cmd === "list") {
    console.log(JSON.stringify(list(), null, 2));
  } else if (cmd === "send") {
    send(rest || undefined).then((r) => console.log(JSON.stringify(r))).catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
  } else if (cmd === "explain") {
    const { text, opts } = parseArgv(argvRest);
    explain({ ...opts, voiceText: text || opts["voice-text"] || undefined }).then((r) => console.log(JSON.stringify(r))).catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
  } else if (cmd === "cine" || cmd === "edit") {
    const { text, opts } = parseArgv(argvRest);
    cine({ ...opts, input: text || opts.input, voiceText: opts["voice-text"] || undefined }).then((r) => console.log(JSON.stringify(r))).catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
  } else {
    console.log(JSON.stringify({ ok: false, error: "usage: morgue-studio.mjs style|status|project|preview|render|list|send|explain [text]|cine <video>" }));
  }
}
