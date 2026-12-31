/*
 * arcode-testing-addons/dom-xray.js
 * "DOM X-Ray" addon: picker mode that highlights the hovered element, shows
 * its data-component / data-slot chain and copies a CSS selector on click.
 * Esc or the Stop button ends picker mode. App clicks are swallowed while
 * the picker is active so picking never triggers the app.
 */
(function () {
  "use strict";
  var AT = window.ArcodeTesting;
  if (!AT || !AT.addons || typeof AT.addons.register !== "function") return;

  var STYLE_ID = "at-style-dom-xray";

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }
  function attrEsc(s) { return String(s == null ? "" : s).replace(/\\/g, "\\\\").replace(/"/g, '\\"'); }
  function trunc(s, n) { s = String(s == null ? "" : s); return s.length > n ? s.slice(0, n - 1) + "…" : s; }
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent =
      ".at-xr-code{display:block;font-family:var(--at-mono,ui-monospace,Consolas,monospace);font-size:11px;background:color-mix(in srgb,var(--at-bg-2,#1c2230) 80%,transparent);border:1px solid var(--at-border-soft,rgba(160,190,255,.14));border-radius:7px;padding:4px 6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--at-text,#f1f5ff)}" +
      ".at-xr-hint{font-size:11px;color:var(--at-muted,#a4b0c5)}";
    (document.head || document.documentElement).appendChild(st);
  }

  var active = false;
  var lastSel = "";
  var hovered = null;
  var overlay = null;
  var tip = null;

  function surfaceBox() { return document.querySelector('#at-addons-surfaces .at-addon-surface[data-addon="dom-xray"]'); }

  function selectorFor(el) {
    if (!el || el.nodeType !== 1) return "";
    var parts = [];
    var n = el, depth = 0;
    while (n && n.nodeType === 1 && depth < 6) {
      if (n === document.documentElement) { parts.unshift("html"); break; }
      if (n === document.body) { parts.unshift("body"); break; }
      if (n.id) { parts.unshift("#" + n.id); break; }
      var tag = n.tagName.toLowerCase();
      var comp = n.getAttribute("data-component");
      var slot = n.getAttribute("data-slot");
      var label = n.getAttribute("aria-label");
      var piece = tag;
      if (comp) piece += '[data-component="' + attrEsc(comp) + '"]';
      else if (slot) piece += '[data-slot="' + attrEsc(slot) + '"]';
      else if (label && label.length <= 60) piece += '[aria-label="' + attrEsc(label) + '"]';
      else {
        var cls = "";
        try { cls = typeof n.className === "string" ? (n.className.split(/\s+/).filter(Boolean)[0] || "") : ""; } catch (e) {}
        if (cls && /^[A-Za-z_-][A-Za-z0-9_-]*$/.test(cls)) piece += "." + cls;
      }
      parts.unshift(piece);
      n = n.parentElement;
      depth++;
    }
    return parts.join(" > ");
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return false; });
    }
    return Promise.resolve(false);
  }

  function ensureNodes() {
    if (!overlay || !document.documentElement.contains(overlay)) {
      overlay = document.createElement("div");
      overlay.id = "at-xr-overlay";
      overlay.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;box-sizing:border-box;pointer-events:none;z-index:2147483600;border:2px solid #4f9cf9;background:rgba(79,156,249,0.14);border-radius:3px;display:none";
      document.documentElement.appendChild(overlay);
    }
    if (!tip || !document.documentElement.contains(tip)) {
      tip = document.createElement("div");
      tip.id = "at-xr-tip";
      tip.style.cssText = "position:fixed;left:0;top:0;pointer-events:none;z-index:2147483601;background:#0b0f14;color:#e6edf3;font:11px/1.35 Consolas,ui-monospace,monospace;padding:2px 7px;border-radius:5px;border:1px solid #2b3440;white-space:nowrap;max-width:86vw;overflow:hidden;text-overflow:ellipsis;display:none;box-shadow:0 4px 14px rgba(0,0,0,.45)";
      document.documentElement.appendChild(tip);
    }
  }

  function hideNodes() {
    if (overlay) overlay.style.display = "none";
    if (tip) tip.style.display = "none";
    hovered = null;
  }

  function isOwn(target) {
    if (!target || !target.closest) return false;
    return !!(target.closest('[data-addon="dom-xray"]') || target.closest("#at-toast") || target.closest("#at-xr-tip") || target.closest("#at-xr-overlay"));
  }

  function highlight(el) {
    ensureNodes();
    var r = el.getBoundingClientRect();
    overlay.style.display = "block";
    overlay.style.left = r.left + "px";
    overlay.style.top = r.top + "px";
    overlay.style.width = Math.max(0, r.width) + "px";
    overlay.style.height = Math.max(0, r.height) + "px";
    var sel = selectorFor(el);
    tip.textContent = sel + "  ·  " + Math.round(r.width) + "×" + Math.round(r.height);
    tip.style.display = "block";
    var tw = Math.min(tip.offsetWidth || 0, window.innerWidth - 8);
    var tx = Math.max(4, Math.min(r.left, window.innerWidth - tw - 6));
    var ty = r.top > 26 ? r.top - 24 : Math.min(window.innerHeight - 24, r.bottom + 4);
    tip.style.left = tx + "px";
    tip.style.top = Math.max(2, ty) + "px";
  }

  function onMove(e) {
    if (!active) return;
    var el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el || isOwn(el) || el === overlay || el === tip) return;
    if (el === hovered) return;
    hovered = el;
    highlight(el);
  }

  function onDown(e) {
    if (!active) return;
    if (isOwn(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
  }

  function onClick(e) {
    if (!active) return;
    if (isOwn(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    var el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el) return;
    var sel = selectorFor(el);
    lastSel = sel;
    copyText(sel).then(function (ok) {
      AT.toast(ok ? ("Selector copied: " + trunc(sel, 56)) : ("Selector: " + trunc(sel, 64)));
    });
    paint();
  }

  function onKey(e) {
    if (!active || e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    setActive(false);
    AT.toast("DOM X-Ray off");
  }

  function setActive(on) {
    on = !!on;
    if (on === active) return;
    active = on;
    if (active) {
      ensureNodes();
      window.addEventListener("mousemove", onMove, true);
      window.addEventListener("mousedown", onDown, true);
      window.addEventListener("click", onClick, true);
      window.addEventListener("keydown", onKey, true);
    } else {
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("keydown", onKey, true);
      hideNodes();
    }
    paint();
  }

  function paint() {
    var b = surfaceBox();
    if (!b) return;
    var chip = b.querySelector("[data-at-xr-chip]");
    if (chip) { chip.textContent = active ? "picking" : "off"; chip.setAttribute("data-tone", active ? "ok" : "muted"); }
    var btn = b.querySelector("[data-at-xr-toggle]");
    if (btn) btn.textContent = active ? "Stop picker" : "Start picker";
    var code = b.querySelector("[data-at-xr-last]");
    if (code) code.textContent = lastSel || "none yet — click an element with the picker on";
    var hint = b.querySelector(".at-xr-hint");
    if (hint) hint.textContent = active ? "Hover to inspect. Click to copy the selector. Esc stops." : "Pick an element, copy its selector, paste it into any addon or test.";
  }

  function render(b) {
    ensureStyle();
    b.innerHTML =
      '<div class="at-xr">' +
        '<div class="at-row at-row-gap"><b>DOM X-Ray</b>' +
          '<span class="at-chip" data-tone="muted" data-at-xr-chip>off</span>' +
          '<span style="flex:1 1 auto"></span>' +
          '<button type="button" class="at-btn at-btn-s at-btn-primary" data-at-xr-toggle>Start picker</button>' +
          '<button type="button" class="at-btn at-btn-s at-btn-ghost" data-at-xr-copy>Copy last</button>' +
        '</div>' +
        '<code class="at-xr-code" data-at-xr-last>none yet</code>' +
        '<div class="at-xr-hint"></div>' +
      '</div>';

    b.addEventListener("click", function (e) {
      var t = e.target && e.target.closest ? e.target.closest("[data-at-xr-toggle],[data-at-xr-copy]") : null;
      if (!t) return;
      if (t.hasAttribute("data-at-xr-toggle")) { setActive(!active); return; }
      if (t.hasAttribute("data-at-xr-copy")) {
        if (!lastSel) { AT.toast("DOM X-Ray: nothing picked yet"); return; }
        copyText(lastSel).then(function (ok) { AT.toast(ok ? ("Selector copied: " + trunc(lastSel, 56)) : "Clipboard unavailable"); });
      }
    });
    paint();
    if (active) { try { ensureNodes(); } catch (e) {} }
  }

  var palette = [
    {
      id: "dom-xray.toggle",
      title: "DOM X-Ray: Start / stop picker",
      subtitle: "Highlight elements and copy selectors",
      keywords: "dom xray inspect selector picker element",
      icon: "XR",
      run: function () { setActive(!active); }
    }
  ];

  ensureStyle();

  AT.addons.register({
    id: "dom-xray",
    name: "DOM X-Ray",
    version: "1.0.0",
    slots: { render: render, palette: palette },
    dispose: function () {
      palette.length = 0;
      setActive(false);
      try { if (overlay) overlay.remove(); if (tip) tip.remove(); } catch (e) {}
      overlay = null; tip = null;
      var st = document.getElementById(STYLE_ID);
      if (st) st.remove();
    }
  });
})();
