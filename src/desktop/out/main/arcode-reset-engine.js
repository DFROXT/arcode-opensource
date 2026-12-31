// Arcode — integrated WARP rotation engine.
//
// This module is the working OpenCode-build limit-reset engine copied verbatim
// from the live patched build. Only the import bindings and the path lookups
// for the Arcode-lineage runtime layout differ (CLI under <app>/resources,
// opencode-local.db / opencode-local.log).
import { app as g, ipcMain as ee } from "electron";
import { randomUUID as ie, generateKeyPairSync as _arcKeygen } from "node:crypto";
import { existsSync as ae, mkdirSync as oe, readFileSync as y, renameSync as x, rmSync as S, writeFileSync as C } from "node:fs";
import { statSync as _arcStat, openSync as _arcOpen, readSync as _arcRead, closeSync as _arcClose } from "node:fs";
import { homedir as se, tmpdir as w } from "node:os";
import T from "node:path";
import { DatabaseSync as ce } from "node:sqlite";
import { spawn as _arcSpawn, execSync as _execSync } from "node:child_process";
import * as _arcOs from "node:os";
import * as _arcHttp from "node:http";
import * as _arcNet from "node:net";
import * as _arcDns from "node:dns";

// ============================================================
// OpenCode Infinite — integrated WARP rotation engine
// ============================================================
let _arcRotating = false;

function _arcStateFile() {
  return T.join(g.getPath("userData"), "infinite-state.json");
}
function _arcReadState() {
  try { return JSON.parse(y(_arcStateFile(), "utf8")); } catch { return {}; }
}
function _arcWriteState(s) {
  try {
    oe(T.dirname(_arcStateFile()), { recursive: true });
    C(_arcStateFile(), JSON.stringify(s, null, 2), "utf8");
  } catch {}
}
function _arcConfigHome() { return process.env.XDG_CONFIG_HOME || T.join(se(), ".config"); }
function _arcStateHome() { return process.env.XDG_STATE_HOME || T.join(se(), ".local", "state"); }
function _arcDataHome() { return process.env.XDG_DATA_HOME || T.join(se(), ".local", "share"); }
function _arcServiceStateFile() { return T.join(_arcStateHome(), "opencode", "service.json"); }
function _arcNorm64(ip) {
  if (!ip) return "";
  let s = String(ip).trim().toLowerCase();
  if (!s.includes(":")) return "";
  s = s.split("%")[0];
  if (s.includes(".")) {
    const idx = s.lastIndexOf(":");
    const v4 = s.slice(idx + 1).split(".");
    if (v4.length === 4) {
      const hi = ((Number(v4[0]) << 8) | Number(v4[1])).toString(16);
      const lo = ((Number(v4[2]) << 8) | Number(v4[3])).toString(16);
      s = s.slice(0, idx + 1) + hi + ":" + lo;
    }
  }
  const halves = s.split("::");
  let groups;
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = Math.max(0, 8 - left.length - right.length);
    groups = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    groups = s.split(":");
  }
  groups = groups.map((g) => g.replace(/^0+/, "") || "0");
  return groups.slice(0, 4).join(":");
}
function _arcKey(ip) {
  const v6 = _arcNorm64(ip);
  if (v6) return v6;
  const s = String(ip || "").trim();
  return s ? s.toLowerCase() : "";
}

// ---------------------------------------------------------------------------
// Egress lane: every provider request is dialled from the WARP tunnel's own
// IPv6 address, through a loopback CONNECT proxy. That is what makes a key
// rotation produce a genuinely different free-tier bucket: the /64 changes,
// not just the shared IPv4 the OS would otherwise pick.
// ---------------------------------------------------------------------------
let _arcV6 = "";
let _arcV6At = 0;
function _arcWarpV6(force) {
  const now = Date.now();
  if (!force && _arcV6 && now - _arcV6At < 1500) return _arcV6;
  let best = "";
  try {
    const ifs = _arcOs.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      const low = name.toLowerCase();
      const warpName = low.includes("cloudflare") || low.includes("warp");
      for (const a of ifs[name] || []) {
        if (a.internal) continue;
        const fam = String(a.family);
        if (fam !== "IPv6" && fam !== "6") continue;
        const addr = String(a.address || "").split("%")[0];
        if (!addr) continue;
        if (addr.toLowerCase().startsWith("2606:4700:110") || warpName) { best = addr; break; }
      }
      if (best) break;
    }
  } catch {}
  _arcV6 = best;
  _arcV6At = now;
  return best;
}
let _arcWarpLane = { at: 0, proxy: false, port: 0 };
function _arcWarpLaneInfo(bin, force) {
  const now = Date.now();
  if (!force && now - _arcWarpLane.at < 5000) return _arcWarpLane;
  let out = "";
  if (bin) out = _arcOutput(bin, "settings", 8000);
  const proxy = /Mode:\s*[^\r\n]*proxy/i.test(out) || /WarpProxy/i.test(out);
  let port = 0;
  const m = /WarpProxy[^\r\n]*port\s*(\d+)/i.exec(out);
  if (m) port = Number(m[1]) || 0;
  if (proxy && !port) port = 40000;
  _arcWarpLane = { at: now, proxy, port };
  return _arcWarpLane;
}
function _arcWarpProxyConnect(port, host, targetPort, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    let sock;
    try { sock = _arcNet.connect({ host: "127.0.0.1", port }); } catch (e) { reject(e); return; }
    let done = false;
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error("warp proxy timeout")), timeoutMs);
    function finish(err, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.removeListener("data", onData);
      if (err) {
        sock.removeListener("error", onError);
        sock.removeListener("close", onClose);
        try { sock.destroy(); } catch {}
        reject(err);
        return;
      }
      // Keep a drain listener on the handed-off socket: a peer reset after
      // CONNECT is normal and must never surface as an uncaught exception
      // before the caller attaches its own pipe handlers.
      sock.removeListener("error", onError);
      sock.removeListener("close", onClose);
      sock.on("error", () => { try { sock.destroy(); } catch {} });
      resolve(value);
    }
    function onError(err) { finish(err || new Error("warp proxy error")); }
    function onClose() { finish(new Error("warp proxy closed")); }
    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 32768) { finish(new Error("warp proxy header overflow")); return; }
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const head = buf.slice(0, idx).toString("latin1");
      if (!/^HTTP\/1\.[01]\s+2\d\d\b/.test(head)) { finish(new Error("warp proxy refused CONNECT")); return; }
      const rest = buf.slice(idx + 4);
      if (rest.length) { try { sock.unshift(rest); } catch {} }
      sock.setNoDelay(true);
      sock.setKeepAlive(true, 30000);
      finish(null, sock);
    }
    sock.on("data", onData);
    sock.once("error", onError);
    sock.once("close", onClose);
    sock.once("connect", () => {
      const hostText = String(host).includes(":") ? "[" + host + "]" : String(host);
      sock.write("CONNECT " + hostText + ":" + targetPort + " HTTP/1.1\r\nHost: " + hostText + ":" + targetPort + "\r\nProxy-Connection: keep-alive\r\n\r\n");
    });
  });
}
let _arcProxySrv = null;
let _arcProxyPort = 0;
let _arcProxyStarting = false;
const _arcProxyKeys = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
// Loopback ports this process owns: the fixed bridge lanes plus whichever
// port we actually bound. A loopback URL on any other port belongs to the
// user (Clash, mitmproxy, corp proxy) and is never cleared or overwritten.
const _arcOwnedPorts = new Set([31987, 31988, 31989]);
const _arcLoopbackHosts = ["127.0.0.1", "localhost", "::1"];
let _arcEnvBackup = null;
function _arcLoopbackProxyRe(value) {
  const m = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)\/?$/i.exec(String(value || "").trim());
  return !!(m && _arcOwnedPorts.has(Number(m[1])));
}
function _arcNoProxyList(value) {
  return String(value || "").split(",").map((s) => s.trim()).filter(Boolean);
}
function _arcNoProxyMerged(value) {
  const list = _arcNoProxyList(value);
  for (const h of _arcLoopbackHosts) {
    if (!list.some((v) => v.toLowerCase() === h)) list.push(h);
  }
  return list.join(",");
}
function _arcProxyLive() {
  return !!(_arcProxySrv && _arcProxyPort > 0 && _arcProxySrv.listening);
}
function _arcApplyProxyEnv() {
  if (!_arcProxyLive()) {
    _arcClearProxyEnv();
    return false;
  }
  const url = "http://127.0.0.1:" + _arcProxyPort;
  if (!_arcEnvBackup) _arcEnvBackup = {};
  const remember = (k) => {
    if (k in _arcEnvBackup) return;
    _arcEnvBackup[k] = Object.prototype.hasOwnProperty.call(process.env, k)
      ? { had: true, value: process.env[k] }
      : { had: false };
  };
  for (const k of _arcProxyKeys) {
    remember(k);
    process.env[k] = url;
  }
  for (const k of ["NO_PROXY", "no_proxy"]) {
    remember(k);
    process.env[k] = _arcNoProxyMerged(process.env[k]);
  }
  return true;
}
function _arcClearProxyEnv() {
  const backup = _arcEnvBackup;
  _arcEnvBackup = null;
  if (backup) {
    for (const [k, prev] of Object.entries(backup)) {
      if (prev && prev.had) process.env[k] = prev.value;
      else delete process.env[k];
    }
  }
  // Also drop stale values from a previous run that pointed at our ports.
  for (const k of _arcProxyKeys) {
    if (_arcLoopbackProxyRe(process.env[k])) delete process.env[k];
  }
  for (const k of ["NO_PROXY", "no_proxy"]) {
    if (process.env[k] === "127.0.0.1,localhost,::1") delete process.env[k];
  }
}
function _arcTcpConnect(opts, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    let sock;
    try { sock = _arcNet.connect(opts); } catch (e) { reject(e); return; }
    let done = false;
    const finish = (fn, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(val);
    };
    const timer = setTimeout(() => {
      try { sock.destroy(); } catch {}
      finish(reject, Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" }));
    }, timeoutMs);
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 30000);
    sock.once("connect", () => finish(resolve, sock));
    sock.once("error", (err) => finish(reject, err));
  });
}
function _arcDial(host, port) {
  // Prefer the WARP egress lane: its local HTTP proxy in WarpProxy/MASQUE mode,
  // otherwise the tunnel's IPv6 source. Fall back to a normal dial on failure
  // so a request never dies just because the lane is between rotations.
  return new Promise((resolve, reject) => {
    const direct = () => _arcTcpConnect({ host, port }).then(resolve, reject);
    const laneConn = _arcLaneConnect(host, port);
    if (laneConn) { laneConn.then(resolve, () => { _arcLaneClear(); direct(); }).catch(() => direct()); return; }
    const bin = _arcWarpCli();
    const lane = _arcWarpLaneInfo(bin, false);
    if (lane.proxy && lane.port > 0) {
      _arcWarpProxyConnect(lane.port, host, port)
        .then(resolve, () => { _arcWarpLaneInfo(bin, true); direct(); });
      return;
    }
    const v6 = _arcWarpV6(false);
    if (!v6) { direct(); return; }
    _arcDns.lookup(host, { family: 6 }, (err, addr) => {
      if (err || !addr) { direct(); return; }
      _arcTcpConnect({ host: addr, port, family: 6, localAddress: v6 })
        .then(resolve, () => direct());
    });
  });
}
function _arcStartEgressProxy() {
  if (_arcProxySrv) { _arcApplyProxyEnv(); return _arcProxyPort; }
  if (_arcProxyStarting) return _arcProxyPort;
  _arcProxyStarting = true;
  const srv = _arcHttp.createServer((req, res) => {
    // Plain HTTP through the bridge (NO_PROXY bypassed via absolute-form):
    // dial the target directly and pipe the bytes instead of 405.
    let done = false;
    const end = () => { if (!done) { done = true; try { res.destroy(); } catch {} } };
    res.on("error", end);
    req.on("error", end);
    let u = null;
    try { u = new URL(String(req.url || "")); } catch {}
    if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) {
      try { res.writeHead(400, { "content-type": "text/plain" }); res.end("bad proxy request"); } catch {}
      return;
    }
    const port = Number(u.port) || (u.protocol === "https:" ? 443 : 80);
    _arcDial(u.hostname, port).then((up) => {
      if (done) { try { up.destroy(); } catch {}; return; }
      up.on("error", end);
      up.on("close", end);
      const path = (u.pathname || "/") + (u.search || "");
      const lines = [req.method + " " + path + " HTTP/1.1"];
      const raw = req.rawHeaders || [];
      for (let i = 0; i < raw.length; i += 2) {
        const k = raw[i], v = raw[i + 1];
        if (/^(proxy-connection|connection|keep-alive)$/i.test(k)) continue;
        lines.push(k + ": " + v);
      }
      lines.push("Connection: close", "", "");
      try { up.write(lines.join("\r\n")); } catch { end(); return; }
      req.pipe(up);
      up.pipe(res);
    }).catch(end);
  });
  srv.on("connect", (req, client, head) => {
    const m = /^\[?([^\]\s]+)\]?:(\d+)$/.exec(String(req.url || ""));
    if (!m) { try { client.destroy(); } catch {}; return; }
    const host = m[1];
    const port = Number(m[2]) || 443;
    let closed = false;
    const drop = () => { if (closed) return; closed = true; try { client.destroy(); } catch {} };
    client.on("error", drop);
    (async () => {
      let up = null;
      try { up = await _arcDial(host, port); }
      catch { drop(); return; }
      if (closed) { try { up.destroy(); } catch {}; return; }
      try {
        client.write("HTTP/1.1 200 Connection Established\r\nProxy-Agent: Arcode\r\n\r\n");
        if (head && head.length) up.write(head);
        up.pipe(client);
        client.pipe(up);
        up.on("error", drop);
        up.on("close", drop);
        client.on("close", drop);
      } catch { drop(); }
    })();
  });
  // Permanent no-op handler keeps a late server error from becoming an
  // unhandled 'error' event; listen errors are still caught by onError below.
  srv.on("error", () => {});
  srv.on("close", () => {
    if (_arcProxySrv === srv) {
      _arcProxySrv = null;
      _arcProxyPort = 0;
      _arcClearProxyEnv();
      _arcServiceJson();
    }
  });
  // The listener is address-family agnostic: each CONNECT dial re-reads the
  // WARP IPv6 source, so it binds once and never closes on a lane change.
  const ports = [31987, 31988, 31989, 0];
  const listenNext = (i) => {
    if (i >= ports.length) { _arcProxyStarting = false; return; }
    const onError = () => {
      srv.removeListener("error", onError);
      setImmediate(() => listenNext(i + 1));
    };
    srv.once("error", onError);
    try {
      srv.listen(ports[i], "127.0.0.1", () => {
        srv.removeListener("error", onError);
        _arcProxyStarting = false;
        _arcProxySrv = srv;
        _arcProxyPort = srv.address().port;
        _arcOwnedPorts.add(_arcProxyPort);
        _arcApplyProxyEnv();
        _arcServiceJson();
      });
    } catch {
      srv.removeListener("error", onError);
      setImmediate(() => listenNext(i + 1));
    }
  };
  listenNext(0);
  return _arcProxyPort;
}
function _arcRestartEgressProxy() {
  _arcApplyProxyEnv();
  if (_arcProxyLive()) return _arcProxyPort;
  return _arcStartEgressProxy();
}

