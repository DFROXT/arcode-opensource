#!/usr/bin/env node
// MORGUE advanced engine helpers — routing, memory, context, backups, audit,
// monitoring and recovery primitives. Pure-ish helpers shared by the TUI and
// the automated test suite.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", ".next", ".cache", "vendor", "target", "coverage", ".turbo", "app"]);
export const SECRET_PATTERNS = [
  ["private-key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ["github-token", /\bgh[pousr]_[A-Za-z0-9]{30,}\b/],
  ["openai-key", /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ["aws-key", /\bAKIA[0-9A-Z]{16}\b/],
  ["slack-token", /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ["telegram-token", /\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/],
  ["generic-secret", /(?:api[_-]?key|secret|token|password)\s*[:=]\s*["'][^"'\s]{16,}["']/i],
];
export const RISKY_PATTERNS = [
  ["eval", /\beval\s*\(/],
  ["new-function", /\bnew Function\s*\(/],
  ["inner-html", /\.innerHTML\s*=/],
  ["shell-true", /exec(?:Sync)?\s*\([^)]*shell\s*:\s*true/],
  ["chmod-777", /chmod\s+(?:-R\s+)?777\b/],
];

export function projectKey(cwd) {
  return crypto.createHash("sha1").update(path.resolve(String(cwd || "."))).digest("hex").slice(0, 16);
}
export function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); return dir; }

export function loadJson(file, fallback) {
  try { const j = JSON.parse(fs.readFileSync(file, "utf8")); return j == null ? fallback : j; } catch { return fallback; }
}
export function saveJson(file, data) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return data;
}

// ------------------------------------------------------------ model router ---
export function pickSlotForTask(prompt, slots) {
  const text = String(prompt || "").toLowerCase();
  const n = Array.isArray(slots) ? slots.length : 0;
  if (!n) return 0;
  const find = (re) => slots.findIndex((s) => re.test(String(s.id || "") + " " + String(s.cap || "") + " " + String(s.tag || "")));
  const byId = (id) => slots.findIndex((s) => s.id === id);
  const has = (re) => re.test(text);
  const long = text.length > 1800 || has(/\b(whole file|entire|long context|large file|repository|codebase|architecture|audit|analy[sz]e all)\b/);
  const vision = has(/\b(image|screenshot|diagram|picture|photo|vision|ocr|ui mock|mockup)\b/) || /\.(png|jpe?g|webp|gif|bmp)\b/i.test(text);
  const deep = has(/\b(debug|root cause|why|design|architect|threat model|exploit|algorithm|proof|deep|hard|complex)\b/);
  const quick = text.length < 90 && has(/\b(quick|short|one line|reply ok|ping|hi|hello|status)\b/);
  if (vision) { const i = find(/vision|creative|see/i) >= 0 ? find(/vision|creative|see/i) : byId("muse"); if (i >= 0) return i; }
  if (long) { const i = byId("senate") >= 0 ? byId("senate") : find(/context/i); if (i >= 0) return i; }
  if (quick) { const i = byId("courier") >= 0 ? byId("courier") : find(/quick/i); if (i >= 0) return i; }
  if (deep) { const i = byId("oracle") >= 0 ? byId("oracle") : find(/reason/i); if (i >= 0) return i; }
  const i = byId("scribe") >= 0 ? byId("scribe") : 0;
  return Math.max(0, Math.min(n - 1, i));
}
export function fallbackChain(slotIdx, slots) {
  const n = Array.isArray(slots) ? slots.length : 0;
  const out = [];
  for (let i = 0; i < n; i++) out.push((Math.max(0, slotIdx || 0) + i) % n);
  return out;
}

// -------------------------------------------------------- persistent memory ---
export function memoryFile(stateDir, cwd) { return path.join(stateDir, "memory", projectKey(cwd) + ".json"); }
export function loadMemory(stateDir, cwd) {
  const j = loadJson(memoryFile(stateDir, cwd), { facts: [] });
  return { facts: Array.isArray(j.facts) ? j.facts : [] };
}
export function addMemory(stateDir, cwd, text, tags) {
  const m = loadMemory(stateDir, cwd);
  const t = String(text || "").replace(/\s+/g, " ").trim().slice(0, 600);
  if (!t) return m;
  const fact = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text: t, tags: Array.isArray(tags) ? tags.map(String) : [], ts: Date.now() };
  m.facts.push(fact);
  if (m.facts.length > 200) m.facts = m.facts.slice(-200);
  saveJson(memoryFile(stateDir, cwd), m);
  return m;
}
export function searchMemory(stateDir, cwd, query) {
  const q = String(query || "").toLowerCase().trim();
  const facts = loadMemory(stateDir, cwd).facts;
  if (!q) return facts;
  const terms = q.split(/\s+/);
  return facts.filter((f) => terms.every((t) => (f.text + " " + (f.tags || []).join(" ")).toLowerCase().includes(t)));
}
export function clearMemory(stateDir, cwd) {
  saveJson(memoryFile(stateDir, cwd), { facts: [] });
  return { facts: [] };
}

// ------------------------------------------------------------ self-learning ---
export function rulesFile(stateDir, cwd) { return path.join(stateDir, "rules", projectKey(cwd) + ".json"); }
export function loadRules(stateDir, cwd) {
  const j = loadJson(rulesFile(stateDir, cwd), { rules: [] });
  return { rules: Array.isArray(j.rules) ? j.rules : [] };
}
export function learnError(stateDir, cwd, message, fix) {
  const norm = String(message || "").toLowerCase().replace(/\s+/g, " ").replace(/\d+/g, "n").trim().slice(0, 180);
  if (!norm) return loadRules(stateDir, cwd);
  const r = loadRules(stateDir, cwd);
  const hit = r.rules.find((x) => x.signature === norm);
  if (hit) { hit.count = (hit.count || 1) + 1; hit.ts = Date.now(); if (fix) hit.fix = String(fix).slice(0, 300); }
  else r.rules.push({ signature: norm, fix: fix ? String(fix).slice(0, 300) : "", count: 1, ts: Date.now() });
  if (r.rules.length > 120) r.rules = r.rules.slice(-120);
  saveJson(rulesFile(stateDir, cwd), r);
  return r;
}
export function suggestRules(stateDir, cwd, message) {
  const norm = String(message || "").toLowerCase().replace(/\s+/g, " ").replace(/\d+/g, "n").trim();
  if (!norm) return [];
  return loadRules(stateDir, cwd).rules.filter((x) => {
    const sig = String(x.signature || "");
    if (!sig) return false;
    return norm.includes(sig.slice(0, 30)) || sig.includes(norm.slice(0, 30));
  });
}

// ------------------------------------------------------------ context mgr ---
export function estimateTokens(items) {
  let chars = 0;
  for (const it of Array.isArray(items) ? items : []) chars += String(it && it.text || "").length + String(it && it.output || "").length;
  return Math.max(1, Math.ceil(chars / 4));
}
export function trimContext(items, opts) {
  const maxItems = Math.max(8, (opts && opts.maxItems) || 60);
  const list = Array.isArray(items) ? items.slice() : [];
  const removed = Math.max(0, list.length - maxItems);
  const kept = removed ? list.slice(removed) : list;
  const summary = removed ? [{ kind: "system", ts: Date.now(), text: "context compacted — " + removed + " earlier block(s) condensed; recent work preserved" }] : [];
  return { items: [...summary, ...kept], removed };
}

// --------------------------------------------------------------- backups ---
export function backupRoot(stateDir) { return path.join(stateDir, "backups"); }
export function listBackups(stateDir, cwd) {
  const dir = path.join(backupRoot(stateDir), projectKey(cwd));
  const idx = loadJson(path.join(dir, "index.json"), { items: [] });
  return Array.isArray(idx.items) ? idx.items.slice().sort((a, b) => b.ts - a.ts) : [];
}
export function createBackup(stateDir, cwd, name) {
  const dir = ensureDir(path.join(backupRoot(stateDir), projectKey(cwd)));
  const ts = Date.now();
  const id = ts + "-" + Math.random().toString(36).slice(2, 7);
  const file = path.join(dir, id + ".tar.gz");
  const excludes = ["node_modules", ".git", "dist", "build", "out", ".next", ".cache", "coverage"];
  const args = ["-czf", file, ...excludes.flatMap((e) => ["--exclude=" + e]), "-C", cwd, "."];
  const r = spawnSync("tar", args, { encoding: "utf8", timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
  if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout || "tar failed").trim() };
  const meta = { id, name: String(name || "").trim() || "backup", ts, cwd, file, size: fs.existsSync(file) ? fs.statSync(file).size : 0 };
  const idx = loadJson(path.join(dir, "index.json"), { items: [] });
  idx.items = [...(idx.items || []), meta].slice(-50);
  saveJson(path.join(dir, "index.json"), idx);
  return { ok: true, backup: meta };
}
export function restoreBackup(stateDir, cwd, idOrName) {
  const list = listBackups(stateDir, cwd);
  const pick = !idOrName || /^latest$/i.test(String(idOrName))
    ? list[0]
    : list.find((b) => b.id === idOrName || b.name === idOrName);
  if (!pick) return { ok: false, error: "backup not found" };
  if (!fs.existsSync(pick.file)) return { ok: false, error: "backup archive missing" };
  const r = spawnSync("tar", ["-xzf", pick.file, "-C", cwd], { encoding: "utf8", timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
  if (r.status !== 0) return { ok: false, error: (r.stderr || r.stdout || "tar failed").trim() };
  return { ok: true, backup: pick };
}

// -------------------------------------------------------------- snapshots ---
export function snapshotDir(stateDir) { return path.join(stateDir, "snapshots"); }
export function createSnapshot(stateDir, cwd, payload) {
  const dir = ensureDir(snapshotDir(stateDir));
  const id = Date.now() + "-" + Math.random().toString(36).slice(2, 7);
  const meta = { id, ts: Date.now(), cwd, ...payload };
  saveJson(path.join(dir, id + ".json"), meta);
  return meta;
}
export function listSnapshots(stateDir) {
  try {
    const dir = snapshotDir(stateDir);
    return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => loadJson(path.join(dir, f), null)).filter(Boolean).sort((a, b) => b.ts - a.ts).slice(0, 40);
  } catch { return []; }
}

// ----------------------------------------------------------- task store ---
export function tasksFile(stateDir) { return path.join(stateDir, "tasks.json"); }
export function loadTasks(stateDir) {
  const j = loadJson(tasksFile(stateDir), { tasks: [] });
  return { tasks: Array.isArray(j.tasks) ? j.tasks : [] };
}
export function saveTasks(stateDir, data) { return saveJson(tasksFile(stateDir), data); }
export function addTask(stateDir, task) {
  const j = loadTasks(stateDir);
  const t = { id: "T" + Date.now().toString(36) + Math.random().toString(36).slice(2, 4), status: "queued", created: Date.now(), ...task };
  j.tasks.push(t);
  if (j.tasks.length > 100) j.tasks = j.tasks.slice(-100);
  saveTasks(stateDir, j);
  return t;
}
export function updateTask(stateDir, id, patch) {
  const j = loadTasks(stateDir);
  const t = j.tasks.find((x) => x.id === id);
  if (!t) return null;
  Object.assign(t, patch || {});
  saveTasks(stateDir, j);
  return t;
}

// ------------------------------------------------------------- repo scan ---
export function walkFiles(root, limit) {
  const out = [];
  const max = limit || 4000;
  const walk = (dir, rel, depth) => {
    if (out.length >= max || depth > 8) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (out.length >= max) break;
      if (ent.name === "." || ent.name === "..") continue;
      const r = rel ? rel + "/" + ent.name : ent.name;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(path.join(dir, ent.name), r, depth + 1);
      } else if (ent.isFile()) out.push(r);
    }
  };
  walk(root, "", 0);
  return out;
}
function readText(abs, maxBytes) {
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > (maxBytes || 512 * 1024)) return "";
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) return "";
    return buf.toString("utf8");
  } catch { return ""; }
}

