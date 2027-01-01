# MORGUE Plugin Ecosystem

MORGUE ships a real plugin system: a catalog, a registry, lifecycle management,
permission enforcement, an MCP manager, a skills manager and a marketplace UI.
Everything below performs actual backend actions — config writes, filesystem
scaffolds, engine calls, live MCP handshakes. No placeholder screens.

## Architecture

| Component | Where | Role |
|---|---|---|
| Plugin catalog | `scripts/morgue-plugins.mjs` → `CATALOG` | canonical manifests (id, version, kind, deps, perms) |
| Registry | `~/.local/state/morgue/plugins/registry.json` | installed plugin state, survives restarts |
| Loader / lifecycle | `installPlugin / uninstallPlugin / setEnabled / updatePlugin / repairPlugin` | DISCOVER → VALIDATE → INSTALL → CONFIGURE → ENABLE → EXECUTE → UPDATE → DISABLE → UNINSTALL |
| Dependency resolver | `resolveDependencies` | missing deps + version conflicts block install |
| Manifest validation | `validateManifest` | id/semver/category/kind/spec checks before install |
| Config manager | `loadSettings / saveSettings` (`plugins/settings.json`) | marketplace URL, repos, timeouts, log level, permission defaults |
| Permission manager | `checkPermission / setPermissionDecision / guardSecrets` | per-plugin decisions, secret redaction, audit trail |
| Event system | `appendEvent / readEvents` (`plugins/events.jsonl`) | install/update/enable/crash/recovery events |
| Health monitor | `healthCheck / markCrash / recoverInterrupted` | broken config detection, crash marks, interrupted-install rollback |
| Logging | `appendPluginLog / readPluginLogs` (`plugins/<id>/logs.jsonl`) | per-plugin log tail |
| Audit | `auditLog / readAudit` (`plugins/audit.jsonl`) | every install/permission/lifecycle action |
| Marketplace | `refreshRepositories / marketplaceSearch` | bundled catalog + JSON repository indexes (real fetch, honest offline errors) |
| Agent bridge | `enabledTools / capabilityMatch / agentHints` | relevant plugin tools appended to prompts, swarm-visible |

Execution models stay separate:

- **MCP servers** — configured in `~/.config/opencode/opencode.json`, executed by
  the engine (`stdio` and `http/sse` transports).
- **Skills** — `SKILL.md` files discovered under `.opencode/skills`,
  `.morgue/skills`, `~/.config/opencode/skills`, `~/.morgue/skills`.
- **Engine plugins** — installed through the engine's own `plugin add/remove`.
- **Built-ins** — features that already ship inside MORGUE (websearch,
  checkpoints, monitor, vision slot…).

## Slash commands

```
/plugins [marketplace|list|search <q>|info <name>|install <name>|uninstall <name>|
          enable <name>|disable <name>|update <name>|update-all|reload|doctor|
          permissions|logs <name>|config <name>|create <name>|repositories|
          dependencies <name>|repair <name>|engine]
/mcps    [list|add <name> <cmd...>|add <name> --url <url>|remove <name>|
          enable|disable|connect|disconnect <name>|restart <name>|
          tools|resources|prompts <name>|logs <name>|env <name>|auth <name>|
          status|raw]
/skills  [list|search <q>|install <name>|uninstall <name>|enable|disable <name>|
          info <name>|picker]
```

Keyboard shortcuts (no conflicts with existing bindings):

- `Ctrl+Shift+P` — plugin marketplace
- `Ctrl+Shift+M` — MCP manager
- `Ctrl+Shift+K` — skills manager

## Adding a custom plugin

1. **Local skill plugin** (fastest, no network):

   ```bash
   mkdir -p ~/.config/opencode/skills/my-plugin
   cat > ~/.config/opencode/skills/my-plugin/SKILL.md <<'EOF'
   ---
   name: my-plugin
   description: what it does
   version: 1.0.0
   ---
   # my-plugin
   instructions the agent follows...
   EOF
   ```

   It shows up under `/skills list` immediately.

2. **From inside MORGUE**: `/plugins create <name>` → paste a manifest JSON
   (`{"kind":"skill","desc":"...","perms":["fs:read"]}`) → validated, installed
   and registered.

3. **Custom repository**: `/plugins repositories` → *ADD REPOSITORY* →
   `<name> <index-url-or-local-path>`. The index is JSON:

   ```json
   { "name": "community",
     "plugins": [ { "id": "my-tool", "name": "My Tool", "version": "1.0.0",
                    "category": "developer", "kind": "skill",
                    "desc": "does a thing", "perms": ["fs:read"] } ] }
   ```

   `/plugins repositories` → *REFRESH ALL* fetches it for real; failures are
   reported per-repository and the bundled catalog keeps working offline.

4. **Native manifest** (in `scripts/morgue-plugins.mjs` `CATALOG_RAW`):
   `[name, category, kind, spec, desc, perms, credentialVars]` where `kind` is
   `mcp-local`, `mcp-http`, `engine`, `skill` or `builtin`.

## Configuring MCP servers

- `/mcps add filesystem npx -y @modelcontextprotocol/server-filesystem .`
- `/mcps add jina --url https://mcp.jina.ai/mcp`
- `/mcps add exa npx -y exa-mcp-server --env EXA_API_KEY=...`
- `/mcps enable|disable <name>` — toggles `enabled` in `opencode.json`
- `/mcps tools <name>` — live MCP handshake (`initialize` → `tools/list`),
  works for stdio and HTTP transports
- `/mcps resources <name>`, `/mcps prompts <name>` — same handshake, other
  listing methods
- `/mcps auth <name>` — engine OAuth flow for remote servers
- `/mcps env <name>` / headers via the manager menu — credentials stay in the
  engine config, never in the registry

Multiple servers run simultaneously; the engine spawns them per session.

## Permissions

Per-plugin decisions: `allow | ask | deny` over scopes
`fs:read, fs:write, net, exec, env, secrets`.
Defaults live in plugin settings (`permissionDefaults`), overrides in the
registry (`decisions`), every check is written to `audit.jsonl`.
Credential-gated plugins (Exa, Tavily, Brave, Firecrawl, GitHub…) refuse to
install until the required environment variables exist.

## Lifecycle guarantees

- Manifests validated before install; duplicates rejected.
- Dependencies resolved up front; missing/conflicting deps block install.
- Interrupted installs are detected on boot (`recoverInterrupted`) and rolled
  back or kept depending on whether the registry commit happened.
- Failed updates roll back both registry and `opencode.json`.
- Config preserved on update; cleanup on uninstall (optional keep).
- Crashes recorded (`markCrash`) and visible in `/plugins doctor`.

## Tests

```bash
npm run test:plugins     # scripts/test-morgue-plugins.mjs
node scripts/check-repo.mjs
```

Covers: catalog/search/validation, install (mcp-local, mcp-http, engine, skill,
builtin), duplicate prevention, dependency blocking, enable/disable, update +
rollback, uninstall + dependents guard, credential gating, skills lifecycle,
permission decisions + audit, health/crash/interrupted recovery, repo refresh
(local + offline failure), export/import, tool discovery + capability matching,
events/logs/settings persistence, and a real stdio MCP handshake probe.
