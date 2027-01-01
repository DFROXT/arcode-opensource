// Tests for `m update` / `m --update` / `/update` headless self-update flow.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const here = path.dirname(new URL(import.meta.url).pathname);
const repo = path.resolve(here, "..");
const tui = fs.readFileSync(path.join(here, "morgue-tui.mjs"), "utf8");

// 1. Wiring: CLI entrypoints, help, TUI command, copy list.
assert.match(tui, /if \(args\[0\] === "update" \|\| args\[0\] === "upgrade" \|\| args\.includes\("--update"\)\)/, "headless update aliases wired");
assert.match(tui, /updateMorgue\(\{ headless: true \}\)/, "headless update invoked from main");
assert.match(tui, /m update\s+pull latest repo \+ sync all MORGUE modules/, "help screen documents m update");
assert.match(tui, /case "update": return commandUpdate\(\)/, "/update slash command wired");
assert.match(tui, /function commandUpdate\(\)/, "commandUpdate handler present");
assert.match(tui, /updateMorgue\(\{ headless: true \}\)/, "slash update runs headless updater inside TUI");
assert.match(tui, /function relaunchTui\(\)/, "TUI relaunch helper present");
assert.match(tui, /spawnSync\(process\.execPath, process\.argv\.slice\(1\)/, "relaunch re-execs new build");
assert.match(tui, /setTimeout\(\(\) => relaunchTui\(\), 320\)/, "/update auto-reloads after sync");
assert.match(tui, /Stay on the alternate screen while the new build boots/, "relaunch keeps alternate screen");
const relaunchBody = tui.slice(tui.indexOf("function relaunchTui()"), tui.indexOf("function commandUpdate()"));
assert.ok(!relaunchBody.includes("1049l"), "relaunch does not expose underlying terminal/opencode screen");
assert.ok(!relaunchBody.includes("?25h"), "relaunch keeps cursor hidden through boot");
assert.match(tui, /copyIf\("scripts\/morgue-studio\.mjs"/, "update copies studio module");
assert.match(tui, /copyIf\("scripts\/explainer-render\.py"/, "update copies renderer");
assert.match(tui, /Installed files were left untouched/, "failed pull aborts without clobbering install");

function git(cwd, args) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 60000,
    env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@example.com" },
  });
  assert.equal(r.status, 0, "git " + args.join(" ") + " failed: " + (r.stderr || r.stdout));
  return (r.stdout || "").trim();
}

// 2. End-to-end: local bare remote -> source mirror -> headless update into app dir.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "morgue-update-"));
try {
  const remote = path.join(tmp, "remote.git");
  const work = path.join(tmp, "work");
  const src = path.join(tmp, "src");
  const app = path.join(tmp, "app");
  const home = path.join(tmp, "home");
  fs.mkdirSync(path.join(work, "scripts"), { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  git(tmp, ["init", "--bare", "-b", "main", remote]);
  git(tmp, ["init", "-b", "main", work]);
  git(work, ["remote", "add", "origin", remote]);
  fs.copyFileSync(path.join(here, "morgue-tui.mjs"), path.join(work, "scripts", "morgue-tui.mjs"));
  fs.writeFileSync(path.join(work, "scripts", "morgue-studio.mjs"), "// v1 studio\n");
  git(work, ["add", "."]);
  git(work, ["commit", "-m", "v1"]);
  git(work, ["push", "-u", "origin", "main"]);
  git(tmp, ["clone", "--depth", "1", "--branch", "main", remote, src]);

  // Installed flat app tree (mirrors /usr/local/lib/arcode).
  for (const f of fs.readdirSync(here)) {
    if (/\.(mjs|py)$/.test(f) && fs.statSync(path.join(here, f)).isFile()) {
      fs.copyFileSync(path.join(here, f), path.join(app, f));
    }
  }

  // Publish v2 to the remote.
  fs.writeFileSync(path.join(work, "scripts", "morgue-studio.mjs"), "// v2 studio MARKER_UPDATE_OK\n");
  git(work, ["add", "."]);
  git(work, ["commit", "-m", "v2"]);
  git(work, ["push", "origin", "main"]);

  const env = { ...process.env, MORGUE_SRC: src, HOME: home, MORGUE_STATE_DIR: path.join(tmp, "state") };
  const r1 = spawnSync(process.execPath, [path.join(app, "morgue-tui.mjs"), "update"], { encoding: "utf8", timeout: 60000, env });
  assert.equal(r1.status, 0, "update exits 0: " + r1.stdout + r1.stderr);
  assert.match(r1.stdout, /MORGUE update/);
  assert.match(r1.stdout, /commit\s+[0-9a-f]{4,}/);
  assert.match(r1.stdout, /morgue-studio\.mjs/);
  assert.match(fs.readFileSync(path.join(app, "morgue-studio.mjs"), "utf8"), /MARKER_UPDATE_OK/, "studio module updated from latest commit");

  // Already up to date run still succeeds.
  const r2 = spawnSync(process.execPath, [path.join(app, "morgue-tui.mjs"), "--update"], { encoding: "utf8", timeout: 60000, env });
  assert.equal(r2.status, 0, "--update exits 0: " + r2.stdout + r2.stderr);
  assert.match(r2.stdout, /up to date/);

  // Pull failure leaves installed files untouched and exits non-zero.
  fs.writeFileSync(path.join(app, "morgue-studio.mjs"), "// LOCAL_KEEP\n");
  git(src, ["remote", "set-url", "origin", path.join(tmp, "missing-remote.git")]);
  const r3 = spawnSync(process.execPath, [path.join(app, "morgue-tui.mjs"), "update"], { encoding: "utf8", timeout: 60000, env });
  assert.notEqual(r3.status, 0, "failed pull returns non-zero");
  assert.match(r3.stdout, /Update failed/);
  assert.match(r3.stdout, /Installed files were left untouched/);
  assert.match(fs.readFileSync(path.join(app, "morgue-studio.mjs"), "utf8"), /LOCAL_KEEP/, "failed update does not clobber install");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log("morgue-update tests: PASS (CLI aliases, pull+sync, up-to-date, failed-pull safety)");
