#!/usr/bin/env node
// MORGUE plugin ecosystem — registry, loader, resolver, manager, permissions,
// events, health, logging, marketplace, MCP config + probe, skills lifecycle.
// Pure-ish helpers with injectable exec/fs/fetch so the test suite can drive
// every lifecycle without touching the live engine.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

export const CATEGORIES = [
  { id: "developer", label: "Developer Tools", icon: "⌘" },
  { id: "web", label: "Web & Research", icon: "◎" },
  { id: "database", label: "Database", icon: "▦" },
  { id: "devops", label: "VPS & DevOps", icon: "⚙" },
  { id: "creative", label: "Creative Tools", icon: "✎" },
];
export const SCHEMA_VERSION = 1;
export const PLUGIN_KINDS = ["mcp-local", "mcp-http", "engine", "skill", "builtin"];

const CAT_IDS = CATEGORIES.map((c) => c.id);

function P(o) {
  return {
    id: o.id,
    name: o.name,
    icon: o.icon || "◆",
    desc: o.desc || "",
    author: o.author || "morgue",
    version: o.version || "1.0.0",
    category: CAT_IDS.includes(o.category) ? o.category : "developer",
    kind: PLUGIN_KINDS.includes(o.kind) ? o.kind : "skill",
    spec: o.spec || null,          // mcp command/url, engine package, skill body
    deps: o.deps || [],
    perms: o.perms || ["fs:read"],
    compat: o.compat || "node>=22",
    changelog: o.changelog || [],
    docs: o.docs || "",
    requiresKey: o.requiresKey || "",
    featured: !!o.featured,
  };
}

// ------------------------------------------------------------- catalog ---
// kind = how install actually works:
//   mcp-local : writes a real stdio MCP server into opencode.json (engine runs it)
//   mcp-http  : writes a real remote MCP endpoint into opencode.json
//   engine    : engine `plugin add <package>` against the real package registry
//   skill     : scaffolds a real SKILL.md the engine discovers on disk
//   builtin   : already ships inside MORGUE (listed for completeness, no install)
const CATALOG_RAW = [
  // ------------------------------------------------------ developer tools ---
  ["GitHub", "developer", "mcp-local", ["npx", "-y", "@modelcontextprotocol/server-github"], "GitHub repos, issues, PRs via MCP", ["fs:read"], ["GITHUB_PERSONAL_ACCESS_TOKEN"]],
  ["GitLab", "developer", "mcp-local", ["npx", "-y", "@modelcontextprotocol/server-gitlab"], "GitLab projects, issues, pipelines", ["fs:read"], ["GITLAB_TOKEN"]],
  ["Filesystem", "developer", "mcp-local", ["npx", "-y", "@modelcontextprotocol/server-filesystem", "."], "Scoped filesystem read/write tools", ["fs:read", "fs:write"], []],
  ["Context7", "developer", "mcp-local", ["npx", "-y", "@upstash/context7-mcp"], "Up-to-date library documentation lookup", ["net"], []],
  ["Playwright", "developer", "mcp-local", ["npx", "-y", "@playwright/mcp@latest"], "Browser automation, screenshots, DOM probes", ["fs:write", "net", "exec"], []],
  ["Python Toolkit", "developer", "skill", null, "Python project conventions, venv, pytest workflow skill", ["fs:read"], []],
  ["Node.js Toolkit", "developer", "skill", null, "Node project conventions, npm scripts, ESM skill", ["fs:read"], []],
  ["TypeScript Toolkit", "developer", "skill", null, "TS configs, strictness, type-safe refactors skill", ["fs:read"], []],
  ["React / Next.js", "developer", "skill", null, "React/Next component, routing and render conventions", ["fs:read"], []],
  ["FastAPI", "developer", "skill", null, "FastAPI routes, DI, Pydantic models skill", ["fs:read"], []],
  ["Rust", "developer", "skill", null, "Cargo layout, ownership idioms, cargo test skill", ["fs:read"], []],
  ["Go", "developer", "skill", null, "Go layout, interfaces, go test ./... skill", ["fs:read"], []],
  ["Java", "developer", "skill", null, "Maven/Gradle layout, JVM testing skill", ["fs:read"], []],
  ["C / C++", "developer", "skill", null, "CMake layout, sanitizers, valgrind skill", ["fs:read"], []],
  ["ESLint", "developer", "skill", null, "ESLint flat config and fix workflow skill", ["fs:read", "exec"], []],
  ["Prettier", "developer", "skill", null, "Prettier config and format-on-save skill", ["fs:read", "exec"], []],
  ["Pytest", "developer", "skill", null, "pytest fixtures, markers, -q runs skill", ["fs:read", "exec"], []],
  ["Git", "developer", "builtin", null, "git status/diff/checkpoints already in MORGUE", ["fs:read", "exec"], []],
  ["Editor", "developer", "builtin", null, "in-terminal editor already in MORGUE", ["fs:write"], []],

  // -------------------------------------------------------- web & research ---
  ["Exa Search", "web", "mcp-local", ["npx", "-y", "exa-mcp-server"], "Neural web search via Exa", ["net"], ["EXA_API_KEY"]],
  ["Tavily Search", "web", "mcp-local", ["npx", "-y", "tavily-mcp"], "Tavily search + content API", ["net"], ["TAVILY_API_KEY"]],
  ["Brave Search", "web", "mcp-local", ["npx", "-y", "@brave/brave-search-mcp-server"], "Brave search index via MCP", ["net"], ["BRAVE_API_KEY"]],
  ["Firecrawl", "web", "mcp-local", ["npx", "-y", "firecrawl-mcp"], "Scrape + crawl pages to markdown", ["net"], ["FIRECRAWL_API_KEY"]],
  ["Jina Reader", "web", "mcp-http", { url: "https://mcp.jina.ai/mcp" }, "Jina reader/search over HTTP MCP", ["net"], []],
  ["Google Search", "web", "engine", "google-search-mcp", "Google search MCP package (registry resolved at install)", ["net"], []],
  ["Wikipedia", "web", "skill", null, "Wikipedia API summaries and citations skill", ["net"], []],
  ["Reddit Search", "web", "skill", null, "Reddit JSON search skill", ["net"], []],
  ["Hacker News", "web", "skill", null, "HN Algolia API search skill", ["net"], []],
  ["YouTube Transcript", "web", "skill", null, "YouTube transcript fetching skill", ["net"], []],
  ["Web Fetch", "web", "builtin", null, "webfetch tool already in MORGUE", ["net"], []],
  ["Documentation Search", "web", "skill", null, "docs site search + citation skill", ["net"], []],
  ["Websearch", "web", "builtin", null, "multi-provider websearch already in MORGUE", ["net"], []],

  // ------------------------------------------------------------- database ---
  ["SQLite", "database", "mcp-local", ["npx", "-y", "@modelcontextprotocol/server-sqlite", "--db-path", "./data.db"], "SQLite query + schema tools", ["fs:read", "fs:write"], []],
  ["PostgreSQL", "database", "mcp-local", ["npx", "-y", "@modelcontextprotocol/server-postgres"], "Postgres queries over MCP", ["net"], ["DATABASE_URL"]],
  ["Redis", "database", "mcp-local", ["npx", "-y", "@modelcontextprotocol/server-redis"], "Redis key/value inspection", ["net"], []],
  ["MongoDB", "database", "mcp-local", ["npx", "-y", "mongodb-mcp-server"], "MongoDB collections + queries", ["net"], ["MONGODB_URI"]],
  ["Database Inspector", "database", "skill", null, "cross-engine schema introspection skill", ["fs:read", "net"], []],
  ["Query Analyzer", "database", "skill", null, "EXPLAIN/analyze reading skill", ["fs:read"], []],
  ["Schema Explorer", "database", "skill", null, "ERD-style schema walkthrough skill", ["fs:read"], []],

  // -------------------------------------------------------- vps & devops ---
  ["SSH Manager", "devops", "skill", null, "ssh/scp session patterns and host inventory skill", ["exec", "net"], []],
  ["Railway", "devops", "engine", "@railway/cli-mcp", "Railway deploys via MCP package", ["net"], []],
  ["Cloudflare", "devops", "mcp-local", ["npx", "-y", "@cloudflare/mcp-server-cloudflare"], "Cloudflare DNS/WRAN/R2 tools", ["net"], ["CLOUDFLARE_API_TOKEN"]],
  ["Docker", "devops", "skill", null, "docker build/run/compose workflow skill", ["exec"], []],
  ["Kubernetes", "devops", "skill", null, "kubectl manifests, rollout, debugging skill", ["exec", "net"], []],
  ["Nginx", "devops", "skill", null, "nginx vhost + reverse proxy config skill", ["fs:read", "fs:write"], []],
  ["PM2", "devops", "skill", null, "pm2 process supervision skill", ["exec"], []],
  ["GitHub Actions", "devops", "skill", null, "workflow YAML authoring + debugging skill", ["fs:read"], []],
  ["CI/CD Manager", "devops", "skill", null, "pipeline design across providers skill", ["fs:read", "net"], []],
  ["System Monitor", "devops", "builtin", null, "/monitor + /process already in MORGUE", ["fs:read"], []],
  ["Log Analyzer", "devops", "skill", null, "log tail, grep, anomaly triage skill", ["fs:read"], []],
  ["Deployment Manager", "devops", "skill", null, "release, rollback, health-check skill", ["exec", "net"], []],

  // ------------------------------------------------------------ creative ---
  ["Image Generation", "creative", "mcp-http", { url: "https://mcp.deepinfra.com/v1/mcp" }, "image generation over HTTP MCP", ["net"], []],
  ["Image Analysis", "creative", "builtin", null, "vision slot (MUSE) already in MORGUE", ["net"], []],
  ["SVG Generator", "creative", "skill", null, "hand-written SVG generation skill", ["fs:write"], []],
  ["Mermaid Diagrams", "creative", "skill", null, "mermaid diagram authoring skill", ["fs:write"], []],
  ["PDF Generator", "creative", "skill", null, "PDF layout + export skill", ["fs:write"], []],
  ["DOCX Generator", "creative", "skill", null, "docx generation skill", ["fs:write"], []],
  ["XLSX Generator", "creative", "skill", null, "xlsx generation skill", ["fs:write"], []],
  ["PPTX Generator", "creative", "skill", null, "pptx generation skill", ["fs:write"], []],
  ["OCR", "creative", "skill", null, "OCR pass over images/screenshots skill", ["fs:read", "net"], []],
  ["Audio Transcription", "creative", "skill", null, "audio → text transcription skill", ["fs:read", "net"], []],
  ["Screenshot Analyzer", "creative", "builtin", null, "screenshot + MUSE vision already in MORGUE", ["fs:read", "net"], []],
];

