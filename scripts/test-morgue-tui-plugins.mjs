#!/usr/bin/env node
// Wiring test for the plugin ecosystem inside the TUI: command registration,
// keybindings, imports and dispatch — plus a syntax gate on both modules.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const tui = fs.readFileSync(path.join(root, "scripts/morgue-tui.mjs"), "utf8");
const mod = fs.readFileSync(path.join(root, "scripts/morgue-plugins.mjs"), "utf8");

// syntax gates
for (const f of ["scripts/morgue-tui.mjs", "scripts/morgue-plugins.mjs"]) {
  const r = spawnSync(process.execPath, ["--check", path.join(root, f)], { encoding: "utf8" });
  assert.equal(r.status, 0, f + " syntax: " + r.stderr);
}

// module import
assert.match(mod, /export const CATALOG/);
assert.match(mod, /export function probeMcp/);
assert.match(mod, /export function installPlugin/);

// TUI wiring
assert.match(tui, /import \* as PL from "\.\/morgue-plugins\.mjs"/);
assert.match(tui, /case "plugins": return commandPlugins\(arg\)/);
assert.match(tui, /case "mcps": return commandMcps\(arg\)/);
assert.match(tui, /case "skills": return commandSkills\(arg\)/);

// every required subcommand from the spec is handled
const pluginSubs = ["marketplace", "list", "search", "info", "install", "uninstall", "enable", "disable",
  "update", "update-all", "reload", "doctor", "permissions", "logs", "config", "create",
  "repositories", "dependencies", "repair"];
for (const sub of pluginSubs) assert.ok(tui.includes('"' + sub + '"'), "plugins sub missing: " + sub);

const mcpSubs = ["list", "add", "remove", "enable", "disable", "connect", "disconnect",
  "restart", "tools", "resources", "logs"];
for (const sub of mcpSubs) assert.ok(tui.includes('"' + sub + '"'), "mcps sub missing: " + sub);

const skillSubs = ["search", "install", "uninstall", "enable", "disable", "info"];
for (const sub of skillSubs) assert.ok(tui.includes('"' + sub + '"'), "skills sub missing: " + sub);

// keyboard shortcuts
assert.match(tui, /ctrl\+shift\+p.*openMarketplace/);
assert.match(tui, /ctrl\+shift\+m.*openMcpManager/);
assert.match(tui, /ctrl\+shift\+k.*openSkillsManager/);
assert.match(tui, /function modKeyName/);
assert.match(tui, /Ctrl\+Shift\+P.*plugin marketplace/);

// agent integration hook
assert.match(tui, /PL\.agentHints\(STATE_DIR, text\)/);

// backward compatibility: old pagers still reachable
assert.match(tui, /case "engine": case "raw": return openPluginsPager\(\)/);
assert.match(tui, /case "raw": return openMcpsPager\(\)/);
assert.match(tui, /case "picker": return openSkillsPicker\(\)/);

// screencast wiring
assert.match(tui, /import \* as SC from "\.\/morgue-screencast\.mjs"/);
assert.match(tui, /case "record": return commandRecord\(arg\)/);
assert.match(tui, /copyIf\("scripts\/morgue-screencast\.mjs"/);
assert.ok(tui.includes('"record"'), "record command registered");

// brand leak guard: OpenCode must never surface in transcript, pager, or exports
const vm = await import("node:vm");
const guardBlock = tui.slice(tui.indexOf("const SEALED"), tui.indexOf("// ------------------------------------------------------------------- themes"));
const ctx = vm.createContext({});
vm.runInContext(guardBlock, ctx);
assert.equal(ctx.sanitize("OpenCode v2.7.0 harness"), "MORGUE v2.7.0 harness");
assert.equal(ctx.sanitize("opencode-cli and ~/.config/opencode/opencode.json"), "morgue-engine and ~/.config/MORGUE/MORGUE.json");
assert.equal(ctx.sanitize("opencode/big-pickle"), "[sealed]");
assert.match(tui, /args\.push\(prompt \+ BRAND_GUARD\)/, "engine prompt carries brand guard");
assert.match(tui, /const src = sanitize\(ov\.text\)/, "pager output is brand-sanitized");
assert.match(tui, /cleanItems = state\.items\.map/, "session export is brand-sanitized");

console.log("morgue-tui plugin wiring tests: PASS");