// ---------------------------------------------------------------------------
// Auto-continue: after a reset/restart, pick the chats that hit the wall and
// ask the CLI to continue them. No window focus, no synthetic keystrokes.
// ---------------------------------------------------------------------------
function _arcResumeFile() { return T.join(g.getPath("userData"), "arcode-resume.json"); }
function _arcSaveResume(sessions) {
  try { C(_arcResumeFile(), JSON.stringify({ at: Date.now(), sessions }), "utf8"); } catch {}
}
function _arcCliPath() {
  try {
    const names = process.platform === "win32"
      ? ["opencode-cli.exe", "opencode.exe"]
      : ["opencode-cli", "opencode"];
    const dirs = [
      T.join(g.getAppPath(), "resources"),
      ...(process.resourcesPath ? [process.resourcesPath] : []),
    ];
    for (const dir of dirs) for (const name of names) {
      const cli = T.join(dir, name);
      if (ae(cli)) return cli;
    }
    return null;
  } catch { return null; }
}
function _arcAutoResume() {
  let data = null;
  try { data = JSON.parse(y(_arcResumeFile(), "utf8")); } catch { return; }
  if (!data || !Array.isArray(data.sessions) || !data.sessions.length) return;
  if (Date.now() - Number(data.at || 0) > 15 * 60 * 1000) { try { S(_arcResumeFile(), { force: true }); } catch {}; return; }
  const cli = _arcCliPath();
  if (!cli) return;
  let home = "";
  try { home = g.getPath("home"); } catch {}
  let launched = 0;
  let total = 0;
  for (const sess of data.sessions.slice(0, 3)) {
    if (!sess || !sess.id) continue;
    total++;
    try {
      const cwd = sess.directory && ae(sess.directory) ? sess.directory : home;
      const child = _arcSpawn(cli, ["run", "--session", sess.id, "continue"], {
        cwd: cwd || undefined,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: process.env,
      });
      child.on("error", () => {});
      child.unref();
      launched++;
    } catch {}
  }
  // Only clear the queue once every requested continue actually launched;
  // a transient spawn failure keeps the queue for the next startup pass.
  if (launched > 0 && launched === total) {
    try { S(_arcResumeFile(), { force: true }); } catch {}
  }
}


function _arcAutoRestart() {
  // Same ending as the manual button: relaunch the app so the UI drops the
  // wall, then the startup resume pass continues the queued chats.
  if (process.env.OPENCODE_DESKTOP_TEST_ROOT) return;
  if (_arcRestarting) return;
  const _st = _arcReadState();
  if (Date.now() - Number(_st.lastAutoRestartAt || 0) < 120000) return;
  _arcRestarting = true;
  try { _st.lastAutoRestartAt = Date.now(); _arcWriteState(_st); } catch {}
  setTimeout(() => {
    _arcShutdownProxy();
    try { g.relaunch(); } catch {}
    try { g.quit(); } catch {}
  }, 1500);
}
let _arcRestarting = false;
function _arcShutdownProxy() {
  try { if (_arcKeepTimer) { clearInterval(_arcKeepTimer); _arcKeepTimer = null; } } catch {}
  try { if (_arcGuardTimer) { clearInterval(_arcGuardTimer); _arcGuardTimer = null; } } catch {}
  try { if (_arcAutoRetryTimer) { clearTimeout(_arcAutoRetryTimer); _arcAutoRetryTimer = null; } } catch {}
  try { if (_arcPauseRetryTimer) { clearTimeout(_arcPauseRetryTimer); _arcPauseRetryTimer = null; } } catch {}
  try { if (_arcWarpDirectChild || _arcWarpDirectLoad().pid) _arcWarpDirectStop(); } catch {}
  try {
    if (_arcTorChild) {
      try { process.kill(_arcTorChild.pid); } catch {}
      _arcTorChild = null;
    }
  } catch {}
  try { _arcLaneClear(); } catch {}
  try {
    if (_arcProxySrv) {
      const srv = _arcProxySrv;
      _arcProxySrv = null;
      _arcProxyPort = 0;
      try { srv.close(); } catch {}
    }
  } catch {}
  try { _arcClearProxyEnv(); } catch {}
  try { _arcServiceJson(); } catch {}
}