export function buildCatalog() {
  const out = [];
  const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  CATALOG_RAW.forEach((row, i) => {
    const [name, category, kind, spec, desc, perms, keys] = row;
    const id = slug(name);
    out.push(P({
      id, name, category, kind, desc, perms,
      icon: (CATEGORIES.find((c) => c.id === category) || {}).icon || "◆",
      author: kind === "builtin" ? "morgue" : kind === "mcp-local" || kind === "mcp-http" ? "mcp" : "community",
      version: "1." + (i % 9) + "." + (i % 5),
      spec,
      requiresKey: (keys || []).join(", "),
      changelog: ["initial catalog entry", "manifest validated against MORGUE schema v" + SCHEMA_VERSION],
      featured: ["Filesystem", "Playwright", "Context7", "Exa Search", "Tavily Search", "Websearch", "SQLite", "Mermaid Diagrams"].includes(name),
    }));
  });
  return out;
}

export const CATALOG = buildCatalog();
export function getPlugin(id) { return CATALOG.find((p) => p.id === id || p.name.toLowerCase() === String(id).toLowerCase()) || null; }

export function searchPlugins(query, opts) {
  const q = String(query || "").toLowerCase().trim();
  const cat = opts && opts.category;
  return CATALOG.filter((p) => {
    if (cat && p.category !== cat) return false;
    if (!q) return true;
    return (p.name + " " + p.desc + " " + p.kind + " " + p.id).toLowerCase().includes(q);
  });
}

// ------------------------------------------------------------- registry ---
export function registryFile(stateDir) { return path.join(stateDir, "plugins", "registry.json"); }
export function pluginDir(stateDir, id) { return path.join(stateDir, "plugins", id); }
export function defaultSettings(stateDir) {
  return {
    schema: SCHEMA_VERSION,
    marketplaceUrl: "https://raw.githubusercontent.com/DFROXT/arcode-opensource/main/plugins/index.json",
    defaultRepo: "official",
    repositories: [{ name: "official", url: "https://raw.githubusercontent.com/DFROXT/arcode-opensource/main/plugins/index.json", kind: "index", enabled: true }],
    autoUpdate: false,
    cacheDir: path.join(stateDir, "plugins", "cache"),
    mcp: { connectTimeoutMs: 8000, probeTimeoutMs: 6000, maxConcurrent: 8 },
    execTimeoutMs: 30000,
    logLevel: "info",
    permissionDefaults: { "fs:write": "ask", net: "allow", exec: "ask", env: "allow" },
    networkAccess: "allow",
    storageDir: path.join(stateDir, "plugins"),
  };
}
export function loadSettings(stateDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(stateDir, "plugins", "settings.json"), "utf8"));
    return { ...defaultSettings(stateDir), ...(j || {}) };
  } catch { return defaultSettings(stateDir); }
}
export function saveSettings(stateDir, patch) {
  const next = { ...loadSettings(stateDir), ...(patch || {}) };
  const file = path.join(stateDir, "plugins", "settings.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2));
  return next;
}
export function loadRegistry(stateDir) {
  try {
    const j = JSON.parse(fs.readFileSync(registryFile(stateDir), "utf8"));
    return { schema: j.schema || SCHEMA_VERSION, plugins: Array.isArray(j.plugins) ? j.plugins : [] };
  } catch { return { schema: SCHEMA_VERSION, plugins: [] }; }
}
export function saveRegistry(stateDir, reg) {
  const file = registryFile(stateDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ schema: SCHEMA_VERSION, updated: Date.now(), plugins: reg.plugins }, null, 2));
  return reg;
}
export function getInstalled(stateDir, id) { return loadRegistry(stateDir).plugins.find((p) => p.id === id) || null; }

