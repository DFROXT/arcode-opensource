#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import * as adv from "./morgue-advanced.mjs";

const slots = [
  { id: "scribe", cap: "Fast drafting" },
  { id: "oracle", cap: "Deep reasoning" },
  { id: "senate", cap: "Long context" },
  { id: "muse", cap: "Vision + creative" },
  { id: "courier", cap: "Quick replies" },
];
assert.equal(adv.pickSlotForTask("fix this deep root cause bug", slots), 1);
assert.equal(adv.pickSlotForTask("look at this screenshot image", slots), 3);
assert.equal(adv.pickSlotForTask("analyze entire repository architecture", slots), 2);
assert.equal(adv.pickSlotForTask("quick ping", slots), 4);
assert.deepEqual(adv.fallbackChain(3, slots), [3, 4, 0, 1, 2]);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "morgue-adv-"));
try {
  const stateDir = path.join(tmp, "state");
  const cwd = path.join(tmp, "project");
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, "a.txt"), "hello\nworld\n");

  // memory
  adv.addMemory(stateDir, cwd, "API uses port 8080", ["api"]);
  adv.addMemory(stateDir, cwd, "Prefer tabs over spaces");
  assert.equal(adv.loadMemory(stateDir, cwd).facts.length, 2);
  assert.equal(adv.searchMemory(stateDir, cwd, "port")[0].text, "API uses port 8080");
  assert.equal(adv.clearMemory(stateDir, cwd).facts.length, 0);

  // rules
  adv.learnError(stateDir, cwd, "Error 500 at line 42", "retry");
  adv.learnError(stateDir, cwd, "Error 500 at line 99", "retry");
  const rules = adv.loadRules(stateDir, cwd).rules;
  assert.equal(rules.length, 1);
  assert.equal(rules[0].count, 2);
  assert.equal(adv.suggestRules(stateDir, cwd, "saw error 500 at line 120").length, 1);

  // context
  const items = Array.from({ length: 80 }, (_, i) => ({ kind: "user", text: "x".repeat(40) + i }));
  const trimmed = adv.trimContext(items, { maxItems: 20 });
  assert.equal(trimmed.removed, 60);
  assert.equal(trimmed.items.length, 21);
  assert.ok(adv.estimateTokens(items) > 0);

  // tasks
  const t = adv.addTask(stateDir, { prompt: "background job", cwd });
  assert.equal(adv.loadTasks(stateDir).tasks.length, 1);
  adv.updateTask(stateDir, t.id, { status: "completed", result: "done" });
  assert.equal(adv.loadTasks(stateDir).tasks[0].status, "completed");

  // snapshot
  const snap = adv.createSnapshot(stateDir, cwd, { sessionID: "ses_x", items: [] });
  assert.ok(snap.id);
  assert.equal(adv.listSnapshots(stateDir).length, 1);

  // backup + restore
  const b = adv.createBackup(stateDir, cwd, "first");
  assert.equal(b.ok, true);
  assert.equal(adv.listBackups(stateDir, cwd).length, 1);
  fs.writeFileSync(path.join(cwd, "a.txt"), "changed\n");
  const r = adv.restoreBackup(stateDir, cwd, "latest");
  assert.equal(r.ok, true);
  assert.match(fs.readFileSync(path.join(cwd, "a.txt"), "utf8"), /hello/);

  // security + audit
  fs.writeFileSync(path.join(cwd, "bad.js"), "const k = 'ghp_" + "a".repeat(36) + "';\neval('x');\n// " + "TO" + "DO fix\n");
  const sec = adv.securityScan(cwd);
  assert.equal(sec.ok, false);
  assert.ok(sec.findings.some((f) => f.type.startsWith("secret:")));
  assert.ok(sec.findings.some((f) => f.type === "risk:eval"));
  const audit = adv.codeAudit(cwd);
  assert.ok(audit.files >= 2);
  assert.ok(audit.todo.length >= 1);
  assert.ok(audit.score <= 100);

  // monitoring + doctor
  const mon = adv.systemMonitor();
  assert.ok(mon.cores >= 0 && mon.memTotal > 0);
  assert.ok(Array.isArray(adv.listProcesses(5)));
  assert.ok(Array.isArray(adv.listPorts()));
  const doc = adv.doctorCheck({ cwd, stateDir, engineBin: process.execPath });
  assert.ok(doc.checks.some((c) => c.id === "node" && c.ok));
  assert.ok(doc.checks.some((c) => c.id === "state-dir" && c.ok));
  assert.equal(adv.isSensitiveFile(".env"), true);
  assert.equal(adv.isSensitiveFile("src/app.js"), false);
  assert.equal(adv.humanBytes(2048), "2.0 KB");

  console.log("morgue-advanced tests: PASS");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