function _arcCoreDbPath() {
  const base = _arcDataHome();
  const local = T.join(base, "opencode", "opencode-local.db");
  if (ae(local)) return local;
  return T.join(base, "opencode", "opencode.db");
}
function _arcStuckRescue() {
  try {
    const dbPath = _arcCoreDbPath();
    if (!ae(dbPath)) return;
    const db = new ce(dbPath);
    try {
      const cutoff = Date.now() - 6 * 60 * 60 * 1000;
      const rows = db.prepare(
        "SELECT DISTINCT m.session_id AS sid FROM session_message AS m " +
        "JOIN session_v2 AS s ON s.id = m.session_id " +
        "WHERE s.time_archived IS NULL AND m.time_created >= ? " +
        "AND json_extract(m.data, '$.finish') = 'error' " +
        "AND (m.data LIKE '%FreeUsageLimitError%' OR m.data LIKE '%provider.free-limit%')"
      ).all(cutoff);
      const out = [];
      for (const r of rows) {
        let newest = null;
        try {
          newest = db.prepare(
            "SELECT json_extract(data, '$.finish') AS f FROM session_message WHERE session_id = ? ORDER BY time_created DESC LIMIT 1"
          ).get(r.sid);
        } catch {}
        if (!newest || newest.f !== "error") continue;
        let dir = "";
        try {
          const s = db.prepare("SELECT directory FROM session_v2 WHERE id = ?").get(r.sid);
          if (s && s.directory) dir = String(s.directory);
        } catch {}
        out.push({ id: String(r.sid), directory: dir });
      }
      if (out.length) _arcSaveResume(out);
    } finally {
      try { db.close(); } catch {}
    }
  } catch {}
}
// ---------------------------------------------------------------------------
// Bundled egress backends (Fenix parity). warp-cli remains the primary lane;
// these take over when it is missing, refuses to rotate, or the exit does
// not move: direct Cloudflare WARP through the bundled wireproxy with its own
// registration, the bundled Tor with NEWNYM, and the proxy pool from
// arcode-egress.json.
// ---------------------------------------------------------------------------
function _arcDepsFile(...parts) {
  const roots = [];
  try { roots.push(T.join(g.getAppPath(), "..", "deps")); } catch {}
  try { roots.push(T.join(g.getAppPath(), "deps")); } catch {}
  if (process.resourcesPath) {
    roots.push(T.join(process.resourcesPath, "deps"));
    roots.push(T.join(process.resourcesPath, "..", "deps"));
  }
  for (const r of roots) {
    const f = T.join(r, ...parts);
    try { if (ae(f)) return f; } catch {}
  }
  return "";
}
function _arcWireproxyExe() {
  return _arcDepsFile("wireproxy", process.platform === "win32" ? "wireproxy.exe" : "wireproxy");
}
function _arcTorExe() {
  return _arcDepsFile("tor", process.platform === "win32" ? "tor.exe" : "tor");
}
function _arcParseTraceText(txt) {
  const s = String(txt || "");
  const ipm = s.match(/^ip=(.+)$/m);
  if (!ipm) return null;
  const wm = s.match(/^warp=(.+)$/m);
  return { ip: ipm[1].trim(), warp: wm ? wm[1].trim().toLowerCase() : "" };
}
function _arcPortOpen(port, host = "127.0.0.1", timeout = 700) {
  return new Promise((resolve) => {
    let sock;
    try { sock = _arcNet.connect({ host, port }); } catch { resolve(false); return; }
    let done = false;
    const fin = (v) => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve(v); };
    sock.setTimeout(timeout, () => fin(false));
    sock.once("connect", () => fin(true));
    sock.once("error", () => fin(false));
  });
}
async function _arcFreePort(start) {
  for (let p = start; p < start + 64; p++) {
    if (!(await _arcPortOpen(p, "127.0.0.1", 300))) return p;
  }
  return 0;
}
function _arcSocksConnect(proxyHost, proxyPort, host, targetPort, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    let sock;
    try { sock = _arcNet.connect({ host: proxyHost, port: proxyPort }); } catch (e) { reject(e); return; }
    let done = false;
    let stage = 0;
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error("socks5 timeout")), timeoutMs);
    function finish(err, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.removeListener("data", onData);
      sock.removeListener("error", onError);
      sock.removeListener("close", onClose);
      if (err) { try { sock.destroy(); } catch {}; reject(err); return; }
      sock.on("error", () => { try { sock.destroy(); } catch {} });
      sock.setNoDelay(true);
      resolve(value);
    }
    function onError(e) { finish(e || new Error("socks5 error")); }
    function onClose() { finish(new Error("socks5 closed")); }
    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 8192) { finish(new Error("socks5 overflow")); return; }
      if (stage === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 5 || buf[1] !== 0) { finish(new Error("socks5 auth refused")); return; }
        buf = buf.slice(2);
        const h = Buffer.from(String(host), "utf8");
        stage = 1;
        sock.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([(targetPort >> 8) & 255, targetPort & 255])]));
        return;
      }
      if (buf.length < 4) return;
      if (buf[0] !== 5 || buf[1] !== 0) { finish(new Error("socks5 connect refused")); return; }
      const atyp = buf[3];
      let off = 4;
      if (atyp === 1) off += 4;
      else if (atyp === 4) off += 16;
      else if (atyp === 3) off += 1 + buf[4];
      else { finish(new Error("socks5 bad reply")); return; }
      off += 2;
      if (buf.length < off) return;
      buf = buf.slice(off);
      if (buf.length) { try { sock.unshift(buf); } catch {} }
      finish(null, sock);
    }
    sock.on("data", onData);
    sock.on("error", onError);
    sock.on("close", onClose);
    sock.once("connect", () => sock.write(Buffer.from([5, 1, 0])));
  });
}
function _arcHttpProxyConnect(proxyHost, proxyPort, host, targetPort, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    let sock;
    try { sock = _arcNet.connect({ host: proxyHost, port: proxyPort }); } catch (e) { reject(e); return; }
    let done = false;
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error("proxy timeout")), timeoutMs);
    function finish(err, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.removeListener("data", onData);
      sock.removeListener("error", onError);
      sock.removeListener("close", onClose);
      if (err) { try { sock.destroy(); } catch {}; reject(err); return; }
      sock.on("error", () => { try { sock.destroy(); } catch {} });
      sock.setNoDelay(true);
      resolve(value);
    }
    function onError(e) { finish(e || new Error("proxy error")); }
    function onClose() { finish(new Error("proxy closed")); }
    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > 32768) { finish(new Error("proxy header overflow")); return; }
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const head = buf.slice(0, idx).toString("latin1");
      if (!/^HTTP\/1\.[01]\s+2\d\d\b/.test(head)) { finish(new Error("proxy refused CONNECT")); return; }
      const rest = buf.slice(idx + 4);
      if (rest.length) { try { sock.unshift(rest); } catch {} }
      finish(null, sock);
    }
    sock.on("data", onData);
    sock.on("error", onError);
    sock.on("close", onClose);
    sock.once("connect", () => {
      const hostText = String(host).includes(":") ? "[" + host + "]" : String(host);
      sock.write("CONNECT " + hostText + ":" + targetPort + " HTTP/1.1\r\nHost: " + hostText + ":" + targetPort + "\r\nProxy-Connection: keep-alive\r\n\r\n");
    });
  });
}
function _arcSocksGet(proxyHost, proxyPort, host, targetPort, reqPath, timeout = 7000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => finish(null), timeout);
    _arcSocksConnect(proxyHost, proxyPort, host, targetPort, timeout).then((sock) => {
      let raw = Buffer.alloc(0);
      sock.on("data", (chunk) => {
        raw = Buffer.concat([raw, chunk]);
        if (raw.length > 262144) { try { sock.destroy(); } catch {}; finish(null); return; }
        const sep = raw.indexOf("\r\n\r\n");
        if (sep < 0) return;
        const head = raw.slice(0, sep).toString("latin1");
        const body = raw.slice(sep + 4).toString("utf8");
        const cl = /^content-length:\s*(\d+)/im.exec(head);
        if (cl && body.length < Number(cl[1])) return;
        try { sock.destroy(); } catch {}
        finish(body);
      });
      sock.on("error", () => finish(null));
      sock.on("close", () => { if (!settled) finish(raw.length ? raw.toString("utf8") : null); });
      sock.write("GET " + reqPath + " HTTP/1.1\r\nHost: " + host + "\r\nUser-Agent: Arcode-Engine\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n");
    }).catch(() => finish(null));
  });
}
async function _arcSocksTrace(proxyHost, proxyPort, timeout = 7000) {
  const txt = await _arcSocksGet(proxyHost, proxyPort, "cloudflare.com", 80, "/cdn-cgi/trace", timeout);
  return _arcParseTraceText(txt);
}
async function _arcHttpProxyTrace(host, port, timeout = 7000) {
  const body = await new Promise((resolve) => {
    let s;
    try { s = _arcNet.connect({ host, port }); } catch { resolve(null); return; }
    let done = false;
    const fin = (v) => { if (done) return; done = true; clearTimeout(timer); if (!v) { try { s.destroy(); } catch {} } resolve(v); };
    const timer = setTimeout(() => fin(null), timeout);
    let raw = Buffer.alloc(0);
    s.once("error", () => fin(null));
    s.once("connect", () => s.write("GET http://cloudflare.com/cdn-cgi/trace HTTP/1.1\r\nHost: cloudflare.com\r\nUser-Agent: Arcode-Engine\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n"));
    s.on("data", (d) => {
      if (done) return;
      raw = Buffer.concat([raw, d]);
      if (raw.length > 65536) { fin(null); return; }
      const idx = raw.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const head = raw.slice(0, idx).toString("latin1");
      const body = raw.slice(idx + 4).toString("utf8");
      const cl = /^content-length:\s*(\d+)/im.exec(head);
      if (cl && body.length < Number(cl[1])) return;
      fin(body);
      try { s.destroy(); } catch {}
    });
    s.on("close", () => fin(null));
  });
  return _arcParseTraceText(body);
}
let _arcLane = { kind: "", host: "", port: 0 };
function _arcLaneSet(kind, host, port, scheme) {
  _arcLane = { kind: scheme || "socks5", host, port, name: kind };
}
function _arcLaneClear() { _arcLane = { kind: "", host: "", port: 0 }; }
function _arcLaneConnect(host, port) {
  if (!_arcLane.host || !(_arcLane.port > 0)) return null;
  if (_arcLane.kind !== "socks5" && _arcLane.kind !== "http") return null;
  if (_arcLane.kind === "socks5") return _arcSocksConnect(_arcLane.host, _arcLane.port, host, port, 12000);
  return _arcHttpProxyConnect(_arcLane.host, _arcLane.port, host, port, 12000);
}

// --- WARP direct (bundled wireproxy, own Cloudflare registration) ----------
let _arcWarpDirectChild = null;
function _arcWarpDirectPaths() {
  const dir = g.getPath("userData");
  return {
    json: T.join(dir, "warp-direct.json"),
    conf: T.join(dir, "warp-direct.conf"),
    log: T.join(dir, "warp-direct.log"),
  };
}
function _arcWarpDirectLoad() {
  try { return JSON.parse(y(_arcWarpDirectPaths().json, "utf8")) || {}; } catch { return {}; }
}
function _arcWarpDirectSave(o) {
  try { C(_arcWarpDirectPaths().json, JSON.stringify(o, null, 2), "utf8"); } catch {}
}
async function _arcWarpDirectRegister() {
  const pair = _arcKeygen("x25519");
  const pub = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
  const priv = pair.privateKey.export({ type: "pkcs8", format: "der" }).subarray(-32).toString("base64");
  let res = null;
  try {
    res = await fetch("https://api.cloudflareclient.com/v0a2158/reg", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Client-Version": "a-6.10-2158",
        "User-Agent": "okhttp/3.12.1",
        Accept: "application/json",
      },
      body: JSON.stringify({
        key: pub,
        install_id: "",
        fcm_token: "",
        tos: new Date().toISOString(),
        model: "PC",
        serial_number: "",
        locale: "en_US",
      }),
    });
  } catch {
    throw new Error("Cloudflare did not answer the WARP handshake");
  }
  if (!res.ok) throw new Error("Cloudflare refused the WARP registration (HTTP " + res.status + ")");
  let j = null;
  try { j = await res.json(); } catch {}
  const peer = j && j.config && j.config.peers && j.config.peers[0];
  const addrs = (j && j.config && j.config.interface && j.config.interface.addresses) || {};
  if (!peer || !peer.public_key || !addrs.v4) throw new Error("Cloudflare did not answer the WARP handshake");
  const epHost = String((peer.endpoint && peer.endpoint.host) || "engage.cloudflareclient.com:2408");
  return {
    id: String(j.id || ""),
    privateKey: priv,
    peerKey: String(peer.public_key),
    endpoint: /:\d+$/.test(epHost) ? epHost : epHost + ":2408",
    v4: String(addrs.v4),
    v6: String(addrs.v6 || ""),
  };
}
function _arcWarpDirectConf(reg, port) {
  const lines = [
    "[Interface]",
    "PrivateKey = " + reg.privateKey,
    "Address = " + reg.v4 + "/32",
  ];
  if (reg.v6) lines.push("Address = " + reg.v6 + "/128");
  lines.push(
    "DNS = 1.1.1.1, 1.0.0.1",
    "MTU = 1280",
    "",
    "[Peer]",
    "PublicKey = " + reg.peerKey,
    "Endpoint = " + reg.endpoint,
    "AllowedIPs = 0.0.0.0/0, ::/0",
    "PersistentKeepalive = 25",
    "",
    "[Socks5]",
    "BindAddress = 127.0.0.1:" + port,
    ""
  );
  return lines.join("\n");
}
function _arcWarpDirectStop() {
  const cur = _arcWarpDirectLoad();
  if (cur.pid) {
    try { process.kill(Number(cur.pid)); } catch {}
    delete cur.pid;
    _arcWarpDirectSave(cur);
  }
  if (_arcWarpDirectChild) {
    try { process.kill(_arcWarpDirectChild.pid); } catch {}
    _arcWarpDirectChild = null;
  }
}
async function _arcWarpDirectStart(reg) {
  const exe = _arcWireproxyExe();
  if (!exe) throw new Error("The WARP tunnel (wireproxy) is missing from this build.");
  const paths = _arcWarpDirectPaths();
  const wanted = 25344;
  if (await _arcPortOpen(wanted, "127.0.0.1", 300)) {
    throw new Error("Port " + wanted + " is used by another program (another copy of this app?). Close it or pick another mode.");
  }
  const port = (await _arcFreePort(wanted)) || 0;
  if (!port) throw new Error("The WARP tunnel could not start.");
  try { C(paths.conf, _arcWarpDirectConf(reg, port), "utf8"); } catch { throw new Error("The WARP tunnel could not start."); }
  let fd = -1;
  try { fd = _arcOpen(paths.log, "w"); } catch {}
  let child = null;
  try {
    child = _arcSpawn(exe, ["-c", paths.conf], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", fd >= 0 ? fd : "ignore", fd >= 0 ? fd : "ignore"],
    });
  } catch { child = null; }
  try { if (fd >= 0) _arcClose(fd); } catch {}
  if (!child) throw new Error("The WARP tunnel could not start.");
  child.unref();
  _arcWarpDirectChild = child;
  let exited = false;
  child.once("exit", () => { exited = true; });
  let open = false;
  for (let i = 0; i < 40; i++) {
    await _arcSleep(250);
    if (exited) throw new Error("The WARP tunnel stopped as soon as it started");
    if (await _arcPortOpen(port, "127.0.0.1", 400)) { open = true; break; }
  }
  if (!open) {
    try { child.kill(); } catch {}
    throw new Error("The WARP tunnel did not answer in time: wireproxy never opened 127.0.0.1:" + port);
  }
  let tr = null;
  for (let i = 0; i < 12; i++) {
    tr = await _arcSocksTrace("127.0.0.1", port, 5000);
    if (tr && tr.ip && /^(on|plus)$/.test(tr.warp || "")) break;
    await _arcSleep(600);
  }
  if (!tr || !tr.ip) {
    try { child.kill(); } catch {}
    throw new Error("The WARP tunnel did not answer in time: no trace through 127.0.0.1:" + port);
  }
  if (!/^(on|plus)$/.test(tr.warp || "")) {
    try { child.kill(); } catch {}
    throw new Error("Cloudflare did not answer the WARP handshake");
  }
  return { port, trace: tr, pid: child.pid };
}
async function _arcWarpDirectRotate(state, oldIp) {
  _arcWarpDirectStop();
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const reg = await _arcWarpDirectRegister();
      const up = await _arcWarpDirectStart(reg);
      _arcWarpDirectSave({
        id: reg.id, privateKey: reg.privateKey, peerKey: reg.peerKey, endpoint: reg.endpoint,
        v4: reg.v4, v6: reg.v6, port: up.port, pid: up.pid, at: Date.now(),
      });
      const oldKey = _arcKey(oldIp);
      const key = _arcKey(up.trace.ip);
      if (!oldKey || key !== oldKey) {
        _arcLaneSet("warp-direct", "127.0.0.1", up.port, "socks5");
        return up.trace;
      }
      lastErr = new Error("ip_unchanged: network identity could not be changed");
    } catch (e) { lastErr = e; }
    _arcWarpDirectStop();
  }
  throw lastErr || new Error("The WARP tunnel could not start.");
}
async function _arcLaneRestore() {
  const cur = _arcWarpDirectLoad();
  if (cur.pid && cur.port && (await _arcPortOpen(Number(cur.port), "127.0.0.1", 500))) {
    _arcLaneSet("warp-direct", "127.0.0.1", Number(cur.port), "socks5");
    return true;
  }
  return false;
}

