#!/usr/bin/env node
// MORGUE professional demo pipeline — live TUI capture on a virtual display,
// Gemini TTS voiceover, ffmpeg edit (cards, grade, xfade, SFX, mix) and
// Telegram delivery. Every stage is a real subprocess, reproducible end to end.
//
//   node scripts/morgue-demo.mjs record            # live TUI session capture
//   node scripts/morgue-demo.mjs tts "<text>"      # Gemini TTS → voiceover wav
//   node scripts/morgue-demo.mjs edit              # assemble final video
//   node scripts/morgue-demo.mjs send              # deliver to Telegram
//   node scripts/morgue-demo.mjs all               # full pipeline
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn, spawnSync } from "node:child_process";

const STATE = process.env.MORGUE_STATE_DIR || path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state"), "morgue");
const DIR = path.join(STATE, "demo");
const SFX = path.join(STATE, "sfx");
function pickFont(...cands) {
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch {} }
  try {
    const r = spawnSync("fc-match", ["-f", "%{file}", "sans:bold"], { encoding: "utf8", timeout: 3000 });
    if (r.status === 0 && r.stdout && fs.existsSync(r.stdout.trim())) return r.stdout.trim();
  } catch {}
  return cands[0];
}
const FONT = pickFont(
  "/usr/share/fonts/truetype/lato/Lato-Black.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
  "/usr/share/fonts/truetype/humor-sans/Humor-Sans.ttf",
);
const FONT_B = pickFont(
  "/usr/share/fonts/truetype/lato/Lato-Bold.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
  FONT,
);
const BLOOD = "0xc1121f";
const TTS_KEY = process.env.GEMINI_API_KEY || process.env.MORGUE_GEMINI_KEY || readTtsKey();
// key lives in ~/.local/state/morgue/gemini.key (or env) — never in source
function readTtsKey() {
  for (const p of [path.join(STATE, "gemini.key"), path.join(os.homedir(), ".config/gemini.key")]) {
    try { const v = fs.readFileSync(p, "utf8").trim(); if (v) return v; } catch {}
  }
  return "";
}