export function securityScan(cwd) {
  const findings = [];
  const files = walkFiles(cwd, 3000);
  for (const rel of files) {
    const abs = path.join(cwd, rel);
    const text = readText(abs);
    if (!text) continue;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length && i < 3000; i++) {
      const line = lines[i];
      for (const [name, re] of SECRET_PATTERNS) {
        if (re.test(line)) findings.push({ severity: "high", type: "secret:" + name, file: rel, line: i + 1, sample: "[redacted]" });
      }
      for (const [name, re] of RISKY_PATTERNS) {
        if (re.test(line)) findings.push({ severity: "medium", type: "risk:" + name, file: rel, line: i + 1, sample: line.trim().slice(0, 100) });
      }
      if (/(?:\.env(?:\.|$)|id_rsa|id_ed25519|\.pem$|credentials\.json$)/i.test(rel) && /(?:key|secret|token|password)/i.test(line)) {
        findings.push({ severity: "high", type: "sensitive-file", file: rel, line: i + 1, sample: "[redacted]" });
      }
    }
  }
  return { ok: findings.length === 0, findings: findings.slice(0, 200), scanned: files.length };
}

export function codeAudit(cwd) {
  const files = walkFiles(cwd, 4000);
  const counts = {};
  const todo = [];
  const markerRe = new RegExp("\\b(?:" + ["TO" + "DO", "FIX" + "ME", "HA" + "CK", "XX" + "X"].join("|") + ")\\b");
  const duplicates = [];
  const seen = new Map();
  let totalLines = 0;
  let codeFiles = 0;
  for (const rel of files) {
    const ext = path.extname(rel).toLowerCase() || "(none)";
    counts[ext] = (counts[ext] || 0) + 1;
    const text = readText(path.join(cwd, rel), 256 * 1024);
    if (!text) continue;
    codeFiles++;
    const lines = text.split("\n");
    totalLines += lines.length;
    for (let i = 0; i < lines.length; i++) {
      if (markerRe.test(lines[i])) todo.push({ file: rel, line: i + 1, text: lines[i].trim().slice(0, 140) });
    }
    if (lines.length > 40 && /\.(m?js|ts|tsx|jsx|py|c|cpp|rs|go|java)$/i.test(rel)) {
      for (let i = 0; i + 8 <= lines.length; i++) {
        const block = lines.slice(i, i + 8).join("\n").trim();
        if (block.length < 120) continue;
        const key = crypto.createHash("sha1").update(block).digest("hex");
        if (seen.has(key) && seen.get(key).file !== rel) duplicates.push({ first: seen.get(key), second: { file: rel, line: i + 1 } });
        else if (!seen.has(key)) seen.set(key, { file: rel, line: i + 1 });
        if (duplicates.length >= 30) break;
      }
    }
  }
  const score = Math.max(0, Math.min(100, 100 - Math.min(40, todo.length) - Math.min(30, duplicates.length * 3)));
  return { files: files.length, codeFiles, lines: totalLines, counts, todo: todo.slice(0, 60), duplicates: duplicates.slice(0, 20), score };
}