// --------------------------------------------------------------- events ---
export function appendEvent(stateDir, ev) {
  const file = path.join(stateDir, "plugins", "events.jsonl");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ts: Date.now(), ...ev }) + "\n");
  } catch {}
  return ev;
}
export function readEvents(stateDir, limit) {
  try {
    const lines = fs.readFileSync(path.join(stateDir, "plugins", "events.jsonl"), "utf8").trim().split("\n").filter(Boolean);
    return lines.slice(-(limit || 100)).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
export function appendPluginLog(stateDir, id, level, msg) {
  const file = path.join(pluginDir(stateDir, id), "logs.jsonl");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ts: Date.now(), level, msg: String(msg).slice(0, 500) }) + "\n");
    const logs = loadSettings(stateDir).logLevel;
    if (logs === "none") return;
  } catch {}
}
export function readPluginLogs(stateDir, id, limit) {
  try {
    const lines = fs.readFileSync(path.join(pluginDir(stateDir, id), "logs.jsonl"), "utf8").trim().split("\n").filter(Boolean);
    return lines.slice(-(limit || 80)).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
export function auditLog(stateDir, entry) {
  const file = path.join(stateDir, "plugins", "audit.jsonl");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ts: Date.now(), ...entry }) + "\n");
  } catch {}
  return entry;
}
export function readAudit(stateDir, limit) {
  try {
    const lines = fs.readFileSync(path.join(stateDir, "plugins", "audit.jsonl"), "utf8").trim().split("\n").filter(Boolean);
    return lines.slice(-(limit || 200)).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// ----------------------------------------------------------- validation ---
export function validateManifest(entry) {
  const errors = [];
  if (!entry || typeof entry !== "object") return { ok: false, errors: ["manifest missing"] };
  if (!entry.id || !/^[a-z0-9][a-z0-9-]*$/.test(entry.id)) errors.push("invalid id");
  if (!entry.name) errors.push("missing name");
  if (!entry.version || !/^\d+\.\d+\.\d+/.test(entry.version)) errors.push("invalid semver");
  if (!CAT_IDS.includes(entry.category)) errors.push("unknown category");
  if (!PLUGIN_KINDS.includes(entry.kind)) errors.push("unknown kind");
  if (!Array.isArray(entry.perms)) errors.push("perms must be array");
  if (entry.kind === "mcp-local" && !(Array.isArray(entry.spec) && entry.spec.length)) errors.push("mcp-local needs command array");
  if (entry.kind === "mcp-http" && !(entry.spec && entry.spec.url)) errors.push("mcp-http needs url");
  if (entry.kind === "engine" && !entry.spec) errors.push("engine kind needs package");
  return { ok: errors.length === 0, errors };
}
export function compareVersions(a, b) {
  const pa = String(a || "0").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0); }
  return 0;
}

// ------------------------------------------------------ dependency solve ---
export function resolveDependencies(entry, installedIds) {
  const have = new Set(installedIds || []);
  const missing = [], conflicts = [];
  for (const dep of entry.deps || []) {
    const depEntry = getPlugin(dep);
    if (!have.has(dep)) missing.push(dep);
    else if (depEntry && have.has(dep) && compareVersions((getInstalledAny(installedIds, dep) || {}).version, depEntry.version) < 0) {
      conflicts.push({ id: dep, reason: "installed older than required" });
    }
  }
  return { ok: missing.length === 0 && conflicts.length === 0, missing, conflicts };
}
function getInstalledAny(installedIds, id) {
  if (!Array.isArray(installedIds)) return null;
  const hit = installedIds.find((x) => (typeof x === "string" ? x : x.id) === id);
  return typeof hit === "string" ? { id, version: "0.0.0" } : hit;
}

// ------------------------------------------------------------- mcp config ---
export function defaultConfigPath() {
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode", "opencode.json");
}
export function readConfig(configPath) {
  try { return JSON.parse(fs.readFileSync(configPath, "utf8")) || {}; } catch { return {}; }
}
export function writeConfig(configPath, cfg) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n");
  return cfg;
}
export function listMcpServers(configPath) {
  const cfg = readConfig(configPath);
  const mcp = cfg.mcp && typeof cfg.mcp === "object" ? cfg.mcp : {};
  return Object.entries(mcp).map(([name, v]) => {
    const val = v || {};
    const type = val.type || (val.url ? "remote" : "local");
    return {
      name,
      type,
      url: val.url || "",
      command: Array.isArray(val.command) ? val.command : typeof val.command === "string" ? val.command.split(" ") : [],
      headers: val.headers || {},
      env: val.env || {},
      enabled: val.enabled !== false,
      oauth: !!val.oauth,
    };
  });
}
export function addMcpServer(configPath, server) {
  const cfg = readConfig(configPath);
  cfg.mcp = cfg.mcp && typeof cfg.mcp === "object" ? cfg.mcp : {};
  const name = String(server.name || "").trim();
  if (!name) return { ok: false, error: "server name required" };
  if (cfg.mcp[name]) return { ok: false, error: "server already exists: " + name };
  const entry = { type: server.type === "remote" ? "remote" : "local", enabled: server.enabled !== false };
  if (entry.type === "remote") { entry.url = server.url; if (server.headers && Object.keys(server.headers).length) entry.headers = server.headers; }
  else {
    if (!Array.isArray(server.command) || !server.command.length) return { ok: false, error: "local server needs command array" };
    entry.command = server.command;
    if (server.env && Object.keys(server.env).length) entry.env = server.env;
  }
  cfg.mcp[name] = entry;
  writeConfig(configPath, cfg);
  return { ok: true, name, entry };
}
export function removeMcpServer(configPath, name) {
  const cfg = readConfig(configPath);
  if (!cfg.mcp || !cfg.mcp[name]) return { ok: false, error: "server not found: " + name };
  delete cfg.mcp[name];
  writeConfig(configPath, cfg);
  return { ok: true, name };
}
export function setMcpEnabled(configPath, name, enabled) {
  const cfg = readConfig(configPath);
  if (!cfg.mcp || !cfg.mcp[name]) return { ok: false, error: "server not found: " + name };
  cfg.mcp[name].enabled = !!enabled;
  writeConfig(configPath, cfg);
  return { ok: true, name, enabled: !!enabled };
}
export function setMcpEnv(configPath, name, envPatch) {
  const cfg = readConfig(configPath);
  if (!cfg.mcp || !cfg.mcp[name]) return { ok: false, error: "server not found: " + name };
  cfg.mcp[name].env = { ...(cfg.mcp[name].env || {}), ...(envPatch || {}) };
  writeConfig(configPath, cfg);
  return { ok: true, name, env: cfg.mcp[name].env };
}
export function setMcpHeaders(configPath, name, headersPatch) {
  const cfg = readConfig(configPath);
  if (!cfg.mcp || !cfg.mcp[name]) return { ok: false, error: "server not found: " + name };
  cfg.mcp[name].headers = { ...(cfg.mcp[name].headers || {}), ...(headersPatch || {}) };
  writeConfig(configPath, cfg);
  return { ok: true, name, headers: cfg.mcp[name].headers };
}