function ensure() { fs.mkdirSync(DIR, { recursive: true }); return DIR; }
function sh(cmd, args, opts) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: (opts && opts.timeout) || 300000, maxBuffer: 64 * 1024 * 1024, ...(opts || {}) });
  return { ok: r.status === 0, out: (r.stdout || "") + (r.stderr || ""), status: r.status };
}
function dur(file) {
  const r = sh("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  return parseFloat(r.out.trim()) || 0;
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// ------------------------------------------------------------- record ---
// Launches the real MORGUE TUI inside xterm on a virtual display, types real
// slash commands with human timing, and captures the screen with x11grab.
const DEMO_SCRIPT = [
  ["/help", 3.2],
  ["/router", 2.6],
  ["/memory add demo: blood red theme", 2.0],
  ["/context", 2.6],
  ["/cost", 2.6],
  ["/plugins marketplace", 3.2],
  ["/mcps", 2.4],
  ["/skills", 2.4],
  ["/doctor", 3.4],
  ["/audit", 6.5],
  ["/monitor", 3.0],
  ["/record status", 3.0],
  ["/benchmark", 3.0],
  ["/minimal", 1.8],
  ["/minimal", 1.8],
];
export async function recordLive(opts) {
  const o = opts || {};
  ensure();
  const disp = o.display || ":99";
  if (!fs.existsSync("/tmp/.X11-unix/X" + disp.replace(":", ""))) {
    const x = spawn("Xvfb", [disp, "-screen", "0", "1280x720x24", "-nolisten", "tcp"], { stdio: "ignore", detached: true });
    x.unref();
    for (let i = 0; i < 40 && !fs.existsSync("/tmp/.X11-unix/X" + disp.replace(":", "")); i++) await sleep(100);
  }
  const env = { ...process.env, DISPLAY: disp };
  const tui = path.join(path.dirname(new URL(import.meta.url).pathname), "morgue-tui.mjs");
  const out = path.join(DIR, "live-" + Date.now() + ".mp4");
  // open the real TUI
  const term = spawn("xterm", ["-title", "MORGUE", "-geometry", "160x44", "-fa", "monospace", "-fs", "12",
    "-bg", "#0a0a0a", "-fg", "#e8e6e3", "-bd", "#c1121f",
    "-e", "bash", "-c", `node "${tui}"; exec bash`], { stdio: "ignore", env, detached: true });
  term.unref();
  await sleep(6500);
  // focus + find window
  sh("xdotool", ["search", "--name", "MORGUE"], { env });
  const wid = sh("xdotool", ["search", "--name", "MORGUE"], { env }).out.trim().split("\n").filter(Boolean).pop();
  if (!wid) return { ok: false, error: "xterm window not found" };
  sh("xdotool", ["windowactivate", wid], { env });
  await sleep(600);
  // start capture
  const ff = spawn("ffmpeg", ["-y", "-video_size", "1280x720", "-framerate", "25", "-f", "x11grab", "-i", disp,
    "-c:v", "libx264", "-preset", "fast", "-crf", "20", "-pix_fmt", "yuv420p", out],
    { stdio: ["ignore", "ignore", fs.openSync(path.join(DIR, "ffmpeg-live.log"), "a")], detached: true });
  ff.unref();
  await sleep(1200);
  // drive the TUI like a human
  for (const [cmd, hold] of DEMO_SCRIPT) {
    sh("xdotool", ["type", "--delay", "45", cmd], { env });
    await sleep(350);
    sh("xdotool", ["key", "Return"], { env });   // accept completion popup if open
    await sleep(300);
    sh("xdotool", ["key", "Return"], { env });   // submit (no-op if already submitted)
    await sleep(Math.round(hold * 1000));
    sh("xdotool", ["key", "Escape"], { env });   // close pager/picker
    await sleep(700);
  }
  await sleep(1500);
  try { process.kill(ff.pid, "SIGINT"); } catch {}
  await sleep(2500);
  try { process.kill(ff.pid, "SIGKILL"); } catch {}
  try { process.kill(term.pid, "SIGTERM"); } catch {}
  if (!fs.existsSync(out) || fs.statSync(out).size < 5000) return { ok: false, error: "capture produced no data (see ffmpeg-live.log)" };
  return { ok: true, file: out, size: fs.statSync(out).size, seconds: dur(out) };
}

// ---------------------------------------------------------------- tts ---
export async function tts(text, opts) {
  const o = opts || {};
  const key = o.key || TTS_KEY;
  const out = o.out || path.join(DIR, "voiceover.wav");
  ensure();
  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent?key=" + key, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: o.voice || "Puck" } } } },
    }),
    signal: AbortSignal.timeout(60000),
  });
  const j = await res.json().catch(() => ({}));
  if (!j.candidates) return { ok: false, error: (j.error && j.error.message) || ("HTTP " + res.status) };
  const part = (j.candidates[0].content.parts || []).find((p) => p.inlineData);
  if (!part) return { ok: false, error: "no audio returned" };
  const raw = path.join(DIR, "voiceover.raw");
  fs.writeFileSync(raw, Buffer.from(part.inlineData.data, "base64"));
  const rate = /rate=(\d+)/.exec(part.inlineData.mimeType || "");
  const conv = sh("ffmpeg", ["-y", "-v", "error", "-f", "s16le", "-ar", (rate && rate[1]) || "24000", "-ac", "1", "-i", raw, "-af",
    "silenceremove=start_periods=1:start_threshold=-45dB:detection=peak,areverse,silenceremove=start_periods=1:start_threshold=-45dB:detection=peak,areverse,loudnorm=I=-16:TP=-1.5:LRA=11", out]);
  if (!conv.ok) return { ok: false, error: "pcm convert failed: " + conv.out.slice(0, 300) };
  return { ok: true, file: out, seconds: dur(out) };
}

