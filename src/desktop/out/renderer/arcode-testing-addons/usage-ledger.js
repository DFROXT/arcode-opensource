/*
 * arcode-testing-addons/usage-ledger.js
 * "Usage Ledger" addon: samples the Fuel snapshot (getFuel) on a timer into
 * a localStorage ring buffer, draws a small sparkline, and exports CSV.
 * Ledger lives in localStorage["arcode:testing:usage"].
 */
(function () {
  "use strict";
  var AT = window.ArcodeTesting;
  if (!AT || !AT.addons || typeof AT.addons.register !== "function") return;

  var STORE = "arcode:testing:usage";
  var STYLE_ID = "at-style-usage-ledger";
  var TICK_MS = 30000;
  var CAP = 1500;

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
      ".at-ul-spark{height:46px;border:1px solid var(--at-border-soft,rgba(160,190,255,.14));border-radius:8px;padding:3px 4px;color:var(--at-accent,#619bff);box-sizing:border-box}" +
      ".at-ul-spark svg{display:block;width:100%;height:100%}" +
      ".at-ul-status{font-size:11px;color:var(--at-muted,#a4b0c5);min-height:14px}";
    (document.head || document.documentElement).appendChild(st);
  }

  var ledger = { samples: [] };
  try {
    var raw = JSON.parse(localStorage.getItem(STORE) || "null");
    if (raw && Array.isArray(raw.samples)) ledger.samples = raw.samples.slice(-CAP);
  } catch (e) {}

  var lastFuelAt = 0;
  var timer = null;
  var status = "";

  function save() {
    try { localStorage.setItem(STORE, JSON.stringify({ samples: ledger.samples.slice(-CAP) })); } catch (e) {}
  }
  function surfaceBox() { return document.querySelector('#at-addons-surfaces .at-addon-surface[data-addon="usage-ledger"]'); }
  function setStatus(s) { status = s || ""; var b = surfaceBox(); if (b) { var el = b.querySelector(".at-ul-status"); if (el) el.textContent = status; } }
  function num(v) { return typeof v === "number" && isFinite(v) ? v : null; }

  function sampleFrom(f, force) {
    if (!f || typeof f !== "object") return null;
    if (!f.at || f.status === "loading") return null;
    if (!force && lastFuelAt && f.at === lastFuelAt) return null;
    var fb = f.freebuff || {};
    var q = fb.quota || {};
    var net = f.network || {};
    var hours = num(q.hoursRemaining), bucks = num(q.freebucksRemaining);
    var hasAny = hours != null || bucks != null || q.resetAt != null;
    // Periodic ticks only record when there is Freebuff data; an explicit
    // "Sample now" records the current snapshot even when Freebuff is offline
    // (quota fields null, network shield/location still captured).
    if (!force && !fb.connected && !hasAny) return null;
    var row = {
      t: Date.now(),
      hours: hours,
      hLimit: num(q.hoursLimit),
      bucks: bucks,
      bLimit: num(q.freebucksLimit),
      resetAt: q.resetAt == null ? null : q.resetAt,
      tier: q.accessTier || "",
      shield: net.shield || "",
      rotating: !!net.rotating,
      location: net.location || ""
    };
    ledger.samples.push(row);
    if (ledger.samples.length > CAP) ledger.samples = ledger.samples.slice(-CAP);
    lastFuelAt = f.at;
    save();
    return row;
  }

  function tick() {
    try { sampleFrom(AT.getFuel(), false); } catch (e) {}
    renderStats();
  }

  function csvCell(v) {
    if (v == null) return "";
    var s = typeof v === "string" ? v : (typeof v === "boolean" ? (v ? "1" : "0") : String(v));
    if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }
  function toCsv() {
    var head = ["time", "iso", "hoursLeft", "hoursLimit", "freebucksLeft", "freebucksLimit", "resetAt", "tier", "shield", "rotating", "location"];
    var lines = [head.join(",")];
    for (var i = 0; i < ledger.samples.length; i++) {
      var s = ledger.samples[i];
      lines.push([
        s.t, new Date(s.t).toISOString(), s.hours, s.hLimit, s.bucks, s.bLimit,
        s.resetAt == null ? "" : s.resetAt, s.tier, s.shield, s.rotating, s.location
      ].map(csvCell).join(","));
    }
    return lines.join("\r\n") + "\r\n";
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return false; });
    }
    return Promise.resolve(false);
  }

  function sparkSvg() {
    var pts = [];
    for (var i = 0; i < ledger.samples.length; i++) {
      var h = ledger.samples[i].hours;
      if (typeof h === "number" && isFinite(h)) pts.push(h);
    }
    pts = pts.slice(-80);
    if (pts.length < 2) return "";
    var max = 1;
    for (var j = 0; j < pts.length; j++) if (pts[j] > max) max = pts[j];
    var coords = [];
    for (var k = 0; k < pts.length; k++) {
      var x = (k / (pts.length - 1)) * 240;
      var y = 34 - (pts[k] / max) * 30;
      coords.push(x.toFixed(1) + "," + y.toFixed(1));
    }
    return '<svg viewBox="0 0 240 40" preserveAspectRatio="none" aria-hidden="true">' +
      '<polyline fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" points="' + coords.join(" ") + '" /></svg>';
  }

  function renderStats() {
    var b = surfaceBox();
    if (!b) return;
    var n = ledger.samples.length;
    var last = n ? ledger.samples[n - 1] : null;
    var first = n ? ledger.samples[0] : null;
    var set = function (sel, v) { var el = b.querySelector(sel); if (el) el.textContent = v; };
    set("[data-at-ul-count]", String(n));
    set("[data-at-ul-last]", last ? (new Date(last.t).toLocaleTimeString() + " · " + new Date(last.t).toLocaleDateString()) : "never");
    set("[data-at-ul-hours]", last && last.hours != null ? (last.hours + " / " + (last.hLimit != null ? last.hLimit : "?")) : "-");
    set("[data-at-ul-bucks]", last && last.bucks != null ? (last.bucks + " / " + (last.bLimit != null ? last.bLimit : "?")) : "-");
    set("[data-at-ul-reset]", last && last.resetAt != null ? String(last.resetAt) : "-");
    set("[data-at-ul-since]", first ? new Date(first.t).toLocaleDateString() : "-");
    var sp = b.querySelector("[data-at-ul-spark]");
    if (sp) sp.innerHTML = sparkSvg() || '<div class="at-empty" style="font-size:11px">Sparkline appears after 2 samples.</div>';
  }

  async function sampleNow() {
    setStatus("refreshing fuel...");
    try { if (typeof AT.refreshFuel === "function") await AT.refreshFuel(); } catch (e) {}
    var row = sampleFrom(AT.getFuel(), true);
    setStatus(row ? "sampled " + new Date(row.t).toLocaleTimeString() : "nothing sampleable (fuel unavailable)");
    renderStats();
    return row;
  }

  function clearLedger() {
    ledger.samples = [];
    lastFuelAt = 0;
    save();
    setStatus("ledger cleared");
    renderStats();
  }

  function render() {
    ensureStyle();
    var b = surfaceBox();
    if (!b) return;
    b.innerHTML =
      '<div class="at-ul">' +
        '<div class="at-row at-row-gap"><b>Usage Ledger</b>' +
          '<span class="at-chip" data-tone="muted" data-at-ul-count>0</span>' +
          '<span style="flex:1 1 auto"></span>' +
          '<button type="button" class="at-btn at-btn-s" data-at-ul-sample>Sample now</button>' +
          '<button type="button" class="at-btn at-btn-s at-btn-ghost" data-at-ul-csv>Copy CSV</button>' +
          '<button type="button" class="at-btn at-btn-s at-btn-ghost" data-at-ul-clear>Clear</button>' +
        '</div>' +
        '<div class="at-ul-spark" data-at-ul-spark></div>' +
        '<div class="at-kv"><span>Last sample</span><b data-at-ul-last>never</b></div>' +
        '<div class="at-kv"><span>Hours left</span><b data-at-ul-hours>-</b></div>' +
        '<div class="at-kv"><span>Freebucks</span><b data-at-ul-bucks>-</b></div>' +
        '<div class="at-kv"><span>Resets</span><b data-at-ul-reset>-</b></div>' +
        '<div class="at-kv"><span>Collecting since</span><b data-at-ul-since>-</b></div>' +
        '<div class="at-ul-status"></div>' +
      '</div>';

    var a = b.querySelector("[data-at-ul-sample]");
    if (a) a.addEventListener("click", function () { sampleNow(); });
    var c = b.querySelector("[data-at-ul-csv]");
    if (c) c.addEventListener("click", function () {
      if (!ledger.samples.length) { setStatus("nothing to copy"); return; }
      copyText(toCsv()).then(function (ok) { setStatus(ok ? "CSV copied (" + ledger.samples.length + " rows)" : "clipboard unavailable"); });
    });
    var cl = b.querySelector("[data-at-ul-clear]");
    if (cl) cl.addEventListener("click", clearLedger);
    renderStats();
    if (status) { var st = b.querySelector(".at-ul-status"); if (st) st.textContent = status; }
  }

  var palette = [
    {
      id: "usage-ledger.sample",
      title: "Usage Ledger: Sample now",
      subtitle: "Refresh Fuel and record a sample",
      keywords: "usage ledger fuel sample quota",
      icon: "UL",
      run: function () { sampleNow(); }
    },
    {
      id: "usage-ledger.csv",
      title: "Usage Ledger: Copy CSV",
      subtitle: "Copy the recorded samples to the clipboard",
      keywords: "usage ledger csv export copy",
      icon: "UL",
      run: function () {
        if (!ledger.samples.length) { AT.toast("Usage Ledger: no samples yet"); return; }
        copyText(toCsv()).then(function (ok) { AT.toast(ok ? "Usage Ledger CSV copied (" + ledger.samples.length + " rows)" : "Clipboard unavailable"); });
      }
    }
  ];

  ensureStyle();
  try { sampleFrom(AT.getFuel(), false); } catch (e) {}
  timer = setInterval(tick, TICK_MS);

  AT.addons.register({
    id: "usage-ledger",
    name: "Usage Ledger",
    version: "1.0.0",
    slots: { render: render, palette: palette },
    dispose: function () {
      palette.length = 0;
      if (timer) { clearInterval(timer); timer = null; }
      var st = document.getElementById(STYLE_ID);
      if (st) st.remove();
    }
  });
})();
