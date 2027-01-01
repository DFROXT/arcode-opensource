// Tests for MORGUE CINEMA STUDIO — the special edit mode.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import * as ST from "./morgue-studio.mjs";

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

console.log("morgue-studio tests: PASS (style card, flags, status, TUI wiring, real cine render)");