// --- Tor (bundled binary, NEWNYM) ------------------------------------------
let _arcTorChild = null;
function _arcTorPaths() {
  const home = process.platform === "win32"
    ? T.join(process.env.LOCALAPPDATA || w(), "arcode-rotate", "tor")
    : T.join(process.env.XDG_STATE_HOME || T.join(se(), ".local", "state"), "arcode-rotate", "tor");
  const exe = _arcTorExe();
  return {
    home, exe,
    geoip: exe ? T.join(T.dirname(exe), "geoip") : "",
    data: T.join(home, "data"),
    rc: T.join(home, "torrc"),
    cookie: T.join(home, "data", "control_auth_cookie"),
    log: T.join(home, "tor.log"),
    out: T.join(home, "tor.out.log"),
    err: T.join(home, "tor.err.log"),
    socksPort: 9050,
    controlPort: 9051,
  };
}
function _arcTorCmd(port, cmd, timeout = 8000) {
  return new Promise((resolve) => {
    let sock = null;
    let buf = "";
    let settled = false;
    const fin = (v) => { if (settled) return; settled = true; clearTimeout(timer); if (sock) { try { sock.destroy(); } catch {} } resolve(v); };
    const timer = setTimeout(() => fin(""), timeout);
    try { sock = _arcNet.connect({ host: "127.0.0.1", port }); } catch { fin(""); return; }
    sock.on("error", () => fin(""));
    sock.on("connect", () => sock.write(cmd + "\r\n"));
    sock.on("data", (c) => {
      buf += c.toString("utf8");
      if (buf.length > 8192) { fin(buf); return; }
      const lines = buf.split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1] || "";
      if (/^250 /.test(last)) fin(buf);
    });
  });
}
async function _arcTorEnsure() {
  const tor = _arcTorPaths();
  if (!tor.exe) throw new Error("tor.exe not found: restore the bundled app/deps/tor folder");
  if (await _arcPortOpen(tor.socksPort, "127.0.0.1", 500) && await _arcPortOpen(tor.controlPort, "127.0.0.1", 500)) return tor;
  try {
    oe(tor.data, { recursive: true });
    const lines = [
      "SocksPort 127.0.0.1:" + tor.socksPort,
      "ControlPort 127.0.0.1:" + tor.controlPort,
      "CookieAuthentication 1",
      "DataDirectory " + tor.data,
      "Log notice file " + tor.log,
      "ClientOnly 1",
      "AvoidDiskWrites 1",
    ];
    if (tor.geoip && ae(tor.geoip)) lines.push("GeoIPFile " + tor.geoip);
    if (tor.geoip && ae(T.join(T.dirname(tor.geoip), "geoip6"))) lines.push("GeoIPv6File " + T.join(T.dirname(tor.geoip), "geoip6"));
    C(tor.rc, lines.join("\n") + "\n", "utf8");
  } catch { throw new Error("Tor could not start."); }
  let outFd = -1;
  let errFd = -1;
  try { outFd = _arcOpen(tor.out, "w"); } catch {}
  try { errFd = _arcOpen(tor.err, "w"); } catch {}
  let child = null;
  try {
    child = _arcSpawn(tor.exe, ["-f", tor.rc], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", outFd >= 0 ? outFd : "ignore", errFd >= 0 ? errFd : "ignore"],
    });
  } catch { child = null; }
  try { if (outFd >= 0) _arcClose(outFd); } catch {}
  try { if (errFd >= 0) _arcClose(errFd); } catch {}
  if (!child) throw new Error("Tor could not start.");
  child.unref();
  _arcTorChild = child;
  let down = false;
  child.once("exit", () => { down = true; });
  for (let i = 0; i < 120; i++) {
    await _arcSleep(500);
    if (await _arcPortOpen(tor.socksPort, "127.0.0.1", 400) && await _arcPortOpen(tor.controlPort, "127.0.0.1", 400)) return tor;
    if (down) throw new Error("Tor exited before opening its ports");
  }
  try { child.kill(); } catch {}
  throw new Error("Tor did not open its SOCKS and control ports within 60s");
}
async function _arcTorRotate(state, oldIp) {
  const tor = await _arcTorEnsure();
  let cookie = "";
  try { cookie = y(tor.cookie).toString("hex"); } catch {}
  if (cookie) await _arcTorCmd(tor.controlPort, "AUTHENTICATE " + cookie);
  await _arcTorCmd(tor.controlPort, "SIGNAL NEWNYM");
  const oldKey = _arcKey(oldIp);
  for (let i = 0; i < 10; i++) {
    await _arcSleep(1200);
    const tr = await _arcSocksTrace("127.0.0.1", tor.socksPort, 6000);
    if (!tr || !tr.ip) continue;
    const key = _arcKey(tr.ip);
    if (oldKey && key === oldKey) continue;
    if (oldIp && tr.ip === oldIp) continue;
    _arcLaneSet("tor", "127.0.0.1", tor.socksPort, "socks5");
    return tr;
  }
  throw new Error("Tor exit did not change");
}

// --- Proxy pool (arcode-egress.json) ---------------------------------------
function _arcPoolConfigPaths() {
  const out = [];
  try { out.push(T.join(g.getPath("userData"), "opencode", "arcode-egress.json")); } catch {}
  try { out.push(T.join(_arcStateHome(), "opencode", "arcode-egress.json")); } catch {}
  try { out.push(T.join(_arcConfigHome(), "opencode", "arcode-egress.json")); } catch {}
  return out;
}
function _arcPoolLoad() {
  for (const f of _arcPoolConfigPaths()) {
    try { if (ae(f)) return { file: f, cfg: JSON.parse(y(f, "utf8")) || {} }; } catch {}
  }
  return { file: "", cfg: {} };
}
function _arcPoolSave(file, cfg) {
  if (!file) return;
  try { C(file, JSON.stringify(cfg, null, 2) + "\n", "utf8"); } catch {}
}
function _arcProxyParts(url) {
  try {
    const u = new URL(String(url));
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const port = Number(u.port) || (u.protocol === "https:" ? 443 : u.protocol.startsWith("socks") ? 1080 : 80);
    return { scheme: u.protocol.replace(/:$/, ""), host, port };
  } catch { return null; }
}
async function _arcProxyPoolRotate(state, oldIp) {
  const { file, cfg } = _arcPoolLoad();
  const list = Array.isArray(cfg.proxies) ? cfg.proxies.filter((p) => p && p.enabled !== false && p.url) : [];
  if (!list.length) throw new Error("No proxy (NONE). Add SOCKS5 servers in Settings Advanced first.");
  const start = Number(cfg.activeProxyIndex ?? 0);
  const oldKey = _arcKey(oldIp);
  for (let step = 1; step <= list.length; step++) {
    const idx = (start + step) % list.length;
    const parts = _arcProxyParts(list[idx].url);
    if (!parts) continue;
    let tr = null;
    try {
      if (/^socks/.test(parts.scheme)) tr = await _arcSocksTrace(parts.host, parts.port, 7000);
      else tr = await _arcHttpProxyTrace(parts.host, parts.port, 7000);
    } catch { tr = null; }
    if (!tr || !tr.ip) continue;
    const key = _arcKey(tr.ip);
    if (oldKey && key === oldKey) continue;
    if (oldIp && tr.ip === oldIp) continue;
    cfg.activeProxyIndex = idx;
    _arcPoolSave(file, cfg);
    const scheme = /^socks/.test(parts.scheme) ? "socks5" : "http";
    _arcLaneSet("proxy-pool", parts.host, parts.port, scheme);
    return tr;
  }
  throw new Error("All configured proxies failed the IP trace");
}

// Auto-rotate pause guard: 10 rotations in a row, then wait 3 minutes.
let _arcRotateAuto = false;
function _arcRotateGuardCheck(state) {
  const now = Date.now();
  const gd = state.rotateGuard && typeof state.rotateGuard === "object" ? state.rotateGuard : { count: 0, pausedUntil: 0, lastAt: 0 };
  if (gd.pausedUntil && now < Number(gd.pausedUntil)) {
    state.rotateGuard = gd;
    return { paused: true, retryAt: Number(gd.pausedUntil) };
  }
  if (gd.pausedUntil && now >= Number(gd.pausedUntil)) { gd.pausedUntil = 0; gd.count = 0; }
  if (now - Number(gd.lastAt || 0) > 15 * 60 * 1000) gd.count = 0;
  gd.lastAt = now;
  gd.count = Number(gd.count || 0) + 1;
  if (gd.count > 10) {
    gd.pausedUntil = now + 3 * 60 * 1000;
    gd.count = 0;
    state.rotateGuard = gd;
    _arcWriteState(state);
    return { paused: true, retryAt: gd.pausedUntil };
  }
  state.rotateGuard = gd;
  _arcWriteState(state);
  return { paused: false, retryAt: 0 };
}
// Ordered failover across the bundled lanes: WARP-direct -> proxy pool -> Tor.
// Each lane returns its trace object; this wrapper records the hop once.
async function _arcRotateFallbacks(state, firstErr) {
  const oldIp = (await _arcEgressTrace(6000)).ip || "";
  const errors = [];
  if (firstErr) errors.push(firstErr);
  const done = (method, tr) => {
    state.hops = Number(state.hops || 0) + 1;
    state.current = tr.ip;
    state.lastHop = Date.now();
    state.method = method;
    _arcWriteState(state);
    return { ok: true, oldIp, newIp: tr.ip, hops: state.hops, method };
  };
  try {
    const tr = await _arcWarpDirectRotate(state, oldIp);
    if (tr && tr.ip) return done("warp-direct", tr);
  } catch (e) { errors.push(String(e && e.message ? e.message : e)); }
  try {
    const tr = await _arcProxyPoolRotate(state, oldIp);
    if (tr && tr.ip) return done("proxy-pool", tr);
  } catch (e) { errors.push(String(e && e.message ? e.message : e)); }
  try {
    const tr = await _arcTorRotate(state, oldIp);
    if (tr && tr.ip) return done("tor", tr);
  } catch (e) { errors.push(String(e && e.message ? e.message : e)); }
  return { ok: false, oldIp, newIp: "", error: errors.join("; ") };
}

