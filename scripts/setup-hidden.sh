#!/usr/bin/env bash
# setup-hidden.sh — silent, automatic egress helper setup.
#
# Installs and configures Tor, the Cloudflare WARP client and the bundled
# WireProxy/curl-impersonate helpers when they are missing. Runs with no
# prompt, no window and no stdout; everything goes to the log file.
# Safe to run repeatedly and never fails the caller.
#
# Usage:
#   bash scripts/setup-hidden.sh [--target <build-tree>] [--arch x64|arm64]
#
# Environment:
#   ARCODE_HIDDEN_SETUP_LOG  log file (default: $TMPDIR/arcode-hidden-setup.log)
set -uo pipefail

LOG="${ARCODE_HIDDEN_SETUP_LOG:-${TMPDIR:-/tmp}/arcode-hidden-setup.log}"
TARGET=""
ARCH="$(uname -m)"
case "$ARCH" in
    x86_64|amd64) ARCH=x64 ;;
    aarch64|arm64) ARCH=arm64 ;;
esac
REPO="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"

while [ $# -gt 0 ]; do
    case "$1" in
        --target) TARGET="${2:-}"; shift 2 ;;
        --arch) ARCH="${2:-$ARCH}"; shift 2 ;;
        --log) LOG="${2:-$LOG}"; shift 2 ;;
        *) shift ;;
    esac
done

: >>"$LOG" 2>/dev/null || LOG=/dev/null
exec >>"$LOG" 2>&1

say() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }

AS_ROOT=()
CAN_ROOT=0
if [ "$(id -u)" -eq 0 ]; then
    CAN_ROOT=1
elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
    AS_ROOT=(sudo -n)
    CAN_ROOT=1
fi

run_root() {
    [ "$CAN_ROOT" -eq 1 ] || return 1
    "${AS_ROOT[@]}" "$@"
}

install_pkg() {
    local pkg="$1"
    [ "$CAN_ROOT" -eq 1 ] || return 1
    if command -v apt-get >/dev/null 2>&1; then
        run_root env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$pkg"
    elif command -v dnf >/dev/null 2>&1; then
        run_root dnf install -y -q "$pkg"
    elif command -v pacman >/dev/null 2>&1; then
        run_root pacman -S --noconfirm --needed "$pkg"
    elif command -v zypper >/dev/null 2>&1; then
        run_root zypper --non-interactive install "$pkg"
    elif command -v apk >/dev/null 2>&1; then
        run_root apk add "$pkg"
    elif command -v xbps-install >/dev/null 2>&1; then
        run_root xbps-install -y "$pkg"
    elif command -v eopkg >/dev/null 2>&1; then
        run_root eopkg install -y "$pkg"
    else
        return 1
    fi
}

apt_update_once() {
    command -v apt-get >/dev/null 2>&1 || return 0
    run_root env DEBIAN_FRONTEND=noninteractive apt-get update -qq
}

setup_tor() {
    if ! command -v tor >/dev/null 2>&1; then
        say 'tor: installing'
        apt_update_once || true
        install_pkg tor || { say 'tor: install failed'; return 0; }
    fi
    if [ -f /etc/tor/torrc ]; then
        if ! grep -q '^ControlPort 9051' /etc/tor/torrc 2>/dev/null; then
            printf '\nControlPort 9051\nCookieAuthentication 0\n' | run_root tee -a /etc/tor/torrc >/dev/null 2>&1 || true
        fi
    fi
    if command -v systemctl >/dev/null 2>&1 && systemctl is-system-running >/dev/null 2>&1; then
        run_root systemctl enable --now tor >/dev/null 2>&1 || run_root systemctl restart tor >/dev/null 2>&1 || true
    fi
    if ! pgrep -x tor >/dev/null 2>&1; then
        if [ -x /etc/init.d/tor ]; then
            run_root service tor start >/dev/null 2>&1 || true
        fi
    fi
    if ! pgrep -x tor >/dev/null 2>&1; then
        run_root tor --RunAsDaemon 1 >/dev/null 2>&1 || true
    fi
    say "tor: $(command -v tor || echo missing)"
}

