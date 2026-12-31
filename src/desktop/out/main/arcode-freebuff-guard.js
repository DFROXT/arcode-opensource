// Arcode: keep the bundled Freebuff CLI from flipping into ambient BYOK mode.
//
// freebuff.exe seeds a local BYOK provider ("oLLbuff local", fixed id
// 00000000-0000-4000-8000-000000000001, default model gpt-4o-mini) whenever
// OPENAI_BASE_URL is inherited from the host environment. Machines whose
// OpenAI-compatible variables point at an unrelated gateway then fail every
// Freebuff prompt with "BYOK provider does not recognise the model ID
// gpt-4o-mini (HTTP 404)".
//
// Electron main runs this before any engine or Freebuff child process starts:
//   1. disarm the auto-detection (freebuff rejects OLLBUFF_KEY_ENV="0" and
//      skips seeding), while an explicit OLLBUFF_BASE_URL opt-in still works;
//   2. strip the auto-seeded connection from existing profiles so installs
//      already carrying it recover on the next launch.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const AUTO_BYOK_ID = "00000000-0000-4000-8000-000000000001";
const KEY_ENV = "OLLBUFF_KEY_ENV";
const DISARMED_KEY_ENV = "0";

export function defaultProfilesRoot(env = process.env) {
  const base = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(base, "Arcodeapp", "freebuff", "profiles");
}

export function hasExplicitByok(env = process.env) {
  return typeof env.OLLBUFF_BASE_URL === "string" && env.OLLBUFF_BASE_URL.trim().length > 0;
}

export function disarmFreebuffByokEnv(env = process.env) {
  if (hasExplicitByok(env)) return false;
  env[KEY_ENV] = DISARMED_KEY_ENV;
  return true;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function writeJson(file, value, trailingNewline) {
  const text = JSON.stringify(value, null, 2) + (trailingNewline ? "\n" : "");
  const temp = `${file}.guard-${process.pid}`;
  try {
    fs.writeFileSync(temp, text, "utf8");
    fs.renameSync(temp, file);
  } catch {
    try { fs.unlinkSync(temp); } catch {}
    fs.writeFileSync(file, text, "utf8");
  }
}

export function healFreebuffProfiles(profilesRoot = defaultProfilesRoot()) {
  const healed = [];
  let entries;
  try {
    entries = fs.readdirSync(profilesRoot, { withFileTypes: true });
  } catch {
    return healed;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(profilesRoot, entry.name);
    const settingsFile = path.join(dir, "settings.json");
    const connectionsFile = path.join(dir, "byok", "connections.json");
    let changed = false;

    const settings = readJson(settingsFile);
    if (settings && typeof settings === "object" && !Array.isArray(settings)) {
      const selected = settings.byokConnection;
      if (selected && typeof selected === "object" && selected.id === AUTO_BYOK_ID) {
        delete settings.byokConnection;
        try { writeJson(settingsFile, settings, false); changed = true; } catch {}
      }
    }

    const connections = readJson(connectionsFile);
    if (Array.isArray(connections)) {
      const kept = connections.filter((item) => !(item && typeof item === "object" && item.id === AUTO_BYOK_ID));
      if (kept.length !== connections.length) {
        try { writeJson(connectionsFile, kept, true); changed = true; } catch {}
      }
    }

    if (changed) healed.push(entry.name);
  }
  return healed;
}

export function applyFreebuffEnvGuard(options = {}) {
  const env = options.env ?? process.env;
  const log = options.log ?? console;
  const profilesRoot = options.profilesRoot ?? defaultProfilesRoot(env);
  const result = { disarmed: false, healed: [] };
  try {
    result.disarmed = disarmFreebuffByokEnv(env);
    if (!hasExplicitByok(env)) result.healed = healFreebuffProfiles(profilesRoot);
    if (result.healed.length > 0 && log) {
      log.log(`[arcode-freebuff-guard] cleared auto-seeded Freebuff BYOK connection from: ${result.healed.join(", ")}`);
    }
  } catch (error) {
    if (log) {
      try { log.warn(`[arcode-freebuff-guard] skipped: ${error instanceof Error ? error.message : String(error)}`); } catch {}
    }
  }
  return result;
}
