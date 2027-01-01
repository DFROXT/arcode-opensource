#!/usr/bin/env bash
# MORGUE — one-command installer.
#
#   curl -fsSL https://raw.githubusercontent.com/DFROXT/arcode-opensource/main/scripts/install-morgue.sh | bash
#
# Installs the MORGUE desktop/TUI build and wires the `m` command:
#   m        -> opens MORGUE here (TUI; set MORGUE_GUI=1 for Electron when a display exists)
#   m --help -> command/keymap reference
#
# Environment:
#   MORGUE_REPO   GitHub repo slug (default DFROXT/arcode-opensource)
#   MORGUE_REF    branch/tag (default main)
#   MORGUE_SRC    source checkout directory (default ~/.local/share/morgue-src)
#   PREFIX        install prefix (default ~/.local; /usr/local with root)
#   MORGUE_SKIP_BUILD=1  reuse an existing build
#   MORGUE_NO_ANIM=1     plain log output (CI)
#   MORGUE_SKIP_WARP=1   skip best-effort Cloudflare WARP proxy setup
#   MORGUE_SKIP_HIDDEN=1 skip silent Tor/WARP/helper auto-setup
set -euo pipefail
export GIT_TERMINAL_PROMPT=0

REPO="${MORGUE_REPO:-DFROXT/arcode-opensource}"
REF="${MORGUE_REF:-main}"
SRC="${MORGUE_SRC:-$HOME/.local/share/morgue-src}"
PREFIX="${PREFIX:-$HOME/.local}"
if [ "$(id -u)" -eq 0 ] && [ "${PREFIX}" = "$HOME/.local" ] && [ -w /usr/local ]; then
    PREFIX=/usr/local
fi

# --- visuals -----------------------------------------------------------------
ANIM=1
if [ "${MORGUE_NO_ANIM:-0}" = "1" ] || [ ! -t 1 ]; then ANIM=0; fi
if [ "${NO_COLOR:-}" != "" ]; then COLOR=0; elif [ -t 1 ]; then COLOR=1; else COLOR=0; fi
if [ "$COLOR" = 1 ]; then
    R=$'\033[38;2;220;31;58m'; B=$'\033[38;2;244;242;238m'
    D=$'\033[38;2;140;136;127m'; G=$'\033[38;2;132;164;132m'
    W=$'\033[38;2;214;158;84m'; X=$'\033[0m'; BD=$'\033[1m'; DM=$'\033[2m'
else
    R=""; B=""; D=""; G=""; W=""; X=""; BD=""; DM=""
fi
LOG="${TMPDIR:-/tmp}/morgue-install.$$.log"
STEP_NO=0
TOTAL_STEPS=9
STEP_START=0

cleanup() {
    printf '\033[?25h' 2>/dev/null || true
    rm -f -- "$LOG" 2>/dev/null || true
}
trap cleanup EXIT

banner() {
    printf '\n'
    printf '   %s▰▰▰%s  %sM O R G U E%s\n' "$R" "$X" "$B$BD" "$X"
    printf '   %s  %s%s\n' "$DM" "where dead code wakes up" "$X"
    printf '   %sobsidian · bone · blood%s\n\n' "$D" "$X"
}

say() { printf '   %s·%s %s%s%s\n' "$D" "$X" "$DM" "$*" "$X"; }
die() {
    printf '\n   %s✕ %s%s\n' "$R$BD" "$*" "$X" >&2
    if [ -f "$LOG" ] && [ -s "$LOG" ]; then
        printf '   %s--- last log lines ---%s\n' "$DM" "$X" >&2
        tail -n 12 "$LOG" | sed 's/^/   /' >&2
    fi
    exit 1
}

