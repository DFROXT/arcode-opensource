// Tests for MORGUE CINEMA STUDIO — the special edit mode.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), "morgue-studio-state-"));
const realSfx = path.join(process.env.HOME || os.homedir(), ".local", "state", "morgue", "sfx");
if (fs.existsSync(realSfx)) fs.symlinkSync(realSfx, path.join(tmpState, "sfx"));
else fs.mkdirSync(path.join(tmpState, "sfx"), { recursive: true });
fs.mkdirSync(path.join(tmpState, "demo"), { recursive: true });
const realDemo = path.join(process.env.HOME || os.homedir(), ".local", "state", "morgue", "demo");
for (const f of ["voiceover-long.wav", "voiceover.wav"]) {
  const srcV = path.join(realDemo, f);
  if (fs.existsSync(srcV)) fs.symlinkSync(srcV, path.join(tmpState, "demo", f));
}
process.env.MORGUE_STATE_DIR = tmpState;
const ST = await import("./morgue-studio.mjs");

const here = path.dirname(new URL(import.meta.url).pathname);
const mjs = fs.readFileSync(path.join(here, "morgue-studio.mjs"), "utf8");
const tui = fs.readFileSync(path.join(here, "morgue-tui.mjs"), "utf8");
const ex = fs.readFileSync(path.join(here, "morgue-explainer.mjs"), "utf8");
const cine = fs.readFileSync(path.join(here, "morgue-cinematic.mjs"), "utf8");
const py = fs.readFileSync(path.join(here, "explainer-render.py"), "utf8");

// 1. Style card
const style = ST.style();
assert.equal(style.duration, 30, "30s style duration");
assert.equal(style.fps, 30, "30fps");
assert.equal(style.size, "1280x720", "720p");
assert.equal(style.scenes.length, 6, "six animated scenes");
assert.equal(style.sfxTypes.length, 12, "twelve distinct sfx types");
assert.equal(style.palette.blood, "#c1121f", "blood palette preserved");
assert.ok(style.modes.explain.includes("/studio explain"), "explain usage documented");
assert.ok(style.modes.cine.includes("/studio cine"), "cine usage documented");

// 2. Flag parsing
{
  const p = ST.parseFlags('hello world --title="DEMO ONE" --tagline="ship it" --voice=/tmp/v.wav');
  assert.equal(p.text, "hello world", "free text kept");
  assert.equal(p.opts.title, "DEMO ONE", "title flag parsed");
  assert.equal(p.opts.tagline, "ship it", "tagline flag parsed");
  assert.equal(p.opts.voice, "/tmp/v.wav", "voice flag parsed");
}
{
  const p = ST.parseFlags("my clip.mp4 --voice-text=auto");
  assert.equal(p.text, "my clip.mp4", "input path with spaces parsed");
  assert.equal(p.opts["voice-text"], "auto", "dashed flag parsed");
}

// 3. Status + style card
const st = ST.status();
assert.equal(typeof st.ok, "boolean", "status ok bool");
assert.equal(typeof st.checks.ffmpeg, "boolean", "ffmpeg check");
assert.equal(typeof st.checks.python_pil_numpy, "boolean", "python check");
assert.ok(Array.isArray(ST.list()), "list returns array");
const card = ST.styleCard();
assert.match(card, /CINEMA STUDIO — special edit mode/, "style card header");
assert.match(card, /\/studio explain/, "style card shows explain usage");
assert.match(card, /\/studio cine/, "style card shows cine usage");

