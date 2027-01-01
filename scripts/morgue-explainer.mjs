#!/usr/bin/env node
// MORGUE 30-second animated explainer — motion graphics renderer (PIL scenes),
// distinct synthesized SFX per element, Gemini TTS voiceover, music bed with
// sidechain ducking, full-length audio, Telegram delivery.
//
//   node scripts/morgue-explainer.mjs build
//   node scripts/morgue-explainer.mjs send
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import * as DEMO from "./morgue-demo.mjs";

const STATE = process.env.MORGUE_STATE_DIR || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "morgue");
const DIR = path.join(STATE, "demo", "explainer");
const SFX_DIR = path.join(STATE, "sfx");
const PY = path.join(path.dirname(new URL(import.meta.url).pathname), "explainer-render.py");
const DUR = 30.0;

export const VO_DEFAULT = [
  "MORGUE is a terminal AI agent that wakes dead code up.",
  "Five capability slots route every task to the right brain, while model identities stay sealed.",
  "Swarm agents edit, review, and ship in parallel.",
  "The plugin ecosystem adds sixty-two plugins, MCP servers, and skills in one keystroke.",
  "Plan and build modes, checkpoints and backups keep you safe, and hidden auto egress rotates your exit identity on a limit, silently retrying.",
  "MORGUE. Where dead code wakes up.",
].join(" ");

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: opts.timeout || 600000, maxBuffer: 64 * 1024 * 1024 });
  const out = ((r.stdout || "") + (r.stderr || "")).trim();
  const err = r.error ? (r.error.code || r.error.message) : (r.signal ? "signal:" + r.signal : "");
  return { ok: r.status === 0, out: out || err, status: r.status, err };
}

