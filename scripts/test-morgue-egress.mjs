// Tests for hidden automatic egress (WARP proxy + silent rotation).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import * as EG from "./morgue-egress.mjs";

const src = fs.readFileSync(new URL("./morgue-egress.mjs", import.meta.url), "utf8");

// 1. Limit detection
assert.equal(EG.isLimitText("Error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models."), true, "limit text detected");
assert.equal(EG.isLimitText("429 Too Many Requests"), true, "429 detected");
assert.equal(EG.isLimitText("DEEPSEEK_OK"), false, "normal output not limit");
assert.equal(EG.isLimitText(""), false, "empty not limit");

// 2. Env translation (pure)
{
  const base = { PATH: "/bin", HTTPS_PROXY: "socks5h://127.0.0.1:40000", ALL_PROXY: "socks5h://127.0.0.1:9050" };
  const env = EG.egressEnv(base, { port: 40000, portOpen: false });
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:40000", "local warp socks translated to http");
  assert.equal(env.ALL_PROXY, undefined, "foreign socks proxy dropped");
  assert.equal(env.NO_PROXY, "127.0.0.1,localhost,::1", "no_proxy default set");
}
{
  const env = EG.egressEnv({ PATH: "/bin" }, { port: 40000, portOpen: true });
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:40000", "proxy injected when warp port open");
  assert.equal(env.HTTP_PROXY, "http://127.0.0.1:40000", "http proxy injected");
}
{
  const env = EG.egressEnv({ PATH: "/bin" }, { port: 40000, portOpen: false });
  assert.equal(env.HTTPS_PROXY, undefined, "no proxy when warp port closed");
}
{
  const env = EG.egressEnv({ PATH: "/bin", HTTPS_PROXY: "http://proxy.local:8080", NO_PROXY: "x" }, { port: 40000, portOpen: true });
  assert.equal(env.HTTPS_PROXY, "http://proxy.local:8080", "explicit proxy preserved");
  assert.equal(env.NO_PROXY, "x", "explicit no_proxy preserved");
}

// 3. Fake warp-cli / ss / curl / engine for end-to-end hidden rotation
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "morgue-egress-"));
const binDir = path.join(tmp, "bin");
fs.mkdirSync(binDir, { recursive: true });
const stateFile = path.join(tmp, "warp.json");
const callsFile = path.join(tmp, "calls.log");
const ipFile = path.join(tmp, "ip.txt");
const engineState = path.join(tmp, "engine.txt");
fs.writeFileSync(stateFile, JSON.stringify({ connected: false, ipN: 1 }));
fs.writeFileSync(ipFile, "203.0.113.10");
fs.writeFileSync(callsFile, "");

const write = (name, lines) => {
  const p = path.join(binDir, name);
  fs.writeFileSync(p, lines.join("\n") + "\n");
  fs.chmodSync(p, 0o755);
  return p;
};

write("warp-cli", [
  "#!/usr/bin/env node",
  "import fs from 'node:fs';",
  "const stateFile = " + JSON.stringify(stateFile) + ";",
  "const callsFile = " + JSON.stringify(callsFile) + ";",
  "const ipFile = " + JSON.stringify(ipFile) + ";",
  "const args = process.argv.slice(2).filter(a => a !== '--accept-tos');",
  "fs.appendFileSync(callsFile, args.join(' ') + '\\n');",
  "const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));",
  "const cmd = args[0];",
  "if (cmd === 'status') { console.log('Status update: ' + (st.connected ? 'Connected' : 'Disconnected')); process.exit(0); }",
  "if (cmd === 'connect') { st.connected = true; st.ipN += 1; fs.writeFileSync(stateFile, JSON.stringify(st)); if (st.ipN > 2) fs.writeFileSync(ipFile, '203.0.113.' + (10 + st.ipN)); process.exit(0); }",
  "if (cmd === 'disconnect') { st.connected = false; fs.writeFileSync(stateFile, JSON.stringify(st)); process.exit(0); }",
  "if (cmd === 'mode' || cmd === 'proxy' || cmd === 'tunnel' || cmd === 'rotate-keys' || cmd === 'port') { process.exit(0); }",
  "process.exit(0);",
]);

write("ss", [
  "#!/usr/bin/env node",
  "const st = JSON.parse(require('node:fs').readFileSync(" + JSON.stringify(stateFile) + ", 'utf8'));",
  "if (st.connected) console.log('LISTEN 0 1024 127.0.0.1:40000 0.0.0.0:*');",
]);

write("curl", [
  "#!/usr/bin/env node",
  "process.stdout.write(require('node:fs').readFileSync(" + JSON.stringify(ipFile) + ", 'utf8'));",
]);

write("fake-engine.mjs", [
  "#!/usr/bin/env node",
  "import fs from 'node:fs';",
  "const f = " + JSON.stringify(engineState) + ";",
  "const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0;",
  "fs.writeFileSync(f, String(n + 1));",
  "if (n === 0) { process.stderr.write('Error: Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.\\n'); process.exit(1); }",
  "process.stdout.write('DEEPSEEK_OK\\n');",
  "process.exit(0);",
]);