// 4. Source wiring
assert.match(tui, /import \* as ST from "\.\/morgue-studio\.mjs"/, "TUI imports studio");
assert.match(tui, /name: "studio"/, "studio registered in COMMANDS");
assert.match(tui, /case "studio": return commandStudio\(arg\)/, "studio dispatch present");
assert.match(tui, /function commandStudio/, "studio handler present");
assert.match(tui, /copyIf\("scripts\/morgue-studio\.mjs"/, "updateMorgue copies studio module");
assert.match(mjs, /EX\.build\(/, "explain reuses explainer pipeline");
assert.match(mjs, /CINE\.editCinematic\(/, "cine reuses cinematic edit");
assert.match(mjs, /DEMO\.tts\(/, "voice-text uses Gemini TTS");
assert.match(mjs, /SC\.deliver\(/, "send delivers to Telegram");
assert.match(py, /TITLE = "MORGUE"/, "renderer has dynamic title");
assert.match(py, /TAGLINE = "WHERE DEAD CODE WAKES UP"/, "renderer has dynamic tagline");
assert.match(py, /--title=/, "renderer CLI accepts --title");
assert.match(py, /--tagline=/, "renderer CLI accepts --tagline");
assert.match(ex, /--title=/, "explainer passes title flag");
assert.match(ex, /--tagline=/, "explainer passes tagline flag");
assert.match(cine, /const custom = !!o\.input/, "cinematic accepts custom input");
assert.match(cine, /const clicks = \(custom \|\| o\.clicks === false\) \? \[\]/, "custom clip skips TUI click ripples");
assert.match(cine, /escText\(title\)/, "cinematic escapes custom title");

// 4b. Project model: defaults, edit helpers, persistence, schedule filtering,
// waveform + truecolor preview, studio editor wiring.
{
  const p0 = ST.defaultProject();
  assert.equal(p0.title, "MORGUE", "default project title");
  assert.equal(p0.scenes.length, 6, "default project has six scenes");
  assert.equal(p0.scenes[1].start, 4.6, "scene bounds preserved");
  assert.equal(p0.scenes[1].accent, "#c1121f", "default accent blood");

  ST.setProjectField(p0, "title", "DEMO X");
  ST.setProjectField(p0, "tagline", "custom tagline");
  ST.setProjectField(p0, "ignored", "nope");
  assert.equal(p0.ignored, undefined, "unknown project field ignored");
  ST.setSceneField(p0, 1, "title", "CUSTOM SLOTS");
  ST.setSceneField(p0, 1, "subtitle", "subtitle text");
  ST.setSceneField(p0, 1, "accent", "#3ECF8E");
  assert.equal(p0.scenes[1].accent, "#3ecf8e", "accent normalized to lowercase");
  ST.setSceneField(p0, 1, "gain", "0.5");
  assert.equal(p0.scenes[1].gain, 0.5, "gain set");
  ST.setSceneField(p0, 1, "gain", "9");
  assert.equal(p0.scenes[1].gain, 2, "gain clamped to 2");
  ST.setSceneField(p0, 1, "gain", 0.5);
  ST.setSceneField(p0, 1, "accent", "not-hex");
  assert.equal(p0.scenes[1].accent, "#3ecf8e", "invalid accent rejected");
  assert.equal(ST.toggleSfxType(p0, 1, "blip"), false, "toggle mutes blip");
  assert.deepEqual(p0.scenes[1].mutedTypes, ["blip"], "muted type stored");
  assert.equal(ST.toggleSfxType(p0, 1, "nope"), false, "unknown sfx rejected");
  const beforeAccent = p0.scenes[2].accent;
  const cycled = ST.cycleAccent(p0, 2, 1);
  assert.notEqual(cycled, beforeAccent, "accent cycles");
  assert.ok(ST.ACCENTS.includes(cycled), "cycled accent in palette");
  p0.scenes[2].accent = beforeAccent;
  assert.ok(ST.ACCENTS.includes(ST.cycleAccent(p0, 2, -1)), "reverse accent cycles");

  ST.saveProject(p0);
  assert.ok(fs.existsSync(ST.PROJECT_FILE), "project.json written");
  const back = ST.loadProject();
  assert.equal(back.title, "DEMO X", "title persisted");
  assert.equal(back.tagline, "custom tagline", "tagline persisted");
  assert.equal(back.scenes[1].title, "CUSTOM SLOTS", "scene title persisted");
  assert.equal(back.scenes[1].accent, "#3ecf8e", "scene accent persisted");
  assert.equal(back.scenes[1].gain, 0.5, "scene gain persisted");
  assert.deepEqual(back.scenes[1].mutedTypes, ["blip"], "muted sfx persisted");

  const norm = ST.normalizeProject({ title: "X", scenes: [{ gain: "bad", accent: "bad", mutedTypes: ["blip", "bogus"] }] });
  assert.equal(norm.scenes[0].gain, 1, "bad gain falls back to 1");
  assert.equal(norm.scenes[0].accent, "#c1121f", "bad accent falls back");
  assert.deepEqual(norm.scenes[0].mutedTypes, ["blip"], "bogus sfx filtered on load");

  const evDef = ST.scheduleFor(ST.defaultProject());
  assert.equal(evDef.length, 95, "default project schedule has 95 events");
  const evMut = ST.scheduleFor(back);
  assert.ok(!evMut.some((e) => e[0] >= 4.6 && e[0] < 9.8 && e[1] === "blip"), "muted blip removed from scene 2");
  assert.ok(evMut.some((e) => e[0] >= 4.6 && e[0] < 9.8 && e[1] === "pop"), "other scene 2 sfx kept");
  const whoosh = evMut.find((e) => e[1] === "whoosh" && e[0] >= 4.6 && e[0] < 9.8);
  assert.ok(whoosh && Math.abs(whoosh[2] - 0.35) < 0.06, "scene gain scales event gain (" + JSON.stringify(whoosh) + ")");

  const mutedProj = ST.defaultProject();
  mutedProj.scenes[0].mute = true;
  const evMuted = ST.scheduleFor(mutedProj);
  assert.ok(!evMuted.some((e) => e[0] >= 0 && e[0] < 4.6), "muted scene removes all sfx");
  assert.ok(evMuted.length < evDef.length, "muted scene shrinks schedule");

  const counts = ST.sfxCounts(evDef, ST.defaultProject());
  assert.ok(counts.intro && counts.intro.boom === 1, "sfx counts per scene");
  assert.equal(Object.values(counts).reduce((n, c) => n + Object.values(c).reduce((a, b) => a + b, 0), 0), 95, "counts sum to events");
  const wave = ST.waveform(evDef, ST.defaultProject(), 64);
  assert.equal(wave.length, 64, "waveform bins");
  assert.ok(wave.every((v) => v >= 0 && v <= 1), "waveform normalized");
  assert.ok(Math.max(...wave) > 0.9, "waveform has peaks");

  const pv = ST.preview(back, 6.5, 40, 9);
  assert.equal(pv.ok, true, "preview ok: " + JSON.stringify(pv).slice(0, 200));
  assert.equal(pv.w, 40, "preview width");
  assert.equal(pv.h, 9, "preview height");
  assert.equal(pv.top.length, 9, "preview top rows");
  assert.equal(pv.bot.length, 9, "preview bottom rows");
  assert.equal(pv.top[0].length, 40 * 6, "preview hex row length");
  const hexColors = new Set();
  for (const row of pv.top) for (let i = 0; i < row.length; i += 6) hexColors.add(row.slice(i, i + 6));
  assert.ok(hexColors.size > 15, "preview has truecolor variation (" + hexColors.size + ")");

  assert.match(tui, /function openStudioEditor/, "studio editor opener");
  assert.match(tui, /kind: "studio"/, "studio overlay kind");
  assert.match(tui, /function drawStudioOverlay/, "studio overlay renderer");
  assert.match(tui, /function handleStudioKey/, "studio key handler");
  assert.match(tui, /previewAsync\(ov\.project/, "editor uses async preview");
  assert.match(tui, /if \(!sub \|\| sub === "edit" \|\| sub === "editor" \|\| sub === "open"\) \{\s*openStudioEditor\(\)/, "bare /studio opens editor");
  assert.match(tui, /ST\.startRender\(ov\.project\)/, "editor render queue wired");
  assert.match(tui, /ST\.send\(file\)/, "editor telegram send wired");
  assert.match(tui, /ST\.jobStatus\(\)/, "editor polls render job");
  assert.match(tui, /toggleSfxType\(ov\.project/, "editor toggles sfx types");
  assert.match(tui, /studioCommitEdit/, "editor inline edit commit");
  assert.match(mjs, /export function startRender/, "render queue API exported");
  assert.match(mjs, /export function previewAsync/, "async preview exported");
  assert.match(mjs, /export function waveform/, "waveform exported");
  assert.match(mjs, /cmd === "render"/, "render CLI present");
  assert.match(mjs, /cmd === "preview"/, "preview CLI present");
  assert.match(mjs, /cmd === "project"/, "project CLI present");
  assert.match(mjs, /runRenderJob\(opts\)/, "render CLI runs job");
  assert.match(mjs, /pid: process\.pid/, "render job records child pid race-free");
  assert.match(py, /--project=/, "renderer accepts project path");
  assert.match(py, /mode_preview/, "renderer preview mode");
}

// 5. Functional: cinematic edit of a tiny generated clip (real render, fast)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "morgue-studio-"));
try {
  const clip = path.join(tmp, "clip.mp4");
  let r = spawnSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "color=c=0x1b1b22:s=640x360:d=1.2:r=30", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", clip], { encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 0, "test clip generated");
  const out = path.join(tmp, "edited.mp4");
  const res = await ST.cine({ input: clip, out, title: "STUDIO TEST", tagline: "ship it", clicks: false });
  assert.equal(res.ok, true, "cine render succeeded: " + JSON.stringify(res).slice(0, 300));
  assert.ok(fs.existsSync(out) && fs.statSync(out).size > 10000, "cine output file written");
  assert.ok(res.seconds > 6 && res.seconds < 14, `cine runtime reasonable (${res.seconds}s)`);
  assert.equal(res.title, "STUDIO TEST", "custom title applied");
  const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", out], { encoding: "utf8" });
  assert.match(probe.stdout, /video/, "output has video stream");
  assert.match(probe.stdout, /audio/, "output has audio stream");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// 6. No embedded secrets
assert.doesNotMatch(mjs, /AIza|AQ\.Ab|\b\d{8,}:[A-Za-z0-9_-]{20,}\b/, "no secrets in studio module");

fs.rmSync(tmpState, { recursive: true, force: true });
console.log("morgue-studio tests: PASS (style card, flags, project editor model, preview, TUI wiring, real cine render)");
