#!/usr/bin/env node
// MORGUE CINEMA STUDIO — the special edit mode.
//
// One style, two renderers:
//   explain  → 30s fully animated motion-graphics explainer (6 scenes, 12 SFX
//              types, Gemini TTS voiceover, ducked music bed, film finish)
//   cine     → cinematic edit of any clip (title cards, grain, drift pan, flash
//              cuts, SFX, optional TTS + music, full-length audio)
//
// CLI: node scripts/morgue-studio.mjs style|status|list|send|explain [text]|cine <file>
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import * as EX from "./morgue-explainer.mjs";
import * as CINE from "./morgue-cinematic.mjs";
import * as DEMO from "./morgue-demo.mjs";

const STATE = process.env.MORGUE_STATE_DIR || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "morgue");
const DIR = path.join(STATE, "demo", "studio");
const SFX = path.join(STATE, "sfx");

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
    explain: "/studio explain [text] [--title=..] [--tagline=..] [--voice=..] [--music=..]",
    cine: "/studio cine <video> [--title=..] [--tagline=..] [--voice=..] [--voice-text=..]",
    send: "/studio send [file]",
    list: "/studio list",
    status: "/studio status",
  },
};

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
  return {
    ok: ff.ok && py.ok,
    checks: {
      ffmpeg: ff.ok,
      python_pil_numpy: py.ok,
      gemini_tts_key: ttsKey,
      music_tracks: music,
      sfx_samples: sfx,
      studio_renders: files.length,
    },
    style: STYLE.name,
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
  const title = o.title || "MORGUE";
  const tagline = o.tagline || STYLE.tagline;
  const voiceText = o.voiceText || voiceScript(o.title, o.tagline);
  const res = await EX.build({
    out,
    title,
    tagline,
    voiceText,
    voice: o.voice,
    ttsVoice: o.ttsVoice || o["tts-voice"],
    music: o.music,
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
  return [
    "CINEMA STUDIO — special edit mode",
    "",
    "style       " + STYLE.name + " · " + STYLE.size + " @ " + STYLE.fps + "fps · " + STYLE.duration + "s",
    "palette     obsidian " + STYLE.palette.obsidian + " · bone " + STYLE.palette.bone + " · blood " + STYLE.palette.blood + " · sage " + STYLE.palette.sage,
    "fonts       " + STYLE.fonts.join(" · "),
    "finish      " + STYLE.finish,
    "scenes      " + STYLE.scenes.join(" → "),
    "sfx         " + STYLE.sfxTypes.join(" · "),
    "",
    "commands",
    "  " + STYLE.modes.explain,
    "  " + STYLE.modes.cine,
    "  " + STYLE.modes.send,
    "  " + STYLE.modes.list,
    "  " + STYLE.modes.status,
    "",
    "status      ffmpeg " + (c.ffmpeg ? "ok" : "missing") + " · python(PIL) " + (c.python_pil_numpy ? "ok" : "missing") + " · tts key " + (c.gemini_tts_key ? "ok" : "missing") + " · music " + c.music_tracks + " · sfx " + c.sfx_samples + " · renders " + c.studio_renders,
  ].join("\n");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const cmd = (process.argv[2] || "style").toLowerCase();
  const rest = process.argv.slice(3).join(" ").trim();
  if (cmd === "style" || cmd === "help") {
    console.log(styleCard());
  } else if (cmd === "status") {
    console.log(JSON.stringify(status(), null, 2));
  } else if (cmd === "list") {
    console.log(JSON.stringify(list(), null, 2));
  } else if (cmd === "send") {
    send(rest || undefined).then((r) => console.log(JSON.stringify(r))).catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
  } else if (cmd === "explain") {
    const { text, opts } = parseFlags(rest);
    explain({ ...opts, voiceText: text || opts["voice-text"] || undefined }).then((r) => console.log(JSON.stringify(r))).catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
  } else if (cmd === "cine" || cmd === "edit") {
    const { text, opts } = parseFlags(rest);
    cine({ ...opts, input: text || opts.input, voiceText: opts["voice-text"] || undefined }).then((r) => console.log(JSON.stringify(r))).catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
  } else {
    console.log(JSON.stringify({ ok: false, error: "usage: morgue-studio.mjs style|status|list|send|explain [text]|cine <video>" }));
  }
}
