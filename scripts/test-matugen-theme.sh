#!/usr/bin/env bash
# Arcode desktop theme sync test.
#
# Validates packaging/matugen (Matugen -> GTK 3/4 + KDE/Qt6CT) statically, and
# when the matugen binary is on PATH renders into a throwaway prefix and checks
# the generated GTK CSS, KDE colour scheme, Qt6CT palette, backups and restore.
#
# Usage: bash scripts/test-matugen-theme.sh
# Exit codes: 0 pass (or render tests skipped without matugen), 1 failure.
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
apply=$repo/packaging/matugen/apply.sh
tpl=$repo/packaging/matugen/templates

failures=0
ok() { printf '  [ok]   %s\n' "$1"; }
fail() { failures=$((failures + 1)); printf '  [FAIL] %s\n' "$1"; }
skip() { printf '  [skip] %s\n' "$1"; }

tmp=$(mktemp -d "${TMPDIR:-/tmp}/arcode-matugen-test-XXXXXX")
trap 'rm -rf -- "$tmp"' EXIT

printf 'static checks\n'
for rel in \
    packaging/matugen/apply.sh \
    packaging/matugen/templates/gtk-3.0/gtk.css \
    packaging/matugen/templates/gtk-4.0/gtk.css \
    packaging/matugen/templates/kde/colors \
    packaging/matugen/templates/qt6ct/colors.conf; do
    if [ -f "$repo/$rel" ]; then ok "present: $rel"; else fail "missing: $rel"; fi
done

if [ -x "$apply" ]; then ok 'apply.sh is executable'; else fail 'apply.sh is not executable'; fi

if command -v sh >/dev/null 2>&1; then
    if sh -n "$apply" 2>/dev/null; then ok 'apply.sh parses under sh'; else fail 'apply.sh fails sh -n'; fi
fi

if "$apply" --help >/dev/null 2>&1; then ok 'apply.sh --help exits 0'; else fail 'apply.sh --help failed'; fi

for t in gtk-3.0/gtk.css gtk-4.0/gtk.css kde/colors qt6ct/colors.conf; do
    if grep -q '{{colors\.' "$tpl/$t" && grep -q 'arcode-matugen' "$tpl/$t"; then
        ok "template placeholders + marker: $t"
    else
        fail "template missing placeholders or marker: $t"
    fi
done

if grep -q 'prefers-color-scheme: light' "$tpl/gtk-4.0/gtk.css" \
   && grep -q 'prefers-color-scheme: dark' "$tpl/gtk-4.0/gtk.css"; then
    ok 'gtk-4.0 template covers light and dark media queries'
else
    fail 'gtk-4.0 template is missing a prefers-color-scheme block'
fi

for key in active_colors disabled_colors inactive_colors; do
    n=$(grep "^$key=" "$tpl/qt6ct/colors.conf" | grep -o '{{colors\.' | wc -l)
    if [ "$n" -eq 22 ]; then ok "qt6ct $key has 22 roles"; else fail "qt6ct $key has $n roles (want 22)"; fi
done

dry_home=$tmp/dry-home
mkdir -p "$dry_home"
if out=$("$apply" --prefix "$dry_home" --theme aurora --dry-run 2>&1); then
    ok 'dry run exits 0'
    if [ ! -e "$dry_home/.config" ]; then ok 'dry run writes nothing'; else fail 'dry run created files'; fi
    if printf '%s' "$out" | grep -q 'theme aurora' && printf '%s' "$out" | grep -q 'mode: dark'; then
        ok 'dry run reports resolved theme'
    else
        fail 'dry run output missing theme summary'
    fi
else
    fail 'dry run exited non-zero'
fi

for id in matugen gtk qt; do
    if out=$("$apply" --prefix "$dry_home" --theme "$id" --dry-run 2>&1) \
       && printf '%s' "$out" | grep -q "theme source: theme $id; mode: dark"; then
        ok "dry run resolves desktop theme '$id'"
    else
        fail "dry run failed to resolve desktop theme '$id'"
    fi
done

if ! command -v matugen >/dev/null 2>&1; then
    skip 'matugen not on PATH; render tests skipped'
