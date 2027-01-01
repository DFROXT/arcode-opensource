#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "morgue-cast-"));
process.env.MORGUE_STATE_DIR = tmp;

const SC = await import("./morgue-screencast.mjs");

// ---- basics ----
assert.equal(SC.ffmpegAvailable(), true, "ffmpeg present");
assert.equal(SC.recordingStatus().status, "idle");
assert.equal(SC.recordingsList().length, 0);
assert.ok(SC.defaultSlides().length >= 6);

// ---- isolated virtual display ----
const disp = SC.ensureDisplay({ display: ":77" });
assert.equal(disp.ok, true);
assert.equal(disp.display, ":77");

// ---- real record → stop cycle on the test display ----
{
  const start = SC.startRecording({ display: ":77", fps: 10, size: "640x360", file: path.join(tmp, "clip.mp4") });
  assert.equal(start.ok, true, start.error);
  assert.equal(SC.recordingStatus().status, "recording");
  // duplicate start must fail
  const dup = SC.startRecording({ display: ":77" });
  assert.equal(dup.ok, false);
  await new Promise((r) => setTimeout(r, 2500));
  const stop = SC.stopRecording({ waitMs: 8000 });
  assert.equal(stop.ok, true, stop.error);
  assert.ok(stop.recording.size > 1000, "produced video data");
  assert.ok(fs.existsSync(stop.recording.file));
  assert.equal(SC.recordingStatus().status, "stopped");
  // stop again → nothing recording
  assert.equal(SC.stopRecording().ok, false);
}

// ---- ffmpeg probe of the captured file ----
{
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path.join(tmp, "clip.mp4")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(parseFloat(r.stdout) > 0.4, "clip has duration");
}

// ---- feature reel render (short) ----
{
  const reel = SC.featureReel({ duration: 5, out: path.join(tmp, "recordings", "reel.mp4"), width: 640, height: 360 });
  assert.equal(reel.ok, true, reel.error);
  assert.ok(reel.size > 5000);
  assert.ok(fs.existsSync(reel.file));
  assert.equal(reel.slides, SC.defaultSlides().length);
}

// ---- typing reel script + terminal launch guard ----
{
  const t = SC.terminalReel({ display: ":77" });
  assert.equal(t.ok, true, t.error);
  const script = fs.readFileSync(path.join(tmp, "recordings", "typing-reel.sh"), "utf8");
  assert.match(script, /MORGUE — ULTIMATE AI CLI/);
  assert.match(script, /\/plugins marketplace/);
  try { process.kill(t.pid, "SIGTERM"); } catch {}
}

// ---- telegram config persistence ----
{
  const cfg = SC.tgConfig();
  assert.ok(cfg.token.includes(":"));
  assert.ok(cfg.chat.length > 3);
  SC.saveTgConfig({ chat: "12345" });
  assert.equal(SC.tgConfig().chat, "12345");
  SC.saveTgConfig({ chat: "9125077997" });
}

// ---- recordings list ----
{
  const list = SC.recordingsList();
  assert.ok(list.length >= 1, "recordings dir tracked");
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log("morgue-screencast tests: PASS");