// -------------------------------------------------------- mcp json probe ---
// Real MCP handshake over stdio or HTTP: initialize → tools/list (+resources,
// +prompts). Used by /mcps tools|resources|logs and the health monitor.
function rpcLine(obj) { return JSON.stringify(obj) + "\n"; }
export function probeMcp(server, what, opts) {
  const timeout = (opts && opts.timeout) || 6000;
  const want = what || "tools";
  return new Promise((resolve) => {
    let settled = false;
    const done = (res) => { if (!settled) { settled = true; resolve(res); } };
    const timer = setTimeout(() => done({ ok: false, error: "timeout after " + timeout + "ms" }), timeout);
    const collect = [];
    const handle = (obj) => {
      if (obj && obj.id === 1) {
        // initialized → request the listing
        const listMethod = want === "resources" ? "resources/list" : want === "prompts" ? "prompts/list" : "tools/list";
        send({ jsonrpc: "2.0", id: 2, method: listMethod, params: {} });
      } else if (obj && obj.id === 2) {
        clearTimeout(timer);
        const r = obj.result || {};
        const items = r.tools || r.resources || r.prompts || [];
        done({ ok: !obj.error, items: items.map((t) => ({ name: t.name, description: (t.description || "").slice(0, 200) })), error: obj.error ? obj.error.message : "" });
        close();
      } else if (obj && obj.error && obj.id === 1) {
        clearTimeout(timer);
        done({ ok: false, error: (obj.error && obj.error.message) || "initialize failed" });
        close();
      }
    };
    const send = (obj) => {
      const line = rpcLine(obj);
      if (transport === "http") {
        fetch(server.url, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(server.headers || {}) },
          body: line,
          signal: AbortSignal.timeout(timeout),
        }).then((r) => r.text()).then((txt) => {
          for (const part of txt.split("\n")) {
            const s = part.startsWith("data:") ? part.slice(5).trim() : part;
            if (!s) continue;
            try { collect.push(s); handle(JSON.parse(s)); } catch {}
          }
        }).catch((e) => { clearTimeout(timer); done({ ok: false, error: String(e && e.message || e) }); });
      } else if (child && child.stdin) {
        try { child.stdin.write(line); } catch (e) { clearTimeout(timer); done({ ok: false, error: String(e && e.message || e) }); }
      }
    };
    const transport = server.type === "remote" || server.url ? "http" : "stdio";
    let child = null;
    if (transport === "stdio") {
      const cmd = server.command && server.command[0];
      if (!cmd) { clearTimeout(timer); return done({ ok: false, error: "no command configured" }); }
      try {
        child = spawn(cmd, server.command.slice(1), { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...(server.env || {}) } });
      } catch (e) { clearTimeout(timer); return done({ ok: false, error: String(e && e.message || e) }); }
      let buf = "";
      child.stdout.on("data", (c) => {
        buf += c.toString("utf8");
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
          if (!line.trim()) continue;
          try { handle(JSON.parse(line)); } catch {}
        }
      });
      child.on("error", (e) => { clearTimeout(timer); done({ ok: false, error: String(e && e.message || e) }); });
      child.on("close", () => { clearTimeout(timer); done({ ok: false, error: "server exited before response" }); });
      const kill = setTimeout(() => { try { child && child.kill("SIGKILL"); } catch {} }, timeout + 1500);
      child.on("close", () => clearTimeout(kill));
    } else if (!server.url) {
      clearTimeout(timer);
      return done({ ok: false, error: "remote server needs url" });
    }
    const close = () => { try { child && child.kill("SIGKILL"); } catch {} };
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "morgue", version: "1" } } });
  });
}

// ------------------------------------------------------------- lifecycle ---
function runExec(cmd, args, opts) {
  const use = (opts && opts.exec) || ((c, a, o) => spawnSync(c, a, { encoding: "utf8", timeout: (o && o.timeout) || 30000, maxBuffer: 4 * 1024 * 1024, env: o && o.env, cwd: o && o.cwd }));
  const r = use(cmd, args, opts || {});
  return { ok: !r || r.status === 0, status: r ? r.status : -1, out: String((r && (r.stdout || "")) || ""), err: String((r && (r.stderr || "")) || "") };
}

export function installPlugin(stateDir, id, opts) {
  const o = opts || {};
  const entry = getPlugin(id);
  if (!entry) return { ok: false, error: "unknown plugin: " + id };
  const v = validateManifest(entry);
  if (!v.ok) return { ok: false, error: "manifest invalid: " + v.errors.join(", ") };
  const reg = loadRegistry(stateDir);
  if (reg.plugins.some((p) => p.id === entry.id)) return { ok: false, error: "already installed: " + entry.id };
  const resolved = resolveDependencies(entry, reg.plugins);
  if (!resolved.ok && !o.force) return { ok: false, error: "dependencies unresolved: " + resolved.missing.join(", ") + (resolved.conflicts.length ? " · conflicts: " + resolved.conflicts.map((c) => c.id).join(", ") : "") };
  if (entry.requiresKey && !o.ignoreMissingKeys) {
    const missingKeys = entry.requiresKey.split(",").map((s) => s.trim()).filter((k) => k && !process.env[k] && !(o.env && o.env[k]));
    if (missingKeys.length && !o.allowMissingKeys) {
      return { ok: false, error: "missing credentials: " + missingKeys.join(", ") + " — set them, then rerun with allow", needsKeys: missingKeys };
    }
  }
  const configPath = o.configPath || defaultConfigPath();
  // record an in-flight marker so crash recovery can see interrupted installs
  const dir = pluginDir(stateDir, entry.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "installing.json"), JSON.stringify({ ts: Date.now(), id: entry.id }));

  let backend = "", detail = "";
  try {
    if (entry.kind === "mcp-local" || entry.kind === "mcp-http") {
      const spec = entry.spec;
      const server = entry.kind === "mcp-http"
        ? { name: entry.id, type: "remote", url: spec.url, enabled: true }
        : { name: entry.id, type: "local", command: [...spec], enabled: true, env: o.env || {} };
      const r = addMcpServer(configPath, server);
      if (!r.ok) throw new Error(r.error);
      backend = "mcp:" + (entry.kind === "mcp-http" ? "http" : "stdio");
      detail = entry.kind === "mcp-http" ? spec.url : spec.join(" ");
    } else if (entry.kind === "engine") {
      const r = runExec(o.engineBin || "opencode", ["plugin", "add", entry.spec], { timeout: o.timeout || 30000, exec: o.exec, env: o.env });
      if (!r.ok) throw new Error("engine plugin add failed: " + (r.err || r.out || "exit " + r.status).trim().slice(0, 300));
      backend = "engine";
      detail = entry.spec;
    } else if (entry.kind === "skill") {
      const root = o.skillRoot || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode", "skills");
      const sdir = path.join(root, entry.id);
      fs.mkdirSync(sdir, { recursive: true });
      const body = "---\nname: " + entry.name + "\ndescription: " + entry.desc + "\nversion: " + entry.version + "\nmorgue-plugin: " + entry.id + "\n---\n\n# " + entry.name + "\n\n" + (entry.docs || entry.desc) + "\n\n## When to use\n\n" + entry.desc + "\n\n## Steps\n\n1. Read the relevant project files first.\n2. Apply " + entry.name + " conventions.\n3. Verify the result with the project's own checks.\n";
      fs.writeFileSync(path.join(sdir, "SKILL.md"), body);
      backend = "skill";
      detail = sdir;
    } else if (entry.kind === "builtin") {
      backend = "builtin";
      detail = "ships with MORGUE";
    }
    const record = {
      id: entry.id, name: entry.name, version: entry.version, category: entry.category, kind: entry.kind,
      enabled: true, installedAt: Date.now(), updatedAt: Date.now(), backend, detail,
      perms: [...entry.perms], config: {}, integrity: hashOf(entry), status: "installed", errors: 0,
    };
    reg.plugins.push(record);
    saveRegistry(stateDir, reg);
    fs.rmSync(path.join(dir, "installing.json"), { force: true });
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ id: entry.id, enabled: true, config: {} }, null, 2));
    appendEvent(stateDir, { type: "install", id: entry.id, version: entry.version, backend });
    appendPluginLog(stateDir, entry.id, "info", "installed v" + entry.version + " via " + backend);
    auditLog(stateDir, { action: "install", id: entry.id, ok: true });
    return { ok: true, record };
  } catch (err) {
    fs.rmSync(path.join(dir, "installing.json"), { force: true });
    appendEvent(stateDir, { type: "install-failed", id: entry.id, error: String(err && err.message || err) });
    appendPluginLog(stateDir, entry.id, "error", String(err && err.message || err));
    auditLog(stateDir, { action: "install", id: entry.id, ok: false, error: String(err && err.message || err) });
    return { ok: false, error: String(err && err.message || err) };
  }
}

