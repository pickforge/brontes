#!/bin/sh
# Copy to tools/design-check.sh in an app. Runs the shared design checker at the
# revision pinned in design-system.json. Arguments go to the checker.
set -eu
# A git hook exports these, and they would point the commands below at the app.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
cd "$(dirname "$0")/.."
sha=$(node -p 'JSON.parse(require("fs").readFileSync("design-system.json", "utf8")).platform')
echo "$sha" | grep -Eqx '[0-9a-f]{40}' || { echo "design-system.json has no platform revision" >&2; exit 2; }
cache=${XDG_CACHE_HOME:-$HOME/.cache}/pickforge-design
if [ ! -d "$cache/$sha" ]; then
  mkdir -p "$cache"
  part=$(mktemp -d "$cache/part.XXXXXX")
  trap 'rm -rf "$part"' EXIT
  git init -q "$part/$sha"
  # A commit id names its content, so a fetched revision cannot change later.
  git -C "$part/$sha" fetch -q --depth 1 https://github.com/pickforge/pickforge-platform.git "$sha"
  git -C "$part/$sha" checkout -q FETCH_HEAD
  # Another run may have finished first. Its folder is not empty, so this one is dropped.
  mv "$part/$sha" "$cache/" 2>/dev/null || [ -d "$cache/$sha" ]
fi
node "$cache/$sha/packages/brand/scripts/design-check.mjs" "$@"