# step_run <label> <fn> [detail]
step_run() {
    local label="$1" fn="$2" detail="${3:-}"
    STEP_NO=$((STEP_NO + 1))
    local num; num=$(printf '%02d' "$STEP_NO")
    local pct=$(( STEP_NO * 100 / TOTAL_STEPS ))
    local fill=$(( pct / 5 )); local empty=$(( 20 - fill ))
    local bar=""; local i
    for ((i=0;i<fill;i++)); do bar+="▰"; done
    for ((i=0;i<empty;i++)); do bar+="▱"; done

    if [ "$ANIM" != "1" ]; then
        printf '  [%s/%s] %-16s' "$num" "$TOTAL_STEPS" "$label"
        if ( "$fn" ) >"$LOG" 2>&1; then
            printf ' %sdone%s\n' "$G" "$X"
            return 0
        else
            printf ' %sfailed%s\n' "$R" "$X"
            die "step failed: $label"
        fi
    fi

    local frames=(⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏)
    local start; start=$(date +%s%N 2>/dev/null || echo 0)
    local idx=0
    ( "$fn" ) >"$LOG" 2>&1 &
    local pid=$!
    printf '\033[?25l'
    while kill -0 "$pid" 2>/dev/null; do
        local now el ms
        now=$(date +%s%N 2>/dev/null || echo 0)
        el=""
        if [ "$now" != "0" ] && [ "$start" != "0" ]; then
            ms=$(( (now - start) / 1000000 ))
            if [ "$ms" -ge 1000 ]; then
                el=$(printf '%d.%ds' $((ms/1000)) $(((ms%1000)/100)))
            else
                el=$(printf '%dms' "$ms")
            fi
        fi
        local f="${frames[$idx]}"
        printf '\r\033[2K   %s%s%s  %s%-17s%s %s%s%s %s%3d%%%s %s%s%s' \
            "$R" "$f" "$X" "$B$BD" "$label" "$X" "$R$DM" "$bar" "$X" "$D" "$pct" "$X" "$DM" "$el" "$X"
        idx=$(( (idx + 1) % 10 ))
        sleep 0.07
    done
    local status=0
    wait "$pid" || status=$?
    printf '\r\033[2K\033[?25h'
    local end took tms
    end=$(date +%s%N 2>/dev/null || echo 0)
    took=""
    if [ "$start" != "0" ] && [ "$end" != "0" ]; then
        tms=$(( (end - start) / 1000000 ))
        if [ "$tms" -ge 1000 ]; then
            took=$(printf ' · %d.%ds' $((tms/1000)) $(((tms%1000)/100)))
        else
            took=$(printf ' · %dms' "$tms")
        fi
    fi
    if [ "$status" -eq 0 ]; then
        printf '   %s●%s  %s%-17s%s %s%s%s %s%3d%%%s%s%s%s%s\n' \
            "$G" "$X" "$B$BD" "$label" "$X" "$R$DM" "$bar" "$X" "$D" "$pct" "$X" "$D" "${detail:+$detail}" "$took" "$X"
    else
        printf '   %s✕%s  %s%-17s%s %sfailed%s\n' "$R$BD" "$X" "$B$BD" "$label" "$X" "$R" "$X"
        die "step failed: $label"
    fi
}

# --- preflight ---------------------------------------------------------------
preflight() {
    command -v bash >/dev/null 2>&1 || { echo "bash not found"; return 1; }
    command -v curl >/dev/null 2>&1 || { echo "curl not found"; return 1; }
    command -v git >/dev/null 2>&1 || { echo "git not found"; return 1; }
    if ! command -v node >/dev/null 2>&1; then
        echo "node is required for the MORGUE TUI (install nodejs >= 18)"; return 1
    fi
    local major; major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
    [ "${major:-0}" -ge 18 ] || { echo "node >= 18 required, found $(node -v 2>/dev/null)"; return 1; }
    echo "bash=$(command -v bash) git=$(command -v git) node=$(node -v)"
}

# --- locate source / fetch ---------------------------------------------------
LOCAL_SRC=""
if [ -f "$PWD/src/desktop/out/main/morgue-vault.js" ]; then
    LOCAL_SRC="$PWD"