function _arcWarpCli() {
  const env = process.env;
  if (process.platform !== "win32") {
    for (const p of ["/usr/bin/warp-cli", "/usr/local/bin/warp-cli", "/snap/bin/warp-cli", "/opt/cloudflare-warp/bin/warp-cli"]) {
      try { if (ae(p)) return p; } catch {}
    }
    return null;
  }
  const cands = [
    T.join(env.ProgramFiles || "C:\\Program Files", "Cloudflare", "Cloudflare WARP", "warp-cli.exe"),
    T.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Cloudflare", "Cloudflare WARP", "warp-cli.exe"),
    T.join(env.LOCALAPPDATA || "", "Cloudflare", "Cloudflare WARP", "warp-cli.exe"),
  ];
  for (const c of cands) {
    try { if (ae(c)) return c; } catch {}
  }
  try {
    const out = _execSync("where warp-cli.exe", { encoding: "utf8", timeout: 5000, windowsHide: true });
    const first = out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0];
    if (first) return first;
  } catch {}
  return null;
}
function _arcRun(bin, args, timeout = 20000) {
  try {
    _execSync(`"${bin}" --accept-tos ${args}`, { stdio: "ignore", timeout, windowsHide: true });
    return true;
  } catch { return false; }
}
function _arcOutput(bin, args, timeout = 10000) {
  try {
    return _execSync(`"${bin}" --accept-tos ${args}`, { encoding: "utf8", timeout, windowsHide: true });
  } catch (e) {
    return e && e.stdout ? String(e.stdout) : "";
  }
}
// Newer clients only accept the enum spelling "WireGuard"; older ones only
// accept lowercase "wireguard". Both are tried while disconnected.
function _arcEnsureWireGuard(bin) {
  const lane = _arcWarpLaneInfo(bin, true);
  if (lane.proxy && lane.port > 0) return true;
  const active = (s) => /WARP tunnel protocol:\s*WireGuard/i.test(String(s || ""));
  if (active(_arcOutput(bin, "settings"))) return true;
  // Only touch the protocol while disconnected so a live tunnel is never
  // dropped, and never rewrite the user's operating mode (tunnel/proxy).
  const wasUp = /Connected/i.test(_arcOutput(bin, "status", 8000)) && !/Disconnected/i.test(_arcOutput(bin, "status", 8000));
  if (wasUp) _arcRun(bin, "disconnect", 10000);
  if (!_arcRun(bin, "tunnel protocol set WireGuard", 10000)) {
    _arcRun(bin, "tunnel protocol set wireguard", 10000);
  }
  if (wasUp) _arcRun(bin, "connect", 15000);
  return active(_arcOutput(bin, "settings"));
}
function _arcSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function _arcProxyGet(proxyPort, host, targetPort, reqPath, timeout) {
  return new Promise((resolve) => {
    let sock = null;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sock) { try { sock.destroy(); } catch {} }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeout);
    try { sock = _arcNet.connect({ host: "127.0.0.1", port: proxyPort }); } catch { finish(null); return; }
    let raw = Buffer.alloc(0);
    sock.on("data", (chunk) => {
      raw = Buffer.concat([raw, chunk]);
      if (raw.length > 262144) { finish(null); return; }
      const sep = raw.indexOf("\r\n\r\n");
      if (sep < 0) return;
      const head = raw.slice(0, sep).toString("latin1");
      let body = raw.slice(sep + 4);
      if (/^transfer-encoding:\s*chunked/im.test(head)) {
        const out = [];
        let off = 0;
        for (;;) {
          const lineEnd = body.indexOf("\r\n", off);
          if (lineEnd < 0) return;
          const size = parseInt(body.slice(off, lineEnd).toString("latin1").split(";")[0], 16);
          if (!Number.isFinite(size)) return;
          if (size === 0) { finish(Buffer.concat(out).toString("utf8")); return; }
          if (body.length < lineEnd + 2 + size + 2) return;
          out.push(body.slice(lineEnd + 2, lineEnd + 2 + size));
          off = lineEnd + 2 + size + 2;
        }
      }
      const cl = /^content-length:\s*(\d+)/im.exec(head);
      if (cl && body.length < Number(cl[1])) return;
      finish(body.toString("utf8"));
    });
    sock.on("error", () => finish(null));
    sock.on("timeout", () => finish(null));
    sock.setTimeout(timeout);
    sock.on("connect", () => {
      // WarpProxy accepts absolute-form HTTP GET on port 80 directly; CONNECT
      // to a plain port is not routed and just stalls until timeout.
      const hostText = String(host).includes(":") ? "[" + host + "]" : String(host);
      const target = "http://" + hostText + (targetPort === 80 ? "" : ":" + targetPort) + reqPath;
      sock.write("GET " + target + " HTTP/1.1\r\nHost: " + hostText + "\r\nUser-Agent: Arcode-Engine\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n");
    });
  });
}
async function _arcEgressTrace(timeout = 6000) {
  const targets = [
    { proxy: true, host: "cloudflare.com", port: 443, path: "/cdn-cgi/trace" },
    { proxy: false, host: "cloudflare.com", port: 443, path: "/cdn-cgi/trace" },
    { proxy: false, host: "1.1.1.1", port: 443, path: "/cdn-cgi/trace" },
  ];
  const parse = (txt) => {
    const s = String(txt || "");
    const ipm = s.match(/^ip=(.+)$/m);
    if (!ipm) return null;
    const wm = s.match(/^warp=(.+)$/m);
    return { ip: ipm[1].trim(), warp: wm ? wm[1].trim().toLowerCase() : "" };
  };
  if (_arcLane && _arcLane.port > 0 && _arcLane.host) {
    const tr = _arcLane.kind === "socks5"
      ? await _arcSocksTrace(_arcLane.host, _arcLane.port, Math.min(timeout, 5000))
      : await _arcHttpProxyTrace(_arcLane.host, _arcLane.port, Math.min(timeout, 5000));
    if (tr && tr.ip) return tr;
  }
  const lane = _arcWarpLaneInfo(_arcWarpCli(), false);
  if (lane.proxy && lane.port > 0) {
    const txt = await _arcProxyGet(lane.port, "cloudflare.com", 80, "/cdn-cgi/trace", Math.min(timeout, 5000));
    const parsed = parse(txt);
    if (parsed && parsed.ip) return parsed;
  }
  let https = null;
  try { https = await import("node:https"); } catch { return { ip: "", warp: "" }; }
  for (const t of targets) {
    if (t.proxy) continue;
    const url = "https://" + t.host + t.path;
    const result = await new Promise((resolve) => {
      let settled = false;
      const settle = (v) => { if (!settled) { settled = true; resolve(v); } };
      const req = https.get(url, { timeout, headers: { "cache-control": "no-cache" } }, (r) => {
        let d = "";
        r.on("data", (c) => (d += c));
        r.on("end", () => settle(parse(d)));
        // A reset mid-body emits on the response stream, not the request.
        r.on("error", () => settle(null));
        r.on("aborted", () => settle(null));
      });
      req.on("error", () => settle(null));
      req.on("timeout", () => { req.destroy(); settle(null); });
    });
    if (result) return result;
  }
  return { ip: "", warp: "" };
}
async function _arcEgressIp(timeout = 6000) {
  return (await _arcEgressTrace(timeout)).ip;
}
function _arcPauseKeeper() {
  if (!process.env.LOCALAPPDATA) return null;
  const pauseFile = T.join(process.env.LOCALAPPDATA || "", "opencode-unlimited", "keeper.pause");
  try {
    oe(T.dirname(pauseFile), { recursive: true });
    C(pauseFile, JSON.stringify({ until: Math.floor(Date.now() / 1000) + 300, reason: "desktop-toolbar", pid: process.pid }), "utf8");
    return pauseFile;
  } catch { return null; }
}
function _arcResumeKeeper(pauseFile) {
  if (!pauseFile) return;
  try { S(pauseFile, { force: true }); } catch {}
}
let _arcRotatePromise = null;
function _arcRotateWarp() {
  if (_arcRotatePromise) return _arcRotatePromise;
  _arcRotating = true;
  _arcRotatePromise = _arcRotateWarpInner()
    .catch((e) => ({ ok: false, error: e && e.message ? e.message : String(e) }))
    .finally(() => {
      _arcRotating = false;
      _arcRotatePromise = null;
    });
  return _arcRotatePromise;
}
async function _arcRotateWarpInner() {
  const state = _arcReadState();
  if (_arcRotateAuto) {
    const gate = _arcRotateGuardCheck(state);
    if (gate.paused) {
      return { ok: false, paused: true, retryAt: gate.retryAt, error: "auto-rotate paused: 10 rotations in a row, it tries again in 3 minutes" };
    }
  }
  const pauseFile = _arcPauseKeeper();
  try {
    let firstErr = "";
    const bin = _arcWarpCli();
    if (bin) {
      const r = await _arcRotateWarpCliInner();
      if (r && r.ok) return r;
      firstErr = (r && r.error) || "warp-cli rotation failed";
    } else {
      firstErr = "warp-cli.exe not found";
    }
    const r = await _arcRotateFallbacks(state, firstErr);
    if (r && r.ok) {
      state.lastMethod = r.method || "";
      state.lastError = "";
      _arcWriteState(state);
      return r;
    }
    state.lastError = r.error || "";
    state.lastMessage = "no working address yet; waiting chats stay paused, trying again in 3 minutes";
    _arcWriteState(state);
    return r;
  } finally {
    _arcResumeKeeper(pauseFile);
  }
}
async function _arcRotateWarpCliInner() {
  const bin = _arcWarpCli();
  if (!bin) return { ok: false, error: "warp-cli.exe not found" };

  const state = _arcReadState();
  state.blacklist = Array.isArray(state.blacklist) ? state.blacklist.filter(Boolean).slice(-200) : [];
  state.hops = Number(state.hops || 0);

  let baseline = await _arcEgressTrace(8000);
  {
    let status = "";
    try {
      status = _execSync(`"${bin}" --accept-tos status`, { encoding: "utf8", timeout: 10000, windowsHide: true });
    } catch {}
    if (!/Connected/i.test(status) || /Disconnected/i.test(status)) {
      _arcRun(bin, "connect", 15000);
      for (let i = 0; i < 8; i++) {
        await _arcSleep(1500);
        try {
          status = _execSync(`"${bin}" --accept-tos status`, { encoding: "utf8", timeout: 8000, windowsHide: true });
        } catch {}
        if (/Connected/i.test(status) && !/Disconnected/i.test(status)) break;
      }
    }
    _arcEnsureWireGuard(bin);
    _arcRun(bin, "connect", 15000);

    // Only traffic that actually leaves through WARP (warp=on) counts. While
    // WARP is reconnecting, the trace can briefly show the ISP address; that
    // must never be mistaken for a new identity.
    const warpOn = (t) => !!t && /^(on|plus)$/i.test(String(t.warp || ""));
    if (!baseline.ip || !warpOn(baseline)) {
      for (let i = 0; i < 10; i++) {
        await _arcSleep(1400);
        const t = await _arcEgressTrace(5000);
        if (t.ip && warpOn(t)) { baseline = t; break; }
      }
    }
    const oldIp = baseline.ip || "";
    const oldKey = _arcKey(oldIp);
    const avoid = new Set(state.blacklist.map(_arcKey).filter(Boolean));
    if (oldKey) avoid.add(oldKey);

    const accept = (t) => {
      if (!t || !t.ip || !warpOn(t)) return false;
      const key = _arcKey(t.ip);
      if (!key) return false;
      if (oldKey && key === oldKey) return false;
      if (oldIp && t.ip === oldIp) return false;
      return true;
    };
    const success = (t) => {
      const key = _arcKey(t.ip);
      state.hops += 1;
      state.current = t.ip;
      state.lastHop = Date.now();
      state.blacklist = [...state.blacklist, oldKey || key].filter(Boolean).slice(-200);
      _arcWriteState(state);
      return { ok: true, oldIp, newIp: t.ip, hops: state.hops };
    };
    const pollNewExit = async (rounds) => {
      for (let i = 0; i < rounds; i++) {
        await _arcSleep(1200);
        const t = await _arcEgressTrace(5000);
        if (accept(t)) return t;
      }
      return null;
    };

    // Primary hop: rotate tunnel keys on the current registration. This is
    // the fast path on current warp-cli builds — the tunnel reconnects with a
    // fresh IPv6 /64, and the trace changes within a few seconds.
    for (let attempt = 0; attempt < 3; attempt++) {
      _arcEnsureWireGuard(bin);
      _arcRun(bin, "tunnel rotate-keys", 15000);
      _arcRun(bin, "connect", 15000);
      const hit = await pollNewExit(14);
      if (hit) return success(hit);
      // Reconnect between attempts in case the tunnel stayed on the old edge.
      _arcRun(bin, "disconnect", 10000);
      await _arcSleep(700);
      _arcRun(bin, "connect", 15000);
    }

    // Second path: renew the WARP registration so Cloudflare assigns a fresh
    // device identity and exit address. This is slower and needs a full
    // reconnect, so it runs only when key rotation did not move the exit.
    for (let attempt = 0; attempt < 2; attempt++) {
      _arcRun(bin, "disconnect", 10000);
      _arcRun(bin, "registration delete", 15000);
      await _arcSleep(900);
      let created = _arcRun(bin, "registration new", 30000);
      if (!created) created = _arcRun(bin, "register", 30000);
      if (!created) { await _arcSleep(1200); continue; }
      _arcEnsureWireGuard(bin);
      _arcRun(bin, "connect", 15000);
      const hit = await pollNewExit(14);
      if (hit) return success(hit);
    }

    // A failed rotation must leave WARP connected rather than stranding the
    // CLI without a route.
    _arcEnsureWireGuard(bin);
    _arcRun(bin, "connect", 15000);
    const after = await _arcEgressTrace(5000);
    return { ok: false, oldIp, newIp: after.ip || "", error: "ip_unchanged: network identity could not be changed" };
  }
}
function _arcDisableExternalGuard() {
  if (process.platform !== "win32") return;
  // The custom bar owns auto-rotation; stop the standalone guard so the two
  // never rotate the tunnel on top of each other.
  for (const t of ["OpencodeUnlimited-Guard", "OpencodeUnlimitedGuard", "OpencodeUnlimitedHop", "OpencodeUnlimitedProxy", "OpencodeUnlimited"]) {
    try { _execSync('schtasks /Change /TN "' + t + '" /DISABLE', { stdio: "ignore", timeout: 6000, windowsHide: true }); } catch {}
    try { _execSync('schtasks /End /TN "' + t + '"', { stdio: "ignore", timeout: 6000, windowsHide: true }); } catch {}
  }
}