// ---------------------------------------------------------------- edit ---
// Assembles: intro card → graded live capture → outro card, crossfades between
// them, then mixes voiceover + downloaded SFX (whoosh, interface, cinematic).
export function edit(opts) {
  const o = opts || {};
  ensure();
  const live = o.live || newest(DIR, /^live-\d+\.mp4$/);
  if (!live) return { ok: false, error: "no live capture — run `record` first" };
  const voice = o.voice || path.join(DIR, "voiceover.wav");
  const out = o.out || path.join(DIR, "morgue-final.mp4");
  const W = 1280, H = 720;

  const intro = path.join(DIR, "card-intro.mp4");
  const outro = path.join(DIR, "card-outro.mp4");
  const liveTrim = path.join(DIR, "live-graded.mp4");

  // --- intro card: blood-black, typed title ---
  const introLines = [
    ["MORGUE", 96, BLOOD, 270, 0.0],
    ["ULTIMATE AI CLI · LIVE DEMO", 34, "0xe8e6e3", 400, 1.0],
    ["56 commands · plugin ecosystem · router · recovery", 24, "0x8a8a8a", 455, 1.8],
  ];
  const introVf = introLines.map(([t, fs2, col, y, at]) =>
    `drawtext=fontfile='${FONT}':text='${t}':fontcolor=${col}:fontsize=${fs2}:x=(w-text_w)/2:y=${y}:enable='gte(t,${at})'`
  ).concat([
    `drawbox=x=0:y=0:w=iw:h=8:color=0xc1121f:t=fill:enable='gte(t,0)'`,
    `drawbox=x=0:y=ih-8:w=iw:h=8:color=0xc1121f:t=fill:enable='gte(t,0)'`,
  ]).join(",");
  let r = sh("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", `color=c=0x0a0a0a:s=${W}x${H}:d=4.4:r=30`,
    "-vf", introVf, "-c:v", "libx264", "-preset", "medium", "-crf", "19", "-pix_fmt", "yuv420p", intro]);
  if (!r.ok) return { ok: false, error: "intro card: " + r.out.slice(-400) };

  // --- outro card ---
  const outroVf = [
    `drawtext=fontfile='${FONT}':text='SHIPPED · TESTED · PUSHED':fontcolor=${BLOOD}:fontsize=52:x=(w-text_w)/2:y=300:enable='gte(t,0.4)'`,
    `drawtext=fontfile='${FONT_B}':text='absolute ofx':fontcolor=0xe8e6e3:fontsize=30:x=(w-text_w)/2:y=390:enable='gte(t,1.4)'`,
    `drawbox=x=0:y=0:w=iw:h=8:color=0xc1121f:t=fill`,
    `drawbox=x=0:y=ih-8:w=iw:h=8:color=0xc1121f:t=fill`,
  ].join(",");
  r = sh("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", `color=c=0x0a0a0a:s=${W}x${H}:d=4.4:r=30`,
    "-vf", outroVf, "-c:v", "libx264", "-preset", "medium", "-crf", "19", "-pix_fmt", "yuv420p", outro]);
  if (!r.ok) return { ok: false, error: "outro card: " + r.out.slice(-400) };

  // --- grade + caption the live capture ---
  const capY = `drawtext=fontfile='${FONT_B}':text='LIVE · MORGUE TUI':fontcolor=0xe8e6e3:fontsize=22:x=28:y=24:box=1:boxcolor=0xc1121f@0.85:boxborderw=10`;
  const capT = `drawtext=fontfile='${FONT_B}':text='%{pts\\:hms}':fontcolor=0x8a8a8a:fontsize=18:x=w-text_w-28:y=h-44`;
  const grade = "eq=contrast=1.08:saturation=1.15:brightness=0.01,colorbalance=rs=0.04:bs=-0.03,vignette=PI/5.5,unsharp=3:3:0.4";
  r = sh("ffmpeg", ["-y", "-v", "error", "-i", live, "-vf", `${grade},${capY},${capT}`,
    "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-an", liveTrim]);
  if (!r.ok) return { ok: false, error: "grade: " + r.out.slice(-400) };

  const dIntro = dur(intro), dLive = dur(liveTrim), dOutro = dur(outro);
  if (!dIntro || !dLive || !dOutro) return { ok: false, error: "segment duration probe failed" };
  const X1 = (dIntro - 0.6).toFixed(2);              // crossfade intro→live
  const off2 = (dIntro - 0.6 + dLive - 0.6).toFixed(2); // crossfade live→outro

  // --- SFX + voiceover mix ---
  const sfxWhoosh = pickSfx(SFX, ["1485", "1490", "1106"]) || "";
  const sfxHit = pickSfx(SFX, ["1177", "1088", "1287"]) || "";
  const sfxUi = pickSfx(SFX, ["1146", "1168"]) || "";
  const bed = pickSfx(SFX, ["1177"]) || "";
  const hasVoice = fs.existsSync(voice);

  // audio graph: voiceover (0.6s in), whoosh @0, ui blip @intro cut, hit @outro cut, low cinematic bed
  const a = [];
  const labels = [];
  let idx = 3; // inputs 0,1,2 are video (intro, live, outro)
  const nextIdx = () => idx++;
  const voiceIdx = hasVoice ? nextIdx() : -1;
  const whooshIdx = sfxWhoosh ? nextIdx() : -1;
  const uiIdx = sfxUi ? nextIdx() : -1;
  const hitIdx = sfxHit ? nextIdx() : -1;
  const bedIdx = bed ? nextIdx() : -1;
  if (hasVoice) { a.push(`[${voiceIdx}:a]adelay=600|600,volume=1.0[vo]`); labels.push("[vo]"); }
  if (sfxWhoosh) { a.push(`[${whooshIdx}:a]volume=0.9,adelay=120|120[wh]`); labels.push("[wh]"); }
  if (sfxUi) { a.push(`[${uiIdx}:a]volume=0.55,adelay=${Math.round((dIntro - 0.4) * 1000)}|${Math.round((dIntro - 0.4) * 1000)}[ui]`); labels.push("[ui]"); }
  if (sfxHit) { a.push(`[${hitIdx}:a]volume=0.95,adelay=${Math.round((dIntro - 0.6 + dLive - 0.4) * 1000)}|${Math.round((dIntro - 0.6 + dLive - 0.4) * 1000)}[hit]`); labels.push("[hit]"); }
  if (bed) { a.push(`[${bedIdx}:a]volume=0.14,afade=t=in:d=1.5[bed]`); labels.push("[bed]"); }

  const norm = (i) => `[${i}:v]fps=30,setsar=1,format=yuv420p,settb=1/30000[v${i}n]`;
  const vChain = `${norm(0)};${norm(1)};${norm(2)};[v0n][v1n]xfade=transition=fade:duration=0.6:offset=${X1}[vx1];[vx1][v2n]xfade=transition=fade:duration=0.6:offset=${off2}[vout]`;
  const total = (dIntro - 0.6 + dLive - 0.6 + dOutro).toFixed(2);

  let af;
  if (labels.length) af = `${a.join(";")};${labels.join("")}amix=inputs=${labels.length}:normalize=0,apad,atrim=0:${total},loudnorm=I=-15:TP=-1.5[Lout]`;
  else af = `anullsrc=r=48000:cl=stereo,atrim=0:${total}[Lout]`;

  const inputs = ["-i", intro, "-i", liveTrim, "-i", outro];
  if (hasVoice) inputs.push("-i", voice);
  if (sfxWhoosh) inputs.push("-i", sfxWhoosh);
  if (sfxUi) inputs.push("-i", sfxUi);
  if (sfxHit) inputs.push("-i", sfxHit);
  if (bed) inputs.push("-i", bed);

  r = sh("ffmpeg", ["-y", "-v", "error", ...inputs,
    "-filter_complex", `${vChain};${af}`,
    "-map", "[vout]", "-map", "[Lout]",
    "-c:v", "libx264", "-preset", "medium", "-crf", "19", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-shortest", out],
    { timeout: 600000 });
  if (!r.ok) return { ok: false, error: "final mix: " + r.out.slice(-700) };
  return { ok: true, file: out, size: fs.statSync(out).size, seconds: dur(out), voice: hasVoice, sfx: [!!sfxWhoosh, !!sfxUi, !!sfxHit] };
}
function pickSfx(dir, ids) {
  try {
    const files = fs.readdirSync(dir);
    for (const id of ids) { const hit = files.find((f) => f.startsWith(id + "-")); if (hit) return path.join(dir, hit); }
  } catch {}
  return "";
}
function newest(dir, re) {
  try {
    return fs.readdirSync(dir).filter((f) => re.test(f)).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t).map((x) => path.join(dir, x.f))[0] || null;
  } catch { return null; }
}