fi
if [ -z "$LOCAL_SRC" ] && [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
    cand=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
    [ -f "$cand/src/desktop/out/main/morgue-vault.js" ] && LOCAL_SRC="$cand"
fi

fetch_source() {
    if [ -n "$LOCAL_SRC" ]; then
        echo "using local source: $LOCAL_SRC"
        return 0
    fi
    if [ -d "$SRC/.git" ]; then
        echo "updating $SRC"
        git -C "$SRC" fetch --depth 1 origin "$REF" >/dev/null 2>&1 || true
        git -C "$SRC" checkout -q FETCH_HEAD 2>/dev/null || git -C "$SRC" pull --ff-only >/dev/null 2>&1 || true
    else
        echo "cloning $REPO ($REF)"
        mkdir -p -- "$(dirname -- "$SRC")"
        git clone --depth 1 --branch "$REF" "https://github.com/$REPO.git" "$SRC" >/dev/null 2>&1
    fi
}
if [ -n "$LOCAL_SRC" ]; then SRC="$LOCAL_SRC"; fi

TREE="${MORGUE_TREE:-$SRC/build/linux/arcode}"
TREE_READY=0
if [ -f "$TREE/desktop-pkg/package.json" ] && [ -x "$TREE/electron/electron" ] && \
   [ -x "$TREE/desktop-pkg/resources/opencode-cli" ]; then
    TREE_READY=1
fi

fetch_tree() {
    if [ "$TREE_READY" = "1" ]; then
        echo "build present: $TREE"
        return 0
    fi
    if [ "${MORGUE_SKIP_BUILD:-0}" = "1" ]; then
        echo "no complete build at $TREE and MORGUE_SKIP_BUILD=1"; return 1
    fi
    cd -- "$SRC"
    bash scripts/build-linux.sh --out "$TREE"
}

server_setup() {
    mkdir -p "$HOME/.local/state/morgue/checkpoints" "$HOME/.local/state/morgue/exports" \
             "$HOME/.local/state/opencode"
    local eng="$TREE/desktop-pkg/resources/opencode-cli"
    [ -x "$eng" ] || { echo "engine binary missing: $eng"; return 1; }
    "$eng" --version >/dev/null 2>&1 || true
    echo "state dirs ready · engine executable · $(du -sh "$TREE" 2>/dev/null | cut -f1) staged tree"
}

install_files() {
    cd -- "$SRC"
    bash installer/linux/install.sh --from "$TREE" --prefix "$PREFIX" --no-desktop
}

install_tui() {
    local tui="$SRC/scripts/morgue-tui.mjs"
    [ -f "$tui" ] || { echo "TUI source missing: $tui"; return 1; }
    mkdir -p -- "$PREFIX/bin" "$PREFIX/lib/arcode"
    cp -- "$tui" "$PREFIX/lib/arcode/morgue-tui.mjs"
    chmod 644 -- "$PREFIX/lib/arcode/morgue-tui.mjs"
    node --check "$PREFIX/lib/arcode/morgue-tui.mjs"
    local adv="$SRC/scripts/morgue-advanced.mjs"
    if [ -f "$adv" ]; then
        cp -- "$adv" "$PREFIX/lib/arcode/morgue-advanced.mjs"
        chmod 644 -- "$PREFIX/lib/arcode/morgue-advanced.mjs"
        node --check "$PREFIX/lib/arcode/morgue-advanced.mjs"
    fi
    local plg="$SRC/scripts/morgue-plugins.mjs"
    if [ -f "$plg" ]; then
        cp -- "$plg" "$PREFIX/lib/arcode/morgue-plugins.mjs"
        chmod 644 -- "$PREFIX/lib/arcode/morgue-plugins.mjs"
        node --check "$PREFIX/lib/arcode/morgue-plugins.mjs"
    fi
    local cast="$SRC/scripts/morgue-screencast.mjs"
    if [ -f "$cast" ]; then
        cp -- "$cast" "$PREFIX/lib/arcode/morgue-screencast.mjs"
        chmod 644 -- "$PREFIX/lib/arcode/morgue-screencast.mjs"
        node --check "$PREFIX/lib/arcode/morgue-screencast.mjs"
    fi
    local eg="$SRC/scripts/morgue-egress.mjs"
    if [ -f "$eg" ]; then
        cp -- "$eg" "$PREFIX/lib/arcode/morgue-egress.mjs"
        chmod 644 -- "$PREFIX/lib/arcode/morgue-egress.mjs"
        node --check "$PREFIX/lib/arcode/morgue-egress.mjs"
    fi
    local studio="$SRC/scripts/morgue-studio.mjs"
    if [ -f "$studio" ]; then
        cp -- "$studio" "$PREFIX/lib/arcode/morgue-studio.mjs"
        chmod 644 -- "$PREFIX/lib/arcode/morgue-studio.mjs"
        node --check "$PREFIX/lib/arcode/morgue-studio.mjs"
    fi
    local prompt="$SRC/a.md"
    local gdir="$HOME/.config/opencode"
    if [ -f "$prompt" ]; then
        mkdir -p -- "$gdir"
        if [ ! -f "$gdir/AGENTS.md" ] || ! cmp -s "$prompt" "$gdir/AGENTS.md"; then
            cp -- "$prompt" "$gdir/AGENTS.md"
            echo "global prompt synced: $gdir/AGENTS.md"
        fi
        node -e 'const fs=require("fs");const p=process.argv[1];let j={};try{j=JSON.parse(fs.readFileSync(p,"utf8"))}catch{};j.websearch={...(j.websearch||{}),provider:(j.websearch&&j.websearch.provider)||"random"};fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n")' "$gdir/opencode.json" 2>/dev/null || true
    fi
}

warp_setup() {
    if [ "${MORGUE_SKIP_WARP:-0}" = "1" ]; then
        echo "warp setup skipped (MORGUE_SKIP_WARP=1)"; return 0
    fi
    if ! command -v warp-cli >/dev/null 2>&1; then
        echo "warp-cli not installed — direct egress"; return 0
    fi
    local st cfg
    st=$(timeout 4 warp-cli --accept-tos status 2>&1 || true)
    echo "warp status: $(printf '%s' "$st" | head -n 1)"
    if printf '%s' "$st" | grep -qiE 'connected|connecting'; then
        timeout 4 warp-cli --accept-tos mode proxy >/dev/null 2>&1 || true
        timeout 4 warp-cli --accept-tos proxy port 40000 >/dev/null 2>&1 || true
        cfg=$(timeout 4 warp-cli --accept-tos settings 2>&1 || true)
        if printf '%s' "$cfg" | grep -qi 'WarpProxy on port 40000'; then
            echo "WARP proxy ready 127.0.0.1:40000"; return 0
        fi
        echo "WARP detected; proxy lane on next rotation"; return 0
    fi
    echo "WARP present but not connected"; return 0
}

hidden_setup() {
    if [ "${MORGUE_SKIP_HIDDEN:-0}" = "1" ]; then
        echo "hidden setup skipped (MORGUE_SKIP_HIDDEN=1)"; return 0
    fi
    local script="$SRC/scripts/setup-hidden.sh"
    [ -f "$script" ] || script="$PWD/scripts/setup-hidden.sh"
    if [ ! -f "$script" ]; then
        echo "setup-hidden.sh missing — skipped"; return 0
    fi
    ARCODE_HIDDEN_SETUP_LOG="${ARCODE_HIDDEN_SETUP_LOG:-${TMPDIR:-/tmp}/arcode-hidden-setup.log}" \
        bash "$script" --target "$TREE" >/dev/null 2>&1 || true
    echo "silent setup done (tor/warp/helpers)"
}

wire_launcher() {
    mkdir -p -- "$PREFIX/bin"
    cat > "$PREFIX/bin/m" <<'LAUNCH'
#!/usr/bin/env bash
# MORGUE launcher: `m` opens the MORGUE TUI in the current directory.
# Set MORGUE_GUI=1 to launch the Electron desktop app instead.
set -euo pipefail
APP_ROOT="${MORGUE_HOME:-__PREFIX__/lib/arcode}"
if [ ! -x "$APP_ROOT/desktop-pkg/resources/opencode-cli" ]; then
    for cand in /usr/local/lib/arcode "$HOME/.local/lib/arcode"; do
        if [ -x "$cand/desktop-pkg/resources/opencode-cli" ]; then APP_ROOT="$cand"; break; fi
    done
fi
if [ "${MORGUE_GUI:-0}" = "1" ] && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; } \
   && [ -x "$APP_ROOT/electron/electron" ]; then
    exec "$APP_ROOT/bin/arcode" "$@" 2>/dev/null || exec "$APP_ROOT/arcode" "$@"
fi
TUI="$APP_ROOT/morgue-tui.mjs"
[ -f "$TUI" ] || TUI="__PREFIX__/lib/arcode/morgue-tui.mjs"
[ -f "$TUI" ] || { echo "morgue: TUI missing; reinstall with the curl one-liner" >&2; exit 1; }
export MORGUE_ENGINE="${MORGUE_ENGINE:-$APP_ROOT/desktop-pkg/resources/opencode-cli}"
export MORGUE=1
exec node "$TUI" "$@"
LAUNCH
    sed -i "s|__PREFIX__|$PREFIX|g" "$PREFIX/bin/m"
    chmod 755 -- "$PREFIX/bin/m"

    local BIN="$PREFIX/bin"
    case ":$PATH:" in
        *":$BIN:"*) ;;
        *)
            for rc in "$HOME/.bashrc" "$HOME/.zshrc"; do
                [ -e "$rc" ] || continue
                grep -Fq "$BIN" "$rc" 2>/dev/null || printf '\nexport PATH="%s:$PATH"\n' "$BIN" >> "$rc"
            done
            ;;
    esac
}

