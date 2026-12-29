#!/bin/sh
# Arcode desktop theme — Matugen -> GTK + Qt sync.
#
# Generates a Material You palette from the active Arcode theme (or an explicit
# seed colour / wallpaper) and writes GTK 3, GTK 4, KDE/Qt and Qt6CT themes:
#
#   GTK 3    ~/.config/gtk-3.0/gtk.css, gtk-dark.css
#   GTK 4    ~/.config/gtk-4.0/gtk.css, gtk-dark.css
#   KDE/Qt   ~/.local/share/color-schemes/Arcode.colors + kdeglobals ColorScheme
#   Qt6CT    ~/.config/qt6ct/colors/Arcode.conf + qt6ct.conf selection
#
# Pre-existing files are backed up once to <file>.pre-arcode; --restore puts
# them back. Matugen runs with a private temporary config, so a user Matugen
# setup (~/.config/matugen) is never modified or reused.
#
# Usage:
#   apply.sh                         sync the active Arcode theme (theme.json)
#   apply.sh --theme aurora          sync a specific Arcode theme id
#   apply.sh --color '#7dd3fc'       use a seed colour instead
#   apply.sh --wallpaper ~/wall.png  derive the palette from an image
#   apply.sh --mode dark|light|auto  override the scheme mode
#   apply.sh --prefix DIR            treat DIR as $HOME (testing/portable)
#   apply.sh --no-gtk                skip GTK files
#   apply.sh --no-qt                 skip KDE/Qt and Qt6CT files
#   apply.sh --no-kde                skip KDE scheme/kdeglobals (keep Qt6CT)
#   apply.sh --no-gsettings          do not touch gsettings
#   apply.sh --qt-env                write environment.d QT_QPA_PLATFORMTHEME=qt6ct
#   apply.sh --restore               restore backups and remove generated files
#   apply.sh --dry-run               print the plan, write nothing
#   apply.sh --quiet                 suppress progress output
set -eu

