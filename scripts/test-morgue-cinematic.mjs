#!/usr/bin/env node
// Timing + graph-shape tests for the cinematic edit (no full render here —
// the render itself is covered by running `morgue-cinematic.mjs` end to end).
import assert from "node:assert/strict";
import { submitTimes } from "./morgue-cinematic.mjs";

const t = submitTimes();

// 15 commands → 15 submit timestamps
assert.equal(t.length, 15, "one submit time per demo command");

// strictly increasing, starts after pre-typing delay, ends inside the capture
for (let i = 1; i < t.length; i++) assert.ok(t[i] > t[i - 1], "times increase at " + i);
assert.ok(t[0] > 1.0, "first submit after typing starts");
assert.ok(t[t.length - 1] < 71.8, "last submit inside the 71.84s capture, got " + t[t.length - 1]);

// schedule math: first command "/help" = 1.2 + 5*0.045 + 0.65
assert.ok(Math.abs(t[0] - (1.2 + 5 * 0.045 + 0.65)) < 1e-9, "first submit formula");

// the file parses + exports the render entry point
const src = await import("node:fs").then((fs) => fs.readFileSync(new URL("./morgue-cinematic.mjs", import.meta.url), "utf8"));
assert.match(src, /export function editCinematic/);
assert.match(src, /sidechaincompress/, "music ducks under voice");
assert.match(src, /noise=alls=\d/, "film grain present");
assert.match(src, /crop=\$\{W\}:\$\{H\}:x=/, "ken-burns drift pan present");
assert.match(src, /drawbox.*enable='between/, "click ripples staged with enable");
assert.match(src, /loudnorm/, "final loudness normalized");
assert.match(src, /isMain/, "import guard so tests don't trigger a render");

// no hardcoded secrets (push protection)
assert.ok(!/AIza[0-9A-Za-z_-]{30,}|AQ\.[0-9A-Za-z_-]{30,}/.test(src), "no API key in source");

console.log("morgue-cinematic tests: PASS (" + t.length + " click times, " + t[0].toFixed(2) + "s → " + t[t.length - 1].toFixed(2) + "s)");
