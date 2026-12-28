-- The living Brontes cursor. Remove it with ~/.pickforge/cursor/install.sh --uninstall
local dir = os.getenv("HOME") .. "/.pickforge/cursor/"

hl.env("XCURSOR_THEME", "Brontes")

-- A plugin runs only on the Hyprland it was built for. After an update, build
-- it again in the background. Until then the theme's still images are used.
local commit = (os.getenv("HYPRLAND_INSTANCE_SIGNATURE") or ""):match("^(%x+)_")
local plugin = dir .. "brontes-cursor-" .. (commit or "") .. ".so"
local file = io.open(plugin, "r")
if file then
  file:close()
  hl.plugin.load(plugin)
elseif commit then
  hl.exec_cmd(dir .. "build.sh --reload >" .. dir .. "build.log 2>&1")
end

-- The options exist once the plugin is in, and it then reloads this file.
if hl.get_config("plugin.brontes_cursor.size") ~= nil then
  hl.config({
    plugin = {
      brontes_cursor = {
        size = 1, -- 1 is 24 pixels at scale 1
        trail = 1, -- 0 turns the trail off
        shake = true, -- shake the pointer to find it
        marble = false, -- light core with a dark rim
      },
    },
  })
end