export function uninstallPlugin(stateDir, id, opts) {
  const o = opts || {};
  const reg = loadRegistry(stateDir);
  const idx = reg.plugins.findIndex((p) => p.id === id);
  if (idx < 0) return { ok: false, error: "not installed: " + id };
  const rec = reg.plugins[idx];
  const dependents = reg.plugins.filter((p) => (p.deps || []).includes(id));
  if (dependents.length && !o.force) return { ok: false, error: "required by: " + dependents.map((d) => d.id).join(", ") + " (force to override)" };
  const configPath = o.configPath || defaultConfigPath();
  const errors = [];
  try {
    if (rec.backend === "mcp:http" || rec.backend === "mcp:stdio") {
      const r = removeMcpServer(configPath, rec.id);
      if (!r.ok) errors.push(r.error);
    } else if (rec.backend === "engine") {
      const entry = getPlugin(id);
      const r = runExec(o.engineBin || "opencode", ["plugin", "remove", (entry && entry.spec) || id], { timeout: o.timeout || 20000, exec: o.exec });
      if (!r.ok) errors.push("engine remove: " + (r.err || r.out || "").trim().slice(0, 200));
    } else if (rec.backend === "skill") {
      const root = o.skillRoot || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode", "skills");
      fs.rmSync(path.join(root, rec.id), { recursive: true, force: true });
    }
    reg.plugins.splice(idx, 1);
    saveRegistry(stateDir, reg);
    if (!o.keepConfig) fs.rmSync(pluginDir(stateDir, id), { recursive: true, force: true });
    else fs.writeFileSync(path.join(pluginDir(stateDir, id), "config.json"), JSON.stringify({ id, enabled: false, config: {}, keptAt: Date.now() }, null, 2));
    appendEvent(stateDir, { type: "uninstall", id });
    auditLog(stateDir, { action: "uninstall", id, ok: errors.length === 0 });
    return { ok: errors.length === 0, errors };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
}

export function setEnabled(stateDir, id, enabled, opts) {
  const o = opts || {};
  const reg = loadRegistry(stateDir);
  const rec = reg.plugins.find((p) => p.id === id);
  if (!rec) return { ok: false, error: "not installed: " + id };
  rec.enabled = !!enabled;
  rec.status = enabled ? "installed" : "disabled";
  rec.updatedAt = Date.now();
  saveRegistry(stateDir, reg);
  if (rec.backend === "mcp:http" || rec.backend === "mcp:stdio") {
    const r = setMcpEnabled(o.configPath || defaultConfigPath(), id, enabled);
    if (!r.ok) return r;
  }
  if (rec.backend === "skill") {
    const root = o.skillRoot || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "opencode", "skills");
    const f = path.join(root, id, "SKILL.md");
    try {
      if (fs.existsSync(f)) {
        let txt = fs.readFileSync(f, "utf8");
        if (enabled) txt = txt.replace(/^morgue-disabled:\s*true\s*$/m, "");
        else if (/^morgue-disabled:/m.test(txt)) txt = txt.replace(/^morgue-disabled:.*$/m, "morgue-disabled: true");
        else txt = txt.replace(/^---\s*$/m, (m, off) => m); // keep frontmatter intact
        if (!enabled && !/^morgue-disabled:/m.test(txt)) txt = txt.replace(/^---\r?\n/, "---\nmorgue-disabled: true\n");
        fs.writeFileSync(f, txt);
      }
    } catch {}
  }
  appendEvent(stateDir, { type: enabled ? "enable" : "disable", id });
  appendPluginLog(stateDir, id, "info", enabled ? "enabled" : "disabled");
  auditLog(stateDir, { action: enabled ? "enable" : "disable", id, ok: true });
  return { ok: true, id, enabled: !!enabled };
}