function dur(file) {
  const r = sh("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
  return parseFloat((r.out || "").split("\n")[0]) || 0;
}

function ensure() {
  fs.mkdirSync(DIR, { recursive: true });
  return DIR;
}

function pickMusic() {
  for (const n of ["music-13.mp3", "music-140.mp3", "music-272.mp3"]) {
    const p = path.join(SFX_DIR, n);
    if (fs.existsSync(p)) return p;
  }
  try {
    const m = fs.readdirSync(SFX_DIR).filter((f) => /^music-.*\.mp3$/.test(f)).sort();
    if (m.length) return path.join(SFX_DIR, m[0]);
  } catch {}
  return "";
}

function schedule(projectPath) {
  const args = [PY, "schedule"];
  if (projectPath) args.push("--project=" + projectPath);
  const r = sh("python3", args, { timeout: 30000 });
  if (!r.ok) return [];
  try { return JSON.parse(r.out.trim()); } catch { return []; }
}

function loadProjectFile(projectPath) {
  try {
    const j = JSON.parse(fs.readFileSync(projectPath, "utf8"));
    return j && typeof j === "object" ? j : null;
  } catch { return null; }
}

function resolveMusic(name) {
  if (!name) return "";
  if (path.isAbsolute(name) && fs.existsSync(name)) return name;
  const inSfx = path.join(SFX_DIR, path.basename(String(name)));
  if (fs.existsSync(inSfx)) return inSfx;
  try {
    const hit = fs.readdirSync(SFX_DIR).find((f) => f === String(name) || f === path.basename(String(name)));
    if (hit) return path.join(SFX_DIR, hit);
  } catch {}
  return "";
}

// Fit voiceover inside the 30s timeline by light atempo if it ran long.
function fitVoice(src, dst, maxSec) {
  const d = dur(src);
  if (!d || d <= maxSec) {
    if (src !== dst) fs.copyFileSync(src, dst);
    return { seconds: d, tempo: 1 };
  }
  const tempo = Math.min(1.28, d / maxSec);
  const r = sh("ffmpeg", ["-y", "-v", "error", "-i", src, "-af", `atempo=${tempo.toFixed(3)},loudnorm=I=-16:TP=-1.5:LRA=11`, dst]);
  if (!r.ok) return { seconds: d, tempo: 1, error: r.out.slice(0, 200) };
  return { seconds: dur(dst), tempo };
}

export async function build(opts = {}) {
  ensure();
  const o = opts || {};
  const proj = o.project || (o.projectPath ? loadProjectFile(o.projectPath) : null);
  const video = path.join(DIR, "explainer-video.mp4");
  const voiceRaw = path.join(DIR, "voiceover-raw.wav");
  const voice = path.join(DIR, "voiceover-fit.wav");
  const sfxMix = path.join(DIR, "sfx", "sfx-mix.wav");
  const out = o.out || path.join(DIR, "morgue-explainer-30s.mp4");
  const title = o.title || (proj && proj.title) || "MORGUE";
  const tagline = o.tagline || (proj && proj.tagline) || "WHERE DEAD CODE WAKES UP";
  const musicCand = o.music || (proj && proj.music) || "";
  const music = (musicCand && resolveMusic(musicCand)) || pickMusic();

  const ev = schedule(o.projectPath || "");
  if (!ev.length) return { ok: false, error: "sfx schedule unavailable" };

  // 1. synthesize distinct SFX + full-length SFX mix
  const sfxArgs = [PY, "sfx", path.join(DIR, "sfx")];
  if (o.projectPath) sfxArgs.push("--project=" + o.projectPath);
  let r = sh("python3", sfxArgs, { timeout: 120000 });
  if (!r.ok) return { ok: false, error: "sfx synth failed: " + r.out.slice(0, 300) };

  // 2. voiceover via Gemini TTS (reuse demo pipeline key handling)
  const vo = o.voiceText || (proj && proj.voiceText) || VO_DEFAULT;
  let ttsRes;
  if (o.voice && fs.existsSync(o.voice)) {
    ttsRes = { ok: true, file: o.voice };
  } else {
    ttsRes = await DEMO.tts(vo, { out: voiceRaw, voice: o.ttsVoice || "Puck" });
  }
  if (!ttsRes.ok) return { ok: false, error: "tts failed: " + (ttsRes.error || "unknown") };
  const fit = fitVoice(ttsRes.file, voice, DUR - 1.2);
  if (fit.error) return { ok: false, error: "voice fit failed: " + fit.error };

  // 3. animated frames -> video-only mp4 (optional custom title/tagline)
  const vArgs = [PY, "video", video];
  if (o.projectPath) vArgs.push("--project=" + o.projectPath);
  if (title) vArgs.push("--title=" + String(title));
  if (tagline) vArgs.push("--tagline=" + String(tagline));
  r = sh("python3", vArgs, { timeout: 600000 });
  if (!r.ok) return { ok: false, error: "render failed: " + r.out.slice(-400) };

  // 4. mix: voice (padded full length so sidechain never EOFs) + ducked music + SFX
  const audioArgs = [
    "-y", "-v", "error",
    "-i", video, "-i", voice, "-i", music, "-i", sfxMix,
    "-filter_complex",
    [
      `[1:a]adelay=700|700,apad,atrim=0:${DUR},asplit=2[vo][vosc]`,
      `[2:a]atrim=0:${DUR},volume=0.5,afade=t=in:st=0:d=1.2,afade=t=out:st=27.6:d=2.4[muspre]`,
      `[muspre][vosc]sidechaincompress=threshold=0.025:ratio=9:attack=160:release=600[mus]`,
      `[3:a]atrim=0:${DUR}[sx]`,
      `[vo][mus][sx]amix=inputs=3:normalize=0,apad,atrim=0:${DUR},loudnorm=I=-15:TP=-1.5:LRA=11[aout]`,
    ].join(";"),
    "-map", "0:v", "-map", "[aout]",
    "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart", "-shortest", out,
  ];
  r = sh("ffmpeg", audioArgs, { timeout: 180000 });
  if (!r.ok) return { ok: false, error: "mix failed: " + r.out.slice(-500) };

  const st = fs.statSync(out);
  return {
    ok: true,
    file: out,
    seconds: Math.round(dur(out) * 1000) / 1000,
    size: st.size,
    voiceSeconds: Math.round(fit.seconds * 1000) / 1000,
    tempo: fit.tempo,
    sfxEvents: ev.length,
    sfxTypes: [...new Set(ev.map((e) => e[1]))],
    music: path.basename(music),
    scenes: 6,
    title,
    tagline,
    project: o.projectPath || null,
  };
}

export async function send(file, caption) {
  const SC = await import("./morgue-screencast.mjs");
  const f = file || path.join(DIR, "morgue-explainer-30s.mp4");
  return SC.deliver(f, { caption: caption || "🎬 MORGUE — 30s animated explainer: 6 motion-graphics scenes, distinct SFX per element, full voiceover + music bed. absolute ofx." });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const cmd = process.argv[2] || "build";
  if (cmd === "send") {
    send().then((m) => console.log(JSON.stringify({ ok: true, message_id: m.message_id }))).catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
  } else if (cmd === "schedule") {
    console.log(JSON.stringify(schedule()));
  } else {
    build({}).then((r) => console.log(JSON.stringify(r))).catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
  }
}