function _arcServiceStateFiles() {
  const out = [];
  try { out.push(T.join(g.getPath("userData"), "opencode", "service-local.json")); } catch {}
  try { out.push(T.join(g.getPath("userData"), "opencode", "service.json")); } catch {}
  try { out.push(_arcServiceStateFile()); } catch {}
  return out.filter((f, i) => out.indexOf(f) === i);
}

function _arcRemoveServiceState() {
  if (process.env.OPENCODE_DESKTOP_TEST_ROOT) return false;
  let removed = false;
  for (const file of _arcServiceStateFiles()) {
    if (!ae(file)) continue;
    try { S(file, { force: true }); removed = true; } catch {}
  }
  return removed;
}

function _arcProcCmdline(pid) {
  if (process.platform !== "linux") return null;
  try { return y(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean); } catch { return null; }
}

function _arcWinProcName(pid) {
  if (process.platform !== "win32") return null;
  try {
    const out = _execSync(`tasklist /FI "PID eq ${Number(pid)}" /FO CSV /NH`, { encoding: "utf8", timeout: 8000, windowsHide: true });
    const m = /^"([^"]+)","(\d+)"/m.exec(out);
    return m ? m[1] : null;
  } catch { return null; }
}

function _arcStopRecordedService() {
  // Stop only the service process Arcode itself recorded in service.json.
  // The old Windows path ran taskkill /IM opencode-cli.exe, which killed
  // every CLI on the box (including unrelated sessions) every time the auto
  // guard fired, so the app/session looked like it crashed by itself.
  for (const file of _arcServiceStateFiles()) {
    if (!ae(file)) continue;
    let st = null;
    try { st = JSON.parse(y(file, "utf8")); } catch { continue; }
    const pid = st && st.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) continue;
    let loopback = false;
    try {
      const host = new URL(st.url).hostname;
      loopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
    } catch {}
    if (!loopback) continue;
    if (!_arcAlive(pid)) continue;
    if (process.platform === "win32") {
      const name = _arcWinProcName(pid);
      if (!name || !/^(opencode-cli|opencode|electron|node)\.exe$/i.test(name)) continue;
      try {
        _execSync(`taskkill /PID ${pid} /T /F`, { stdio: "ignore", timeout: 10000, windowsHide: true });
        return { stopped: true, pid, reason: "taskkill", file };
      } catch { continue; }
    }
    if (process.platform === "linux") {
      // A reused pid must not be mistaken for our bridge; Linux exposes argv here.
      const parts = _arcProcCmdline(pid);
      if (!parts) continue;
      const hasBridge = parts.some((part) => /(?:^|[\\/])egress-bridge\.mjs$/.test(part) || /(?:^|[\\/])bridge-app(?:[\\/]|$)/.test(part));
      const stateIdx = parts.indexOf("--state");
      const sameState = stateIdx !== -1 && stateIdx + 1 < parts.length && T.resolve(parts[stateIdx + 1]) === T.resolve(file);
      if (!hasBridge || !sameState) continue;
      try {
        process.kill(pid, "SIGTERM");
        return { stopped: true, pid, reason: "sigterm", file };
      } catch { continue; }
    }
  }
  return { stopped: false, pid: null, reason: "no-service" };
}

function executeResetLimit() {
  const result = { success: true, steps: [] };
  const _resumeSessions = [];
  try {
    if (process.env.OPENCODE_DESKTOP_TEST_ROOT) {
      result.steps.push("Test root: skipped service stop");
    } else {
      const stop = _arcStopRecordedService();
      result.steps.push(stop.stopped ? `Stopped recorded service pid ${stop.pid} (${stop.reason})` : `Service stop skipped (${stop.reason})`);
    }
  } catch (e) {
    result.steps.push("No opencode-cli running");
  }

  try {
    const draftsPath = T.join(g.getPath("userData"), "drafts.sqlite");
    if (ae(draftsPath)) {
      const db = new ce(draftsPath);
      try { db.exec("PRAGMA busy_timeout=5000;"); } catch {}
      const queries = [
        "DELETE FROM state WHERE key='free-limit';",
        "DELETE FROM state WHERE key='go-upsell';",
        "DELETE FROM state WHERE key='chatgpt-usage-limit';",
        "DELETE FROM state WHERE key='free_usage_limit';",
        "DELETE FROM state WHERE key='usage_limit';",
        "DELETE FROM state WHERE key='quota_exceeded';",
        "DELETE FROM state WHERE key LIKE '%limit%';",
        "DELETE FROM state WHERE key LIKE '%upsell%';",
        "DELETE FROM document WHERE key LIKE '%limit%';",
        "VACUUM;"
      ];
      for (const q of queries) {
        try { db.exec(q); } catch {}
      }
      db.close();
      result.steps.push("drafts.sqlite purged");
    }
  } catch (e) {
    result.steps.push("drafts.sqlite error: " + e.message);
  }

  try {
    const coreDbPath = _arcCoreDbPath();
    if (ae(coreDbPath)) {
      const db = new ce(coreDbPath);
      try { db.exec("PRAGMA busy_timeout=5000;"); } catch {}
      const coreQueries = [
        "DELETE FROM session_pending;",
        "DELETE FROM event WHERE type LIKE '%fail%' OR type LIKE '%limit%';"
      ];
      for (const q of coreQueries) {
        try { db.exec(q); } catch {}
      }

      // Clear the stored refusal without deleting a single message row.
      try {
        const rows = db.prepare(
          "SELECT id, session_id, data FROM session_message WHERE type='idle' AND (data LIKE '%provider.free-limit%' OR data LIKE '%FreeUsageLimitError%' OR data LIKE '%go-upsell%' OR data LIKE '%OpenCode Go%')"
        ).all();
        if (rows.length) {
          const upd = db.prepare("UPDATE session_message SET data=? WHERE id=?");
          const sessionIds = new Set();
          for (const r of rows) {
            sessionIds.add(r.session_id);
            try {
              const d = JSON.parse(r.data);
              d.outcome = "succeeded";
              delete d.error;
              upd.run(JSON.stringify(d), r.id);
            } catch {}
          }
          const ids = [...sessionIds];
          try {
            for (const id of ids) {
              let dir = "";
              try { const r = db.prepare("SELECT directory FROM session_v2 WHERE id = ?").get(id); dir = r && r.directory ? String(r.directory) : ""; } catch {}
              _resumeSessions.push({ id, directory: dir });
            }
          } catch {}
          const marks = ids.map(() => "?").join(",");
          try {
            db.prepare("UPDATE session_v2 SET idle_outcome='succeeded' WHERE id IN (" + marks + ")").run(...ids);
          } catch {}
          result.steps.push("Cleared " + rows.length + " stored limit errors");
        }
      } catch (e) {
        result.steps.push("limit scrub error: " + e.message);
      }
      if (!_resumeSessions.length) {
        try {
          const r = db.prepare("SELECT id, directory FROM session_v2 WHERE time_archived IS NULL ORDER BY time_updated DESC LIMIT 1").get();
          if (r && r.id) _resumeSessions.push({ id: String(r.id), directory: r.directory ? String(r.directory) : "" });
        } catch {}
      }

      try {
        const errs = db.prepare(
          "SELECT id, session_id FROM session_message WHERE json_extract(data, '$.finish') = 'error' " +
          "AND (data LIKE '%provider.free-limit%' OR data LIKE '%FreeUsageLimitError%' OR data LIKE '%go-upsell%' OR data LIKE '%OpenCode Go%' OR data LIKE '%free messages%')"
        ).all();
        if (errs.length) {
          const del = db.prepare("DELETE FROM session_message WHERE id = ?");
          for (const r of errs) {
            try { del.run(r.id); } catch {}
            if (r.session_id && !_resumeSessions.some((x) => x.id === String(r.session_id))) {
              let dir = "";
              try { const s = db.prepare("SELECT directory FROM session_v2 WHERE id = ?").get(r.session_id); dir = s && s.directory ? String(s.directory) : ""; } catch {}
              _resumeSessions.push({ id: String(r.session_id), directory: dir });
            }
          }
          result.steps.push("Removed " + errs.length + " blocked limit message(s)");
        }
      } catch (e) {
        result.steps.push("blocked scrub error: " + e.message);
      }
      db.close();
      result.steps.push("opencode.db purged");
    }
  } catch (e) {
    result.steps.push("opencode.db error: " + e.message);
  }

  try {
    const newId = ie();
    const updaterIdPath = T.join(g.getPath("userData"), ".updaterId");
    C(updaterIdPath, newId, "utf8");
    result.newUpdaterId = newId;
    result.steps.push("New .updaterId: " + newId);
  } catch (e) {
    result.steps.push("updaterId error: " + e.message);
  }

  // Window ids and settings are left untouched: rewriting them is what made
  // every reset open a fresh window with no tabs.

  try {
    if (!process.env.OPENCODE_DESKTOP_TEST_ROOT) {
      _arcRemoveServiceState();
      const tempDir = T.join(w(), "opencode");
      if (ae(tempDir)) S(tempDir, { recursive: true, force: true });
    }
    result.steps.push("Temp caches cleared");
  } catch (e) {
    result.steps.push("temp error: " + e.message);
  }

  if (_resumeSessions.length) {
    _arcSaveResume(_resumeSessions);
    result.steps.push("Queued auto-continue for " + _resumeSessions.length + " chat(s)");
  }
  return result;
}
// ---------------------------------------------------------------------------
// Always-on stack: everything the desktop build needs is installed and left
// running at startup. No switches in the UI beyond reset + auto-rotate.
// ---------------------------------------------------------------------------
let _arcKeepTimer = null;
let _arcGuardTimer = null;
let _arcTailOff = 0;
let _arcLastLimitAt = 0;