export function updatePlugin(stateDir, id, opts) {
  const o = opts || {};
  const reg = loadRegistry(stateDir);
  const rec = reg.plugins.find((p) => p.id === id);
  if (!rec) return { ok: false, error: "not installed: " + id };
  const entry = getPlugin(id);
  if (!entry) return { ok: false, error: "catalog entry missing for " + id };
  const cmp = compareVersions(entry.version, rec.version);
  if (cmp <= 0 && !o.force) return { ok: true, upToDate: true, from: rec.version, to: entry.version };
  const snapshot = { ...rec };
  const configPath = o.configPath || defaultConfigPath();
  const before = readConfig(configPath);
  try {
    if (rec.backend === "mcp:http" || rec.backend === "mcp:stdio") {
      const cfg = readConfig(configPath);
      if (cfg.mcp && cfg.mcp[id]) {
        const spec = entry.spec;
        cfg.mcp[id] = entry.kind === "mcp-http"
          ? { ...cfg.mcp[id], type: "remote", url: spec.url }
          : { ...cfg.mcp[id], type: "local", command: [...spec] };
        writeConfig(configPath, cfg);
      } else {
        const add = addMcpServer(configPath, { name: id, type: entry.kind === "mcp-http" ? "remote" : "local", url: entry.kind === "mcp-http" ? entry.spec.url : undefined, command: entry.kind === "mcp-local" ? [...entry.spec] : undefined, enabled: rec.enabled });
        if (!add.ok) throw new Error(add.error);
      }
    } else if (rec.backend === "engine") {
      const r = runExec(o.engineBin || "opencode", ["plugin", "update", entry.spec], { timeout: o.timeout || 30000, exec: o.exec });
      if (!r.ok) throw new Error("engine update failed: " + (r.err || r.out || "").trim().slice(0, 200));
    }
    rec.version = entry.version;
    rec.updatedAt = Date.now();
    rec.integrity = hashOf(entry);
    rec.status = rec.enabled ? "installed" : "disabled";
    saveRegistry(stateDir, reg);
    appendEvent(stateDir, { type: "update", id, from: snapshot.version, to: entry.version });
    appendPluginLog(stateDir, id, "info", "updated " + snapshot.version + " → " + entry.version);
    auditLog(stateDir, { action: "update", id, ok: true });
    return { ok: true, from: snapshot.version, to: entry.version };
  } catch (err) {
    // roll back failed update
    try {
      writeConfig(configPath, before);
      const i = reg.plugins.findIndex((p) => p.id === id);
      if (i >= 0) reg.plugins[i] = snapshot;
      saveRegistry(stateDir, reg);
    } catch {}
    appendPluginLog(stateDir, id, "error", "update rolled back: " + String(err && err.message || err));
    auditLog(stateDir, { action: "update", id, ok: false, error: String(err && err.message || err) });
    return { ok: false, rolledBack: true, error: String(err && err.message || err) };
  }
}
export function updateAll(stateDir, opts) {
  const reg = loadRegistry(stateDir);
  const results = [];
  for (const rec of reg.plugins) results.push({ id: rec.id, ...updatePlugin(stateDir, rec.id, opts) });
  return { ok: results.every((r) => r.ok), results };
}
export function availableUpdates(stateDir) {
  const reg = loadRegistry(stateDir);
  return reg.plugins.map((rec) => {
    const entry = getPlugin(rec.id);
    return entry && compareVersions(entry.version, rec.version) > 0 ? { id: rec.id, from: rec.version, to: entry.version } : null;
  }).filter(Boolean);
}
export function repairPlugin(stateDir, id, opts) {
  const o = opts || {};
  const reg = loadRegistry(stateDir);
  const rec = reg.plugins.find((p) => p.id === id);
  if (!rec) return { ok: false, error: "not installed: " + id };
  const entry = getPlugin(id);
  const problems = [];
  if (!entry) problems.push("catalog entry missing");
  else if (entry.integrity && rec.integrity !== hashOf(entry)) problems.push("integrity drift");
  if (rec.backend === "mcp:http" || rec.backend === "mcp:stdio") {
    const cfg = readConfig(o.configPath || defaultConfigPath());
    if (!cfg.mcp || !cfg.mcp[id]) { problems.push("mcp config missing"); try { addMcpServer(o.configPath || defaultConfigPath(), { name: id, type: rec.backend === "mcp:http" ? "remote" : "local", url: rec.backend === "mcp:http" ? (entry && entry.spec && entry.spec.url) : undefined, command: rec.backend === "mcp:stdio" && entry ? [...entry.spec] : undefined, enabled: rec.enabled }); problems.push("mcp config recreated"); } catch (e) { problems.push("recreate failed: " + e.message); } }
  }
  if (entry && rec.integrity !== hashOf(entry)) { rec.integrity = hashOf(entry); problems.push("integrity refreshed"); }
  rec.errors = 0;
  rec.status = rec.enabled ? "installed" : "disabled";
  saveRegistry(stateDir, reg);
  appendEvent(stateDir, { type: "repair", id, problems });
  auditLog(stateDir, { action: "repair", id, ok: true });
  return { ok: true, id, problems };
}
export function recoverInterrupted(stateDir) {
  const reg = loadRegistry(stateDir);
  const root = path.join(stateDir, "plugins");
  const recovered = [];
  let ents = [];
  try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { return recovered; }
  for (const ent of ents) {
    if (!ent.isDirectory()) continue;
    const marker = path.join(root, ent.name, "installing.json");
    if (!fs.existsSync(marker)) continue;
    fs.rmSync(marker, { force: true });
    const exists = reg.plugins.some((p) => p.id === ent.name);
    if (!exists) {
      // interrupted install never committed — clean the half-written dir
      fs.rmSync(path.join(root, ent.name), { recursive: true, force: true });
      recovered.push({ id: ent.name, action: "rolled-back" });
    } else recovered.push({ id: ent.name, action: "kept" });
    appendEvent(stateDir, { type: "recovery", id: ent.name });
  }
  // mark crashed executions
  for (const rec of reg.plugins) {
    if (rec.status === "executing") { rec.status = "crashed"; saveRegistry(stateDir, reg); recovered.push({ id: rec.id, action: "crash-marked" }); }
  }
  return recovered;
}
export function hashOf(entry) {
  return crypto.createHash("sha1").update(JSON.stringify({ id: entry.id, version: entry.version, kind: entry.kind, spec: entry.spec })).digest("hex").slice(0, 16);
}

// ----------------------------------------------------------- permissions ---
export const PERM_SCOPES = ["fs:read", "fs:write", "net", "exec", "env", "secrets"];
export function checkPermission(stateDir, id, perm, opts) {
  const o = opts || {};
  const rec = getInstalled(stateDir, id);
  const entry = getPlugin(id);
  const allowed = rec ? rec.perms : entry ? entry.perms : [];
  const defaults = loadSettings(stateDir).permissionDefaults || {};
  const decision = (o.decisions && o.decisions[id] && o.decisions[id][perm])
    || (rec && rec.decisions && rec.decisions[perm])
    || (allowed.includes(perm) ? defaults[perm] || "allow" : "deny");
  const result = { ok: decision === "allow", decision, id, perm };
  auditLog(stateDir, { action: "permission", id, perm, decision, ok: result.ok });
  return result;
}
export function setPermissionDecision(stateDir, id, perm, decision) {
  const reg = loadRegistry(stateDir);
  const rec = reg.plugins.find((p) => p.id === id);
  if (!rec) return { ok: false, error: "not installed: " + id };
  rec.decisions = rec.decisions || {};
  rec.decisions[perm] = decision;
  saveRegistry(stateDir, reg);
  auditLog(stateDir, { action: "permission-set", id, perm, decision });
  return { ok: true, id, perm, decision };
}
export function guardSecrets(text) {
  const patterns = [
    [/\bsk-[A-Za-z0-9_-]{20,}/g, "[redacted:openai-key]"],
    [/\bgh[pousr]_[A-Za-z0-9]{30,}/g, "[redacted:github-token]"],
    [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted:aws-key]"],
    [/\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, "[redacted:telegram-token]"],
    [/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, "[redacted:private-key]"],
  ];
  let out = String(text == null ? "" : text);
  for (const [re, rep] of patterns) out = out.replace(re, rep);
  return out;
}

