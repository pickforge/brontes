#!/usr/bin/env bash
# Builds the plugin for the installed Hyprland. The loader runs this again after
# a Hyprland update.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

exec 9>.build.lock
flock -n 9 || exit 0

commit=$(printf '#include <hyprland/src/version.h>\nGIT_COMMIT_HASH\n' |
  c++ -E -P $(pkg-config --cflags hyprland) -x c++ - | tail -n 1 | tr -d '"')
[[ $commit =~ ^[0-9a-f]{40}$ ]] || { echo "Cannot read the Hyprland version" >&2; exit 1; }

# Never hide symbols: Hyprland's globals are inline, so a hidden copy is null.
c++ -shared -fPIC -O2 -std=c++2c -I. $(pkg-config --cflags hyprland) \
  plugin.cpp libpickforge_cursor.a -Wl,--exclude-libs,ALL -o new.so
mv new.so "brontes-cursor-$commit.so"

# After an update, the running session still needs the plugin it has loaded.
running=${HYPRLAND_INSTANCE_SIGNATURE-}
for plugin in brontes-cursor-*.so; do
  case $plugin in
    "brontes-cursor-$commit.so" | "brontes-cursor-${running%%_*}.so") ;;
    *) rm -f "$plugin" ;;
  esac
done

if [[ ${1-} == --reload && ${HYPRLAND_INSTANCE_SIGNATURE-} == "$commit"_* ]]; then
  hyprctl reload
fi
