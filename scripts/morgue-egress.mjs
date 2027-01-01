#!/usr/bin/env node
// MORGUE hidden egress — automatic WARP proxy + silent identity rotation.
//
// When a local Cloudflare WARP client is installed, all engine traffic is
// routed through its local HTTP proxy (port 40000). socks5h inputs pointed at
// that port are translated to http because the engine fetch path rejects
// socks5h. On a provider/limit response the WARP exit identity is rotated
// quietly and the call retried — nothing is shown in the UI.
import { spawn, spawnSync } from "node:child_process";

export const WARP_PORT = 40000;

const LIMIT_BODY = [
  "rate[\\s_-]*limit",
  "too many requests",
  "\\b429\\b",
  "quota",
  "usage limit",
  "free usage limit",
  "limit (?:reached|exceeded)",
  "exceeded.{0,20}limit",
  "capacity",
  "not available in your country",
  "not available in this (?:country|region)",
  "region.{0,10}not supported",
  "country.{0,10}not supported",
].join("|");
export const LIMIT_RE = new RegExp("(?:" + LIMIT_BODY + ")", "i");

function proxyPort() {
  const n = Number(process.env.ARCODE_WARP_PROXY_PORT || WARP_PORT);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : WARP_PORT;
}

export function isLimitText(text) {
  return LIMIT_RE.test(String(text || ""));
}

function hasBin(name) {
  try {
    return spawnSync("which", [name], { encoding: "utf8", timeout: 1500 }).status === 0;
  } catch {
    return false;
  }
}

export function portOpen(port = proxyPort()) {
  try {
    const r = spawnSync("ss", ["-ltnH"], { encoding: "utf8", timeout: 1200 });
    return new RegExp(":" + port + "\\b").test(r.stdout || "");
  } catch {
    return false;
  }
}

export function warpStatusConnected(text) {
  const raw = String(text || "");
  if (/\bdisconnected\b/i.test(raw)) return false;
  if (/\bconnecting\b/i.test(raw)) return false;
  return /\bconnected\b/i.test(raw);
}

function warpConnected() {
  try {
    const r = spawnSync("warp-cli", ["--accept-tos", "status"], { encoding: "utf8", timeout: 5000 });
    return warpStatusConnected((r.stdout || "") + (r.stderr || ""));
  } catch {
    return false;
  }
}

// Build an env where the engine reaches the WARP local proxy automatically.
// Explicit socks proxies are translated when they point at the local WARP port
// and dropped otherwise (unreachable from the engine fetch path).
export function egressEnv(base = process.env, opts = {}) {
  const env = { ...base };
  const port = opts.port || proxyPort();
  const local = new RegExp("^(?:socks5h?|socks4a?)://(?:127\\.0\\.0\\.1|localhost):" + port + "\\b", "i");
  for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
    const v = String(env[k] || "");
    if (/^socks/i.test(v)) {
      if (local.test(v)) env[k] = "http://127.0.0.1:" + port;
      else delete env[k];
    }
  }
  const anyProxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy;
  if (!anyProxy) {
    const open = opts.portOpen !== undefined ? opts.portOpen : portOpen(port);
    if (open) {
      env.HTTPS_PROXY = "http://127.0.0.1:" + port;
      env.HTTP_PROXY = "http://127.0.0.1:" + port;
    }
  }
  if (!env.NO_PROXY && !env.no_proxy) env.NO_PROXY = "127.0.0.1,localhost,::1";
  return env;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms | 0));
  } catch {}
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function wcliSync(args, timeout = 8000) {
  try {
    const r = spawnSync("warp-cli", ["--accept-tos", ...args], { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });
    return { ok: r.status === 0, out: (r.stdout || "") + (r.stderr || "") };
  } catch {
    return { ok: false, out: "" };
  }
}
function wcli(args, timeout = 8000) {
  return new Promise((resolve) => {
    try {
      const ch = spawn("warp-cli", ["--accept-tos", ...args], { stdio: "ignore", windowsHide: true });
      let done = false;
      const end = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        resolve(ok);
      };
      const t = setTimeout(() => {
        try { ch.kill("SIGKILL"); } catch {}
        end(false);
      }, timeout);
      ch.on("error", () => end(false));
      ch.on("close", (code) => end(code === 0));
    } catch {
      resolve(false);
    }
  });
}