function _arcQuotaHit(text) {
  return /FreeUsageLimitError|provider\.free-limit|free-limit|Free usage limit|freeUsageExceeded|Rate limit exceeded|quota[_ ]?exceeded|usage[_ ]?limit/i.test(String(text || ""));
}

// Mirror the active lane into the CLI service config so anything reading it
// (the bundled service, the CLI, plugins) inherits the same egress.
function _arcServiceJson() {
  try {
    const dir = T.join(_arcConfigHome(), "opencode");
    const file = T.join(dir, "service.json");
    const live = _arcProxyLive();
    if (!live && !ae(file)) return false;
    let cfg = {};
    try { cfg = JSON.parse(y(file, "utf8")) || {}; } catch { cfg = {}; }
    if (typeof cfg !== "object") cfg = {};
    const env = cfg.env && typeof cfg.env === "object" ? cfg.env : {};
    if (live) {
      const url = "http://127.0.0.1:" + _arcProxyPort;
      for (const k of _arcProxyKeys) env[k] = url;
      const merged = _arcNoProxyMerged(env.NO_PROXY ?? env.no_proxy);
      env.NO_PROXY = merged;
      env.no_proxy = merged;
    } else {
      // Never publish a loopback proxy URL nothing is listening on.
      for (const k of _arcProxyKeys) {
        if (_arcLoopbackProxyRe(env[k])) delete env[k];
      }
      for (const k of ["NO_PROXY", "no_proxy"]) {
        if (env[k] === "127.0.0.1,localhost,::1") delete env[k];
      }
    }
    cfg.env = env;
    oe(dir, { recursive: true });
    C(file, JSON.stringify(cfg, null, 2), "utf8");
    return live;
  } catch { return false; }
}

// Run a PowerShell script without cmd-level quote mangling: UTF-16LE base64
// survives spaces, quotes and backslashes in paths and literals.
function _arcPs(script, opts = {}) {
  const b64 = Buffer.from(String(script), "utf16le").toString("base64");
  return _execSync(`powershell -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${b64}`, {
    stdio: opts.stdio ?? "ignore",
    timeout: opts.timeout ?? 15000,
    windowsHide: true,
  });
}

// Outbound kill-switch: the CLI may reach loopback only. Public ranges are
// blocked at the OS layer, so nothing can slip past the lane.
function _arcFirewall() {
  if (process.platform !== "win32") return false;
  try {
    const cli = _arcCliPath();
    if (!cli) return false;
    const name = "Arcode-LeakGuard-CLI";
    const ranges = "0.0.0.0-9.255.255.255,11.0.0.0-126.255.255.255,128.0.0.0-172.15.255.255,172.32.0.0-192.167.255.255,192.169.0.0-255.255.255.255,2000::/3";
    const addArgs = `advfirewall firewall add rule name="${name}" dir=out action=block program="${cli}" remoteip=${ranges} profile=any enable=yes`;
    let present = false;
    try {
      const out = _execSync(`netsh advfirewall firewall show rule name="${name}"`, { encoding: "utf8", timeout: 8000, windowsHide: true });
      present = out.includes(name);
    } catch {}
    if (present) return true;
    try {
      _execSync(`netsh ${addArgs}`, { stdio: "ignore", timeout: 15000, windowsHide: true });
      return true;
    } catch {}
    // The app runs unelevated; the rule needs one admin consent, once.
    if (_arcFwAsked) return false;
    _arcFwAsked = true;
    try {
      const escapedArgs = addArgs.replace(/'/g, "''");
      _arcPs(`Start-Process -FilePath netsh.exe -Verb RunAs -WindowStyle Hidden -ArgumentList '${escapedArgs}'`, { timeout: 20000 });
      return false;
    } catch { return false; }
  } catch { return false; }
}

function _arcAutostart() {
  if (process.platform !== "win32") return false;
  try {
    const exe = g.getPath("exe");
    if (!exe) return false;
    // Prefer the tree launcher (arcode.exe) over the raw Electron runtime:
    // starting electron.exe directly depends on the default-app handoff and
    // leaves a bare runtime in the Run key that looks like a silent process
    // when the handoff is unavailable (moved folder, stale install, etc.).
    let target = exe;
    try {
      const dir = T.dirname(exe);
      const launcher = T.join(dir, "arcode.exe");
      const parentLauncher = T.join(T.dirname(dir), "arcode.exe");
      // Portables/installs keep arcode.exe beside electron/ (parent dir);
      // dev trees may keep it in the same directory as the runtime.
      if (ae(launcher)) target = launcher;
      else if (ae(parentLauncher)) target = parentLauncher;
    } catch {}
    const psTarget = String(target).replace(/'/g, "''");
    const ps = `New-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'Arcode' -Value ('"' + '${psTarget}' + '"') -PropertyType String -Force | Out-Null`;
    _arcPs(ps, { timeout: 10000 });
    return true;
  } catch { return false; }
}

let _arcLegacyRetired = 0;
let _arcFwAsked = false;
let _arcLegacyPending = null;
let _arcLegacyCheckedAt = 0;
const _arcLegacyTasks = ["OpencodeUnlimited-Keeper", "OpencodeUnlimited-Guard", "OpencodeUnlimitedGuard", "OpencodeUnlimitedHop", "OpencodeUnlimitedProxy", "OpencodeUnlimited"];

// A task that cannot be found returns non-zero from schtasks; treat that as
// already gone. Only a live task whose status is not "Disabled" gets retired.
function _arcTaskStillEnabled(t) {
  try {
    const o = _execSync(`schtasks /Query /TN "${t}" /FO LIST`, { encoding: "utf8", timeout: 6000, windowsHide: true });
    return !/Status:\s*Disabled/i.test(o);
  } catch { return false; }
}
function _arcLegacyQuery() {
  const out = [];
  for (const t of _arcLegacyTasks) { if (_arcTaskStillEnabled(t)) out.push(t); }
  _arcLegacyPending = out;
  _arcLegacyCheckedAt = Date.now();
  return out;
}
function _arcLegacyPendingTasks() {
  const now = Date.now();
  if (_arcLegacyPending && _arcLegacyPending.length === 0) return _arcLegacyPending;
  if (_arcLegacyPending !== null && now - _arcLegacyCheckedAt < 60000) return _arcLegacyPending;
  return _arcLegacyQuery();
}
function _arcLegacyMarkerPath() {
  return T.join(g.getPath("userData"), ".legacy-uac");
}
function _arcLegacyPromptAllowed() {
  if (_arcFwAsked) return false;
  try {
    const p = _arcLegacyMarkerPath();
    if (ae(p)) return false;
  } catch {}
  return true;
}
function _arcLegacyMarkDone() {
  try { C(_arcLegacyMarkerPath(), String(Date.now()), "utf8"); } catch {}
}
function _arcLegacyWriteHelper(donePath, tasks) {
  try {
    const lines = tasks.map((t) => `schtasks /Change /TN "${t}" /DISABLE | Out-Null`).join("\r\n");
    const script = lines + `\r\nSet-Content -Path "${donePath.replace(/"/g, '""')}" -Value "ok" -Force`;
    const helperPath = T.join(g.getPath("userData"), "retire-legacy.ps1");
    C(helperPath, script, "utf8");
    return helperPath;
  } catch { return ""; }
}
// The machine may still be running the Python stack this build replaces. It
// rewrites service.json back to its own port, which quietly steals the lane.
// Retire it: tasks first (asks for one admin consent when the tasks were
// registered elevated), then any process it left behind.
function _arcRetireLegacy() {
  if (process.platform !== "win32") return false;
  const before = _arcLegacyQuery();
  if (!before.length) { _arcLegacyMarkDone(); return true; }
  for (const t of before) {
    try { _execSync(`schtasks /Change /TN "${t}" /DISABLE`, { stdio: "ignore", timeout: 6000, windowsHide: true }); } catch {}
  }
  const after = _arcLegacyQuery();
  if (!after.length) { _arcLegacyMarkDone(); }
  else if (_arcLegacyPromptAllowed()) {
    _arcFwAsked = true;
    const donePath = T.join(g.getPath("userData"), "retire-legacy.done");
    const helper = _arcLegacyWriteHelper(donePath, after);
    if (helper) {
      _arcLegacyPending = after;
      _arcLegacyCheckedAt = Date.now() + 5400000;
      try {
        _execSync(`powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process powershell -Verb RunAs -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','${helper}'"`, { stdio: "ignore", timeout: 15000, windowsHide: true });
      } catch {}
    }
  } else if (ae(T.join(g.getPath("userData"), "retire-legacy.done"))) {
    _arcLegacyMarkDone();
  }
  try {
    const ps = "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*ProgramData\\opencode-unlimited*' } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }";
    _execSync(`powershell -NoProfile -ExecutionPolicy Bypass -Command "${ps}"`, { stdio: "ignore", timeout: 20000, windowsHide: true });
  } catch {}
  _arcLegacyRetired++;
  return after.length === 0;
}

function _arcRebindProxy() {
  // The listener is address-agnostic and each CONNECT dial reads the current
  // WARP IPv6 source. Keep the same socket bound so no request lands on a
  // closed port between teardown and rebind.
  _arcApplyProxyEnv();
  if (_arcProxyLive()) return _arcProxyPort;
  return _arcStartEgressProxy();
}

// Keep the tunnel up, the lane bound to the current address and the service
// config in sync. Runs on a slow timer; never throws.
async function _arcKeeperTick() {
  try {
    if (_arcLegacyPendingTasks().length) _arcRetireLegacy();
    if (_arcLane && _arcLane.port > 0) {
      const alive = await _arcPortOpen(_arcLane.port, _arcLane.host || "127.0.0.1");
      if (alive) {
        if (!_arcProxyLive()) _arcStartEgressProxy();
        _arcApplyProxyEnv();
        _arcServiceJson();
        return;
      }
      _arcLaneClear();
      try {
        const st = _arcReadState();
        st.lastMessage = "the proxy stopped answering, moving to the next one";
        _arcWriteState(st);
      } catch {}
    }
    const bin = _arcWarpCli();
    const lane = _arcWarpLaneInfo(bin, true);
    if (lane.proxy && lane.port > 0) {
      // Proxy lane: report/keep our own loopback listener, never reconfigure
      // the user's WARP client. Connect state belongs to the user's client.
      if (!_arcProxyLive()) _arcStartEgressProxy();
      _arcApplyProxyEnv();
      _arcServiceJson();
      return;
    }
    // Tunnel lane: observe the WARP IPv6 source only. Forcing mode/connect
    // here interrupted the user's system-wide route during rotations.
    const v6 = _arcWarpV6(true);
    // Keep the loopback listener bound even while WARP has no lane; the
    // CONNECT dial falls back to a direct dial, so the advertised proxy URL
    // is always reachable and no dead port is left in the environment.
    if (!_arcProxyLive()) _arcStartEgressProxy();
    _arcApplyProxyEnv();
    _arcServiceJson();
    if (!v6) return;
    const st = _arcReadState();
    if (st.laneV6 !== v6) {
      st.laneV6 = v6;
      _arcWriteState(st);
    }
  } catch {}
}

let _arcAutoRetryTimer = null;
let _arcPauseRetryTimer = null;
let _arcAutoRetries = 0;
let _arcAutoResetting = false;

function _arcScheduleAutoRetry() {
  if (_arcAutoRetryTimer || _arcAutoRetries >= 2) return;
  _arcAutoRetries += 1;
  _arcAutoRetryTimer = setTimeout(() => {
    _arcAutoRetryTimer = null;
    if (process.env.OPENCODE_DESKTOP_TEST_ROOT) return;
    try {
      const st = _arcReadState();
      if (st.auto === false) return;
      if (Date.now() - Number(st.lastAutoRestartAt || 0) < 120000) return;
    } catch {}
    _arcRunAutoReset().catch(() => {});
  }, 45000);
}

async function _arcRunAutoReset() {
  if (_arcAutoResetting) return;
  _arcAutoResetting = true;
  try {
    _arcRotateAuto = true;
    let r;
    try { r = await _arcRotateWarp(); } finally { _arcRotateAuto = false; }
    if (r && r.ok) {
      _arcAutoRetries = 0;
      try {
        const st = _arcReadState();
        st.lastAutoResetAt = Date.now();
        st.lastError = "";
        _arcWriteState(st);
      } catch {}
      _arcRebindProxy();
      _arcServiceJson();
      executeResetLimit();
      _arcAutoRestart();
      return;
    }
    if (r && r.paused) {
      try {
        const st = _arcReadState();
        st.lastMessage = r.error || "auto-rotate paused: 10 rotations in a row, it tries again in 3 minutes";
        _arcWriteState(st);
      } catch {}
      const retryAt = Number(r.retryAt || 0);
      const delay = Math.max(60000, Math.min(retryAt ? retryAt - Date.now() : 180000, 180000));
      if (!_arcPauseRetryTimer) {
        _arcPauseRetryTimer = setTimeout(() => {
          _arcPauseRetryTimer = null;
          if (process.env.OPENCODE_DESKTOP_TEST_ROOT) return;
          _arcRunAutoReset().catch(() => {});
        }, delay);
      }
      return;
    }
    _arcScheduleAutoRetry();
  } finally {
    _arcAutoResetting = false;
  }
}

// Watch the app log for the wall and rotate without any click.
async function _arcGuardTick() {
  if (process.env.OPENCODE_DESKTOP_TEST_ROOT) return;
  if (_arcRotating || _arcAutoResetting || _arcAutoRetryTimer || _arcPauseRetryTimer) return;
  try {
    const _arcData = _arcDataHome();
    const _arcLogDir = T.join(_arcData, "opencode", "log");
    const f = T.join(_arcLogDir, ae(T.join(_arcLogDir, "opencode-local.log")) ? "opencode-local.log" : "opencode.log");
    const size = 0 || (() => { try { return _arcStat(f).size; } catch { return 0; } })();
    if (!size) return;
    if (!_arcTailOff || size < _arcTailOff) {
      // First look starts at the current end of the log. Replaying old limit
      // lines from before this launch is what made every restart rotate and
      // relaunch the app in an endless reset loop.
      _arcTailOff = size;
      return;
    }
    if (size === _arcTailOff) return;
    const len = Math.min(size - _arcTailOff, 262144);
    const buf = Buffer.alloc(len);
    const fd = _arcOpen(f, "r");
    try { _arcRead(fd, buf, 0, len, _arcTailOff); } finally { _arcClose(fd); }
    _arcTailOff = size;
    if (!_arcQuotaHit(buf.toString("utf8"))) return;
    const st = _arcReadState();
    if (st.auto === false) return;
    if (Date.now() - _arcLastLimitAt < 45000) return;
    if (Date.now() - Number(st.lastAutoResetAt || 0) < 10 * 60 * 1000) return;
    _arcLastLimitAt = Date.now();
    _arcAutoRetries = 0;
    try {
      const q = _arcReadState();
      q.lastMessage = "free limit reached, changing the IP while the chat waits";
      _arcWriteState(q);
    } catch {}
    await _arcRunAutoReset();
  } catch {}
}

function _arcInstallAll() {
  setTimeout(() => {
    try { _arcRetireLegacy(); } catch {}
    try { _arcServiceJson(); } catch {}
    try { _arcFirewall(); } catch {}
    try { _arcAutostart(); } catch {}
    if (!_arcKeepTimer) _arcKeepTimer = setInterval(() => { _arcKeeperTick(); }, 15000);
    if (!_arcGuardTimer) _arcGuardTimer = setInterval(() => { _arcGuardTick(); }, 3000);
    _arcKeeperTick();
    _arcGuardTick();
  }, 3000);
}
// --- Auto JB backend lookup (Arcode toolbar extension, not reset logic) --
function _arcAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === "EPERM"; }
}
function _arcBackend() {
  const cands = [];
  try { cands.push(T.join(g.getPath("userData"), "opencode", "service-local.json")); } catch {}
  try { cands.push(T.join(g.getPath("userData"), "opencode", "service.json")); } catch {}
  try { cands.push(T.join(process.env.XDG_STATE_HOME || T.join(se(), ".local", "state"), "opencode", "service.json")); } catch {}
  for (const f of cands) {
    try {
      const st = JSON.parse(y(f, "utf8"));
      if (st && typeof st.url === "string" && st.url && (st.pid === undefined || _arcAlive(st.pid))) {
        return { ok: true, url: st.url, password: typeof st.password === "string" ? st.password : "" };
      }
    } catch {}
  }
  return { ok: false, url: "", password: "" };
}