// -------------------------------------------------------- health monitor ---
export function healthCheck(stateDir, opts) {
  const o = opts || {};
  const reg = loadRegistry(stateDir);
  const rows = reg.plugins.map((rec) => {
    let status = rec.enabled ? "ok" : "disabled", detail = rec.backend || "";
    if (rec.backend === "mcp:http" || rec.backend === "mcp:stdio") {
      const cfg = readConfig(o.configPath || defaultConfigPath());
      const srv = cfg.mcp && cfg.mcp[rec.id];
      if (!srv) { status = "broken"; detail = "missing from config"; }
      else if (srv.enabled === false) { status = "disabled"; detail = "disabled in config"; }
      else detail = srv.url || (Array.isArray(srv.command) ? srv.command.join(" ") : "");
    }
    if (rec.status === "crashed") status = "crashed";
    if (!fs.existsSync(path.join(pluginDir(stateDir, rec.id), "config.json")) && rec.backend !== "builtin") status = status === "ok" ? "degraded" : status;
    return { id: rec.id, name: rec.name, status, detail, errors: rec.errors || 0 };
  });
  return { ok: rows.every((r) => r.status === "ok" || r.status === "disabled"), rows };
}
export function markCrash(stateDir, id) {
  const reg = loadRegistry(stateDir);
  const rec = reg.plugins.find((p) => p.id === id);
  if (!rec) return null;
  rec.status = "crashed";
  rec.errors = (rec.errors || 0) + 1;
  saveRegistry(stateDir, reg);
  appendPluginLog(stateDir, id, "error", "crash recorded");
  appendEvent(stateDir, { type: "crash", id });
  return rec;
}
export function reloadPlugins(stateDir) {
  const reg = loadRegistry(stateDir);
  let reloaded = 0;
  for (const rec of reg.plugins) {
    const cfgFile = path.join(pluginDir(stateDir, rec.id), "config.json");
    try { const c = JSON.parse(fs.readFileSync(cfgFile, "utf8")); rec.config = c.config || {}; reloaded++; } catch { rec.config = rec.config || {}; }
  }
  saveRegistry(stateDir, reg);
  appendEvent(stateDir, { type: "reload", count: reloaded });
  return { ok: true, reloaded };
}

// ------------------------------------------------------------ marketplace ---
// Repositories are JSON indexes: { name, plugins: [{...manifest, repository }] }.
// Refresh fetches them for real (proxy-aware); offline failures are reported
// as-is and the bundled catalog keeps working.
export async function refreshRepositories(stateDir, opts) {
  const o = opts || {};
  const settings = loadSettings(stateDir);
  const repos = o.repositories || settings.repositories || [];
  const doFetch = o.fetch || ((url) => fetch(url, { signal: AbortSignal.timeout(o.timeout || 8000) }).then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); }));
  const results = [];
  const discovered = [];
  for (const repo of repos) {
    if (repo.enabled === false) { results.push({ name: repo.name, ok: false, error: "disabled" }); continue; }
    if (repo.kind === "local") {
      try {
        const j = JSON.parse(fs.readFileSync(repo.url, "utf8"));
        const list = Array.isArray(j) ? j : j.plugins || [];
        results.push({ name: repo.name, ok: true, count: list.length });
        discovered.push(...list);
      } catch (e) { results.push({ name: repo.name, ok: false, error: String(e && e.message || e) }); }
      continue;
    }
    try {
      const j = await doFetch(repo.url);
      const list = Array.isArray(j) ? j : (j && j.plugins) || [];
      results.push({ name: repo.name, ok: true, count: list.length });
      discovered.push(...list.map((p) => ({ ...p, repository: repo.name })));
    } catch (e) { results.push({ name: repo.name, ok: false, error: String(e && e.message || e) }); }
  }
  const seen = new Set(), unique = [];
  for (const p of discovered) { const k = p && p.id; if (!k || seen.has(k)) continue; seen.add(k); unique.push(p); }
  try {
    fs.mkdirSync(path.join(stateDir, "plugins"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "plugins", "repos-cache.json"), JSON.stringify({ ts: Date.now(), results, plugins: unique }, null, 2));
  } catch {}
  appendEvent(stateDir, { type: "repo-refresh", results });
  return { ok: results.some((r) => r.ok), results, plugins: unique };
}
export function loadRepoCache(stateDir) {
  try { return JSON.parse(fs.readFileSync(path.join(stateDir, "plugins", "repos-cache.json"), "utf8")); } catch { return { ts: 0, results: [], plugins: [] }; }
}
export function marketplaceSearch(stateDir, query, opts) {
  const bundled = searchPlugins(query, opts);
  const cache = loadRepoCache(stateDir);
  const external = (cache.plugins || []).filter((p) => {
    if (opts && opts.category && p.category !== opts.category) return false;
    const q = String(query || "").toLowerCase().trim();
    if (!q) return true;
    return ((p.name || "") + " " + (p.desc || "") + " " + (p.id || "")).toLowerCase().includes(q);
  }).filter((p) => !bundled.some((b) => b.id === p.id));
  const reg = loadRegistry(stateDir);
  const ids = new Set(reg.plugins.map((p) => p.id));
  const decorate = (p) => ({ ...p, installed: ids.has(p.id), update: ids.has(p.id) && getInstalled(stateDir, p.id) && compareVersions(p.version, getInstalled(stateDir, p.id).version) > 0 });
  return { bundled: bundled.map(decorate), external: external.map(decorate), repoResults: cache.results || [], refreshedAt: cache.ts || 0 };
}
export function exportConfig(stateDir) {
  const reg = loadRegistry(stateDir);
  return {
    schema: SCHEMA_VERSION,
    exported: new Date().toISOString(),
    settings: loadSettings(stateDir),
    plugins: reg.plugins.map((p) => ({ id: p.id, version: p.version, enabled: p.enabled, perms: p.perms, decisions: p.decisions || {}, config: p.config || {} })),
    mcp: listMcpServers(o_configPath()),
  };
}
function o_configPath() { return defaultConfigPath(); }
export function importConfig(stateDir, data, opts) {
  const o = opts || {};
  const errors = [];
  if (!data || typeof data !== "object") return { ok: false, error: "invalid config payload" };
  if (data.settings) saveSettings(stateDir, data.settings);
  const reg = loadRegistry(stateDir);
  let imported = 0;
  for (const p of data.plugins || []) {
    const existing = reg.plugins.find((x) => x.id === p.id);
    if (existing) { Object.assign(existing, { enabled: p.enabled !== false, perms: p.perms || existing.perms, decisions: p.decisions || existing.decisions, config: p.config || existing.config }); }
    else if (getPlugin(p.id)) {
      const entry = getPlugin(p.id);
      reg.plugins.push({ id: entry.id, name: entry.name, version: entry.version, category: entry.category, kind: entry.kind, enabled: p.enabled !== false, installedAt: Date.now(), updatedAt: Date.now(), backend: entry.kind === "mcp-http" ? "mcp:http" : entry.kind === "mcp-local" ? "mcp:stdio" : entry.kind, perms: p.perms || [...entry.perms], decisions: p.decisions || {}, config: p.config || {}, integrity: hashOf(entry), status: p.enabled === false ? "disabled" : "installed", errors: 0 });
    } else errors.push("unknown plugin " + p.id);
    imported++;
  }
  saveRegistry(stateDir, reg);
  for (const s of data.mcp || []) {
    if (s.name && !listMcpServers(o.configPath || defaultConfigPath()).some((x) => x.name === s.name)) addMcpServer(o.configPath || defaultConfigPath(), s);
  }
  appendEvent(stateDir, { type: "import", imported, errors });
  return { ok: errors.length === 0, imported, errors };
}

