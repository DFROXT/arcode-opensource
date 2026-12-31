/*
 * arcode-testing-addons/composer-snippets.js
 * "Composer Snippets" addon: save reusable prompt snippets and insert them
 * into the composer from the Addon Loader surface or the Command Center.
 * State lives in localStorage["arcode:testing:snippets"].
 */
(function () {
  "use strict";
  var AT = window.ArcodeTesting;
  if (!AT || !AT.addons || typeof AT.addons.register !== "function") return;

  var STORE = "arcode:testing:snippets";

  function uid() { return "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }
  function save() { try { localStorage.setItem(STORE, JSON.stringify(snippets)); } catch (e) {} }
  function oneLine(s, max) { return String(s || "").replace(/\s+/g, " ").slice(0, max); }

  var snippets = [];
  try {
    var raw = JSON.parse(localStorage.getItem(STORE) || "[]");
    if (Array.isArray(raw)) {
      snippets = raw.filter(function (s) {
        return s && typeof s.name === "string" && typeof s.text === "string" && s.text;
      }).map(function (s) {
        return { id: typeof s.id === "string" && s.id ? s.id : uid(), name: s.name, text: s.text, createdAt: s.createdAt || Date.now() };
      });
    }
  } catch (e) { snippets = []; }

  var palette = [];

  function rebuildPalette() {
    palette.length = 0;
    palette.push({
      id: "snippets.save-composer",
      title: "Snippets: Save composer text",
      subtitle: "Opens the Addon Loader surface with the current prompt ready to name",
      keywords: "snippets save composer prompt library store",
      icon: "▤",
      run: function () {
        AT.openAddons();
        setTimeout(function () {
          var el = document.querySelector("#at-addons-surfaces [data-at-snip-name]");
          if (el) { el.focus(); if (typeof el.select === "function") el.select(); }
        }, 120);
      }
    });
    for (var i = 0; i < snippets.length; i++) {
      (function (s) {
        palette.push({
          id: "snippets.insert." + s.id,
          title: "Snippet: " + s.name,
          subtitle: oneLine(s.text, 72),
          keywords: "snippet insert prompt composer " + s.name,
          icon: "›",
          run: function () {
            if (AT.composer.fill(s.text)) AT.toast("Snippet inserted: " + s.name);
            else AT.toast("Composer not found");
          }
        });
      })(snippets[i]);
    }
  }

  function render(box) {
    box.innerHTML =
      '<div class="at-snip">' +
        '<div class="at-snip-row">' +
          '<input type="text" class="at-snip-input" data-at-snip-name placeholder="Snippet name" maxlength="48" autocomplete="off" spellcheck="false" />' +
          '<button type="button" class="at-btn at-btn-s at-btn-primary" data-at-snip-save>Save composer</button>' +
        '</div>' +
        '<div class="at-snip-list" data-at-snip-list></div>' +
      '</div>';
    var nameInput = box.querySelector("[data-at-snip-name]");
    var saveBtn = box.querySelector("[data-at-snip-save]");
    var list = box.querySelector("[data-at-snip-list]");

    function draw() {
      if (!list) return;
      if (!snippets.length) {
        list.innerHTML = '<div class="at-empty">No snippets yet. Type a name and save the composer text.</div>';
        return;
      }
      list.innerHTML = snippets.map(function (s) {
        return '<div class="at-snip-item" data-id="' + esc(s.id) + '">' +
          '<div class="at-snip-text"><b>' + esc(s.name) + '</b><span>' + esc(oneLine(s.text, 90)) + '</span></div>' +
          '<span class="at-snip-actions">' +
            '<button type="button" class="at-btn at-btn-s" data-at-snip-insert="' + esc(s.id) + '" title="Insert into composer">Insert</button>' +
            '<button type="button" class="at-mini" data-at-snip-delete="' + esc(s.id) + '" title="Delete snippet" aria-label="Delete snippet">✕</button>' +
          '</span>' +
        '</div>';
      }).join("");
    }

    function saveFromComposer() {
      var text = (AT.composer && typeof AT.composer.text === "function" ? AT.composer.text() : "").trim();
      if (!text) { AT.toast("Composer is empty"); return; }
      var name = (nameInput && nameInput.value ? nameInput.value : "").trim().slice(0, 48) || ("Snippet " + (snippets.length + 1));
      var existing = null;
      for (var i = 0; i < snippets.length; i++) {
        if (snippets[i].name.toLowerCase() === name.toLowerCase()) { existing = snippets[i]; break; }
      }
      if (existing) {
        existing.text = text;
        existing.createdAt = Date.now();
        AT.toast("Snippet updated: " + existing.name);
      } else {
        snippets.push({ id: uid(), name: name, text: text, createdAt: Date.now() });
        AT.toast("Snippet saved: " + name);
      }
      save();
      rebuildPalette();
      if (nameInput) nameInput.value = "";
      draw();
    }

    if (saveBtn) saveBtn.addEventListener("click", saveFromComposer);
    if (nameInput) nameInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); saveFromComposer(); }
    });
    if (list) list.addEventListener("click", function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      var ins = t.closest("[data-at-snip-insert]");
      if (ins) {
        var id1 = ins.getAttribute("data-at-snip-insert");
        var s1 = null;
        for (var i = 0; i < snippets.length; i++) if (snippets[i].id === id1) { s1 = snippets[i]; break; }
        if (s1) {
          if (AT.composer.fill(s1.text)) AT.toast("Snippet inserted: " + s1.name);
          else AT.toast("Composer not found");
        }
        return;
      }
      var del = t.closest("[data-at-snip-delete]");
      if (del) {
        var id2 = del.getAttribute("data-at-snip-delete");
        snippets = snippets.filter(function (s) { return s.id !== id2; });
        save();
        rebuildPalette();
        draw();
        AT.toast("Snippet deleted");
      }
    });
    draw();
  }

  rebuildPalette();
  AT.addons.register({
    id: "snippets",
    name: "Composer Snippets",
    version: "1.0.0",
    slots: {
      render: render,
      palette: palette
    },
    dispose: function () {
      palette.length = 0;
    }
  });
})();
