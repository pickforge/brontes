# The Brontes cursor for Hyprland

The living cursor from Brontes on your own desktop. It leans and trails as it moves, morphs from
one shape to the next, squeezes and glows on a click, grows when you shake it, and fades in and out.

It has two parts:

- A cursor theme, `Brontes`, with 23 shapes. It works anywhere XCursor themes do.
- A Hyprland plugin that brings the theme to life. It draws into the hardware cursor plane, so
  the pointer keeps its latency and nothing else on the screen is redrawn. At rest it does nothing.

Games and apps with a cursor of their own keep it.

## Install

You need Hyprland 0.57 with a Lua config, its headers, a C++26 compiler, `pkg-config`, `make` and Rust.

```sh
integrations/hyprland/install.sh
```

The script adds one line to `~/.config/hypr/hyprland.lua` and saves a backup first. Open apps take
the new shapes when they restart.

| Command | Result |
| --- | --- |
| `install.sh --theme-only` | Still images, no plugin |
| `~/.pickforge/cursor/install.sh --uninstall` | Removes it and restores your last theme. Options you changed stay in a backup |

After a Hyprland update the plugin builds itself again in the background. Until it is ready, and if
the build fails, you see the theme's still images. The log is in `~/.pickforge/cursor/build.log`.

> [!WARNING]
> A Hyprland plugin runs inside the compositor, so a bug in one can end your session. If that
> happens, delete the `require("hypr.brontes-cursor")` line from another TTY.

## Options

Edit `~/.config/hypr/brontes-cursor.lua`.

| Option | Default | Meaning |
| --- | --- | --- |
| `size` | `1` | 1 is 24 pixels at scale 1 |
| `trail` | `1` | Strength of the trail, 0 turns it off |
| `shake` | `true` | Shake the pointer to find it |
| `marble` | `false` | Light core with a dark rim |

The motion stops when `animations.enabled` is `false` in Hyprland.