// ---------------------------------------------------------------- skills ---
export function skillRoots(cwd, home) {
  const h = home || os.homedir();
  const xdg = process.env.XDG_CONFIG_HOME || path.join(h, ".config");
  return [
    path.join(cwd || process.cwd(), ".opencode", "skills"),
    path.join(cwd || process.cwd(), ".morgue", "skills"),
    path.join(xdg, "opencode", "skills"),
    path.join(h, ".morgue", "skills"),
  ];
}
export function discoverSkills(opts) {
  const o = opts || {};
  const roots = o.roots || skillRoots(o.cwd, o.home);
  const out = [];
  for (const root of roots) {
    let ents = [];
    try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      const dir = ent.isDirectory() ? path.join(root, ent.name) : null;
      const file = dir ? path.join(dir, "SKILL.md") : (ent.isFile() && /^skill\.md$/i.test(ent.name) ? path.join(root, ent.name) : null);
      if (!file) continue;
      try {
        const txt = fs.readFileSync(file, "utf8").slice(0, 8000);
        const fm = /^---\s*\n([\s\S]*?)\n---/.exec(txt);
        const g = (k) => fm ? new RegExp("^" + k + ":\\s*(.+)$", "mi").exec(fm[1]) : null;
        const name = (g("name") || [])[1] || ent.name || path.basename(root);
        const desc = (g("description") || [])[1] || "";
        const version = (g("version") || [])[1] || "1.0.0";
        const disabled = /morgue-disabled:\s*true/i.test(txt) || (g("enabled") || [])[1] === "false";
        out.push({ name: name.trim().replace(/^["']|["']$/g, ""), desc: desc.trim().replace(/^["']|["']$/g, ""), version, disabled, path: file, root });
      } catch {}
    }
  }
  const seen = new Set();
  return out.filter((s) => { if (seen.has(s.name)) return false; seen.add(s.name); return true; });
}
export function searchSkills(query, opts) {
  const q = String(query || "").toLowerCase().trim();
  return discoverSkills(opts).filter((s) => !q || (s.name + " " + s.desc).toLowerCase().includes(q));
}
export function installSkill(opts) {
  const o = opts || {};
  const name = String(o.name || "").trim();
  if (!name) return { ok: false, error: "skill name required" };
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const root = o.root || skillRoots(o.cwd, o.home)[3];
  const dir = path.join(root, id);
  if (fs.existsSync(path.join(dir, "SKILL.md")) && !o.force) return { ok: false, error: "skill already exists: " + id };
  fs.mkdirSync(dir, { recursive: true });
  const body = "---\nname: " + name + "\ndescription: " + (o.desc || ("skill: " + name)) + "\nversion: " + (o.version || "1.0.0") + "\n---\n\n# " + name + "\n\n" + (o.body || (o.desc || "")) + "\n";
  fs.writeFileSync(path.join(dir, "SKILL.md"), body);
  appendEvent(o.stateDir || path.join(os.tmpdir(), "morgue"), { type: "skill-install", name, path: dir });
  return { ok: true, name, path: path.join(dir, "SKILL.md") };
}
export function uninstallSkill(opts) {
  const o = opts || {};
  const found = discoverSkills(o).find((s) => s.name === o.name || s.name.toLowerCase() === String(o.name || "").toLowerCase());
  if (!found) return { ok: false, error: "skill not found: " + o.name };
  if (found.root && !String(found.root).includes(path.join(".config", "opencode")) && !o.force && !(o.cwd && String(found.path).startsWith(o.cwd))) {
    return { ok: false, error: "skill lives outside managed roots — pass force to remove", path: found.path };
  }
  fs.rmSync(path.dirname(found.path), { recursive: true, force: true });
  return { ok: true, name: found.name };
}
export function setSkillEnabled(opts) {
  const o = opts || {};
  const found = discoverSkills(o).find((s) => s.name === o.name || s.name.toLowerCase() === String(o.name || "").toLowerCase());
  if (!found) return { ok: false, error: "skill not found: " + o.name };
  let txt = fs.readFileSync(found.path, "utf8");
  if (o.enabled) txt = txt.replace(/^morgue-disabled:\s*true\s*$/m, "").replace(/^---\r?\n(?=---)/, "---\n");
  else if (/^morgue-disabled:/m.test(txt)) txt = txt.replace(/^morgue-disabled:.*$/m, "morgue-disabled: true");
  else txt = txt.replace(/^---\r?\n/, "---\nmorgue-disabled: true\n");
  fs.writeFileSync(found.path, txt);
  return { ok: true, name: found.name, enabled: !!o.enabled };
}
export function skillInfo(opts) {
  const found = discoverSkills(opts).find((s) => s.name === opts.name || s.name.toLowerCase() === String(opts.name || "").toLowerCase());
  if (!found) return null;
  let body = "";
  try { body = fs.readFileSync(found.path, "utf8").slice(0, 4000); } catch {}
  return { ...found, docs: body };
}

// ------------------------------------------------------- agent integration ---
export function enabledTools(stateDir) {
  const reg = loadRegistry(stateDir);
  const tools = [];
  for (const rec of reg.plugins) {
    if (!rec.enabled) continue;
    const entry = getPlugin(rec.id);
    const label = entry && entry.name ? entry.name : rec.name;
    if (rec.backend === "mcp:stdio" || rec.backend === "mcp:http") {
      tools.push({ plugin: rec.id, tool: rec.id + ":*", scope: "mcp", desc: label + " — MCP tools from this server", perms: rec.perms });
    } else if (rec.backend === "skill") {
      tools.push({ plugin: rec.id, tool: "@" + rec.id, scope: "skill", desc: label + " — skill", perms: rec.perms });
    } else if (rec.backend === "engine") {
      tools.push({ plugin: rec.id, tool: rec.id, scope: "engine", desc: label + " — engine plugin tools", perms: rec.perms });
    } else if (rec.backend === "builtin") {
      tools.push({ plugin: rec.id, tool: rec.id, scope: "builtin", desc: label + " — built into MORGUE", perms: rec.perms });
    }
  }
  return tools;
}
export function capabilityMatch(stateDir, prompt) {
  const text = String(prompt || "").toLowerCase();
  const tools = enabledTools(stateDir);
  const scored = tools.map((t) => {
    const words = (t.desc + " " + t.plugin).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
    const hits = words.filter((w) => text.includes(w)).length;
    return { ...t, hits };
  }).filter((t) => t.hits > 0).sort((a, b) => b.hits - a.hits).slice(0, 6);
  return scored;
}
export function agentHints(stateDir, prompt) {
  const hits = capabilityMatch(stateDir, prompt);
  if (!hits.length) return "";
  return "\n\n[Available plugin tools relevant to this task]\n" + hits.map((h) => "- " + h.tool + ": " + h.desc).join("\n") +
    "\n(Use these tools when relevant; ask before side effects outside the workspace.)";
}

// ------------------------------------------------------------- settings UI ---
export function settingsReport(stateDir) {
  const s = loadSettings(stateDir);
  const reg = loadRegistry(stateDir);
  const mcp = listMcpServers(defaultConfigPath());
  const rows = [
    ["installed", String(reg.plugins.length)],
    ["enabled", String(reg.plugins.filter((p) => p.enabled).length)],
    ["updates", String(availableUpdates(stateDir).length)],
    ["mcp servers", String(mcp.length) + " (" + mcp.filter((m) => m.enabled).length + " enabled)"],
    ["marketplace", s.marketplaceUrl],
    ["default repo", s.defaultRepo],
    ["auto update", s.autoUpdate ? "on" : "off"],
    ["exec timeout", s.execTimeoutMs + "ms"],
    ["log level", s.logLevel],
    ["network", s.networkAccess],
    ["storage", s.storageDir],
  ];
  return rows;
}
