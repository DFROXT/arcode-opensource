/*
 * arcode-testing-addons/_template.js
 * Copy this file to a new name (for example my-addon.js), give it a unique
 * `id`, and add an entry to addons.json with the SAME id and the file name
 * as `entry`. This template is NOT listed in addons.json, so the loader
 * ignores it until you register it.
 *
 * Contract (see README.md):
 *   window.ArcodeTesting.addons.register({
 *     id, name, version,
 *     slots: { render(box), palette: [{ id, title, subtitle, keywords, icon, run }] },
 *     dispose()
 *   });
 * Available API: window.ArcodeTesting (composer, queue, toast, open* ...).
 */
(function () {
  "use strict";
  if (!window.ArcodeTesting || !window.ArcodeTesting.addons) return;

  var STORE = "arcode:testing:template:count";
  var count = 0;
  try { count = Number(localStorage.getItem(STORE) || 0) || 0; } catch (e) {}

  function save() {
    try { localStorage.setItem(STORE, String(count)); } catch (e) {}
  }

  window.ArcodeTesting.addons.register({
    id: "my-addon",
    name: "My Addon",
    version: "1.0.0",
    slots: {
      // Called with a fresh <div class="at-addon-surface"> whenever the Addon
      // Loader panel renders while this addon is enabled. Build DOM in `box`.
      render: function (box) {
        box.innerHTML =
          '<div class="at-snip-item">' +
            '<div class="at-snip-text"><b>My Addon</b><span data-at-template-count>' + count + ' clicks</span></div>' +
            '<button type="button" class="at-btn at-btn-s" data-at-template-click>Click</button>' +
          '</div>';
        var btn = box.querySelector("[data-at-template-click]");
        var out = box.querySelector("[data-at-template-count]");
        if (btn) btn.addEventListener("click", function () {
          count++;
          save();
          if (out) out.textContent = count + " clicks";
        });
      },
      // Entries appear in the Command Center (Ctrl+K) while the addon is on.
      palette: [
        {
          id: "my-addon.hello",
          title: "My Addon: Say hello",
          subtitle: "Fire a toast from a Command Center command",
          keywords: "template example addon hello",
          icon: "◇",
          run: function () {
            window.ArcodeTesting.toast("Hello from My Addon");
          }
        }
      ]
    },
    // Optional cleanup when the addon is disabled or reloaded.
    dispose: function () {}
  });
})();
