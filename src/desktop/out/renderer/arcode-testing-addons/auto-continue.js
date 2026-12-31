/*
 * arcode-testing-addons/auto-continue.js
 * "Auto-Continue" addon: when armed, sends a follow-up prompt (default
 * "continue") whenever the agent goes idle, up to a loop cap. Stops itself
 * when the composer holds a foreign draft, the send button is unavailable,
 * or the cap is reached. Config lives in localStorage["arcode:testing:autocontinue"].
 */
(function () {
  "use strict";
  var AT = window.ArcodeTesting;
  if (!AT || !AT.addons || typeof AT.addons.register !== "function") return;

  var STORE = "arcode:testing:autocontinue";
  var STYLE_ID = "at-style-auto-continue";
  var TICK_MS = 1000;

  function clampInt(v, lo, hi, dflt) {
    v = parseInt(v, 10);
    if (!isFinite(v)) return dflt;
    return Math.max(lo, Math.min(hi, v));
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent =
      ".at-ac-grid{display:grid;grid-template-columns:minmax(110px,1.6fr) minmax(64px,.6fr) minmax(64px,.6fr);gap:6px}" +
      ".at-ac-field{display:flex;flex-direction:column;gap:3px;font-size:11px;color:var(--at-muted,#a4b0c5)}" +
      ".at-ac-input{height:26px;padding:0 7px;border-radius:7px;border:1px solid var(--at-border-soft,rgba(160,190,255,.14));background:color-mix(in srgb,var(--at-bg-2,#1c2230) 80%,transparent);color:var(--at-text,#f1f5ff);font:inherit;font-size:12px}" +
      ".at-ac-note{font-size:11px;color:var(--at-muted,#a4b0c5);min-height:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}" +
      ".at-ac-head{width:100%}.at-ac-spacer{flex:1 1 auto}";
    (document.head || document.documentElement).appendChild(st);
  }

  var state = { armed: false, prompt: "continue", maxLoops: 8, idleSeconds: 6, loops: 0, lastAt: 0, lastNote: "" };
  try {
    var raw = JSON.parse(localStorage.getItem(STORE) || "null");
    if (raw && typeof raw === "object") {
      if (typeof raw.prompt === "string" && raw.prompt.trim()) state.prompt = raw.prompt;
      state.maxLoops = clampInt(raw.maxLoops, 1, 50, 8);
      state.idleSeconds = clampInt(raw.idleSeconds, 2, 120, 6);
    }
  } catch (e) {}

  function save() {
    try {
      localStorage.setItem(STORE, JSON.stringify({ prompt: state.prompt, maxLoops: state.maxLoops, idleSeconds: state.idleSeconds }));
    } catch (e) {}
  }

  var idleSince = 0;
  var firing = false;
  var timer = null;

  function surfaceBox() {
    return document.querySelector('#at-addons-surfaces .at-addon-surface[data-addon="auto-continue"]');
  }
  function composerForm() { return document.querySelector('[data-component="composer"]'); }

  function busyState() {
    var form = composerForm();
    if (!form) return null;
    if (form.querySelector('[data-state="streaming"], [data-state="busy"], [aria-label*="stop" i], [aria-label*="abort" i]')) return true;
    var send = form.querySelector('button[aria-label="Send"]');
    return !send;
  }

  function paint() {
    var b = surfaceBox();
    if (!b) return;
    var chip = b.querySelector("[data-at-ac-chip]");
    if (chip) { chip.textContent = state.armed ? "armed" : "idle"; chip.setAttribute("data-tone", state.armed ? "ok" : "muted"); }
    var now = b.querySelector("[data-at-ac-now]");
    if (now) now.textContent = state.loops + " / " + state.maxLoops;
    var note = b.querySelector("[data-at-ac-note]");
    if (note) note.textContent = state.lastNote || (state.armed ? "watching for idle" : "not armed");
    var btn = b.querySelector("[data-at-ac-toggle]");
    if (btn) btn.textContent = state.armed ? "Stop" : "Start";
    var last = b.querySelector("[data-at-ac-last]");
    if (last) last.textContent = state.lastAt ? new Date(state.lastAt).toLocaleTimeString() : "never";
  }

  function setNote(n) {
    if (state.lastNote !== n) { state.lastNote = n; paint(); }
  }

  function arm() {
    if (!composerForm()) { AT.toast("Auto-continue: composer not found"); return; }
    state.armed = true;
    state.loops = 0;
    state.lastNote = "watching for idle";
    idleSince = 0;
    paint();
    AT.toast("Auto-continue armed (" + state.idleSeconds + "s idle, max " + state.maxLoops + ")");
  }
  function disarm(note) {
    var was = state.armed;
    state.armed = false;
    idleSince = 0;
    state.lastNote = note || "stopped";
    paint();
    if (was) AT.toast("Auto-continue stopped: " + (note || "by operator"));
  }
  function toggle() { if (state.armed) disarm("by operator"); else arm(); }

  async function fire() {
    if (firing) return;
    firing = true;
    idleSince = 0;
    state.loops += 1;
    state.lastAt = Date.now();
    state.lastNote = "sent #" + state.loops;
    paint();
    try {
      var filled = AT.composer.fill(state.prompt);
      if (!filled) throw new Error("composer not found");
      await sleep(140);
      var sent = await AT.composer.submit();
      if (!sent) throw new Error("send button unavailable");
    } catch (e) {
      state.loops = Math.max(0, state.loops - 1);
      state.armed = false;
      state.lastNote = "stopped: " + (e && e.message ? e.message : String(e));
      AT.toast("Auto-continue stopped: " + (e && e.message ? e.message : "send failed"));
    }
    firing = false;
    paint();
  }

  function tick() {
    if (!state.armed || firing) return;
    var busy = busyState();
    if (busy !== false) { idleSince = 0; return; }
    var draft = "";
    try { draft = String(AT.composer.text() || ""); } catch (e) {}
    draft = draft.trim();
    if (draft && draft !== state.prompt.trim()) { idleSince = 0; setNote("draft in composer — waiting"); return; }
    if (state.loops >= state.maxLoops) { disarm("cap reached (" + state.maxLoops + " loops)"); return; }
    if (!idleSince) { idleSince = Date.now(); setNote("idle timer running"); return; }
    if (Date.now() - idleSince < state.idleSeconds * 1000) return;
    fire();
  }

  function render(b) {
    ensureStyle();
    b.innerHTML =
      '<div class="at-ac">' +
        '<div class="at-row at-row-gap at-ac-head"><b>Auto-Continue</b>' +
          '<span class="at-chip" data-tone="muted" data-at-ac-chip>idle</span>' +
          '<span class="at-ac-spacer"></span>' +
          '<button type="button" class="at-btn at-btn-s at-btn-ghost" data-at-ac-now-btn title="Send the prompt immediately">Send now</button>' +
          '<button type="button" class="at-btn at-btn-s at-btn-primary" data-at-ac-toggle>Start</button>' +
        '</div>' +
        '<div class="at-ac-grid">' +
          '<label class="at-ac-field"><span>Prompt</span><input type="text" class="at-ac-input" data-at-ac-prompt value="' + esc(state.prompt) + '" spellcheck="false" autocomplete="off" /></label>' +
          '<label class="at-ac-field"><span>Max loops</span><input type="number" class="at-ac-input" data-at-ac-max min="1" max="50" step="1" value="' + esc(state.maxLoops) + '" /></label>' +
          '<label class="at-ac-field"><span>Idle seconds</span><input type="number" class="at-ac-input" data-at-ac-idle min="2" max="120" step="1" value="' + esc(state.idleSeconds) + '" /></label>' +
        '</div>' +
        '<div class="at-kv"><span>Loops sent</span><b data-at-ac-now>0 / ' + esc(state.maxLoops) + '</b></div>' +
        '<div class="at-kv"><span>Last send</span><b data-at-ac-last>never</b></div>' +
        '<div class="at-ac-note" data-at-ac-note></div>' +
      '</div>';

    var tgl = b.querySelector("[data-at-ac-toggle]");
    if (tgl) tgl.addEventListener("click", toggle);
    var nowBtn = b.querySelector("[data-at-ac-now-btn]");
    if (nowBtn) nowBtn.addEventListener("click", function () { if (!state.armed) { state.armed = true; } fire(); });
    var p = b.querySelector("[data-at-ac-prompt]");
    if (p) p.addEventListener("change", function () {
      var v = String(p.value || "").trim();
      if (v) { state.prompt = v; save(); } else { p.value = state.prompt; }
    });
    var mx = b.querySelector("[data-at-ac-max]");
    if (mx) mx.addEventListener("change", function () {
      state.maxLoops = clampInt(mx.value, 1, 50, state.maxLoops);
      mx.value = state.maxLoops; save(); paint();
    });
    var idl = b.querySelector("[data-at-ac-idle]");
    if (idl) idl.addEventListener("change", function () {
      state.idleSeconds = clampInt(idl.value, 2, 120, state.idleSeconds);
      idl.value = state.idleSeconds; save();
    });
    paint();
  }

  var palette = [
    {
      id: "auto-continue.toggle",
      title: "Auto-Continue: Start / stop",
      subtitle: "Auto-send a prompt when the agent goes idle",
      keywords: "auto continue idle loop keep going",
      icon: "AC",
      run: function () { toggle(); }
    },
    {
      id: "auto-continue.now",
      title: "Auto-Continue: Send now",
      subtitle: "Send the auto-continue prompt immediately",
      keywords: "auto continue send now fire",
      icon: "AC",
      run: function () { if (!state.armed) state.armed = true; fire(); }
    }
  ];

  ensureStyle();
  timer = setInterval(tick, TICK_MS);

  AT.addons.register({
    id: "auto-continue",
    name: "Auto-Continue",
    version: "1.0.0",
    slots: { render: render, palette: palette },
    dispose: function () {
      palette.length = 0;
      if (timer) { clearInterval(timer); timer = null; }
      state.armed = false;
      var st = document.getElementById(STYLE_ID);
      if (st) st.remove();
    }
  });
})();
