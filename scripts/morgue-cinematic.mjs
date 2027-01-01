#!/usr/bin/env node
// MORGUE cinematic edit — click ripples synced to real command submits,
// film grain, ken-burns zoom, flash cuts, epic music bed with voice ducking,
// full-length audio. Pure ffmpeg filtergraph; timings derived from the same
// DEMO_SCRIPT the live capture was driven with.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";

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

// same command schedule the live TUI capture was driven with (morgue-demo.mjs)
const DEMO_SCRIPT = [
  ["/help", 3.2], ["/router", 2.6], ["/memory add demo: blood red theme", 2.0],
  ["/context", 2.6], ["/cost", 2.6], ["/plugins marketplace", 3.2],
  ["/mcps", 2.4], ["/skills", 2.4], ["/doctor", 3.4], ["/audit", 6.5],
  ["/monitor", 3.0], ["/record status", 3.0], ["/benchmark", 3.0],
  ["/minimal", 1.8], ["/minimal", 1.8],
];
const PRE_TYPING = 1.2;   // sleep after ffmpeg spawn, before first xdotool type
const KEY_DELAY = 0.045;  // xdotool type --delay 45
const SUBMIT_LAG = 0.65;  // type → Return(accept) → Return(submit)

function sh(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 1200000, maxBuffer: 64 * 1024 * 1024 });
  const out = ((r.stdout || "") + (r.stderr || "")).trim();
  const err = r.error ? (r.error.code || r.error.message) : (r.signal ? "signal:" + r.signal : "");
  return { ok: r.status === 0, out: out || err, status: r.status, err };
}
function dur(file) {
  const r = sh("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  return parseFloat(r.out.trim()) || 0;
}
function pick(...cands) { for (const c of cands) if (fs.existsSync(c)) return c; return ""; }
function escText(t) {
  return String(t == null ? "" : t).replace(/\r?\n/g, " ").replace(/'/g, "’").replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/%/g, "\\%");
}

// capture-relative submit times for every command
export function submitTimes() {
  const t = []; let cur = PRE_TYPING;
  for (const [cmd, hold] of DEMO_SCRIPT) {
    const type = cmd.length * KEY_DELAY;
    t.push(cur + type + SUBMIT_LAG);
    cur = cur + type + hold + 1.35; // +350 accept, +300 submit, +700 escape
  }
  return t;
}

export function editCinematic(opts) {
  const o = opts || {};
  const custom = !!o.input;
  const live = o.input || o.live || pick(...fs.readdirSync(DIR).filter((f) => /^live-\d+\.mp4$/.test(f)).sort().reverse().map((f) => path.join(DIR, f)));
  if (!live || !fs.existsSync(live)) return { ok: false, error: "no input video — pass opts.input or run morgue-demo.mjs record first" };
  const title = o.title || "MORGUE";
  const kicker = o.kicker || "ULTIMATE AI CLI";
  const sub = o.sub || (custom ? "cinematic edit · " + path.basename(live) : "cinematic demo · live terminal capture");
  const outroTitle = o.outroTitle || "BUILT · TESTED · PUSHED";
  const outroSub = o.outroSub || "56 commands · plugins · router · recovery";
  const outroTag = o.tagline || "absolute ofx";
  const voice = o.voice || pick(path.join(DIR, "voiceover-long.wav"), path.join(DIR, "voiceover.wav"));
  const music = o.music || pick(path.join(SFX, "music-13.mp3"), ...fs.readdirSync(SFX).filter((f) => /^music-\d+\.mp3$/.test(f)).map((f) => path.join(SFX, f)));
  const click = o.click || pick(path.join(SFX, "1109-preview.mp3"), path.join(SFX, "1111-preview.mp3"), path.join(SFX, "2579-preview.mp3"));
  const whoosh = pick(path.join(SFX, "1485-preview.mp3"), path.join(SFX, "1490-preview.mp3"));
  const ui = pick(path.join(SFX, "1146-preview.mp3"), path.join(SFX, "1168-preview.mp3"));
  const hit = pick(path.join(SFX, "1177-preview.mp3"), path.join(SFX, "1088-preview.mp3"));
  const out = o.out || path.join(DIR, "morgue-cinematic.mp4");
  const W = 1280, H = 720;

  // ---- cards -------------------------------------------------------------
  const intro = path.join(DIR, custom ? "cine-intro-studio.mp4" : "cine-intro.mp4");
  const outro = path.join(DIR, custom ? "cine-outro-studio.mp4" : "cine-outro.mp4");
  const introVf = [
    `drawtext=fontfile='${FONT}':text='${escText(title)}':fontcolor=${BLOOD}:fontsize=110:x=(w-text_w)/2:y=250:enable='gte(t,0.3)'`,
    `drawtext=fontfile='${FONT}':text='${escText(kicker)}':fontcolor=0xe8e6e3:fontsize=40:x=(w-text_w)/2:y=400:enable='gte(t,1.1)'`,
    `drawtext=fontfile='${FONT_B}':text='${escText(sub)}':fontcolor=0x8a8a8a:fontsize=24:x=(w-text_w)/2:y=465:enable='gte(t,1.9)'`,
    `drawbox=x=0:y=0:w=iw:h=6:color=${BLOOD}:t=fill:enable='gte(t,0)'`,
    `drawbox=x=0:y=ih-6:w=iw:h=6:color=${BLOOD}:t=fill:enable='gte(t,0)'`,
    `drawbox=x='(w-2)*(t/4.4)':y=6:w='4+2*(t/4.4)':h=6:color=0xe8e6e3:t=fill:enable='lt(t,4.4)'`,
  ].join(",");
  let r = sh("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", `color=c=0x0a0a0a:s=${W}x${H}:d=4.4:r=30`,
    "-vf", introVf, "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p", intro]);
  if (!r.ok) return { ok: false, error: "intro: " + r.out.slice(-400) };

  const outroVf = [
    `drawtext=fontfile='${FONT}':text='${escText(outroTitle)}':fontcolor=${BLOOD}:fontsize=54:x=(w-text_w)/2:y=290:enable='gte(t,0.4)'`,
    `drawtext=fontfile='${FONT_B}':text='${escText(outroSub)}':fontcolor=0xe8e6e3:fontsize=26:x=(w-text_w)/2:y=385:enable='gte(t,1.2)'`,
    `drawtext=fontfile='${FONT}':text='${escText(outroTag)}':fontcolor=0x8a8a8a:fontsize=32:x=(w-text_w)/2:y=455:enable='gte(t,2.0)'`,
    `drawbox=x=0:y=0:w=iw:h=6:color=${BLOOD}:t=fill`,
    `drawbox=x=0:y=ih-6:w=iw:h=6:color=${BLOOD}:t=fill`,
  ].join(",");
  r = sh("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", `color=c=0x0a0a0a:s=${W}x${H}:d=4.4:r=30`,
    "-vf", outroVf, "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p", outro]);
  if (!r.ok) return { ok: false, error: "outro: " + r.out.slice(-400) };

  // ---- durations + offsets ----------------------------------------------
  const dIntro = dur(intro), dLive = dur(live), dOutro = dur(outro);
  if (!dIntro || !dLive || !dOutro) return { ok: false, error: "segment probe failed" };
  const X1 = +(dIntro - 0.6).toFixed(2);                       // live enters here
  const off2 = +(dIntro - 0.6 + dLive - 0.6).toFixed(2);       // outro enters here
  const total = +(dIntro - 0.6 + dLive - 0.6 + dOutro).toFixed(2);

  // ---- click ripples (final-timeline coords) -----------------------------
  // click ripples only apply to the MORGUE TUI live capture (input box coords)
  const clicks = (custom || o.clicks === false) ? [] : submitTimes().map((t) => +(X1 + t).toFixed(2)).filter((t) => t < off2);
  const ripple = [];
  const CX = 625, CY = 667; // input box center in the capture
  const stages = [[44, 1.0, 0.0, 0.10], [92, 0.7, 0.10, 0.22], [150, 0.35, 0.22, 0.38]];
  for (const T of clicks) {
    // hot center dot + expanding rings (visible click animation)
    ripple.push(`drawbox=x=${CX - 10}:y=${CY - 10}:w=20:h=20:t=fill:color=${BLOOD}@0.9:enable='between(t,${T.toFixed(2)},${(T + 0.16).toFixed(2)})'`);
    for (const [S, A, d0, d1] of stages) {
      ripple.push(`drawbox=x=${CX - S / 2}:y=${CY - S / 2}:w=${S}:h=${S}:t=4:color=white@${A}:enable='between(t,${(T + d0).toFixed(2)},${(T + d1).toFixed(2)})'`);
    }
  }
  // flash cuts at both transitions
  ripple.push(`drawbox=x=0:y=0:w=iw:h=ih:color=white@0.55:t=fill:enable='between(t,${X1},${(X1 + 0.14).toFixed(2)})'`);
  ripple.push(`drawbox=x=0:y=0:w=iw:h=ih:color=white@0.5:t=fill:enable='between(t,${off2},${(off2 + 0.14).toFixed(2)})'`);

  // ---- video chain --------------------------------------------------------
  const norm = (i) => `[${i}:v]fps=30,setsar=1,format=yuv420p,settb=1/30000[v${i}n]`;
  // grain + slow cinematic drift (4% overscan, per-frame crop pan — far lighter than zoompan)
  const liveFx = `[1:v]scale=1332:750,noise=alls=4:allf=t,crop=${W}:${H}:x='(iw-ow)*min(n/1750,1)':y='(ih-oh)*min(n/1750,1)'`;
  const vChain = [
    norm(0),
    `${liveFx}[v1fx];[v1fx]fps=30,setsar=1,format=yuv420p,settb=1/30000[v1n]`,
    norm(2),
    `[v0n][v1n]xfade=transition=fade:duration=0.6:offset=${X1}[vx1];[vx1][v2n]xfade=transition=fade:duration=0.6:offset=${off2}[vx0]`,
    `[vx0]${ripple.join(",")}[vout]`,
  ].join(";");

  // ---- audio chain --------------------------------------------------------
  const nClick = clicks.length;
  const a = []; const labels = [];
  const inputs = ["-i", intro, "-i", live, "-i", outro];
  const IN = {};
  const pushIn = (key, file) => { if (file) { inputs.push("-i", file); IN[key] = (inputs.length / 2) - 1; } };
  pushIn("voice", voice); pushIn("music", music); pushIn("click", click && nClick ? click : "");
  pushIn("whoosh", whoosh); pushIn("ui", ui); pushIn("hit", hit);
  if (IN.voice !== undefined) {
    // pad the sidechain key to the full runtime; without this the music bed
    // goes silent when the voiceover clip ends (sidechain EOF).
    a.push(`[${IN.voice}:a]adelay=600|600,volume=1.0,apad,atrim=0:${total},asplit=2[vo1][voscp]`);
    labels.push("[vo1]");
  }
  if (IN.music !== undefined) {
    const sc = IN.voice !== undefined ? ";[muspre][voscp]sidechaincompress=threshold=0.03:ratio=10:attack=200:release=800[mus]" : "[muspre]";
    const vol = IN.voice !== undefined ? "" : "volume=0.5,";
    a.push(`[${IN.music}:a]atrim=0:${total},${vol}afade=t=in:st=0:d=1.5,afade=t=out:st=${(total - 3).toFixed(2)}:d=3[muspre]${sc}`);
    labels.push("[mus]");
  }
  if (IN.click !== undefined && nClick) {
    const branches = [];
    for (let i = 0; i < nClick; i++) {
      const ms = Math.round(clicks[i] * 1000);
      a.push(`[c${i}]adelay=${ms}|${ms}:all=1,volume=0.75[ck${i}]`);
      branches.push(`[ck${i}]`);
    }
    a.push(`[${IN.click}:a]atrim=0:0.3,asplit=${nClick}${Array.from({ length: nClick }, (_, i) => `[c${i}]`).join("")}`);
    a.push(`${branches.join("")}amix=inputs=${nClick}:normalize=0[clk]`);
    labels.push("[clk]");
  }
  if (IN.whoosh !== undefined) { a.push(`[${IN.whoosh}:a]volume=0.9,adelay=150|150[wh]`); labels.push("[wh]"); }
  if (IN.ui !== undefined) { a.push(`[${IN.ui}:a]volume=0.5,adelay=${Math.round((X1 - 0.3) * 1000)}|${Math.round((X1 - 0.3) * 1000)}[ui]`); labels.push("[ui]"); }
  if (IN.hit !== undefined) { a.push(`[${IN.hit}:a]volume=0.95,adelay=${Math.round((off2 - 0.3) * 1000)}|${Math.round((off2 - 0.3) * 1000)}[hit]`); labels.push("[hit]"); }
  if (!labels.length) return { ok: false, error: "no audio inputs at all" };
  const aChain = `${a.join(";")};${labels.join("")}amix=inputs=${labels.length}:normalize=0,apad,atrim=0:${total},loudnorm=I=-15:TP=-1.5:LRA=11[Lout]`;

  if (process.env.MORGUE_FC_DUMP) { fs.writeFileSync("/tmp/fc.txt", `${vChain};${aChain}`); fs.writeFileSync("/tmp/fc-inputs.txt", inputs.join(" ")); }
  r = sh("ffmpeg", ["-y", "-v", "error", ...inputs,
    "-filter_complex", `${vChain};${aChain}`,
    "-map", "[vout]", "-map", "[Lout]",
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-shortest", out]);
  if (!r.ok) return { ok: false, error: "cinematic mix: " + r.out.slice(-800) };
  return { ok: true, file: out, size: fs.statSync(out).size, seconds: dur(out), clicks: clicks.length, voice: !!voice, music: path.basename(music || ""), grain: true, zoom: true, title, tagline: outroTag };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const cmd = process.argv[2];
  if (cmd === "send") {
    const f = path.join(DIR, "morgue-cinematic.mp4");
    const SC = await import("./morgue-screencast.mjs");
    SC.deliver(f, { caption: "🎬 MORGUE CINEMATIC — live CLI capture, click ripples, film grain, epic score with voice ducking. absolute ofx." })
      .then((m) => console.log(JSON.stringify({ ok: true, message_id: m.message_id })))
      .catch((e) => console.log(JSON.stringify({ ok: false, error: e.message })));
  } else {
    console.log(JSON.stringify(editCinematic({})));
  }
}
