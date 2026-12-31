// MORGUE — encrypted renderer asset vault + capability bridge.
//
// Renderer assets are AES-256-GCM encrypted; the key is assembled at runtime
// and never written to disk. The renderer only ever sees capability slots —
// real model identities stay in the main process.
import { app, BrowserWindow, ipcMain } from "electron";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VAULT_ASSETS = {};
const VAULT_KEY_PARTS = ["ZGV2"];

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VAULT_DIR = "vault";
const ASSET_KEYS = new Set(Object.keys(VAULT_ASSETS));
const INJECT_CSS = ["glassmorphism.css", "arcode-testing-features.css", "morgue-theme.css"];
const INJECT_JS = ["infinite-toolbar.js", "linux-themes.js", "arcode-testing-features.js", "morgue-ui.js"];

// Real identities live here only. Never returned to the renderer.
const SLOTS = [
  { id: "scribe", label: "SCRIBE", capability: "Fast drafting", tagline: "Cut the first pass", models: ["big-pickle"] },
  { id: "oracle", label: "ORACLE", capability: "Deep reasoning", tagline: "Interrogate the hard cases", models: ["deepseek-v4.1-flash-free"] },
  { id: "senate", label: "SENATE", capability: "Long context", tagline: "Hold the whole file", models: ["crux-alpha-free"] },
  { id: "muse", label: "MUSE", capability: "Vision + creative", tagline: "See what is missing", models: ["nemotron-3.5-super-vl-free"] },
  { id: "courier", label: "COURIER", capability: "Quick replies", tagline: "Short rope, tight turn", models: ["mimo-v2.6-flash-free"] },
];

const TAUNTS = [
  "Nice try. This vault holds bones, not keys.",
  "Wrong drawer. Nothing in here has a name.",
  "You pulled the sheet back. Same cold. Same nothing.",
  "That path isn't on the slab. Take the hint.",
  "Dead end. The tags are blank for a reason.",
];

let _installed = false;
let _slotCache = { at: 0, data: null };

function rendererDir() {
  return path.resolve(HERE, "..", "renderer");
}

function vaultDir() {
  return path.join(rendererDir(), VAULT_DIR);
}

function masterKey() {
  const material = Buffer.concat(VAULT_KEY_PARTS.map((part) => Buffer.from(String(part), "base64")));
  return crypto.createHash("sha256").update(material).digest();
}

function deriveKey(asset, saltB64) {
  const salt = Buffer.from(String(saltB64 || ""), "base64");
  return Buffer.from(crypto.hkdfSync("sha256", masterKey(), salt, Buffer.from(asset, "utf8"), 32));
}

function readPlain(asset) {
  try {
    return fs.readFileSync(path.join(rendererDir(), asset), "utf8");
  } catch {
    return null;
  }
}