prog=apply.sh
self=$0
while [ -L "$self" ]; do
    link=$(readlink "$self")
    case $link in
        /*) self=$link ;;
        *) self=$(dirname -- "$self")/$link ;;
    esac
done
here=$(CDPATH= cd -- "$(dirname -- "$self")" && pwd)
templates=$here/templates
MARKER=arcode-matugen

usage() { sed -n '2,31p' "$self" | sed 's/^# \{0,1\}//'; }
die() { printf 'arcode-desktop-theme: %s\n' "$*" >&2; exit 1; }
say() { [ "$quiet" -eq 1 ] || printf '%s\n' "$*"; }

theme=
seed=
wallpaper=
mode=
prefix=
want_gtk=1
want_qt=1
want_kde=1
want_gsettings=1
want_qt_env=0
do_restore=0
dry_run=0
quiet=0
explicit_seed=0

while [ $# -gt 0 ]; do
    case $1 in
        --theme) theme=${2:?--theme needs a value}; shift 2 ;;
        --color) seed=${2:?--color needs a value}; explicit_seed=1; shift 2 ;;
        --wallpaper) wallpaper=${2:?--wallpaper needs a path}; shift 2 ;;
        --mode) mode=${2:?--mode needs dark, light or auto}; shift 2 ;;
        --prefix) prefix=${2:?--prefix needs a path}; shift 2 ;;
        --no-gtk) want_gtk=0; shift ;;
        --no-qt) want_qt=0; shift ;;
        --no-kde) want_kde=0; shift ;;
        --no-gsettings) want_gsettings=0; shift ;;
        --qt-env) want_qt_env=1; shift ;;
        --restore) do_restore=1; shift ;;
        --dry-run) dry_run=1; shift ;;
        --quiet) quiet=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "unknown argument: $1 (try --help)" ;;
    esac
done

case $mode in
    ''|auto|dark|light) ;;
    *) die "--mode must be dark, light or auto" ;;
esac

if [ "$want_gtk" -eq 0 ] && [ "$want_qt" -eq 0 ]; then
    die 'nothing to write: --no-gtk and --no-qt disable every target'
fi

# --prefix isolates every write under DIR (HOME override, XDG paths reset).
isolated=0
if [ -n "$prefix" ]; then
    if [ "$dry_run" -eq 0 ]; then mkdir -p -- "$prefix"; fi
    if [ -d "$prefix" ]; then
        HOME=$(CDPATH= cd -- "$prefix" && pwd)
    else
        case $prefix in
            /*) HOME=$prefix ;;
            *) HOME=$PWD/$prefix ;;
        esac
    fi
    unset XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME 2>/dev/null || true
    export HOME
    isolated=1
fi

config_home=${XDG_CONFIG_HOME:-$HOME/.config}
data_home=${XDG_DATA_HOME:-$HOME/.local/share}
state_home=${XDG_STATE_HOME:-$HOME/.local/state}

gtk3_dir=$config_home/gtk-3.0
gtk4_dir=$config_home/gtk-4.0
qt6ct_dir=$config_home/qt6ct
qt6ct_conf=$qt6ct_dir/qt6ct.conf
qt6ct_colors=$qt6ct_dir/colors/Arcode.conf
kde_scheme=$data_home/color-schemes/Arcode.colors
kdeglobals=$config_home/kdeglobals
qt_env_file=$config_home/environment.d/60-arcode-qt.conf

# --- restore -----------------------------------------------------------------
if [ "$do_restore" -eq 1 ]; then
    if [ "$dry_run" -eq 1 ]; then
        say "dry run: would restore backups and remove generated Arcode theme files"
        exit 0
    fi
    restored=0
    removed=0
    restore_shared() {
        f=$1
        if [ -e "$f.pre-arcode" ] || [ -L "$f.pre-arcode" ]; then
            rm -f -- "$f"
            mv -- "$f.pre-arcode" "$f"
            restored=$((restored + 1))
        elif [ -e "$f.pre-arcode.absent" ]; then
            rm -f -- "$f"
            rm -f -- "$f.pre-arcode.absent"
            removed=$((removed + 1))
        fi
    }
    for f in \
        "$gtk3_dir/gtk.css" "$gtk3_dir/gtk-dark.css" \
        "$gtk4_dir/gtk.css" "$gtk4_dir/gtk-dark.css" \
        "$qt6ct_conf" "$kdeglobals"; do
        restore_shared "$f"
    done
    for f in "$kde_scheme" "$qt6ct_colors" "$qt_env_file"; do
        if [ -e "$f" ] || [ -L "$f" ]; then
            rm -f -- "$f"
            removed=$((removed + 1))
        fi
    done
    say "restored $restored file(s), removed $removed generated file(s)"
    exit 0
fi

if [ "$dry_run" -eq 0 ]; then
    command -v matugen >/dev/null 2>&1 || die 'matugen not found on PATH (install matugen, e.g. cargo install matugen)'
fi

# --- resolve the palette source ---------------------------------------------
# theme id -> seed accent + family (mirrors the 28 themes in the desktop app).
lookup_theme() {
    t_seed=
    t_family=
    case $1 in
        aurora)    t_seed='#b6a4ff'; t_family=dark ;;
        graphite)  t_seed='#d4d6dc'; t_family=dark ;;
        ink)       t_seed='#ffffff'; t_family=dark ;;
        lagoon)    t_seed='#69dfcf'; t_family=dark ;;
        ember)     t_seed='#ffb182'; t_family=dark ;;
        neon)      t_seed='#f6a2e1'; t_family=dark ;;
        frost)     t_seed='#91d8fa'; t_family=dark ;;
        obsidian)  t_seed='#ece5db'; t_family=dark ;;
        phosphor)  t_seed='#91e9a3'; t_family=dark ;;
        prism)     t_seed='#acbaff'; t_family=dark ;;
        vapor)     t_seed='#ffb8a0'; t_family=dark ;;
        midnight)  t_seed='#8fb8ff'; t_family=dark ;;
        forest)    t_seed='#b0d998'; t_family=dark ;;
        espresso)  t_seed='#dfbb8b'; t_family=dark ;;
        oxblood)   t_seed='#f0a7b8'; t_family=dark ;;
        slate)     t_seed='#a5d2dd'; t_family=dark ;;
        paper)     t_seed='#34343d'; t_family=light ;;
        porcelain) t_seed='#645145'; t_family=light ;;
        sakura)    t_seed='#9c2955'; t_family=light ;;
        linen)     t_seed='#70531c'; t_family=light ;;
        cloud)     t_seed='#285cad'; t_family=light ;;
        mint)      t_seed='#246345'; t_family=light ;;
        lavender)  t_seed='#6644a0'; t_family=light ;;
        sand)      t_seed='#994321'; t_family=light ;;
        clear)     t_seed='#7dd3fc'; t_family=dark ;;
        matugen)   t_seed='#ffb3ae'; t_family=dark ;;
        gtk)       t_seed='#3584e4'; t_family=dark ;;
        qt)        t_seed='#41cd52'; t_family=dark ;;
        *) return 1 ;;
    esac
    return 0
}

# Locate the active desktop wallpaper so the "matugen" theme uses the same
# Material You source as the desktop shell (Quickshell, Hyprpaper, GNOME).
detect_wallpaper() {
    if [ -n "${ARCODE_WALLPAPER:-}" ] && [ -r "$ARCODE_WALLPAPER" ]; then
        printf '%s\n' "$ARCODE_WALLPAPER"
        return 0
    fi
    for f in \
        "$state_home/quickshell/user/generated/wallpaper/path.txt" \
        "$HOME/.local/state/quickshell/user/generated/wallpaper/path.txt"; do
        if [ -r "$f" ]; then
            p=$(sed -n '1p' "$f" | tr -d '\r\n')
            if [ -n "$p" ] && [ -r "$p" ]; then
                printf '%s\n' "$p"
                return 0
            fi
        fi
    done
    if [ -r "$HOME/.config/hypr/hyprpaper.conf" ]; then
        p=$(sed -n 's/^[[:space:]]*preload[[:space:]]*=[[:space:]]*//p' \
            "$HOME/.config/hypr/hyprpaper.conf" | head -n 1)
        p=${p#\"}; p=${p%\"}; p=${p#\'}; p=${p%\'}
        if [ -n "$p" ] && [ -r "$p" ]; then
            printf '%s\n' "$p"
            return 0
        fi
    fi
    if command -v gsettings >/dev/null 2>&1; then
        uri=$(gsettings get org.gnome.desktop.background picture-uri 2>/dev/null | sed "s/^'//;s/'\$//")
        case $uri in
            file://*) p=${uri#file://}; [ -r "$p" ] && { printf '%s\n' "$p"; return 0; } ;;
        esac
    fi
    return 1
}