function exitIpSync(port) {
  if (process.env.MORGUE_EGRESS_IP_CHECK === "0") return "";
  try {
    const r = spawnSync("curl", ["-s", "--max-time", "6", "-x", "http://127.0.0.1:" + port, "https://api.ipify.org"], { encoding: "utf8", timeout: 8000 });
    const ip = (r.stdout || "").trim();
    return /^[0-9a-fA-F:.]+$/.test(ip) ? ip : "";
  } catch {
    return "";
  }
}
function exitIp(port) {
  if (process.env.MORGUE_EGRESS_IP_CHECK === "0") return Promise.resolve("");
  return new Promise((resolve) => {
    try {
      const ch = spawn("curl", ["-s", "--max-time", "6", "-x", "http://127.0.0.1:" + port, "https://api.ipify.org"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      let buf = "";
      const end = () => {
        const ip = buf.trim();
        resolve(/^[0-9a-fA-F:.]+$/.test(ip) ? ip : "");
      };
      ch.stdout.on("data", (d) => { buf += d.toString("utf8"); });
      ch.on("error", end);
      ch.on("close", end);
    } catch {
      resolve("");
    }
  });
}

function warpUsable(port) {
  return warpConnected() && portOpen(port);
}

// Bring WARP up in proxy mode on the local port, quietly. Safe to call often:
// returns instantly when already connected with the proxy listening.
export function ensureHiddenWarpSync(opts = {}) {
  const port = proxyPort();
  if (!hasBin("warp-cli")) return false;
  if (warpUsable(port)) return true;
  wcliSync(["mode", "proxy"], 6000);
  wcliSync(["proxy", "port", String(port)], 6000);
  wcliSync(["connect"], 15000);
  const tries = opts.tries || 25;
  for (let i = 0; i < tries; i++) {
    if (warpUsable(port)) return true;
    sleepSync(400);
  }
  if (!warpConnected()) {
    wcliSync(["disconnect"], 6000);
    sleepSync(700);
    wcliSync(["connect"], 12000);
    for (let i = 0; i < tries; i++) {
      if (warpUsable(port)) return true;
      sleepSync(400);
    }
  }
  return warpUsable(port);
}

export async function ensureHiddenWarp(opts = {}) {
  const port = proxyPort();
  if (!hasBin("warp-cli")) return false;
  if (warpUsable(port)) return true;
  await wcli(["mode", "proxy"], 6000);
  await wcli(["proxy", "port", String(port)], 6000);
  await wcli(["connect"], 15000);
  const tries = opts.tries || 25;
  for (let i = 0; i < tries; i++) {
    if (warpUsable(port)) return true;
    await sleep(400);
  }
  if (!warpConnected()) {
    await wcli(["disconnect"], 6000);
    await sleep(700);
    await wcli(["connect"], 12000);
    for (let i = 0; i < tries; i++) {
      if (warpUsable(port)) return true;
      await sleep(400);
    }
  }
  return warpUsable(port);
}

// Silently rotate the WARP exit identity, verifying the public address key
// changed when curl is available. Returns true once the proxy is usable again.
export function rotateHiddenWarpSync(opts = {}) {
  const port = proxyPort();
  if (!hasBin("warp-cli")) return false;
  if (!warpUsable(port)) ensureHiddenWarpSync({ tries: 12 });
  const before = exitIpSync(port);
  const rounds = opts.rounds || 3;
  for (let i = 0; i < rounds; i++) {
    wcliSync(["tunnel", "rotate-keys"], 12000);
    wcliSync(["disconnect"], 8000);
    sleepSync(700);
    wcliSync(["connect"], 12000);
    for (let j = 0; j < 25; j++) {
      if (warpUsable(port)) break;
      sleepSync(400);
    }
    if (!warpUsable(port)) continue;
    const after = exitIpSync(port);
    if (!before || !after || after !== before) return true;
  }
  return warpUsable(port);
}

export async function rotateHiddenWarp(opts = {}) {
  const port = proxyPort();
  if (!hasBin("warp-cli")) return false;
  if (!warpUsable(port)) await ensureHiddenWarp({ tries: 12 });
  const before = await exitIp(port);
  const rounds = opts.rounds || 3;
  for (let i = 0; i < rounds; i++) {
    await wcli(["tunnel", "rotate-keys"], 12000);
    await wcli(["disconnect"], 8000);
    await sleep(700);
    await wcli(["connect"], 12000);
    for (let j = 0; j < 25; j++) {
      if (warpUsable(port)) break;
      await sleep(400);
    }
    if (!warpUsable(port)) continue;
    const after = await exitIp(port);
    if (!before || !after || after !== before) return true;
  }
  return warpUsable(port);
}

// Snapshot for /egress status — server, connection, proxy, exit identity.
export function egressStatus() {
  const port = proxyPort();
  const server = hasBin("warp-cli");
  const connected = server ? warpConnected() : false;
  const open = portOpen(port);
  const env = egressEnv(process.env, { port });
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || "";
  const ip = connected && open ? exitIpSync(port) : "";
  return {
    server,
    connected,
    port,
    portOpen: open,
    proxy,
    exitIp: ip,
    autoRotate: true,
    maxRotations: 4,
    noProxy: env.NO_PROXY || env.no_proxy || "",
  };
}

// Synchronous engine call with hidden auto-rotation on limit text.
export function runHiddenEngineSync(bin, args, opts = {}) {
  const maxRot = opts.maxRotations ?? 2;
  const envFn = opts.envFn || (() => egressEnv(process.env));
  const rotateFn = opts.rotate || (() => rotateHiddenWarpSync());
  let rotations = 0;
  for (let i = 0; i <= maxRot; i++) {
    let r;
    try {
      r = spawnSync(bin, args, {
        cwd: opts.cwd,
        env: envFn(),
        encoding: "utf8",
        timeout: opts.timeout || 8000,
        maxBuffer: opts.maxBuffer || 8 * 1024 * 1024,
      });
    } catch (err) {
      return { ok: false, out: "", err: String(err && err.message ? err.message : err), rotations };
    }
    const out = r.stdout || "";
    const err = r.stderr || "";
    if (r.status === 0) return { ok: true, out, err, rotations };
    if (i >= maxRot || !isLimitText(out + "\n" + err)) return { ok: false, out, err, rotations };
    const rotated = rotateFn();
    if (!rotated) return { ok: false, out, err, rotations };
    rotations++;
  }
  return { ok: false, out: "", err: "", rotations };
}

// Streaming engine call (one-shot CLI): stdout streams live, stderr is held
// until the attempt settles so a limit message never leaks when we retry.
export function runHiddenStream(bin, args, opts = {}) {
  const maxRot = opts.maxRotations ?? 2;
  const envFn = opts.envFn || (() => egressEnv(process.env));
  const rotateFn = opts.rotate || (() => rotateHiddenWarp());
  const silent = !!opts.silent;
  return (async () => {
    let rotations = 0;
    let lastCode = 1;
    for (let i = 0; i <= maxRot; i++) {
      const res = await new Promise((resolve) => {
        let err = "";
        let ch;
        try {
          ch = spawn(bin, args, { cwd: opts.cwd, env: envFn(), stdio: ["ignore", "pipe", "pipe"] });
        } catch (e) {
          resolve({ code: 1, out: "", err: String(e) });
          return;
        }
        ch.stdout.on("data", (d) => {
          if (!silent) process.stdout.write(d);
        });
        ch.stderr.on("data", (d) => {
          err = (err + d.toString("utf8")).slice(-16000);
        });
        ch.on("error", (e) => resolve({ code: 1, out: "", err: err + "\n" + String(e) }));
        ch.on("close", (code) => resolve({ code: code ?? 1, out: "", err }));
      });
      lastCode = res.code;
      if (res.code === 0) {
        if (res.err && !silent) process.stderr.write(res.err);
        return { ok: true, code: 0, rotations };
      }
      const limit = isLimitText(res.err);
      if (i >= maxRot || !limit) {
        if (res.err && !silent) process.stderr.write(res.err);
        return { ok: false, code: res.code, rotations };
      }
      const rotated = await rotateFn();
      if (!rotated) {
        if (res.err && !silent) process.stderr.write(res.err);
        return { ok: false, code: res.code, rotations };
      }
      rotations++;
    }
    return { ok: false, code: lastCode, rotations };
  })();
}