function decryptAsset(asset) {
  const name = String(asset || "").replace(/\\/g, "/");
  if (!name || name.includes("..") || !/^[A-Za-z0-9._/-]+$/.test(name)) return null;
  const hashed = VAULT_ASSETS[name];
  if (!hashed) return readPlain(name);
  try {
    const file = path.join(vaultDir(), hashed);
    if (!fs.existsSync(file)) return readPlain(name);
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const iv = Buffer.from(raw.i, "base64");
    const tag = Buffer.from(raw.t, "base64");
    const data = Buffer.from(raw.d, "base64");
    const decipher = crypto.createDecipheriv("aes-256-gcm", deriveKey(name, raw.s), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

function assetsForInjection(kind) {
  return kind === "css" ? INJECT_CSS : INJECT_JS;
}

function pidAlive(pid) {
  if (!pid || !Number.isFinite(Number(pid))) return true;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return !!(err && err.code === "EPERM");
  }
}

function serviceCandidates() {
  const out = [];
  const home = (() => {
    try { return app.getPath("home"); } catch { return os.homedir(); }
  })();
  const userData = (() => {
    try { return app.getPath("userData"); } catch { return ""; }
  })();
  if (process.env.XDG_CONFIG_HOME) out.push(path.join(process.env.XDG_CONFIG_HOME, "opencode", "service.json"));
  out.push(path.join(home, ".config", "opencode", "service.json"));
  if (process.env.XDG_STATE_HOME) out.push(path.join(process.env.XDG_STATE_HOME, "opencode", "service.json"));
  out.push(path.join(home, ".local", "state", "opencode", "service.json"));
  out.push(path.join(home, ".local", "state", "arcode-backend", "service.json"));
  if (userData) {
    out.push(path.join(userData, "opencode", "service-local.json"));
    out.push(path.join(userData, "opencode", "service.json"));
  }
  out.push(path.join(home, ".local", "share", "opencode", "service.json"));
  return [...new Set(out)];
}

function findService() {
  for (const file of serviceCandidates()) {
    try {
      const svc = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!svc || typeof svc.url !== "string" || !svc.url) continue;
      if (svc.pid !== undefined && !pidAlive(svc.pid)) continue;
      return { url: svc.url.replace(/\/+$/, ""), password: typeof svc.password === "string" ? svc.password : "" };
    } catch {}
  }
  return null;
}

function modelLocationCandidates() {
  const out = [];
  const add = (dir) => {
    if (!dir) return;
    try { if (fs.existsSync(dir)) out.push(path.resolve(dir)); } catch {}
  };
  add(process.cwd());
  try { add(app.getPath("home")); } catch { add(os.homedir()); }
  try { add(app.getAppPath()); } catch {}
  add("/root");
  add("/");
  return [...new Set(out)];
}

async function queryActiveModels() {
  const svc = findService();
  if (!svc) return null;
  const auth = "Basic " + Buffer.from("opencode:" + svc.password).toString("base64");
  let best = { data: [], directory: null };
  for (const directory of modelLocationCandidates()) {
    try {
      const res = await fetch(svc.url + "/api/model", {
        headers: {
          Accept: "application/json",
          Authorization: auth,
          "x-opencode-directory": directory,
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) continue;
      const payload = await res.json();
      const data = Array.isArray(payload && payload.data) ? payload.data : [];
      if (data.length > best.data.length) best = { data, directory };
      if (best.data.length > 0) break;
    } catch {}
  }
  if (!best.data.length) return null;
  const active = new Set();
  for (const raw of best.data) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.enabled === false) continue;
    if (raw.status && String(raw.status).toLowerCase() === "disabled") continue;
    const id = String(raw.id || raw.modelID || "").trim();
    if (id) active.add(id);
  }
  return active;
}

function fallbackSlots() {
  return SLOTS.map((slot) => ({
    id: slot.id,
    label: slot.label,
    capability: slot.capability,
    tagline: slot.tagline,
    status: "ready",
  }));
}

async function capabilitySlots() {
  const now = Date.now();
  if (_slotCache.data && now - _slotCache.at < 15000) return _slotCache.data;
  let active = null;
  try { active = await queryActiveModels(); } catch {}
  const slots = SLOTS.map((slot) => ({
    id: slot.id,
    label: slot.label,
    capability: slot.capability,
    tagline: slot.tagline,
    status: active && slot.models.some((id) => active.has(id)) ? "ready" : (active ? "dormant" : "ready"),
  }));
  const data = { ok: true, slots, updatedAt: now };
  _slotCache = { at: now, data };
  return data;
}

async function readAsset(_event, asset) {
  if (typeof asset !== "string" || asset.length > 200) return { ok: false, taunt: TAUNTS[1] };
  const normalized = asset.replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalized.includes("..")) return { ok: false, taunt: TAUNTS[3] };
  const allowed = ASSET_KEYS.size > 0
    ? ASSET_KEYS.has(normalized)
    : /^(infinite-toolbar\.js|linux-themes\.js|arcode-testing-features\.(js|css)|glassmorphism\.css|morgue-theme\.css|morgue-ui\.js|arcode-testing-addons\/[A-Za-z0-9._-]+)$/.test(normalized);
  if (!allowed) return { ok: false, taunt: TAUNTS[Math.floor(Math.random() * TAUNTS.length)] };
  const text = decryptAsset(normalized);
  if (text === null) return { ok: false, taunt: TAUNTS[0] };
  return { ok: true, text };
}

function injectCss(win, asset) {
  const text = decryptAsset(asset);
  if (!text) return;
  win.webContents.insertCSS(text, { cssOrigin: "author" }).catch(() => {});
}

async function injectJs(win, asset) {
  const text = decryptAsset(asset);
  if (!text) return;
  try {
    await win.webContents.executeJavaScript(text, true);
  } catch {}
}

function wireWindow(win) {
  try { win.setTitle("MORGUE"); } catch {}
  const wc = win.webContents;
  wc.on("dom-ready", () => {
    try { win.setTitle("MORGUE"); } catch {}
    for (const asset of assetsForInjection("css")) injectCss(win, asset);
  });
  wc.on("did-finish-load", () => {
    try { win.setTitle("MORGUE"); } catch {}
    (async () => {
      for (const asset of assetsForInjection("js")) await injectJs(win, asset);
    })();
  });
}

export function installMorgue() {
  if (_installed) return;
  _installed = true;
  try {
    ipcMain.handle("morgue:slots", () => capabilitySlots());
    ipcMain.handle("morgue:vault-read", (event, asset) => readAsset(event, asset));
    // Legacy channel names kept for compatibility; same sanitized surface.
    ipcMain.handle("vanta:free-models", () => capabilitySlots());
    ipcMain.handle("vanta:vault-read", (event, asset) => readAsset(event, asset));
  } catch {}
  app.on("browser-window-created", (_event, win) => wireWindow(win));
  try {
    for (const win of BrowserWindow.getAllWindows()) wireWindow(win);
  } catch {}
}
