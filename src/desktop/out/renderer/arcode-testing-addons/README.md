# Arcode Testing Addons

Experimental testing addons for Arcode, loaded by `../arcode-testing-features.js`.
Nothing here touches the app bundle.

## Files

| File | Purpose |
|---|---|
| `addons.json` | Manifest: list of addons (`id`, `name`, `description`, `entry`, `version`, `enabledByDefault`). |
| `hello-world.js` | Sample addon: renders a counter surface in the Addon Loader and adds two Command Center commands. |
| `composer-snippets.js` | Composer Snippets: save the current composer prompt under a name, insert it from the Addon Loader surface or Command Center. State in `localStorage["arcode:testing:snippets"]`. |
| `auto-continue.js` | Auto-Continue: when armed, sends a follow-up prompt (default `continue`) each time the agent goes idle, up to a loop cap. State in `localStorage["arcode:testing:autocontinue"]`. |
| `prompt-library.js` | Prompt Library: named prompt templates with tags, search, `{{date}} {{time}} {{iso}} {{project}}` vars, JSON export/import, and a Command Center entry per prompt. State in `localStorage["arcode:testing:promptlib"]`. |
| `usage-ledger.js` | Usage Ledger: samples the Fuel snapshot into a ring buffer, draws a sparkline, copies CSV. State in `localStorage["arcode:testing:usage"]`. |
| `session-exporter.js` | Session Exporter: visible chat turns → Markdown / JSON / single-file HTML (copy or download). No storage. |
| `dom-xray.js` | DOM X-Ray: picker mode — highlights the hovered element, shows its `data-component`/`data-slot` selector, copies it on click. Esc stops. No storage. |
| `selftest.js` | Self-Test: one-click smoke checks for the testing stack (API, composer, toolbar, panels, manifest, addon load state, fuel, storage, bridge, clipboard, theme, errors). Exposes `window.ArcodeTesting.selftest.run()`. |
| `_template.js` | Copy-ready starter addon with a working surface + palette command. Not listed in `addons.json`, so the loader ignores it until you add an entry. |

## Addon contract

An addon is a plain script loaded with a `<script>` tag. It registers itself with:

```js
window.ArcodeTesting.addons.register({
  id: "my-addon",
  name: "My Addon",
  version: "1.0.0",
  slots: {
    render: function (box) { /* build DOM inside box */ },
    palette: [
      { id: "my-addon.cmd", title: "Do the thing", subtitle: "...", keywords: "...", icon: "◇", run: function () {} }
    ]
  },
  dispose: function () { /* optional cleanup */ }
});
```

- `id` must match the `id` in `addons.json` (that's how the loader looks up the registered definition).
- `render(box)` is called whenever the Addon Loader surface renders and the addon is enabled. `box` is a fresh `<div class="at-addon-surface">`.
- `palette[]` entries appear in the Command Center (`Ctrl+K`) under the "Addon" group while the addon is enabled. You can mutate this array at runtime (see `composer-snippets.js`); the palette re-reads it on open.
- `dispose()` runs when the addon is disabled or reloaded. The loader also removes the addon's `<script>` node and surface.
- Enable/disable state is stored in `localStorage["arcode:testing:addons"]`.

## Adding a new addon

1. Copy `_template.js` to `my-addon.js`, change its `id`, `name` and `slots`.
2. Add an entry to `addons.json` with the same `id`:
   ```json
   { "id": "my-addon", "name": "My Addon", "entry": "my-addon.js", "version": "1.0.0", "enabledByDefault": true }
   ```
3. In the app: Addon Loader (`Alt+A` or toolbar button) → **Reload addons**, or Command Center (`Ctrl+K`) → **Reload Addons**.

Useful APIs (see `../arcode-testing-features.js`): `window.ArcodeTesting.composer.{text,fill,insert,clear,submit}`, `queue.{add,runNext,runAll,list}`, `toast(msg)`, `openPalette()`, `openFuel()`, `openQueue()`, `openAddons()`, `refreshFuel()`, `settings.{get,set}`.

Mirror any new or edited addon file into `app/desktop-pkg/out/renderer/arcode-testing-addons/` — that's the copy the exe and app serve. The self-check tool verifies parity: `node scripts/arcode-testing-tool.mjs --quick`.
