/*
 * Arcode — Linux-only desktop theme bridge UI.
 *
 * Mounts a "System theme" pill in the footer only after main reports
 * supported: true (process.platform === 'linux'). The panel pushes the active
 * Arcode palette into GTK, Qt/KDE and the Matugen template; enabling
 * "Auto-apply" keeps them in sync on every Arcode theme change.
 */
(function () {
  if (window.__ARCODE_LINUX_THEMES__) return;
  const api = window.electron && window.electron.arcode && window.electron.arcode.linuxThemes;
  if (!api) return;
  window.__ARCODE_LINUX_THEMES__ = true;

  const LS_AUTO = "ui_linux_themes_auto";
  let autoApply = localStorage.getItem(LS_AUTO) === "true";
  let toastTimer = null;

  const kitKeys = [
    "bg-base", "bg-subtle", "bg-layer-01", "bg-layer-02", "bg-layer-03",
    "accent", "accent-hover", "on-accent", "text-base", "text-muted", "text-faint",
    "border-base", "border-strong", "danger", "warn", "success",
  ];

  function currentPalette() {
    const cs = getComputedStyle(document.documentElement);
    const palette = {};
    for (const key of kitKeys) {
      const value = cs.getPropertyValue("--kit-" + key).trim();
      palette[key] = value || document.documentElement.style.getPropertyValue("--kit-" + key).trim();
    }
    return palette;
  }

  function currentTheme() {
    return {
      id: document.documentElement.dataset.arcodeTheme || "aurora",
      family: document.documentElement.dataset.arcodeAppearance || "dark",
    };
  }

  function showToast(msg) {
    let el = document.getElementById("ui-toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
  }

  async function apply(reason) {
    const theme = currentTheme();
    const res = await api.apply({ ...theme, palette: currentPalette() }).catch((err) => ({ ok: false, error: String(err) }));
    if (reason !== "silent") {
      showToast(res && res.ok ? "Applied Arcode theme to GTK / Qt / Matugen" : "Theme export failed: " + ((res && res.error) || "unknown"));
    }
    return res;
  }

  function init(status) {
    const style = document.createElement("style");
    style.id = "linux-themes-styles";
    style.textContent = `
      #ui-btn-linux-theme {
        height: 30px; padding: 0 10px; border-radius: 8px;
        border: 1px solid var(--kit-border-base, rgba(0,0,0,.12));
        background: var(--kit-bg-layer-01, #fff);
        color: var(--kit-text-muted, #555);
        font: 540 11.5px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        cursor: pointer; white-space: nowrap; -webkit-app-region: no-drag;
      }
      #ui-btn-linux-theme:hover { color: var(--kit-text-base, #111); border-color: var(--kit-border-strong, rgba(0,0,0,.25)); }
      #linux-theme-panel {
        position: fixed; left: 14px; bottom: calc(var(--oc-toolbar-height, 48px) + 10px);
        z-index: 1000001; width: 272px; padding: 12px;
        border-radius: 12px; border: 1px solid var(--kit-border-strong, rgba(255,255,255,.2));
        background: var(--kit-bg-layer-02, #1b1b28); color: var(--kit-text-base, #eee);
        box-shadow: 0 14px 36px rgba(0,0,0,.35);
        font: 12px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        display: none; flex-direction: column; gap: 8px;
      }
      #linux-theme-panel.open { display: flex; }
      .lt-head { display: flex; align-items: center; justify-content: space-between; font-weight: 650; }
      .lt-head button { background: none; border: 0; color: var(--kit-text-muted); cursor: pointer; font-size: 14px; }
      .lt-row { display: flex; gap: 6px; flex-wrap: wrap; }
      .lt-row button {
        flex: 1 1 auto; min-height: 30px; padding: 6px 9px; border-radius: 8px; cursor: pointer;
        border: 1px solid var(--kit-border-base, rgba(255,255,255,.16));
        background: var(--kit-bg-layer-01, rgba(255,255,255,.06));
        color: var(--kit-text-base, #eee); font-size: 11.5px; font-weight: 540;
      }
      .lt-row button:hover { border-color: var(--kit-accent, #b6a4ff); }
      .lt-toggle { display: flex; align-items: center; gap: 8px; font-size: 11.5px; color: var(--kit-text-muted); }
      .lt-hint { font-size: 10.5px; color: var(--kit-text-faint); }
    `;
    document.head.appendChild(style);

    const panel = document.createElement("div");
    panel.id = "linux-theme-panel";
    panel.innerHTML = `
      <div class="lt-head"><span>System theme (Linux)</span><button type="button" id="lt-close" aria-label="Close">\u00d7</button></div>
      <div class="lt-row">
        <button type="button" id="lt-gtk">GTK</button>
        <button type="button" id="lt-qt">Qt / KDE</button>
        <button type="button" id="lt-matugen">Matugen</button>
      </div>
      <label class="lt-toggle"><input type="checkbox" id="lt-auto"> Auto-apply on theme change</label>
      <div class="lt-hint" id="lt-hint">Exports the active Arcode palette to GTK, Qt/KDE and the Matugen template.</div>
    `;
    document.body.appendChild(panel);

    const autoBox = panel.querySelector("#lt-auto");
    autoBox.checked = autoApply;
    autoBox.addEventListener("change", async () => {
      autoApply = autoBox.checked;
      localStorage.setItem(LS_AUTO, autoApply ? "true" : "false");
      await api.setAuto(autoApply).catch(() => {});
      if (autoApply) await apply("silent");
    });
    panel.querySelector("#lt-close").addEventListener("click", () => panel.classList.remove("open"));
    panel.querySelector("#lt-gtk").addEventListener("click", () => apply("manual"));
    panel.querySelector("#lt-qt").addEventListener("click", () => apply("manual"));
    panel.querySelector("#lt-matugen").addEventListener("click", () => apply("manual"));

    function mountButton() {
      const bar = document.getElementById("ui-bar");
      if (!bar || document.getElementById("ui-btn-linux-theme")) return false;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = "ui-btn-linux-theme";
      btn.title = "Apply Arcode palette to GTK, Qt/KDE and Matugen";
      btn.textContent = "System theme";
      btn.addEventListener("click", () => panel.classList.toggle("open"));
      bar.appendChild(btn);
      return true;
    }

    const observer = new MutationObserver(() => mountButton());
    observer.observe(document.body, { childList: true, subtree: true });
    mountButton();

    window.addEventListener("arcode:theme-changed", () => {
      if (autoApply) apply("silent").catch(() => {});
    });

    if (status.autoApply === true) {
      autoApply = true;
      autoBox.checked = true;
      localStorage.setItem(LS_AUTO, "true");
    }
    const hint = panel.querySelector("#lt-hint");
    if (hint) {
      hint.textContent =
        "GTK: " + (status.gtk ? "detected" : "will create") +
        " \u00b7 Qt/KDE: " + (status.qt ? "detected" : "will create") +
        " \u00b7 Matugen: " + (status.matugen ? "installed" : "template only");
    }
  }

  api.status().then((s) => {
    if (!s || s.supported !== true) return;
    init(s);
  }).catch(() => {});
})();
