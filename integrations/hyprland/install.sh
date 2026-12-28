#!/usr/bin/env bash
# Installs the living Brontes cursor for the current Hyprland user.
#   install.sh               theme and plugin
#   install.sh --theme-only  still images, no plugin
#   install.sh --uninstall   puts everything back
set -euo pipefail

here=$(dirname "$(readlink -f "$0")")
home=$HOME/.pickforge/cursor
icons=${XDG_DATA_HOME:-$HOME/.local/share}/icons
hypr=${XDG_CONFIG_HOME:-$HOME/.config}/hypr
line='require("hypr.brontes-cursor")'
size=${XCURSOR_SIZE:-24}

live() { [[ -n ${HYPRLAND_INSTANCE_SIGNATURE-} ]]; }

if [[ ${1-} == --uninstall ]]; then
  if [[ -f $hypr/hyprland.lua ]] && grep -qxF "$line" "$hypr/hyprland.lua"; then
    kept=$(grep -vxF "$line" "$hypr/hyprland.lua" || true)
    printf '%s\n' "$kept" >"$hypr/hyprland.lua"
  fi
  rm -f "$hypr/brontes-cursor.lua"
  if live; then
    for plugin in "$home"/brontes-cursor-*.so; do
      [[ -e $plugin ]] && hyprctl plugin unload "$plugin" || true
    done
    hyprctl setcursor "$(cat "$home/previous-theme" 2>/dev/null || echo default)" "$size"
  fi
  rm -rf "$icons/Brontes" "$home"
  echo "The Brontes cursor is gone. Apps opened before may keep it until they restart."
  exit
fi

[[ -f $hypr/hyprland.lua ]] || { echo "No $hypr/hyprland.lua. See the README for other setups." >&2; exit 1; }

make -C "$here" engine
engine=$here/build/engine/release
mkdir -p "$home" "$icons"
if [[ ! -e $home/previous-theme ]]; then
  { gsettings get org.gnome.desktop.interface cursor-theme 2>/dev/null || echo default; } | tr -d "'" >"$home/previous-theme"
fi
"$engine/brontes-cursor" theme "$icons/Brontes"
cp "$here/install.sh" "$home/"

if [[ ${1-} == --theme-only ]]; then
  live && hyprctl setcursor Brontes "$size"
  echo "Set XCURSOR_THEME=Brontes for your session to keep it."
  exit
fi

cp "$here/build.sh" "$here/plugin.cpp" "$here/../../crates/pickforge-cursor/include/brontes_cursor.h" "$engine/libpickforge_cursor.a" "$home/"
"$home/build.sh"

# Keep options that the user changed.
[[ -e $hypr/brontes-cursor.lua ]] || cp "$here/brontes-cursor.lua" "$hypr/"
if ! grep -qxF "$line" "$hypr/hyprland.lua"; then
  cp "$hypr/hyprland.lua" "$hypr/hyprland.lua.bak.$(date +%s)"
  printf '\n%s\n' "$line" >>"$hypr/hyprland.lua"
fi
if live; then
  hyprctl reload
  hyprctl setcursor Brontes "$size"
fi
echo "Installed. Apps that are already open take the new shapes when they restart."