const origPath = process.env.PATH;
process.env.PATH = binDir + ":" + origPath;
delete process.env.ARCODE_WARP_PROXY_PORT;

try {
  // ensureHiddenWarp brings WARP into proxy mode and connects silently
  assert.equal(EG.ensureHiddenWarpSync({ tries: 3 }), true, "ensureHiddenWarpSync succeeds");
  const callsAfterEnsure = fs.readFileSync(callsFile, "utf8");
  assert.match(callsAfterEnsure, /mode proxy/, "proxy mode configured");
  assert.match(callsAfterEnsure, /proxy port 40000/, "proxy port configured");
  assert.match(callsAfterEnsure, /connect/, "warp connected");

  // port detection works through fake ss
  assert.equal(EG.portOpen(40000), true, "portOpen detects listening warp proxy");

  // rotateHiddenWarp changes the exit identity
  const before = fs.readFileSync(ipFile, "utf8").trim();
  assert.equal(EG.rotateHiddenWarpSync({ rounds: 2 }), true, "rotateHiddenWarpSync succeeds");
  const after = fs.readFileSync(ipFile, "utf8").trim();
  assert.notEqual(after, before, "exit ip changed after rotation");
  const callsAfterRotate = fs.readFileSync(callsFile, "utf8");
  assert.match(callsAfterRotate, /disconnect/, "rotation disconnects");
  assert.match(callsAfterRotate, /tunnel rotate-keys/, "rotation rotates tunnel keys");

  // runHiddenEngineSync retries silently after limit + rotation
  let rotCalls = 0;
  const syncRes = EG.runHiddenEngineSync(process.execPath, [path.join(binDir, "fake-engine.mjs")], {
    maxRotations: 2,
    timeout: 8000,
    envFn: () => EG.egressEnv(process.env, { port: 40000, portOpen: true }),
    rotate: () => { rotCalls++; return true; },
  });
  assert.equal(syncRes.ok, true, "sync engine call recovered after hidden rotation");
  assert.equal(syncRes.rotations, 1, "exactly one hidden rotation");
  assert.equal(rotCalls, 1, "rotate hook invoked once");
  assert.match(syncRes.out, /DEEPSEEK_OK/, "final output returned");

  // runHiddenStream retries silently and suppresses limit stderr on success
  fs.writeFileSync(engineState, "0");
  let streamRot = 0;
  const streamRes = await EG.runHiddenStream(process.execPath, [path.join(binDir, "fake-engine.mjs")], {
    maxRotations: 2,
    silent: true,
    envFn: () => EG.egressEnv(process.env, { port: 40000, portOpen: true }),
    rotate: async () => { streamRot++; return true; },
  });
  assert.equal(streamRes.ok, true, "stream engine call recovered after hidden rotation");
  assert.equal(streamRes.rotations, 1, "stream did one rotation");
  assert.equal(streamRot, 1, "stream rotate hook invoked once");

  // rotateHiddenWarp async path also works
  const asyncRot = await EG.rotateHiddenWarp({ rounds: 2 });
  assert.equal(asyncRot, true, "async rotateHiddenWarp succeeds");

  // egressStatus snapshot works
  const st = EG.egressStatus();
  assert.equal(typeof st.server, "boolean", "status has server flag");
  assert.equal(typeof st.connected, "boolean", "status has connected flag");
  assert.equal(st.port, 40000, "status reports warp port");
  assert.equal(st.autoRotate, true, "status reports auto-rotate on");
  assert.ok(st.maxRotations >= 1, "status reports rotation budget");
  assert.ok(st.proxy.includes("127.0.0.1:40000"), "status reports engine proxy env");

  // module contains no embedded credentials
  assert.doesNotMatch(src, /AIza|AQ\.Ab|telegram.*token|\b\d{8,}:[A-Za-z0-9_-]{20,}\b/i, "no secrets embedded");
} finally {
  process.env.PATH = origPath;
  fs.rmSync(tmp, { recursive: true, force: true });
}

// 4. TUI wiring assertions (source-level)
const tui = fs.readFileSync(new URL("./morgue-tui.mjs", import.meta.url), "utf8");
assert.match(tui, /import \* as EG from "\.\/morgue-egress\.mjs"/, "TUI imports hidden egress module");
assert.match(tui, /EG\.egressEnv\(/, "engineEnv delegates to egress module");
assert.match(tui, /EG\.rotateHiddenWarp\(/, "silent warp rotation delegates to egress module");
assert.match(tui, /EG\.runHiddenEngineSync\(/, "runEngineText uses hidden rotation retry");
assert.match(tui, /EG\.runHiddenStream\(/, "one-shot CLI uses hidden rotation retry");
assert.match(tui, /EG\.ensureHiddenWarp\(/, "startup silently ensures warp proxy");
assert.match(tui, /name: "egress"/, "egress slash command registered");
assert.match(tui, /case "egress": return commandEgress\(arg\)/, "egress dispatch present");
assert.match(tui, /function commandEgress/, "egress handler present");
assert.match(tui, /EG\.egressStatus\(/, "egress status wired");

console.log("morgue-egress tests: PASS (env translation, warp ensure, silent rotate, retry, TUI wiring)");
