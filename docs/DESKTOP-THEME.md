# Desktop theme (Matugen → GTK + Qt)

The Linux build ships a Matugen theme kit that pushes the active Arcode
palette into GTK 3, GTK 4, KDE/Qt and Qt6CT, so system apps match the desktop
workspace. It renders from the Arcode theme accent (or a seed colour / wallpaper)
with a private Matugen config: `~/.config/matugen` is never read or modified.

## What gets written

| Target | Path | Format |
| --- | --- | --- |
| GTK 3 | `~/.config/gtk-3.0/gtk.css`, `gtk-dark.css` | `@define-color` overrides |
| GTK 4 / libadwaita | `~/.config/gtk-4.0/gtk.css`, `gtk-dark.css` | light + dark media blocks |
| KDE / Qt (KDE) | `~/.local/share/color-schemes/Arcode.colors` + `kdeglobals ColorScheme` | KDE colour scheme |
| Qt6CT / Qt5CT | `~/.config/qt6ct/colors/Arcode.conf` + `qt6ct.conf` selection | 22-role `QPalette` (`#AARRGGBB`/`#RRGGBB`) |
| Qt env (optional) | `~/.config/environment.d/60-arcode-qt.conf` | `QT_QPA_PLATFORMTHEME=qt6ct` |

Existing files are backed up once next to themselves as `<file>.pre-arcode`
(absent targets get a `<file>.pre-arcode.absent` marker). A symlinked override
such as `gtk-4.0/gtk.css → /usr/share/themes/...` is backed up as a symlink and
replaced with a regular file so the user override wins and the system theme
file is never written. `--restore` puts everything back and removes generated
files.

## Usage

```bash
arcode --sync-desktop-theme                 # sync the active Arcode theme
arcode --sync-desktop-theme --theme paper   # specific Arcode theme id
arcode --sync-desktop-theme --color '#7dd3fc'
arcode --sync-desktop-theme --wallpaper ~/wall.png
arcode --sync-desktop-theme --mode light
arcode --sync-desktop-theme --dry-run
arcode --sync-desktop-theme --restore
```

Installed trees also get `~/.local/bin/arcode-theme` (symlink to the kit's
`apply.sh`). The kit lives at `<tree>/matugen/apply.sh` in the portable tree,
under `/opt/arcode/matugen/apply.sh` in the `.deb`, and inside the AppImage.

Options: `--no-gtk`, `--no-qt`, `--no-kde`, `--no-gsettings`, `--qt-env`,
`--prefix DIR`, `--quiet`. `--prefix DIR` treats `DIR` as `$HOME` and ignores
XDG overrides, so a whole render can be inspected in a scratch directory.

The active theme comes from
`${XDG_DATA_HOME:-~/.local/share}/opencode/theme.json` (the file Arcode's
`arcode:theme-set` IPC writes). When the file is missing or holds an unknown
id, the kit falls back to `aurora`. The 28 Arcode themes map to their accent
seed and family (`dark`/`light`), including the `matugen`, `gtk` and `qt`
Material You desktop palettes.

## From the app (Linux desktop only)

The **Matugen**, **GTK** and **Qt** palettes appear only in the Linux desktop
build; Windows and macOS keep the 25 bundled themes. They show up as normal
cards in the Appearance grid with previews:

| Palette | Description | Desktop sync on select |
| --- | --- | --- |
| **Matugen** | Material You on your desktop | Full sync: GTK 3/4 + KDE/Qt + Qt6CT from the wallpaper's Matugen palette |
| **GTK** | Color palette from GNOME | GTK 3/4 files only (`--no-qt`) |
| **Qt** | Color palette from KDE | KDE/Qt + Qt6CT files only (`--no-gtk`) |

Selecting one switches the app palette, writes `theme.json` (clearing the
previous selection such as Oxblood) and calls `arcode:desktop-theme-apply` to
sync its desktop target. Selecting any of the other 25 themes never writes
desktop theme files. No sync happens on launch unless `ARCODE_DESKTOP_THEME=1`
is set.

### Live wallpaper colours

**Matugen** does not use a hardcoded palette. Selecting it calls
`arcode:desktop-theme-palette`, which detects the current wallpaper and runs
`matugen image <wallpaper> -m dark --json hex --dry-run --prefer
saturation --fallback-color '#7dd3fc'` to extract the real Material You roles
(`background`, `primary`, `on_primary`, `on_surface`, `surface_container*`,
`outline*`, `secondary`, `tertiary`, `error`, `source_color`). Those exact
colours drive Arcode's `--kit-*` variables, the OpenCode chat theme, and the
GTK/Qt files written by `apply.sh --theme matugen` (which resolves the same
wallpaper).

Wallpaper detection order: `ARCODE_WALLPAPER`, Quickshell
(`$HOME/.local/state/quickshell/user/generated/wallpaper/path.txt`),
`XDG_STATE_HOME/quickshell/...`, Hyprpaper (`preload` in
`~/.config/hypr/hyprpaper.conf`), GNOME
(`org.gnome.desktop.background picture-uri`). When no wallpaper is found, the
palette falls back to `matugen color hex` seeded from the theme's accent.
The extracted palette is cached at
`${XDG_DATA_HOME:-~/.local/share}/opencode/matugen-palette.json` so the app
starts with the last Matugen colours immediately and refreshes from the live
wallpaper whenever `matugen` is active. The main process also watches the
wallpaper state file (`fs.watchFile`, 1.5 s poll, 600 ms debounce): changing
the wallpaper recomputes the palette and pushes `arcode:matugen-palette-changed`
to every window, updating the app and chat in real time. If a desktop sync was
previously run, the GTK/Qt files are refreshed from the new wallpaper too.

## Requirements

- `matugen` on `PATH` (`cargo install matugen`, or distro package).
- Qt6CT (or Qt5CT) for non-KDE desktops. Set `QT_QPA_PLATFORMTHEME=qt6ct`
  in the session environment; `--qt-env` writes the `environment.d` drop-in
  used by systemd user sessions. On KDE, Plasma picks up `Arcode` through
  `kdeglobals`/`plasma-apply-colorscheme` without the env var.
- `gsettings` is updated to `prefer-dark`/`default` for the matching GTK
  colour-scheme; skip with `--no-gsettings`.

## Build and launch hooks

- `scripts/build-linux.sh` stages `packaging/matugen/` to `<tree>/matugen/`.
- `installer/linux/install.sh` links `<prefix>/bin/arcode-theme` and accepts
  `--desktop-theme` to run one sync after installing.
- `launcher/linux/arcode` handles `--sync-desktop-theme` and runs a sync before
  starting Electron when `ARCODE_DESKTOP_THEME=1` (and `matugen` is on `PATH`).
  Without that variable the launcher never touches desktop theme files.
- `scripts/verify-linux.sh` checks the templates and `apply.sh` syntax;
  `scripts/test-matugen-theme.sh` renders into a scratch prefix and asserts the
  output, backups and restore (render checks skip when `matugen` is absent).

## Templates

Templates live in `packaging/matugen/templates/`:
`gtk-3.0/gtk.css`, `gtk-4.0/gtk.css`, `kde/colors`, `qt6ct/colors.conf`.
They carry an `arcode-matugen` header marker; edit them there and rebuild.
`scripts/test-matugen-theme.sh` verifies the Qt6CT role count stays at 22
(21 `QPalette` roles plus `Accent` for Qt 6.6+).