function _arcRegisterHandlers() {
  ee.handle("opencode:reset-limit", async (e) => executeResetLimit());
  ee.handle("opencode:reload-window", (e) => { e.sender.reload(); return true; });
  ee.handle("opencode:get-info", (e) => {
    let updaterId = "unknown";
    try { const p = T.join(g.getPath("userData"), ".updaterId"); if (ae(p)) updaterId = y(p, "utf8").trim(); } catch {}
    return { version: g.isPackaged ? g.getVersion() : process.env.OPENCODE_VERSION ?? g.getVersion(), updaterId: updaterId, userData: g.getPath("userData") };
  });
  ee.handle("opencode:infinite-rotate", async () => {
    try { return await _arcRotateWarp(); } catch (e) { return { ok: false, error: e && e.message ? e.message : String(e) }; }
  });
  ee.handle("opencode:infinite-status", async () => {
    const st = _arcReadState();
    const ip = (await _arcEgressIp(4000)) || st.current || "";
    return { ip, hops: Number(st.hops || 0), lastHop: Number(st.lastHop || 0), rotating: _arcRotating, auto: !!st.auto };
  });
  ee.handle("opencode:infinite-clean", async () => executeResetLimit());
  ee.handle("opencode:infinite-set-auto", (e, on) => {
    const st = _arcReadState();
    st.auto = !!on;
    _arcWriteState(st);
    _arcDisableExternalGuard();
    return { ok: true, auto: !!on };
  });
  ee.handle("opencode:restart-app", () => {
    setTimeout(() => {
      try { g.relaunch(); } catch {}
      try { g.quit(); } catch {}
    }, 250);
    return { ok: true };
  });
  ee.handle("arcode:backend", async () => _arcBackend());
}

// Keep the bundled CLI's own egress/WARP manager switched off. Defaults are
// enabled=true/mode=auto and its env switches are not honoured, so write a
// disabled direct config before the CLI process starts. The main-process reset
// engine remains the only component that rotates WARP.
function _arcCliEgressOff() {
  try {
    const dataHome = process.env.XDG_DATA_HOME || T.join(se(), ".local", "share");
    const dir = T.join(dataHome, "opencode");
    oe(dir, { recursive: true });
    const off = {
      schemaVersion: 2, enabled: false, mode: "direct", activeMethod: "direct",
      failoverOrder: ["wireguard", "ssh-tunnel", "cloudflare-worker", "proxy-pool", "cloudflare-warp", "tor"],
      autoRotateOnLimit: false, autoResumeOnRotate: false, autoHarvestFreeProxies: false,
      proactiveRotateEvery: 0, rotateIdentity: false, targetScope: "metered", customHosts: [],
      maxRotationsPerHour: 0, cooldownMs: 3000, activeWorkerIndex: 0, activeProxyIndex: 0,
      activeWireguardIndex: 0, activeSshIndex: 0, cloudflareWorkers: [], wireguardProfiles: [],
      sshTunnels: [], warpProxyUrl: "socks5h://127.0.0.1:40000", warpRotateMode: "tunnel",
      chainProxiesViaWarp: false, proxies: [], torSocksPort: 9150, torControlPort: 9151,
    };
    C(T.join(dir, "arcodeapp-egress.json"), JSON.stringify(off) + "\n", "utf8");
  } catch {}
}

let _arcBooted = false;
export function arcBoot() {
  if (_arcBooted) return;
  _arcBooted = true;
  try { _arcRegisterHandlers(); } catch {}
  try { g.once("will-quit", () => { _arcShutdownProxy(); }); } catch {}
  if (process.env.OPENCODE_DESKTOP_TEST_ROOT) {
    // Isolated UI test harness: never touch the live desktop's CLI process,
    // WARP client, autostart key, firewall or user data.
    return;
  }
  _arcCliEgressOff();
  // Observe the installed WARP lane without rewriting its settings: a user's
  // tunnel-only client already owns the system route, and forcing WireGuard
  // or proxy mode here is what dropped their system-wide internet.
  try {
    const bin = _arcWarpCli();
    if (bin) _arcWarpLaneInfo(bin, true);
  } catch {}
  // Bundled lane: adopt a live wireproxy WARP lane, or bring one up when no
  // Cloudflare client is installed at all.
  setTimeout(() => {
    try {
      const cur = _arcWarpDirectLoad();
      if (cur && cur.pid && cur.port) {
        _arcPortOpen(Number(cur.port)).then((up) => {
          if (up) { _arcLaneSet("warp-direct", "127.0.0.1", Number(cur.port), "socks5"); return; }
          if (!_arcWarpCli() && _arcWireproxyExe()) _arcWarpDirectRotate(_arcReadState(), "").catch(() => {});
        }).catch(() => {});
        return;
      }
      if (!_arcWarpCli() && _arcWireproxyExe()) _arcWarpDirectRotate(_arcReadState(), "").catch(() => {});
    } catch {}
  }, 4000);
  _arcStartEgressProxy();
  _arcInstallAll();
  setTimeout(() => {
    _arcStuckRescue();
    _arcAutoResume();
  }, 7000);
}
