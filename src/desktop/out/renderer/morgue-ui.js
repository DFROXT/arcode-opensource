/*
 * MORGUE — renderer brand + layout glue.
 * Injected by the main process from the encrypted asset vault.
 */
(function () {
  "use strict";
  if (window.__MORGUE_UI_LOADED__) return;
  window.__MORGUE_UI_LOADED__ = true;

  var BRAND = "MORGUE";
  window.__ARCODE_BRAND__ = BRAND;
  window.__MORGUE_BRAND__ = BRAND;

  function applyBrand() {
    document.documentElement.dataset.morgue = "1";
    if (!/^MORGUE\b/.test(document.title)) document.title = BRAND;
    var metas = document.querySelectorAll("meta[name='theme-color']");
    for (var i = 0; i < metas.length; i++) metas[i].setAttribute("content", "#090909");
  }

  function ensureMark() {
    var bar = document.getElementById("ui-bar");
    if (bar && !bar.querySelector(".morgue-brand-mark")) {
      var mark = document.createElement("span");
      mark.className = "morgue-brand-mark";
      mark.setAttribute("aria-label", "MORGUE");
      mark.textContent = "MORGUE";
      bar.insertBefore(mark, bar.firstChild);
    }
    if (!document.getElementById("morgue-brand-badge")) {
      var badge = document.createElement("div");
      badge.id = "morgue-brand-badge";
      badge.setAttribute("aria-hidden", "true");
      badge.textContent = "MORGUE";
      document.body && document.body.appendChild(badge);
    }
  }

  function boot() {
    applyBrand();
    ensureMark();
    if (typeof MutationObserver === "function") {
      try {
        var titleEl = document.querySelector("title");
        if (titleEl) {
          new MutationObserver(function () {
            if (!/^MORGUE\b/.test(document.title)) document.title = BRAND;
          }).observe(titleEl, { childList: true, characterData: true, subtree: true });
        }
        if (document.body) {
          new MutationObserver(function () { ensureMark(); }).observe(document.body, { childList: true });
        }
      } catch (e) {}
    }
    try {
      window.dispatchEvent(new CustomEvent("morgue:ready", { detail: { brand: BRAND } }));
    } catch (e) {}
  }

  window.Morgue = {
    brand: BRAND,
    version: "1.0.0",
    slots: function () {
      var m = window.electron && window.electron.morgue;
      return m && typeof m.slots === "function" ? m.slots() : Promise.resolve({ ok: false, error: "bridge unavailable" });
    },
    freeModels: function () {
      var m = window.electron && window.electron.morgue;
      return m && typeof m.freeModels === "function" ? m.freeModels() : Promise.resolve({ ok: false, error: "bridge unavailable" });
    },
    refreshBrand: boot
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
