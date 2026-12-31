/*
 * arcode-testing-addons/selftest.js
 * "Self-Test" addon: one-click in-app smoke checks for the testing addon
 * stack (API, composer, toolbar, panels, manifest, addon load state, fuel
 * snapshot, storage, bridge, clipboard, theme, error buffer).
 */
(function () {
  "use strict";
  var AT = window.ArcodeTesting;
  if (!AT || !AT.addons || typeof AT.addons.register !== "function") return;

  var STYLE_ID = "at-style-selftest";
  var results = [];
  var running = false;
  var lastRun = 0;

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent =
      ".at-st-list{display:flex;flex-direction:column;gap:3px;max-height:230px;overflow:auto}" +
      ".at-st-item{display:flex;align-items:baseline;gap:6px;font-size:11.5px}" +
      ".at-st-name{flex:0 0 auto;max-width:45%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
      ".at-st-detail{flex:1 1 auto;min-width:0;font-size:11px;color:var(--at-muted,#a4b0c5);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right}" +
      ".at-st-sum{font-size:11.5px;color:var(--at-muted,#a4b0c5)}";
    (document.head || document.documentElement).appendChild(st);
  }

  function surfaceBox() { return document.querySelector('#at-addons-surfaces .at-addon-surface[data-addon="selftest"]'); }

  async function run() {
    if (running) return results;
    running = true;
    var out = [];
    function add(name, ok, detail) { out.push({ name: name, ok: !!ok, detail: detail == null ? "" : String(detail).slice(0, 140) }); }

    var at = window.ArcodeTesting;
    add("ArcodeTesting API", !!(at && at.version && at.composer && at.queue && at.addons && at.actions && at.settings), at ? ("v" + at.version) : "missing");

    var ed = document.querySelector('[data-component="composer-editor"]');
    add("Composer editor", !!ed, ed ? ed.tagName.toLowerCase() : "missing");
    var form = document.querySelector('[data-component="composer"]');
    var send = form ? form.querySelector('button[aria-label="Send"]') : null;
    var stream = form ? form.querySelector('[data-state="streaming"], [data-state="busy"], [aria-label*="stop" i], [aria-label*="abort" i]') : null;
    add("Composer control", !!(send || stream || ed), send ? "send" : stream ? "streaming" : ed ? "editor only" : "missing");

    var ids = ["at-btn-palette", "at-btn-fuel", "at-btn-queue", "at-btn-addons", "at-palette-wrap", "at-fuel", "at-queue", "at-addons"];
    var missing = ids.filter(function (id) { return !document.getElementById(id); });
    add("Toolbar + panels", missing.length === 0, missing.length ? ("missing: " + missing.join(", ")) : (ids.length + " nodes"));

    var st = null;
    try { st = at && at.state ? at.state() : null; } catch (e) {}
    add("State API", !!st, st ? "ok" : "missing");
    if (st) {
      var as = st.addons || {};
      add("Addon manifest", as.status === "ready", as.status + (as.error ? (": " + as.error) : (" · " + (as.manifest || []).length + " listed")));
      add("Addons registered", Array.isArray(as.loaded) && as.loaded.length > 0, Array.isArray(as.loaded) ? as.loaded.join(", ") : "none");
    }
    var als = null;
    try { als = at.addons && at.addons.state ? at.addons.state() : null; } catch (e) {}
    if (als) {
      var bad = [];
      var loaded = als.loaded || {};
      Object.keys(loaded).forEach(function (id) { var ent = loaded[id]; if (ent && !ent.ok) bad.push(id + (ent.error ? (" (" + ent.error + ")") : "")); });
      add("No addon load errors", bad.length === 0, bad.join("; ") || (Object.keys(loaded).length + " loaded"));
    }
    if (st) {
      add("Fuel snapshot", !!(st.fuel && st.fuel.at), st.fuel ? (st.fuel.status + " · " + ((st.fuel.errors && st.fuel.errors.length) || 0) + " err") : "none");
      add("Queue store", Array.isArray(st.queue), (st.queue ? st.queue.length : 0) + " queued");
    }

    try {
      var k = "arcode:testing:selftest";
      localStorage.setItem(k, "ok");
      var v = localStorage.getItem(k);
      localStorage.removeItem(k);
      add("localStorage roundtrip", v === "ok", "");
    } catch (e) { add("localStorage roundtrip", false, String((e && e.message) || e)); }

    add("Electron bridge", !!(window.electron && typeof window.electron.getInfo === "function"), typeof window.electron);
    add("Clipboard API", !!(navigator.clipboard && navigator.clipboard.writeText), typeof (navigator.clipboard && navigator.clipboard.writeText));
    var theme = document.documentElement.getAttribute("data-theme") || document.documentElement.getAttribute("data-arcode-theme");
    add("Theme applied", !!theme, theme || "none");

    var surf = document.querySelectorAll("#at-addons-surfaces .at-addon-surface").length;
    add("Addon surfaces rendered", surf > 0, surf + " surface" + (surf === 1 ? "" : "s"));

    var errs = window.__atErrors || [];
    var addonErrs = errs.filter(function (s) { return /arcode-testing|auto-continue|prompt-library|usage-ledger|session-exporter|dom-xray|selftest/.test(String(s)); });
    add("No addon errors", addonErrs.length === 0, addonErrs.slice(0, 2).join(" | ") || (errs.length ? errs.length + " app error(s) not counted" : "clean"));

    results = out;
    lastRun = Date.now();
    running = false;
    paint();
    return out;
  }

  function paint() {
    var b = surfaceBox();
    if (!b) return;
    var list = b.querySelector("[data-at-st-list]");
    var sum = b.querySelector("[data-at-st-sum]");
    var pass = results.filter(function (r) { return r.ok; }).length;
    if (sum) sum.textContent = results.length ? (pass + " / " + results.length + " passed · " + new Date(lastRun).toLocaleTimeString()) : "not run yet";
    if (list) {
      list.innerHTML = results.length ? results.map(function (r) {
        return '<div class="at-st-item" data-ok="' + (r.ok ? "1" : "0") + '">' +
          '<span class="at-chip" data-tone="' + (r.ok ? "ok" : "bad") + '">' + (r.ok ? "ok" : "fail") + '</span>' +
          '<span class="at-st-name">' + esc(r.name) + '</span>' +
          '<span class="at-st-detail">' + esc(r.detail) + '</span>' +
        '</div>';
      }).join("") : '<div class="at-empty">Run the checks to see results.</div>';
    }
  }

  function render(b) {
    ensureStyle();
    b.innerHTML =
      '<div class="at-st">' +
        '<div class="at-row at-row-gap"><b>Self-Test</b>' +
          '<span class="at-st-sum" data-at-st-sum>not run yet</span>' +
          '<span style="flex:1 1 auto"></span>' +
          '<button type="button" class="at-btn at-btn-s" data-at-st-copy>Copy JSON</button>' +
          '<button type="button" class="at-btn at-btn-s at-btn-primary" data-at-st-run>Run checks</button>' +
        '</div>' +
        '<div class="at-st-list" data-at-st-list></div>' +
      '</div>';

    b.addEventListener("click", function (e) {
      var t = e.target && e.target.closest ? e.target.closest("[data-at-st-run],[data-at-st-copy]") : null;
      if (!t) return;
      if (t.hasAttribute("data-at-st-run")) { run(); return; }
      if (t.hasAttribute("data-at-st-copy")) {
        var payload = JSON.stringify({ when: new Date(lastRun || Date.now()).toISOString(), pass: results.filter(function (r) { return r.ok; }).length, total: results.length, results: results }, null, 2);
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(payload).then(function () { AT.toast("Self-Test JSON copied"); }, function () { AT.toast("Clipboard unavailable"); });
        } else AT.toast("Clipboard unavailable");
      }
    });
    paint();
  }

  var palette = [
    {
      id: "selftest.run",
      title: "Self-Test: Run checks",
      subtitle: "Smoke-check the testing addon stack in this window",
      keywords: "self test selftest checks smoke diagnostics",
      icon: "ST",
      run: function () { run().then(function (r) { var p = r.filter(function (x) { return x.ok; }).length; AT.toast("Self-Test: " + p + " / " + r.length + " passed"); }); }
    }
  ];

  // Expose for automated checks (tools / console).
  try { AT.selftest = { run: run, last: function () { return results; } }; } catch (e) {}

  ensureStyle();

  AT.addons.register({
    id: "selftest",
    name: "Self-Test",
    version: "1.0.0",
    slots: { render: render, palette: palette },
    dispose: function () {
      palette.length = 0;
      var st = document.getElementById(STYLE_ID);
      if (st) st.remove();
    }
  });
})();