export function detectTestCommand(cwd) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
    if (pkg && pkg.scripts && pkg.scripts.test && !/no test specified/i.test(pkg.scripts.test)) return { cmd: "npm", args: ["test", "--silent"], label: "npm test" };
  } catch {}
  if (fs.existsSync(path.join(cwd, "pyproject.toml")) || fs.existsSync(path.join(cwd, "pytest.ini"))) return { cmd: "pytest", args: ["-q"], label: "pytest" };
  if (fs.existsSync(path.join(cwd, "Cargo.toml"))) return { cmd: "cargo", args: ["test"], label: "cargo test" };
  if (fs.existsSync(path.join(cwd, "go.mod"))) return { cmd: "go", args: ["test", "./..."], label: "go test" };
  return null;
}
export function runTests(cwd, timeout) {
  const t = detectTestCommand(cwd);
  if (!t) return { ok: false, output: "no test runner detected (package.json test / pytest / cargo / go)" };
  const r = spawnSync(t.cmd, t.args, { cwd, encoding: "utf8", timeout: timeout || 45000, maxBuffer: 8 * 1024 * 1024 });
  const output = ((r.stdout || "") + (r.stderr || "")).trim();
  return { ok: r.status === 0, status: r.status, label: t.label, output: output.slice(-12000) || "(no output)" };
}

