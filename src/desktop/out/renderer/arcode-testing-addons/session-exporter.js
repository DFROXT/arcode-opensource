/*
 * arcode-testing-addons/session-exporter.js
 * "Session Exporter" addon: collects the visible chat turns and copies or
 * downloads them as Markdown, JSON or a single-file HTML page.
 */
(function () {
  "use strict";
  var AT = window.ArcodeTesting;
  if (!AT || !AT.addons || typeof AT.addons.register !== "function") return;

  var STYLE_ID = "at-style-session-exporter";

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
      ".at-x-preview{width:100%;box-sizing:border-box;min-height:88px;max-height:200px;resize:vertical;padding:6px 8px;border-radius:8px;border:1px solid var(--at-border-soft,rgba(160,190,255,.14));background:color-mix(in srgb,var(--at-bg-2,#1c2230) 80%,transparent);color:var(--at-text,#f1f5ff);font-family:var(--at-mono,ui-monospace,Consolas,monospace);font-size:11px;line-height:1.45}" +
      ".at-x-status{font-size:11px;color:var(--at-muted,#a4b0c5);min-height:14px}";
    (document.head || document.documentElement).appendChild(st);
  }

  var status = "";
  function surfaceBox() { return document.querySelector('#at-addons-surfaces .at-addon-surface[data-addon="session-exporter"]'); }
  function setStatus(s) { status = s || ""; var b = surfaceBox(); if (b) { var el = b.querySelector(".at-x-status"); if (el) el.textContent = status; } }

  function collect() {
    var all = Array.prototype.slice.call(document.querySelectorAll('[data-component="user-message"], [data-component="session-turn"]'));
    var outer = all.filter(function (n) {
      for (var p = n.parentElement; p; p = p.parentElement) if (all.indexOf(p) >= 0) return false;
      return true;
    });
    var turns = [];
    for (var i = 0; i < outer.length; i++) {
      var n = outer[i];
      var text = String(n.innerText || n.textContent || "").replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").trim();
      if (!text) continue;
      var isUser = n.getAttribute("data-component") === "user-message";
      turns.push({ role: isUser ? "user" : "assistant", text: text });
      if (turns.length >= 400) break;
    }
    return turns;
  }

  function stamp() {
    var d = new Date();
    function p(x) { return (x < 10 ? "0" : "") + x; }
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes());
  }
  function stampHuman() {
    var d = new Date();
    function p(x) { return (x < 10 ? "0" : "") + x; }
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
  }

  function toMarkdown(turns, meta) {
    var out = "# Chat export — " + meta.when + "\n\n";
    for (var i = 0; i < turns.length; i++) {
      out += "## " + (turns[i].role === "user" ? "User" : "Assistant") + "\n\n" + turns[i].text + "\n\n";
    }
    if (!turns.length) out += "_No turns captured._\n";
    return out;
  }
  function toJson(turns, meta) {
    return JSON.stringify({ exportedAt: new Date().toISOString(), title: meta.title, url: meta.url, count: turns.length, turns: turns }, null, 2);
  }
  function toHtml(turns, meta) {
    var body = turns.map(function (t) {
      return '<section class="turn ' + t.role + '"><h2>' + (t.role === "user" ? "User" : "Assistant") + '</h2><pre>' + esc(t.text) + '</pre></section>';
    }).join("\n");
    if (!body) body = '<p class="empty">No turns captured.</p>';
    return '<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>' + esc(meta.title || "Chat export") + '</title>' +
      '<style>body{font:14px/1.55 system-ui,Segoe UI,sans-serif;max-width:920px;margin:24px auto;padding:0 16px;background:#0e1116;color:#e6edf3}' +
      'h1{font-size:16px;color:#8b949e;font-weight:600}.turn{margin:14px 0;padding:10px 14px;border-radius:10px;border:1px solid #222a35}' +
      '.turn.user{border-color:#2b4a6f;background:#10192a}.turn h2{font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:#8b949e;margin:0 0 6px}' +
      'pre{white-space:pre-wrap;word-break:break-word;margin:0;font:inherit}</style></head><body>' +
      '<h1>Chat export — ' + esc(meta.when) + '</h1>\n' + body + '\n</body></html>\n';
  }

  function meta() {
    return { when: stampHuman(), title: document.title || "arcode", url: String(location.href || "") };
  }

  function download(name, text, mime) {
    try {
      var blob = new Blob([text], { type: mime || "text/plain;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url; a.download = name; a.style.display = "none";
      document.body.appendChild(a); a.click();
      setTimeout(function () { try { a.remove(); URL.revokeObjectURL(url); } catch (e) {} }, 1200);
      return true;
    } catch (e) { return false; }
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return false; });
    }
    return Promise.resolve(false);
  }

  function refreshPreview(forceStatus) {
    var turns = collect();
    var m = meta();
    var b = surfaceBox();
    if (b) {
      var ta = b.querySelector("[data-at-x-preview]");
      if (ta) ta.value = toMarkdown(turns, m);
      var cnt = b.querySelector("[data-at-x-count]");
      if (cnt) cnt.textContent = turns.length + " turn" + (turns.length === 1 ? "" : "s");
    }
    if (forceStatus) setStatus(forceStatus);
    return turns;
  }

  function doCopy(kind) {
    var turns = collect();
    var m = meta();
    var text = kind === "json" ? toJson(turns, m) : kind === "html" ? toHtml(turns, m) : toMarkdown(turns, m);
    copyText(text).then(function (ok) {
      setStatus(ok ? ("copied " + kind + " · " + turns.length + " turns · " + text.length + " chars") : "clipboard unavailable");
      AT.toast(ok ? ("Copied " + kind + " (" + turns.length + " turns)") : "Clipboard unavailable");
    });
    refreshPreview();
    return text;
  }

  function doDownload(kind) {
    var turns = collect();
    var m = meta();
    var name, text, mime;
    if (kind === "json") { name = "chat-" + stamp() + ".json"; text = toJson(turns, m); mime = "application/json;charset=utf-8"; }
    else if (kind === "html") { name = "chat-" + stamp() + ".html"; text = toHtml(turns, m); mime = "text/html;charset=utf-8"; }
    else { name = "chat-" + stamp() + ".md"; text = toMarkdown(turns, m); mime = "text/markdown;charset=utf-8"; }
    var ok = download(name, text, mime);
    setStatus(ok ? ("downloaded " + name + " · " + turns.length + " turns") : "download failed");
    refreshPreview();
    return ok;
  }

  function render() {
    ensureStyle();
    var b = surfaceBox();
    if (!b) return;
    b.innerHTML =
      '<div class="at-x">' +
        '<div class="at-row at-row-gap"><b>Session Exporter</b>' +
          '<span class="at-chip" data-tone="muted" data-at-x-count>0 turns</span>' +
          '<span style="flex:1 1 auto"></span>' +
          '<button type="button" class="at-btn at-btn-s at-btn-ghost" data-at-x-refresh>Refresh preview</button>' +
        '</div>' +
        '<textarea class="at-x-preview" data-at-x-preview readonly spellcheck="false"></textarea>' +
        '<div class="at-row at-row-gap">' +
          '<button type="button" class="at-btn at-btn-s" data-at-x-copy="md">Copy Markdown</button>' +
          '<button type="button" class="at-btn at-btn-s" data-at-x-copy="json">Copy JSON</button>' +
          '<button type="button" class="at-btn at-btn-s" data-at-x-copy="html">Copy HTML</button>' +
          '<button type="button" class="at-btn at-btn-s at-btn-ghost" data-at-x-dl="md">Download .md</button>' +
        '</div>' +
        '<div class="at-x-status">' + esc(status) + '</div>' +
      '</div>';

    b.addEventListener("click", function (e) {
      var t = e.target && e.target.closest ? e.target.closest("[data-at-x-copy],[data-at-x-dl],[data-at-x-refresh]") : null;
      if (!t) return;
      if (t.hasAttribute("data-at-x-refresh")) { refreshPreview("preview refreshed"); return; }
      if (t.hasAttribute("data-at-x-copy")) { doCopy(t.getAttribute("data-at-x-copy")); return; }
      if (t.hasAttribute("data-at-x-dl")) { doDownload(t.getAttribute("data-at-x-dl")); return; }
    });
    refreshPreview();
  }

  var palette = [
    {
      id: "session-exporter.md",
      title: "Session Exporter: Copy Markdown",
      subtitle: "Copy the visible chat turns as Markdown",
      keywords: "export session chat markdown copy",
      icon: "EX",
      run: function () { doCopy("md"); }
    },
    {
      id: "session-exporter.json",
      title: "Session Exporter: Copy JSON",
      subtitle: "Copy the visible chat turns as JSON",
      keywords: "export session chat json copy",
      icon: "EX",
      run: function () { doCopy("json"); }
    },
    {
      id: "session-exporter.dl",
      title: "Session Exporter: Download Markdown",
      subtitle: "Download the visible chat turns as a .md file",
      keywords: "export session chat markdown download file",
      icon: "EX",
      run: function () { doDownload("md"); }
    }
  ];

  ensureStyle();

  AT.addons.register({
    id: "session-exporter",
    name: "Session Exporter",
    version: "1.0.0",
    slots: { render: render, palette: palette },
    dispose: function () {
      palette.length = 0;
      var st = document.getElementById(STYLE_ID);
      if (st) st.remove();
    }
  });
})();