// ---------------------------------------------------------------- send ---
export async function send(file, caption) {
  const SC = await import("./morgue-screencast.mjs");
  return SC.deliver(file, { caption: caption || "🩸 MORGUE PRO DEMO — live CLI + Gemini TTS voiceover + SFX + graded edit." });
}

// ---------------------------------------------------------------- main ---
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
const cmd = isMain ? process.argv[2] : "";
const arg = process.argv.slice(3).join(" ");
if (cmd === "record") {
  recordLive().then((r) => console.log(JSON.stringify(r)));
} else if (cmd === "tts") {
  tts(arg || "Morgue. The ultimate AI command line. Fifty six slash commands, an autonomous agent engine, and a model router that picks the right brain for every task. Persistent memory, crash recovery, backups and restore. A full plugin ecosystem with marketplace, MCP manager and skills. Security audits, system monitoring, live screen recording. Built, tested, shipped. Absolute ofx.")
    .then((r) => console.log(JSON.stringify(r)));
} else if (cmd === "edit") {
  console.log(JSON.stringify(edit({})));
} else if (cmd === "send") {
  const f = newest(DIR, /morgue-final\.mp4$/);
  send(f).then((m) => console.log(JSON.stringify({ ok: true, message_id: m.message_id }))).catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
} else if (cmd === "all") {
  (async () => {
    console.log("1/4 record…"); const rec = await recordLive(); console.log(JSON.stringify(rec)); if (!rec.ok) return;
    console.log("2/4 tts…"); const v = await tts(""); console.log(JSON.stringify(v)); if (!v.ok) return;
    console.log("3/4 edit…"); const ed = edit({}); console.log(JSON.stringify(ed)); if (!ed.ok) return;
    console.log("4/4 send…"); const m = await send(ed.file); console.log(JSON.stringify({ ok: true, message_id: m.message_id }));
  })();
} else if (isMain) {
  console.log("usage: morgue-demo.mjs record|tts <text>|edit|send|all");
}