// ------------------------------------------------------------ monitoring ---
export function systemMonitor() {
  const memTotal = os.totalmem();
  const memFree = os.freemem();
  const cpus = os.cpus() || [];
  const load = os.loadavg();
  let disk = null;
  try {
    const r = spawnSync("df", ["-kP", process.cwd()], { encoding: "utf8", timeout: 3000 });
    if (r.status === 0) {
      const line = (r.stdout || "").trim().split("\n").pop() || "";
      const cols = line.split(/\s+/);
      if (cols.length >= 5) disk = { totalKb: parseInt(cols[1], 10), usedKb: parseInt(cols[2], 10), availKb: parseInt(cols[3], 10), use: cols[4] };
    }
  } catch {}
  return {
    cores: cpus.length,
    load1: load[0], load5: load[1], load15: load[2],
    memTotal, memFree, memUsed: memTotal - memFree,
    memPct: memTotal ? Math.round(((memTotal - memFree) / memTotal) * 100) : 0,
    uptime: os.uptime(),
    disk,
  };
}
export function listProcesses(limit) {
  const r = spawnSync("ps", ["-eo", "pid,pcpu,pmem,rss,etime,comm", "--sort=-pcpu"], { encoding: "utf8", timeout: 4000, maxBuffer: 4 * 1024 * 1024 });
  if (r.status !== 0) return [];
  return (r.stdout || "").trim().split("\n").slice(1, (limit || 25) + 1).map((line) => {
    const c = line.trim().split(/\s+/);
    return { pid: c[0], cpu: c[1], mem: c[2], rss: c[3], elapsed: c[4], name: c.slice(5).join(" ") };
  });
}
export function listPorts() {
  const r = spawnSync("ss", ["-ltnp"], { encoding: "utf8", timeout: 4000, maxBuffer: 2 * 1024 * 1024 });
  if (r.status !== 0) return [];
  return (r.stdout || "").split("\n").slice(1).map((x) => x.trim()).filter(Boolean).map((line) => {
    const m = line.match(/^(LISTEN)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/);
    return { proto: m ? m[1] : "LISTEN", recvq: m ? m[2] : "", sendq: m ? m[3] : "", local: m ? m[4] : line.split(/\s+/)[3], peer: m ? m[5] : "", proc: m ? m[6] : "" };
  });
}
export function tailFile(file, n) {
  try {
    const st = fs.statSync(file);
    const start = Math.max(0, st.size - 256 * 1024);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString("utf8").split("\n").slice(-(n || 80)).join("\n");
  } catch { return ""; }
}
export function doctorCheck(opts) {
  const { cwd, stateDir, engineBin, promptPath } = opts || {};
  const checks = [];
  const add = (id, ok, detail) => checks.push({ id, ok, detail });
  const nodeMajor = parseInt(process.versions.node.split(".")[0], 10);
  add("node", nodeMajor >= 22, "node " + process.version + (nodeMajor >= 22 ? "" : " (need >=22)"));
  add("engine", !!(engineBin && fs.existsSync(engineBin)), engineBin || "missing");
  let writable = false;
  try { ensureDir(stateDir); const p = path.join(stateDir, ".write-test-" + process.pid); fs.writeFileSync(p, "ok"); fs.unlinkSync(p); writable = true; } catch {}
  add("state-dir", writable, stateDir || "unknown");
  add("cwd", !!(cwd && fs.existsSync(cwd)), cwd || "unknown");
  const git = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: cwd || process.cwd(), encoding: "utf8", timeout: 3000 });
  add("git", git.status === 0 && /true/.test(git.stdout || ""), git.status === 0 ? "worktree ok" : "not a git worktree");
  add("prompt", !promptPath || fs.existsSync(promptPath), promptPath || "(optional)");
  add("tar", spawnSync("tar", ["--version"], { encoding: "utf8", timeout: 2000 }).status === 0, "backup/restore");
  return { ok: checks.every((c) => c.ok), checks };
}
export function humanBytes(n) {
  const x = Number(n) || 0;
  if (x < 1024) return x + " B";
  if (x < 1024 * 1024) return (x / 1024).toFixed(1) + " KB";
  if (x < 1024 * 1024 * 1024) return (x / 1024 / 1024).toFixed(1) + " MB";
  return (x / 1024 / 1024 / 1024).toFixed(2) + " GB";
}
export function isSensitiveFile(rel) {
  return /(?:^|\/)(?:\.env(?:\.|$)|id_rsa|id_ed25519|.*\.pem$|credentials\.json$|secrets?\.(?:json|ya?ml|txt))$/i.test(String(rel || ""));
}
