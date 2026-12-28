#!/usr/bin/env bash
# Installs the living Brontes cursor for the current Hyprland user.
#   install.sh               theme and plugin
#   install.sh --theme-only  still images, no plugin
#   install.sh --uninstall   puts everything back
set -euo pipefail

here=$(dirname "$(readlink -f "$0")")
home=$HOME/.pickforge/cursor
theme=${XDG_DATA_HOME:-$HOME/.local/share}/icons/Brontes
hypr=${XDG_CONFIG_HOME:-$HOME/.config}/hypr
line='require("hypr.brontes-cursor")'
size=${XCURSOR_SIZE:-24}

live() { [[ -n ${HYPRLAND_INSTANCE_SIGNATURE-} ]]; }

ours() { grep -qs "The Brontes cursor by Pickforge" "$theme/index.theme"; }

# Takes the plugin out of Hyprland and its config.
remove_plugin() {
  if [[ -f $hypr/hyprland.lua ]] && LC_ALL=C grep -aqxF "$line" "$hypr/hyprland.lua"; then
    local config next
    config=$(readlink -f "$hypr/hyprland.lua")
    next=$(mktemp "$config.XXXXXX")
    # 1 means that no other line is left. Anything above is a read error.
    LC_ALL=C grep -avxF "$line" "$config" >"$next" || [[ $? == 1 ]] || { rm -f "$next"; return 1; }
    chmod --reference="$config" "$next"
    mv "$next" "$config"
  fi
  if [[ -f $hypr/brontes-cursor.lua ]]; then
    if cmp -s "$hypr/brontes-cursor.lua" "$home/brontes-cursor.lua"; then
      rm "$hypr/brontes-cursor.lua"
    else
      mv "$hypr/brontes-cursor.lua" "$hypr/brontes-cursor.lua.bak.$(date +%s)"
    fi
  fi
  if live; then
    for plugin in "$home"/brontes-cursor-*.so; do
      [[ ! -e $plugin ]] || hyprctl plugin unload "$plugin" >/dev/null || true
    done
  fi
  rm -f "$home"/brontes-cursor-*.so
}

if [[ ${1-} == --uninstall ]]; then
  remove_plugin
  if live; then
    hyprctl setcursor "$(cat "$home/previous-theme" 2>/dev/null || echo default)" "$size"
  fi
  if ours; then rm -r "$theme"; fi
  (cd "$home" 2>/dev/null && rm -f install.sh build.sh build.log .build.lock new.so plugin.cpp \
    brontes-cursor.lua brontes_cursor.h libpickforge_cursor.a previous-theme) || true
  rmdir "$home" 2>/dev/null || true
  echo "The Brontes cursor is gone. Apps opened before may keep it until they restart."
  exit
fi

if [[ -e $theme ]] && ! ours; then
  echo "$theme is another theme. Move it away first." >&2
  exit 1
fi
if [[ ${1-} != --theme-only && ! -f $hypr/hyprland.lua ]]; then
  echo "No $hypr/hyprland.lua. Use --theme-only for other setups." >&2
  exit 1
fi

make -C "$here" engine
engine=$here/build/engine/release
mkdir -p "$home"
if [[ ! -e $home/previous-theme ]]; then
  { gsettings get org.gnome.desktop.interface cursor-theme 2>/dev/null || echo default; } | tr -d "'" >"$home/previous-theme"
fi
"$engine/brontes-cursor" theme "$theme"
cp "$here/install.sh" "$home/"

if [[ ${1-} == --theme-only ]]; then
  remove_plugin
  if live; then hyprctl setcursor Brontes "$size"; fi
  echo "Set XCURSOR_THEME=Brontes for your session to keep it."
  exit
fi

cp "$here/build.sh" "$here/plugin.cpp" "$here/brontes-cursor.lua" "$here/../../crates/pickforge-cursor/include/brontes_cursor.h" "$engine/libpickforge_cursor.a" "$home/"
"$home/build.sh"

# Keep options that the user changed.
[[ -e $hypr/brontes-cursor.lua ]] || cp "$here/brontes-cursor.lua" "$hypr/"
if ! LC_ALL=C grep -aqxF "$line" "$hypr/hyprland.lua"; then
  cp "$hypr/hyprland.lua" "$hypr/hyprland.lua.bak.$(date +%s)"
  [[ -z $(tail -c 1 "$hypr/hyprland.lua") ]] || echo >>"$hypr/hyprland.lua"
  echo "$line" >>"$hypr/hyprland.lua"
fi
if live; then
  hyprctl reload
  hyprctl setcursor Brontes "$size"
fi
echo "Installed. Apps that are already open take the new shapes when they restart."