theme_id=
source_desc=
if [ -n "$wallpaper" ]; then
    [ -r "$wallpaper" ] || die "wallpaper not readable: $wallpaper"
    source_desc="wallpaper $wallpaper"
elif [ -n "$seed" ]; then
    printf '%s' "$seed" | grep -Eq '^#?[0-9a-fA-F]{6}$' || die "--color needs a 6-digit hex colour (got: $seed)"
    case $seed in '#'*) ;; *) seed="#$seed" ;; esac
    source_desc="seed $seed"
else
    if [ -n "$theme" ]; then
        theme_id=$theme
    else
        theme_file=$data_home/opencode/theme.json
        if [ -r "$theme_file" ]; then
            theme_id=$(sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\([a-zA-Z0-9_-]*\)".*/\1/p' "$theme_file" | head -n 1)
        fi
        [ -n "$theme_id" ] || theme_id=aurora
    fi
    if ! lookup_theme "$theme_id"; then
        say "arcode-desktop-theme: unknown theme id '$theme_id', using aurora"
        theme_id=aurora
        lookup_theme aurora
    fi
    seed=$t_seed
    source_desc="theme $theme_id"
    if [ -z "$mode" ] || [ "$mode" = auto ]; then mode=$t_family; fi
    if [ "$theme_id" = matugen ] && [ -z "$wallpaper" ] && [ "$explicit_seed" -eq 0 ]; then
        detected=$(detect_wallpaper || true)
        if [ -n "$detected" ] && [ -r "$detected" ]; then
            wallpaper=$detected
            source_desc="wallpaper $detected (Matugen)"
        fi
    fi
fi
if [ -z "$mode" ] || [ "$mode" = auto ]; then mode=dark; fi

# --- path helpers ------------------------------------------------------------
backup_and_prepare() {
    f=$1
    if [ -e "$f.pre-arcode" ] || [ -L "$f.pre-arcode" ] || [ -e "$f.pre-arcode.absent" ]; then
        :
    elif [ -e "$f" ] || [ -L "$f" ]; then
        cp -P -- "$f" "$f.pre-arcode"
    else
        mkdir -p -- "$(dirname -- "$f")"
        : > "$f.pre-arcode.absent"
    fi
    # Matugen opens output paths for writing, which follows symlinks. Replace
    # a symlinked override (for example gtk-4.0 -> a system theme) with a
    # regular file so the user override wins and the target stays untouched.
    if [ -L "$f" ]; then rm -f -- "$f"; fi
}

ini_set() {
    file=$1
    section=$2
    key=$3
    value=$4
    [ -f "$file" ] || : > "$file"
    tmp=$file.arcode-tmp
    awk -v sec="$section" -v key="$key" -v val="$value" '
        BEGIN { done = 0; insec = 0; seen = 0 }
        /^\[/ {
            if (insec && !done) { print key "=" val; done = 1 }
            insec = ($0 == "[" sec "]")
            if (insec) seen = 1
            print
            next
        }
        insec && $0 ~ ("^" key "[[:space:]]*=") { print key "=" val; done = 1; next }
        { print }
        END {
            if (insec && !done) print key "=" val
            if (!seen) {
                if (NR > 0) print ""
                print "[" sec "]"
                print key "=" val
            }
        }
    ' "$file" > "$tmp"
    mv -- "$tmp" "$file"
}

if [ "$dry_run" -eq 0 ]; then
    if [ "$want_gtk" -eq 1 ]; then
        mkdir -p -- "$gtk3_dir" "$gtk4_dir"
        backup_and_prepare "$gtk3_dir/gtk.css"
        backup_and_prepare "$gtk3_dir/gtk-dark.css"
        backup_and_prepare "$gtk4_dir/gtk.css"
        backup_and_prepare "$gtk4_dir/gtk-dark.css"
    fi
    if [ "$want_qt" -eq 1 ]; then
        mkdir -p -- "$qt6ct_dir/colors"
        backup_and_prepare "$qt6ct_conf"
        if [ "$want_kde" -eq 1 ]; then
            mkdir -p -- "$data_home/color-schemes"
            backup_and_prepare "$kdeglobals"
        fi
    fi
fi

# --- matugen config (private, temporary) ------------------------------------
cfg=$(mktemp "${TMPDIR:-/tmp}/arcode-matugen-XXXXXX.toml")
trap 'rm -f -- "$cfg"' EXIT HUP INT TERM
{
    printf '[config]\nversion_check = false\n\n'
    if [ "$want_gtk" -eq 1 ]; then
        printf "[templates.gtk3]\ninput_path = '%s'\noutput_path = '%s'\n\n" \
            "$templates/gtk-3.0/gtk.css" "$gtk3_dir/gtk.css"
        printf "[templates.gtk3_dark]\ninput_path = '%s'\noutput_path = '%s'\n\n" \
            "$templates/gtk-3.0/gtk.css" "$gtk3_dir/gtk-dark.css"
        printf "[templates.gtk4]\ninput_path = '%s'\noutput_path = '%s'\n\n" \
            "$templates/gtk-4.0/gtk.css" "$gtk4_dir/gtk.css"
        printf "[templates.gtk4_dark]\ninput_path = '%s'\noutput_path = '%s'\n\n" \
            "$templates/gtk-4.0/gtk.css" "$gtk4_dir/gtk-dark.css"
    fi
    if [ "$want_qt" -eq 1 ]; then
        if [ "$want_kde" -eq 1 ]; then
            printf "[templates.kde]\ninput_path = '%s'\noutput_path = '%s'\n\n" \
                "$templates/kde/colors" "$kde_scheme"
        fi
        printf "[templates.qt6ct]\ninput_path = '%s'\noutput_path = '%s'\n\n" \
            "$templates/qt6ct/colors.conf" "$qt6ct_colors"
    fi
} > "$cfg"

if [ "$dry_run" -eq 1 ]; then
    say "dry run: theme source: $source_desc; mode: $mode"
    if [ "$want_gtk" -eq 1 ]; then say "  would write $gtk3_dir/gtk.css, gtk-dark.css, $gtk4_dir/gtk.css, gtk-dark.css"; fi
    if [ "$want_kde" -eq 1 ] && [ "$want_qt" -eq 1 ]; then say "  would write $kde_scheme and set kdeglobals ColorScheme=Arcode"; fi
    if [ "$want_qt" -eq 1 ]; then say "  would write $qt6ct_colors and select it in $qt6ct_conf"; fi
    command -v matugen >/dev/null 2>&1 || say '  matugen not found; a real run would fail here'
    exit 0
fi

if [ -n "$wallpaper" ]; then
    matugen -q image "$wallpaper" -m "$mode" -c "$cfg" \
        --prefer saturation --fallback-color '#7dd3fc' \
        || die "matugen image failed for $wallpaper"
else
    matugen -q color hex "$seed" -m "$mode" -c "$cfg" \
        || die "matugen color failed for $seed"
fi

written=
add_written() { written="${written}$1
"; }

if [ "$want_gtk" -eq 1 ]; then
    for f in "$gtk3_dir/gtk.css" "$gtk3_dir/gtk-dark.css" "$gtk4_dir/gtk.css" "$gtk4_dir/gtk-dark.css"; do
        [ -f "$f" ] || die "matugen did not produce $f"
        grep -q "$MARKER" "$f" || die "generated file lost its marker: $f"
        add_written "$f"
    done
fi

if [ "$want_qt" -eq 1 ]; then
    [ -f "$qt6ct_colors" ] || die "matugen did not produce $qt6ct_colors"
    grep -q "$MARKER" "$qt6ct_colors" || die "generated file lost its marker: $qt6ct_colors"
    add_written "$qt6ct_colors"
    ini_set "$qt6ct_conf" Appearance custom_palette true
    ini_set "$qt6ct_conf" Appearance color_scheme_path "$qt6ct_colors"
    add_written "$qt6ct_conf"
    if [ "$want_kde" -eq 1 ]; then
        [ -f "$kde_scheme" ] || die "matugen did not produce $kde_scheme"
        grep -q "$MARKER" "$kde_scheme" || die "generated file lost its marker: $kde_scheme"
        add_written "$kde_scheme"
        if command -v kwriteconfig6 >/dev/null 2>&1; then
            kwriteconfig6 --file kdeglobals --group General --key ColorScheme Arcode || true
        else
            ini_set "$kdeglobals" General ColorScheme Arcode
        fi
        add_written "$kdeglobals"
        if [ "$isolated" -eq 0 ] && command -v plasma-apply-colorscheme >/dev/null 2>&1; then
            plasma-apply-colorscheme Arcode >/dev/null 2>&1 || true
        fi
    fi
    if [ "$want_qt_env" -eq 1 ]; then
        mkdir -p -- "$config_home/environment.d"
        {
            printf '# %s: Qt6CT platform theme for non-KDE sessions\n' "$MARKER"
            printf 'QT_QPA_PLATFORMTHEME=qt6ct\n'
        } > "$qt_env_file"
        add_written "$qt_env_file"
    fi
fi

if [ "$want_gsettings" -eq 1 ] && [ "$isolated" -eq 0 ] && command -v gsettings >/dev/null 2>&1; then
    if gsettings list-schemas 2>/dev/null | grep -qx 'org.gnome.desktop.interface'; then
        if [ "$mode" = dark ]; then
            gsettings set org.gnome.desktop.interface color-scheme 'prefer-dark' 2>/dev/null || true
        else
            gsettings set org.gnome.desktop.interface color-scheme 'default' 2>/dev/null || true
        fi
    fi
fi

say "desktop theme: $source_desc ($mode) via matugen"
printf '%s' "$written" | while IFS= read -r f; do
    if [ -n "$f" ]; then say "  wrote $f"; fi
done
exit 0
