// Tests for the 30s animated explainer pipeline.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const here = path.dirname(new URL(import.meta.url).pathname);
const mjs = fs.readFileSync(path.join(here, "morgue-explainer.mjs"), "utf8");
const py = fs.readFileSync(path.join(here, "explainer-render.py"), "utf8");

// 1. Source wiring assertions
assert.match(mjs, /DUR = 30\.0/, "30 second target duration");
assert.match(mjs, /DEMO\.tts\(/, "uses Gemini TTS pipeline");
assert.match(mjs, /apad,atrim=0:\$\{DUR\}/, "voice padded full length (no sidechain EOF gap)");
assert.match(mjs, /sidechaincompress/, "music ducked under voice");
assert.match(mjs, /amix=inputs=3:normalize=0/, "voice + music + sfx mixed");
assert.match(mjs, /loudnorm=I=-15/, "final loudness normalized");
assert.match(mjs, /SC\.deliver\(/, "telegram delivery wired");
assert.match(mjs, /isMain/, "import guard present");
assert.match(mjs, /sfxEvents/, "build reports sfx event count");

// 2. Renderer: 6 animated scenes spanning 30s
for (const fn of ["def scene1", "def scene2", "def scene3", "def scene4", "def scene5", "def scene6"]) {
  assert.ok(py.includes(fn), fn + " present");
}
assert.match(py, /DUR = 30\.0, FPS,? |W, H, FPS, DUR = 1280, 720, 30, 30\.0/, "30s @ 30fps 1280x720");
assert.match(py, /CUTS = \[4\.6, 9\.8, 15\.0, 20\.2, 25\.4\]/, "scene cuts defined");
assert.match(py, /noise=alls=4:allf=t,vignette=PI\/7/, "grain + vignette film finish");
assert.match(py, /def mode_video/, "video render mode");
assert.match(py, /def mode_sfx/, "sfx synth mode");

// 3. SFX schedule: distinct types, many events, all inside the 30s timeline
const sched = spawnSync("python3", [path.join(here, "explainer-render.py"), "schedule"], { encoding: "utf8", timeout: 30000 });
assert.equal(sched.status, 0, "schedule command works");
const events = JSON.parse(sched.stdout);
const types = [...new Set(events.map((e) => e[1]))];
assert.ok(events.length >= 70, `enough sfx events (${events.length})`);
assert.ok(types.length >= 10, `distinct sfx types (${types.length})`);
for (const need of ["boom", "whoosh", "pop", "pop_hi", "tick", "type", "blip", "ping", "riser", "ding", "check", "hit"]) {
  assert.ok(types.includes(need), "sfx type present: " + need);
}
for (const [t, name, gain] of events) {
  assert.ok(typeof t === "number" && t >= 0 && t < 30, `event ${name} at ${t} inside 30s`);
  assert.ok(typeof gain === "number" && gain > 0 && gain <= 1.2, `event ${name} gain sane`);
}
const sorted = events.every((e, i) => i === 0 || e[0] >= events[i - 1][0]);
assert.ok(sorted, "events chronologically sorted");
assert.ok(events[0][0] < 0.5, "opening whoosh/boom near start");
assert.ok(events.some((e) => e[0] > 28), "closing sfx lands near end");
for (let s = 0; s < 6; s++) {
  const lo = s * 5, hi = (s + 1) * 5;
  assert.ok(events.some((e) => e[0] >= lo && e[0] < hi), `scene ${s + 1} has its own sfx`);
}

// 4. Built artifact (when present) is ~30s
const out = path.join(process.env.HOME || "/root", ".local/state/morgue/demo/explainer/morgue-explainer-30s.mp4");
if (fs.existsSync(out)) {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", out], { encoding: "utf8" });
  const d = parseFloat(r.stdout);
  assert.ok(d >= 29.4 && d <= 30.4, `built video duration ~30s (${d})`);
}

// 5. No embedded secrets
assert.doesNotMatch(mjs, /AIza|AQ\.Ab|\b\d{8,}:[A-Za-z0-9_-]{20,}\b/, "no secrets in explainer script");

console.log(`morgue-explainer tests: PASS (${events.length} sfx events, ${types.length} distinct sfx types, 6 scenes, 30s)`);
