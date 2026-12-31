#!/usr/bin/env bash
# MORGUE — one-command installer.
#
#   curl -fsSL https://raw.githubusercontent.com/DFROXT/arcode-opensource/main/scripts/install-morgue.sh | bash
#
# Installs the MORGUE desktop/TUI build and wires the `m` command:
#   m        -> opens MORGUE here (GUI when a display exists, TUI otherwise)
#   m --help -> engine flags
#
# Environment:
#   MORGUE_REPO   GitHub repo slug (default DFROXT/arcode-opensource)
#   MORGUE_REF    branch/tag (default main)
#   MORGUE_SRC    source checkout directory (default ~/.local/share/morgue-src)
#   PREFIX        install prefix (default ~/.local; /usr/local with root)
#   MORGUE_SKIP_BUILD=1  reuse an existing build
set -euo pipefail

REPO="${MORGUE_REPO:-DFROXT/arcode-opensource}"
REF="${MORGUE_REF:-main}"
SRC="${MORGUE_SRC:-$HOME/.local/share/morgue-src}"
PREFIX="${PREFIX:-$HOME/.local}"
if [ "$(id -u)" -eq 0 ] && [ "${PREFIX}" = "$HOME/.local" ] && [ -w /usr/local ]; then
    PREFIX=/usr/local
fi

say() { printf '[morgue] %s\n' "$*"; }
die() { printf 'morgue: %s\n' "$*" >&2; exit 1; }

command -v bash >/dev/null 2>&1 || die "bash not found"
command -v curl >/dev/null 2>&1 || die "curl not found"
command -v git >/dev/null 2>&1 || die "git not found"

# --- locate or fetch the source tree -----------------------------------------
SELF_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
    SELF_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
fi

if [ -f "$PWD/src/desktop/out/main/morgue-vault.js" ]; then
    SRC="$PWD"
    say "using local source: $SRC"
elif [ -n "$SELF_DIR" ] && [ -f "$SELF_DIR/src/desktop/out/main/morgue-vault.js" ]; then
    SRC="$SELF_DIR"
    say "using local source: $SRC"
else
    if [ -d "$SRC/.git" ]; then
        say "updating $SRC"
        git -C "$SRC" fetch --depth 1 origin "$REF" >/dev/null 2>&1 || true
        git -C "$SRC" checkout -q FETCH_HEAD 2>/dev/null || git -C "$SRC" pull --ff-only >/dev/null 2>&1 || true
    else
        say "cloning $REPO ($REF)"
        mkdir -p -- "$(dirname -- "$SRC")"
        git clone --depth 1 --branch "$REF" "https://github.com/$REPO.git" "$SRC" >/dev/null 2>&1 || \
            die "clone failed: https://github.com/$REPO.git ($REF)"
    fi
fi

# --- build if needed ---------------------------------------------------------
TREE="${MORGUE_TREE:-$SRC/build/linux/arcode}"
if [ -f "$TREE/desktop-pkg/package.json" ] && [ -x "$TREE/electron/electron" ] && \
   [ -x "$TREE/desktop-pkg/resources/opencode-cli" ]; then
    say "build present: $TREE"
elif [ "${MORGUE_SKIP_BUILD:-0}" = "1" ]; then
    die "no complete build at $TREE and MORGUE_SKIP_BUILD=1"
else
    say "building MORGUE (first run downloads Electron + engine)…"
    ( cd -- "$SRC" && bash scripts/build-linux.sh --out "$TREE" )
fi

# --- install -----------------------------------------------------------------
say "installing to $PREFIX"
( cd -- "$SRC" && bash installer/linux/install.sh --from "$TREE" --prefix "$PREFIX" --no-desktop )

# --- TUI + `m` launcher ----------------------------------------------------
TUI_SRC="$SRC/scripts/morgue-tui.mjs"
[ -f "$TUI_SRC" ] || die "TUI source missing: $TUI_SRC"
if ! command -v node >/dev/null 2>&1; then
    die "node is required for the MORGUE TUI (install nodejs >= 18)"
fi
mkdir -p -- "$PREFIX/bin" "$PREFIX/lib/arcode"
cp -- "$TUI_SRC" "$PREFIX/lib/arcode/morgue-tui.mjs"
chmod 644 -- "$PREFIX/lib/arcode/morgue-tui.mjs"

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

# make sure the prefix bin is on PATH for future shells
BIN="$PREFIX/bin"
case ":$PATH:" in
    *":$BIN:"*) ;;
    *)
        for rc in "$HOME/.bashrc" "$HOME/.zshrc"; do
            [ -e "$rc" ] || continue
            grep -Fq "$BIN" "$rc" 2>/dev/null || printf '\nexport PATH="%s:$PATH"\n' "$BIN" >> "$rc"
        done
        ;;
esac

printf '\nMORGUE installed.\n  binary: %s/bin/m\n' "$PREFIX"
case ":$PATH:" in
    *":$BIN:"*) ;;
    *) printf '  run now: export PATH="%s:$PATH"  (or open a new shell)\n' "$BIN" ;;
esac
printf '  type: m\n'
