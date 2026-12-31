/*
 * arcode-testing-addons/prompt-library.js
 * "Prompt Library" addon: named, tagged prompt templates with search,
 * variable expansion ({{date}} {{time}} {{iso}} {{project}}), one-click
 * insert, JSON export/import, and a Command Center entry per prompt.
 * Prompts live in localStorage["arcode:testing:promptlib"].
 */
(function () {
  "use strict";
  var AT = window.ArcodeTesting;
  if (!AT || !AT.addons || typeof AT.addons.register !== "function") return;

  var STORE = "arcode:testing:promptlib";
  var STYLE_ID = "at-style-prompt-library";

  function uid() { return "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }
  function oneLine(s, max) { return String(s || "").replace(/\s+/g, " ").slice(0, max); }
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent =
      ".at-pl-list{display:flex;flex-direction:column;gap:4px;max-height:170px;overflow:auto}" +
      ".at-pl-item{display:flex;align-items:center;gap:5px;padding:4px 6px;border:1px solid var(--at-border-soft,rgba(160,190,255,.14));border-radius:8px}" +
      ".at-pl-item[data-selected=\"1\"]{border-color:var(--at-accent,#619bff)}" +
      ".at-pl-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;cursor:pointer}" +
      ".at-pl-main b{font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      ".at-pl-main span{font-size:11px;color:var(--at-muted,#a4b0c5);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      ".at-pl-input,.at-pl-area{width:100%;box-sizing:border-box;padding:5px 7px;border-radius:7px;border:1px solid var(--at-border-soft,rgba(160,190,255,.14));background:color-mix(in srgb,var(--at-bg-2,#1c2230) 80%,transparent);color:var(--at-text,#f1f5ff);font:inherit;font-size:12px}" +
      ".at-pl-area{resize:vertical;min-height:56px}" +
      ".at-pl-editor{display:flex;flex-direction:column;gap:4px}" +
      ".at-pl-status{font-size:11px;color:var(--at-muted,#a4b0c5);min-height:14px}" +
      ".at-pl-search{flex:1 1 120px;min-width:100px}";
    (document.head || document.documentElement).appendChild(st);
  }

  var prompts = [];
  try {
    var raw = JSON.parse(localStorage.getItem(STORE) || "[]");
    if (Array.isArray(raw)) {
      prompts = raw.filter(function (x) { return x && typeof x === "object" && typeof x.name === "string"; }).map(function (x) {
        return {
          id: String(x.id || uid()),
          name: String(x.name).slice(0, 80),
          tags: Array.isArray(x.tags) ? x.tags.map(String).map(function (t) { return t.trim(); }).filter(Boolean).slice(0, 12) : [],
          text: String(x.text == null ? "" : x.text),
          createdAt: Number(x.createdAt) || Date.now(),
          updatedAt: Number(x.updatedAt) || Date.now()
        };
      });
    }
  } catch (e) {}

  var selectedId = null;
  var query = "";
  var status = "";
  var draft = { id: null, name: "", tags: "", text: "" };

  function save() { try { localStorage.setItem(STORE, JSON.stringify(prompts)); } catch (e) {} }
  function byId(id) { for (var i = 0; i < prompts.length; i++) if (prompts[i].id === id) return prompts[i]; return null; }
  function surfaceBox() { return document.querySelector('#at-addons-surfaces .at-addon-surface[data-addon="prompt-library"]'); }

  function setStatus(s) { status = s || ""; var box = surfaceBox(); if (box) { var el = box.querySelector("[data-at-pl-status]"); if (el) el.textContent = status; } }

  function expand(text) {
    var out = String(text == null ? "" : text);
    if (out.indexOf("{{") < 0) return out;
    var d = new Date();
    if (out.indexOf("{{date}}") >= 0) out = out.replace(/\{\{date\}\}/g, d.toLocaleDateString());
    if (out.indexOf("{{time}}") >= 0) out = out.replace(/\{\{time\}\}/g, d.toLocaleTimeString());
    if (out.indexOf("{{iso}}") >= 0) out = out.replace(/\{\{iso\}\}/g, d.toISOString());
    if (out.indexOf("{{project}}") >= 0) {
      var p = "";
      var el = document.querySelector('[data-slot="new-session-location-path"]');
      if (el) p = (el.textContent || "").trim();
      out = out.replace(/\{\{project\}\}/g, p);
    }
    return out;
  }

  function usePrompt(id) {
    var p = byId(id);
    if (!p) return false;
    var ok = AT.composer.fill(expand(p.text));
    if (ok) { AT.toast("Prompt inserted: " + p.name); setStatus("inserted: " + p.name); return true; }
    AT.toast("Prompt Library: composer not found");
    return false;
  }

  function copyText(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return false; });
    }
    return Promise.resolve(false);
  }

  function download(name, text, mime) {
    try {
      var blob = new Blob([text], { type: mime || "application/json;charset=utf-8" });
      var url = URL.createObjectURL(blob);
      var a = document.createElement("a");
      a.href = url; a.download = name; a.style.display = "none";
      document.body.appendChild(a); a.click();
      setTimeout(function () { try { a.remove(); URL.revokeObjectURL(url); } catch (e) {} }, 1200);
      return true;
    } catch (e) { return false; }
  }

  function exportJson() {
    var payload = prompts.map(function (p) { return { name: p.name, tags: p.tags, text: p.text }; });
    var ok = download("prompt-library.json", JSON.stringify(payload, null, 2));
    setStatus(ok ? "exported " + prompts.length + " prompt(s)" : "export failed");
    return ok;
  }

  function importJsonText(txt) {
    var arr;
    try { arr = JSON.parse(String(txt || "")); } catch (e) { setStatus("import: invalid JSON"); return 0; }
    if (!Array.isArray(arr)) arr = arr && Array.isArray(arr.prompts) ? arr.prompts : null;
    if (!arr) { setStatus("import: expected an array"); return 0; }
    var added = 0;
    for (var i = 0; i < arr.length; i++) {
      var x = arr[i];
      if (!x || typeof x !== "object" || typeof x.name !== "string" || !x.name.trim()) continue;
      var name = String(x.name).trim().slice(0, 80);
      var text = String(x.text == null ? "" : x.text);
      var tags = Array.isArray(x.tags) ? x.tags.map(String).map(function (t) { return t.trim(); }).filter(Boolean).slice(0, 12) : [];
      var dup = null;
      for (var j = 0; j < prompts.length; j++) if (prompts[j].name === name) { dup = prompts[j]; break; }
      if (dup) { dup.text = text; dup.tags = tags; dup.updatedAt = Date.now(); }
      else prompts.push({ id: uid(), name: name, tags: tags, text: text, createdAt: Date.now(), updatedAt: Date.now() });
      added++;
    }
    save(); rebuildPalette(); render();
    setStatus("imported " + added + " prompt(s)");
    return added;
  }

  function syncDraft(box) {
    if (!box) return;
    var n = box.querySelector("[data-at-pl-name]");
    var tg = box.querySelector("[data-at-pl-tags]");
    var tx = box.querySelector("[data-at-pl-text]");
    if (n) draft.name = String(n.value || "");
    if (tg) draft.tags = String(tg.value || "");
    if (tx) draft.text = String(tx.value || "");
  }

  function saveEditor() {
    var box = surfaceBox();
    syncDraft(box);
    var name = draft.name.trim().slice(0, 80);
    if (!name) { setStatus("name is required"); if (box) { var n = box.querySelector("[data-at-pl-name]"); if (n) n.focus(); } return; }
    var tags = draft.tags.split(",").map(function (t) { return t.trim(); }).filter(Boolean).slice(0, 12);
    var existing = draft.id ? byId(draft.id) : null;
    if (existing) {
      existing.name = name; existing.tags = tags; existing.text = draft.text; existing.updatedAt = Date.now();
      selectedId = existing.id;
      setStatus("updated: " + name);
    } else {
      var item = { id: uid(), name: name, tags: tags, text: draft.text, createdAt: Date.now(), updatedAt: Date.now() };
      prompts.push(item);
      draft.id = item.id; selectedId = item.id;
      setStatus("saved: " + name);
    }
    save(); rebuildPalette(); render();
    AT.toast("Prompt saved: " + name);
  }

  function loadIntoEditor(id) {
    var p = byId(id);
    if (!p) return;
    selectedId = p.id;
    draft = { id: p.id, name: p.name, tags: (p.tags || []).join(", "), text: p.text };
    status = "editing: " + p.name;
    render();
  }

  function newDraft() {
    selectedId = null;
    draft = { id: null, name: "", tags: "", text: "" };
    status = "new prompt";
    render();
    var box = surfaceBox();
    if (box) { var n = box.querySelector("[data-at-pl-name]"); if (n) n.focus(); }
  }

  function deletePrompt(id) {
    var p = byId(id);
    if (!p) return;
    prompts = prompts.filter(function (x) { return x.id !== id; });
    if (selectedId === id) newDraft();
    save(); rebuildPalette(); render();
    setStatus("deleted: " + p.name);
  }

  function visiblePrompts() {
    var q = query.trim().toLowerCase();
    if (!q) return prompts.slice();
    return prompts.filter(function (p) {
      return (p.name + " " + p.tags.join(" ") + " " + p.text).toLowerCase().indexOf(q) >= 0;
    });
  }

  function render() {
    ensureStyle();
    var box = surfaceBox();
    if (!box) return;
    var list = visiblePrompts();
    var itemHtml = list.length ? list.map(function (p) {
      return '<div class="at-pl-item" data-at-pl-item="' + esc(p.id) + '" data-selected="' + (p.id === selectedId ? "1" : "0") + '">' +
        '<div class="at-pl-main" data-at-pl-load="' + esc(p.id) + '" title="Load into editor">' +
          '<b>' + esc(p.name) + '</b>' +
          '<span>' + esc((p.tags.length ? p.tags.join(" · ") + " — " : "") + oneLine(p.text, 70)) + '</span>' +
        '</div>' +
        '<button type="button" class="at-btn at-btn-s" data-at-pl-use="' + esc(p.id) + '">Use</button>' +
        '<button type="button" class="at-btn at-btn-s at-btn-ghost" data-at-pl-del="' + esc(p.id) + '" title="Delete prompt">x</button>' +
      '</div>';
    }).join("") : '<div class="at-empty">' + (prompts.length ? "No prompts match the search." : "No prompts yet. Type a name and text below, then Save.") + '</div>';

    box.innerHTML =
      '<div class="at-pl">' +
        '<div class="at-row at-row-gap"><b>Prompt Library</b>' +
          '<span class="at-chip" data-tone="muted">' + prompts.length + '</span>' +
          '<span class="at-ac-spacer" style="flex:1 1 auto"></span>' +
          '<button type="button" class="at-btn at-btn-s at-btn-ghost" data-at-pl-new>New</button>' +
          '<button type="button" class="at-btn at-btn-s at-btn-ghost" data-at-pl-export>Export</button>' +
          '<button type="button" class="at-btn at-btn-s at-btn-ghost" data-at-pl-import>Import</button>' +
          '<input type="file" accept="application/json,.json" data-at-pl-file style="display:none" />' +
        '</div>' +
        '<input type="text" class="at-pl-input at-pl-search" data-at-pl-search placeholder="Search prompts, tags, text..." value="' + esc(query) + '" spellcheck="false" autocomplete="off" />' +
        '<div class="at-pl-list" data-at-pl-list>' + itemHtml + '</div>' +
        '<div class="at-pl-editor">' +
          '<input type="text" class="at-pl-input" data-at-pl-name placeholder="Prompt name" spellcheck="false" autocomplete="off" value="' + esc(draft.name) + '" />' +
          '<input type="text" class="at-pl-input" data-at-pl-tags placeholder="tags, comma separated" spellcheck="false" autocomplete="off" value="' + esc(draft.tags) + '" />' +
          '<textarea class="at-pl-area" data-at-pl-text rows="3" placeholder="Prompt text. Vars: {{date}} {{time}} {{iso}} {{project}}" spellcheck="false">' + esc(draft.text) + '</textarea>' +
          '<div class="at-row at-row-gap">' +
            '<button type="button" class="at-btn at-btn-s at-btn-primary" data-at-pl-save>' + (draft.id ? "Save changes" : "Save") + '</button>' +
            '<button type="button" class="at-btn at-btn-s" data-at-pl-insert title="Insert the editor text into the composer">Insert</button>' +
            '<button type="button" class="at-btn at-btn-s at-btn-ghost" data-at-pl-copy>Copy</button>' +
            '<button type="button" class="at-btn at-btn-s at-btn-ghost" data-at-pl-clear>Clear editor</button>' +
          '</div>' +
        '</div>' +
        '<div class="at-pl-status" data-at-pl-status>' + esc(status) + '</div>' +
      '</div>';

    var q = box.querySelector("[data-at-pl-search]");
    if (q) q.addEventListener("input", function () { query = String(q.value || ""); renderListOnly(); });
    // Property handlers (not addEventListener): render() re-runs on the same box
    // element after every save/delete/load, so assignments replace instead of stack.
    box.onclick = onBoxClick;
    box.onchange = onBoxChange;
    box.oninput = onBoxInput;
  }

  function renderListOnly() {
    var box = surfaceBox();
    if (!box) return;
    var holder = box.querySelector("[data-at-pl-list]");
    if (!holder) return;
    var list = visiblePrompts();
    holder.innerHTML = list.length ? list.map(function (p) {
      return '<div class="at-pl-item" data-at-pl-item="' + esc(p.id) + '" data-selected="' + (p.id === selectedId ? "1" : "0") + '">' +
        '<div class="at-pl-main" data-at-pl-load="' + esc(p.id) + '" title="Load into editor">' +
          '<b>' + esc(p.name) + '</b>' +
          '<span>' + esc((p.tags.length ? p.tags.join(" · ") + " — " : "") + oneLine(p.text, 70)) + '</span>' +
        '</div>' +
        '<button type="button" class="at-btn at-btn-s" data-at-pl-use="' + esc(p.id) + '">Use</button>' +
        '<button type="button" class="at-btn at-btn-s at-btn-ghost" data-at-pl-del="' + esc(p.id) + '" title="Delete prompt">x</button>' +
      '</div>';
    }).join("") : '<div class="at-empty">No prompts match the search.</div>';
  }

  function onBoxInput(e) {
    var t = e.target;
    if (!t || !t.getAttribute) return;
    if (t.hasAttribute("data-at-pl-name") || t.hasAttribute("data-at-pl-tags") || t.hasAttribute("data-at-pl-text")) {
      var box = surfaceBox();
      syncDraft(box);
    }
  }

  function onBoxChange(e) {
    var t = e.target;
    if (!t || !t.getAttribute) return;
    if (t.hasAttribute("data-at-pl-file")) {
      var f = t.files && t.files[0];
      if (f && typeof f.text === "function") {
        f.text().then(function (txt) { importJsonText(txt); });
      }
      t.value = "";
    }
  }

  function onBoxClick(e) {
    var t = e.target && e.target.closest ? e.target.closest("[data-at-pl-use],[data-at-pl-del],[data-at-pl-load],[data-at-pl-save],[data-at-pl-insert],[data-at-pl-copy],[data-at-pl-clear],[data-at-pl-new],[data-at-pl-export],[data-at-pl-import]") : null;
    if (!t) return;
    var box = surfaceBox();
    if (t.hasAttribute("data-at-pl-use")) { syncDraft(box); usePrompt(t.getAttribute("data-at-pl-use")); return; }
    if (t.hasAttribute("data-at-pl-del")) { deletePrompt(t.getAttribute("data-at-pl-del")); return; }
    if (t.hasAttribute("data-at-pl-load")) { syncDraft(box); loadIntoEditor(t.getAttribute("data-at-pl-load")); return; }
    if (t.hasAttribute("data-at-pl-save")) { saveEditor(); return; }
    if (t.hasAttribute("data-at-pl-insert")) {
      syncDraft(box);
      if (!draft.text.trim()) { setStatus("nothing to insert"); return; }
      if (AT.composer.fill(expand(draft.text))) { setStatus("inserted editor text"); AT.toast("Prompt inserted"); }
      return;
    }
    if (t.hasAttribute("data-at-pl-copy")) {
      syncDraft(box);
      copyText(expand(draft.text)).then(function (ok) { setStatus(ok ? "copied to clipboard" : "clipboard unavailable"); });
      return;
    }
    if (t.hasAttribute("data-at-pl-clear")) { newDraft(); return; }
    if (t.hasAttribute("data-at-pl-new")) { syncDraft(box); newDraft(); return; }
    if (t.hasAttribute("data-at-pl-export")) { exportJson(); return; }
    if (t.hasAttribute("data-at-pl-import")) {
      var f = box ? box.querySelector("[data-at-pl-file]") : null;
      if (f) f.click();
      return;
    }
  }

  var palette = [];
  function rebuildPalette() {
    palette.length = 0;
    for (var i = 0; i < prompts.length; i++) {
      (function (p) {
        palette.push({
          id: "promptlib.use." + p.id,
          title: "Prompt: " + p.name,
          subtitle: "Prompt Library — insert into composer",
          keywords: "prompt library " + p.name + " " + (p.tags || []).join(" "),
          icon: "PL",
          run: function () { usePrompt(p.id); }
        });
      })(prompts[i]);
    }
    palette.push({
      id: "promptlib.new",
      title: "Prompt Library: New prompt",
      subtitle: "Open the Prompt Library editor",
      keywords: "prompt library new add template",
      icon: "PL",
      run: function () { AT.openAddons(); newDraft(); }
    });
    palette.push({
      id: "promptlib.export",
      title: "Prompt Library: Export JSON",
      subtitle: "Download all prompts as prompt-library.json",
      keywords: "prompt library export download json",
      icon: "PL",
      run: function () { exportJson(); }
    });
  }

  ensureStyle();
  rebuildPalette();

  AT.addons.register({
    id: "prompt-library",
    name: "Prompt Library",
    version: "1.0.0",
    slots: { render: render, palette: palette },
    dispose: function () {
      palette.length = 0;
      var st = document.getElementById(STYLE_ID);
      if (st) st.remove();
    }
  });
})();
