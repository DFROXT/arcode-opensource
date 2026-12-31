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

# --- `m` launcher ------------------------------------------------------------
mkdir -p -- "$PREFIX/bin"
cat > "$PREFIX/bin/m" <<'LAUNCH'
#!/usr/bin/env bash
# MORGUE launcher: `m` opens MORGUE in the current directory.
set -euo pipefail
APP_ROOT="${MORGUE_HOME:-$HOME/.local/lib/arcode}"
if [ -x /usr/local/lib/arcode/desktop-pkg/resources/opencode-cli ]; then
    APP_ROOT=/usr/local/lib/arcode
fi
if [ "${MORGUE_TUI:-0}" != "1" ] && { [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; } \
   && [ -x "$APP_ROOT/electron/electron" ]; then
    exec "$APP_ROOT/bin/arcode" "$@" 2>/dev/null || exec "$APP_ROOT/arcode" "$@"
fi
ENGINE="$APP_ROOT/desktop-pkg/resources/opencode-cli"
[ -x "$ENGINE" ] || ENGINE="$(command -v opencode 2>/dev/null || true)"
[ -n "$ENGINE" ] && [ -x "$ENGINE" ] || { echo "morgue: engine missing; reinstall with the curl one-liner" >&2; exit 1; }
export MORGUE=1
exec "$ENGINE" "$@"
LAUNCH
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