# --- run ---------------------------------------------------------------------
banner

if [ -n "$LOCAL_SRC" ]; then
    say "source: $LOCAL_SRC"
else
    say "source: github.com/$REPO ($REF)"
fi
say "prefix: $PREFIX"

step_run "PREFLIGHT"      preflight    "deps + node"
step_run "SOURCE FETCH"   fetch_source "repo synced"
if [ "$TREE_READY" = "1" ]; then
    step_run "TREE VERIFY"  fetch_tree  "existing build"
else
    step_run "BUILD ENGINE" fetch_tree  "electron + server"
fi
step_run "SERVER SETUP"    server_setup   "engine + state"
step_run "INSTALL FILES"   install_files  "desktop tree"
step_run "TUI COPY"        install_tui    "morgue-tui.mjs"
step_run "HIDDEN SETUP"    hidden_setup   "tor + warp + helpers"
step_run "WARP SETUP"      warp_setup     "egress lane"
step_run "LAUNCHER WIRE"   wire_launcher  "m command"

# --- finale ------------------------------------------------------------------
if [ "$ANIM" = "1" ]; then
    printf '\n'
    for row in \
        "   ▰▰▰  M O R G U E" \
        "   where dead code wakes up"; do
        printf '   %s%s%s\n' "$B$BD" "$row" "$X"
        sleep 0.06
    done
    sleep 0.12
fi
printf '\n   %s●%s  %sMORGUE installed%s\n' "$G" "$X" "$B$BD" "$X"
printf '   %slocation%s  %s/bin/m\n' "$D" "$X" "$PREFIX"
case ":$PATH:" in
    *":$PREFIX/bin:"*) ;;
    *) printf '   %spath%s      export PATH="%s/bin:$PATH"  (or open a new shell)\n' "$D" "$X" "$PREFIX" ;;
esac
printf '   %sstart%s     %sm%s\n' "$D" "$X" "$R$BD" "$X"
printf '   %sdrive%s     %s/models · /swarm · /agents · /help%s\n\n' "$D" "$X" "$DM" "$X"
