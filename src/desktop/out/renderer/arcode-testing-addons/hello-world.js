/*
 * arcode-testing-addons/hello-world.js
 * Sample addon for the Arcode testing addon loader.
 * Shows the contract: register via window.ArcodeTesting.addons.register(def).
 * Optional slots: render(box), palette[{id,title,subtitle,keywords,icon,run}],
 * dispose(). No dependencies; drop more addons beside this file and list
 * them in addons.json.
 */
(function () {
  "use strict";
  if (!window.ArcodeTesting || !window.ArcodeTesting.addons || typeof window.ArcodeTesting.addons.register !== "function") return;

  var STORE = "arcode:testing:sample:clicks";
  var clicks = 0;
  try { clicks = Number(localStorage.getItem(STORE) || 0) || 0; } catch (e) {}

  function save() {
    try { localStorage.setItem(STORE, String(clicks)); } catch (e) {}
  }

  function render(box) {
    box.innerHTML =
      '<div class="at-sample">' +
      '<div class="at-sample-row"><span>Addon loaded and rendering inside the Addon Loader surface.</span></div>' +
      '<div class="at-sample-row"><span>Clicks: <b data-at-sample-count>' + clicks + '</b></span>' +
      '<button type="button" class="at-btn at-btn-s" data-at-sample-click>Click me</button>' +
      '<button type="button" class="at-btn at-btn-ghost at-btn-s" data-at-sample-reset>Reset</button></div>' +
      '</div>';
    var btn = box.querySelector("[data-at-sample-click]");
    var reset = box.querySelector("[data-at-sample-reset]");
    var out = box.querySelector("[data-at-sample-count]");
    if (btn) btn.addEventListener("click", function () {
      clicks++;
      save();
      if (out) out.textContent = String(clicks);
    });
    if (reset) reset.addEventListener("click", function () {
      clicks = 0;
      save();
      if (out) out.textContent = "0";
    });
  }

  window.ArcodeTesting.addons.register({
    id: "hello-world",
    name: "Hello World",
    version: "1.0.0",
    slots: {
      render: render,
      palette: [
        {
          id: "hello-world.toast",
          title: "Hello World: Show toast",
          subtitle: "Fire the sample addon toast",
          keywords: "hello sample addon toast demo",
          icon: "◇",
          run: function () {
            window.ArcodeTesting.toast("Hello from the sample addon");
          }
        },
        {
          id: "hello-world.reset",
          title: "Hello World: Reset clicks",
          subtitle: "Clear the sample counter",
          keywords: "hello sample reset counter",
          icon: "◇",
          run: function () {
            clicks = 0;
            save();
            window.ArcodeTesting.toast("Sample counter reset");
          }
        }
      ]
    },
    dispose: function () {
      /* nothing global to release; the loader removes the surface node */
    }
  });
})();