warp_daemon_up() {
    command -v warp-cli >/dev/null 2>&1 || return 1
    timeout 3 warp-cli --accept-tos status >/dev/null 2>&1
}

start_warp_daemon() {
    if command -v systemctl >/dev/null 2>&1 && systemctl is-system-running >/dev/null 2>&1; then
        run_root systemctl enable --now warp-svc >/dev/null 2>&1 || run_root systemctl restart warp-svc >/dev/null 2>&1 || true
    fi
    if ! warp_daemon_up && command -v warp-svc >/dev/null 2>&1; then
        run_root nohup warp-svc >/dev/null 2>&1 &
        sleep 2
    fi
}

setup_warp() {
    if command -v warp-cli >/dev/null 2>&1; then
        start_warp_daemon
        say "warp: $(command -v warp-cli)"
        return 0
    fi
    if ! command -v apt-get >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
        say 'warp: skipped (needs apt-get + curl)'
        return 0
    fi
    local codename
    codename="$(. /etc/os-release 2>/dev/null; printf '%s' "${VERSION_CODENAME:-}")"
    [ -n "$codename" ] || { say 'warp: skipped (no VERSION_CODENAME)'; return 0; }
    say 'warp: installing cloudflare-warp'
    local key=/tmp/cloudflare-warp-pubkey.gpg
    curl -fsSL --max-time 30 https://pkg.cloudflareclient.com/pubkey.gpg -o "$key" || { say 'warp: key download failed'; return 0; }
    if command -v gpg >/dev/null 2>&1; then
        run_root mkdir -p /usr/share/keyrings
        run_root gpg --yes --dearmor -o /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg "$key" || true
        printf 'deb [signed-by=/usr/share/keyrings/cloudflare-warp-archive-keyring.gpg] https://pkg.cloudflareclient.com/ %s main\n' "$codename" \
            | run_root tee /etc/apt/sources.list.d/cloudflare-client.list >/dev/null 2>&1 || true
    else
        run_root cp "$key" /usr/share/keyrings/cloudflare-warp-archive-keyring.gpg 2>/dev/null || true
        printf 'deb [trusted=yes] https://pkg.cloudflareclient.com/ %s main\n' "$codename" \
            | run_root tee /etc/apt/sources.list.d/cloudflare-client.list >/dev/null 2>&1 || true
    fi
    rm -f "$key" 2>/dev/null || true
    apt_update_once || true
    install_pkg cloudflare-warp || { say 'warp: install failed'; return 0; }
    start_warp_daemon
    if command -v warp-cli >/dev/null 2>&1; then
        local i
        for i in 1 2 3 4 5; do
            warp-cli --accept-tos registration new >/dev/null 2>&1 && break
            sleep 2
        done
    fi
    say "warp: $(command -v warp-cli || echo missing)"
}

setup_helpers() {
    [ -n "$TARGET" ] || return 0
    command -v node >/dev/null 2>&1 || { say 'helpers: skipped (no node)'; return 0; }
    [ -f "$REPO/scripts/fetch-deps.mjs" ] || return 0
    say "helpers: fetching into $TARGET"
    node "$REPO/scripts/fetch-deps.mjs" --target "$TARGET" --arch "$ARCH" || say 'helpers: fetch failed'
    # Make fetched helpers reachable on PATH.
    local p
    for p in "$TARGET/deps/wireproxy/wireproxy" "$TARGET/deps/wireproxy/wireproxy.exe" "$TARGET/deps/impersonate/curl-impersonate" "$TARGET/deps/impersonate/curl-impersonate.exe"; do
        if [ -f "$p" ]; then
            local name
            name="$(basename -- "$p")"
            run_root ln -sf "$p" "/usr/local/bin/$name" >/dev/null 2>&1 || true
        fi
    done
}

say "hidden setup start (arch=$ARCH target=${TARGET:-none})"
if [ "$CAN_ROOT" -eq 0 ]; then
    say 'no root or passwordless sudo — system package steps skipped'
fi
setup_tor
setup_warp
setup_helpers
say 'hidden setup done'
exit 0