else
    printf 'render checks (matugen %s)\n' "$(matugen --version 2>/dev/null | head -n1 || echo unknown)"
    home=$tmp/home
    mkdir -p "$home/.config/gtk-3.0" "$home/.config/gtk-4.0" "$home/sys"
    printf '/* sentinel */\n' > "$home/.config/gtk-3.0/gtk.css"
    printf '/* system theme */\n' > "$home/sys/gtk.css"
    ln -s "$home/sys/gtk.css" "$home/.config/gtk-4.0/gtk.css"

    if "$apply" --prefix "$home" --theme aurora --quiet; then
        ok 'render aurora exits 0'
    else
        fail 'render aurora failed'
    fi

    for f in \
        "$home/.config/gtk-3.0/gtk.css" \
        "$home/.config/gtk-3.0/gtk-dark.css" \
        "$home/.config/gtk-4.0/gtk.css" \
        "$home/.config/gtk-4.0/gtk-dark.css" \
        "$home/.local/share/color-schemes/Arcode.colors" \
        "$home/.config/qt6ct/colors/Arcode.conf" \
        "$home/.config/qt6ct/qt6ct.conf" \
        "$home/.config/kdeglobals"; do
        if [ -f "$f" ] && [ ! -L "$f" ]; then ok "wrote regular file: ${f#"$home"/}"
        else fail "missing or still a symlink: ${f#"$home"/}"; fi
    done

    if grep -q 'arcode-matugen' "$home/.config/gtk-3.0/gtk.css" \
       && grep -q '^@define-color accent_color #[0-9a-fA-F]\{6\};' "$home/.config/gtk-3.0/gtk.css" \
       && ! grep -q '{{' "$home/.config/gtk-3.0/gtk.css"; then
        ok 'gtk-3.0 gtk.css rendered with resolved accent'
    else
        fail 'gtk-3.0 gtk.css not rendered as expected'
    fi

    if [ "$(cat "$home/.config/gtk-3.0/gtk.css.pre-arcode")" = '/* sentinel */' ]; then
        ok 'existing gtk-3.0/gtk.css backed up'
    else
        fail 'existing gtk-3.0/gtk.css backup wrong'
    fi

    if [ -L "$home/.config/gtk-4.0/gtk.css.pre-arcode" ] \
       && [ "$(readlink "$home/.config/gtk-4.0/gtk.css.pre-arcode")" = "$home/sys/gtk.css" ]; then
        ok 'symlinked gtk-4.0/gtk.css backed up as symlink'
    else
        fail 'symlinked gtk-4.0/gtk.css backup wrong'
    fi

    if [ "$(grep -c 'prefers-color-scheme' "$home/.config/gtk-4.0/gtk.css")" -ge 2 ] \
       && grep -q 'accent_color #[0-9a-fA-F]\{6\}' "$home/.config/gtk-4.0/gtk.css"; then
        ok 'gtk-4.0 gtk.css has light and dark blocks'
    else
        fail 'gtk-4.0 gtk.css missing light/dark blocks'
    fi

    if grep -q '^\[Colors:Window\]' "$home/.local/share/color-schemes/Arcode.colors" \
       && grep -q '^ColorScheme=Arcode$' "$home/.local/share/color-schemes/Arcode.colors" \
       && ! grep -q '{{' "$home/.local/share/color-schemes/Arcode.colors"; then
        ok 'KDE colour scheme rendered'
    else
        fail 'KDE colour scheme invalid'
    fi

    qt_ok=1
    for key in active_colors disabled_colors inactive_colors; do
        line=$(grep "^$key=" "$home/.config/qt6ct/colors/Arcode.conf" || true)
        n=$(printf '%s' "${line#*=}" | awk -F',' '{print NF}')
        [ "$n" -eq 22 ] || qt_ok=0
        printf '%s' "${line#*=}" | grep -Eq '^#[0-9a-fA-F]{6}(, #[0-9a-fA-F]{6}){21}$' || qt_ok=0
    done
    if [ "$qt_ok" -eq 1 ]; then ok 'Qt6CT palette has 22 valid colours per group'
    else fail 'Qt6CT palette malformed'; fi

    if grep -q '^color_scheme_path=.*/qt6ct/colors/Arcode.conf$' "$home/.config/qt6ct/qt6ct.conf" \
       && grep -q '^custom_palette=true$' "$home/.config/qt6ct/qt6ct.conf"; then
        ok 'qt6ct.conf selects Arcode palette'
    else
        fail 'qt6ct.conf not updated'
    fi

    if grep -q '^ColorScheme=Arcode$' "$home/.config/kdeglobals"; then
        ok 'kdeglobals ColorScheme=Arcode'
    else
        fail 'kdeglobals not updated'
    fi

    # Theme resolution from theme.json (light theme -> light scheme).
    accent_before=$(grep -m1 'accent_color' "$home/.config/gtk-3.0/gtk.css")
    mkdir -p "$home/.local/share/opencode"
    printf '{\n  "id": "paper"\n}\n' > "$home/.local/share/opencode/theme.json"
    if "$apply" --prefix "$home" --no-qt --quiet; then ok 'theme.json auto-resolution runs'
    else fail 'theme.json auto-resolution failed'; fi
    accent_after=$(grep -m1 'accent_color' "$home/.config/gtk-3.0/gtk.css")
    if [ -n "$accent_after" ] && [ "$accent_after" != "$accent_before" ]; then
        ok 'theme.json paper produced a different (light) palette'
    else
        fail 'theme.json did not change the rendered palette'
    fi

    if "$apply" --prefix "$home" --color '#7dd3fc' --no-qt --quiet; then
        ok 'seed colour render exits 0'
    else
        fail 'seed colour render failed'
    fi
    if "$apply" --prefix "$home" --color '#7dd3fc' --no-gtk --no-qt 2>/dev/null; then
        fail '--no-gtk --no-qt should refuse to run'
    else
        ok '--no-gtk --no-qt refused with no targets'
    fi

    if [ -r "$repo/docs/assets/arcode-demo.gif" ]; then
        if "$apply" --prefix "$home" --wallpaper "$repo/docs/assets/arcode-demo.gif" --no-qt --quiet; then
            ok 'wallpaper render exits 0'
        else
            fail 'wallpaper render failed'
        fi
    fi

    # Live Matugen source: --theme matugen resolves the active wallpaper and
    # writes the exact Material You accent from matugen, not a hardcoded seed.
    if [ -r "$repo/docs/assets/arcode-demo.gif" ]; then
        wp=$repo/docs/assets/arcode-demo.gif
        expected=$(matugen image "$wp" -m dark --json hex --dry-run --prefer saturation \
            --fallback-color '#7dd3fc' 2>/dev/null \
            | python3 -c 'import sys,json; print(json.load(sys.stdin)["colors"]["primary"]["dark"]["color"])')
        if [ -n "$expected" ] \
           && ARCODE_WALLPAPER="$wp" "$apply" --prefix "$home" --theme matugen --no-qt --quiet; then
            actual=$(grep -m1 '^@define-color accent_color ' "$home/.config/gtk-3.0/gtk.css" | awk '{print $3}' | tr -d ';')
            if [ "$actual" = "$expected" ]; then
                ok "matugen theme uses the live wallpaper accent ($expected)"
            else
                fail "matugen theme accent $actual != live matugen $expected"
            fi
        else
            fail 'matugen theme live wallpaper render failed'
        fi
    fi

    if "$apply" --prefix "$home" --restore >/dev/null; then ok 'restore exits 0'
    else fail 'restore failed'; fi
    if [ "$(cat "$home/.config/gtk-3.0/gtk.css")" = '/* sentinel */' ]; then
        ok 'restore returned original gtk-3.0/gtk.css'
    else
        fail 'restore did not return original gtk-3.0/gtk.css'
    fi
    if [ -L "$home/.config/gtk-4.0/gtk.css" ] \
       && [ "$(readlink "$home/.config/gtk-4.0/gtk.css")" = "$home/sys/gtk.css" ]; then
        ok 'restore returned symlinked gtk-4.0/gtk.css'
    else
        fail 'restore did not return symlinked gtk-4.0/gtk.css'
    fi
    if [ ! -e "$home/.local/share/color-schemes/Arcode.colors" ] \
       && [ ! -e "$home/.config/qt6ct/colors/Arcode.conf" ] \
       && [ ! -e "$home/.config/kdeglobals" ] \
       && [ ! -e "$home/.config/qt6ct/qt6ct.conf" ]; then
        ok 'restore removed generated files'
    else
        fail 'restore left generated files behind'
    fi
fi

printf '\n'
if [ "$failures" -eq 0 ]; then
    printf 'MATUGEN THEME TEST: PASS\n'
    exit 0
fi
printf 'MATUGEN THEME TEST: FAIL (%s checks)\n' "$failures"
exit 1
