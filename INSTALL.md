# Pickforge agent install guide

You are an AI coding agent asked to install and configure Pickforge (Brontes): a Rust
CLI for project setup and evidence, plus a Linux-only lab CLI and MCP server. Linux x86_64 is verified
for Xvfb desktop and Android emulator journeys. macOS arm64 supports only the Rust
integration CLI, not the lab.

Read the [support matrix](README.md#support-matrix) before starting. Headed browser
journeys, React Native, native iOS, Windows lab, and unlisted combinations are not verified
by published release evidence.

Run these steps in order and verify each one before continuing:

- Never run `sudo` without telling the user what the command does first.
- Install globally, never into the project. The MCP entry runs `pickforge-lab` from `PATH`.
- If a step fails, stop and show the real error. Do not improvise workarounds.

## 1. Install the CLI globally

```sh
curl -fsSL https://pickforge.dev/install.sh | sh
```

This installer requires no Node.js, npm, or bun. It fetches the signed `update.json` for
the latest GitHub release and verifies each download against its SHA-256 checksum. When
`minisign` is installed, `update.json` must pass signature verification. Set
`BRONTES_INSTALL_REQUIRE_SIGNATURE=1` to require `minisign`.

- **Linux x86_64:** installs the standalone bundle into `~/.local/lib/brontes` (with its
  own runtime) and links `brontes`, `brontes-lab`, `brontes-mcp`, `brontes-viewer`, and
  their `pickforge` names into `~/.local/bin`.
- **Apple silicon macOS:** installs the Rust `brontes` binary into `~/.local/bin` with
  `pickforge` linked to it.

`BRONTES_INSTALL_DIR` overrides `~/.local`. Other hosts are unsupported by published
evidence; having an installed lab binary does not mean the lab works on that host.

On macOS, the Rust binary is ad-hoc signed and not notarized. Installing with this script
avoids quarantine attributes (`curl`/`wget` do not set them), so it runs directly. If the
user downloaded the binary in a browser, Gatekeeper blocks the first run: verify the
`.sha256` file, then run `xattr -d com.apple.quarantine ./pickforge-macos-arm64`. See the
[signing policy](docs/releases/SIGNING.md).

For an old package installation, use the explicit migration path with the
user's consent. It leaves existing packages and commands untouched.

```sh
curl -fsSL https://pickforge.dev/install.sh | sh -s -- --migrate
```

Put `~/.local/brontes/bin` first on PATH after migration. For a fresh install
use `~/.local/bin`. A custom prefix uses its own `bin` directory.
Verify `brontes --version` and `pickforge --version`. On Linux also check
`brontes-lab --version`, `brontes-mcp --version` and `brontes-viewer --version`.
Check agent settings for absolute paths that still point to an older install.

Brontes checks for a newer signed release at most once a day after eligible
commands. Set `BRONTES_NO_UPDATE_CHECK=1` to disable this. Use
`brontes update --check` to check manually. Only run `brontes update` when
requested. It verifies the signature and keeps the previous version.

For removal, stop active sessions and preview with `brontes uninstall --dry-run`.
Run `brontes uninstall` only when requested. It leaves data, project files,
agent settings and packages installed by other tools intact.

For a local installer smoke test, point the installer at a directory of release assets. A
standalone install needs `update.json` (from `scripts/update-manifest.mjs`) and the bundle
(from `scripts/build-standalone-bundle.mjs`) with its `.sha256` file:

```sh
BRONTES_INSTALL_DIR=/absolute/path/prefix \
BRONTES_INSTALL_RELEASE_BASE_URL=file:///absolute/path/release-assets \
sh scripts/install.sh
```

The `PICKFORGE_INSTALL_*` and `PICKLAB_INSTALL_*` names still work and print a
deprecation warning.

Fatal-error telemetry in the TypeScript CLI and MCP server is disabled by default: no Sentry initialization or telemetry network traffic. Tell the user that only `PICKFORGE_TELEMETRY=1`, `true`, or `on` enables it (case-insensitive; surrounding whitespace ignored). Any other value or unset disables it. When enabled, Sentry receives error messages and stack traces, which can reference the failing command and its output, with secrets redacted, plus OS, Node.js, and app versions. This is not product analytics; breadcrumbs and performance tracing are disabled.

For the 0.4 train, the same values work with legacy `PICKLAB_TELEMETRY` only when `PICKFORGE_TELEMETRY` is unset, with one deprecation warning per process. The current name takes precedence, including when empty.

For one release, legacy `PICKLAB_*` environment variables still work with a deprecation
warning on stderr. New TypeScript state lives under `~/.pickforge/lab/`; existing
`~/.pickforge/picklab/` and `~/.picklab/` state is read in place without silent migration
or deletion.

## 2. Initialize the Flutter integration

This walkthrough assumes a Flutter project. In a checkout with multiple apps, set
`--project-dir` to the Flutter app directory. For the native Android and base packs,
see the [support matrix](README.md#support-matrix).

Inside the Flutter project, run read-only diagnostics first, then apply the integration:

```sh
pickforge doctor
pickforge init
```

`init --dry-run` previews all planned edits. `init` configures the official Dart/Flutter
MCP server and portable Flutter workflow for Claude Code, Codex, and Pi. It requires `dart`
on `PATH` and fails without it (no opt-in bypass). Flutter must also be installed. Verified
runtime targets are Flutter Linux desktop on Linux x86_64 and a Flutter macOS fixture on
macOS arm64. Android APK automation is a separate lab surface and does not prove Android
Dart MCP hot reload. Flutter iOS/web, React Native, and native iOS are unverified.

On macOS, stop after verifying the Rust integration. Steps 3 to 7 apply only to the Linux
lab.

## 3. Register the lab MCP server with the user's agent

Verified harnesses on Linux x86_64:

```sh
pickforge-lab agents install codex          # ~/.codex/config.toml
pickforge-lab agents install claude-code    # Claude Code
pickforge-lab agents install pi             # ~/.config/mcp/mcp.json
```

This registers only `pickforge-lab`. Pass `--browser` to also register
`pickforge-lab-browser` (the browser MCP server); it fails to start until a browser session is
running, so enable it only when the user wants browser automation. Without `--browser`, an
existing `pickforge-lab-browser` entry stays untouched and is reported as retained.
Upgrading a legacy `picklab-browser` entry preserves the browser entry without `--browser`.

Core Pi has no built-in MCP client and requires `pi-mcp-adapter`, which reads shared global
config from the fixed path `$HOME/.config/mcp/mcp.json` (ignoring `XDG_CONFIG_HOME`). Both
`pickforge init --harness pi` and `pickforge-lab agents install pi` write to that path.

Cursor and other agents are unverified. Manual stdio registration uses `command: pickforge-lab`,
`args: ["mcp", "serve"]`:

```json
{ "mcpServers": { "pickforge-lab": { "command": "pickforge-lab", "args": ["mcp", "serve"] } } }
```

Verify with `pickforge-lab agents list` that the agent shows `registered`. Registration
alone does not prove a working tool call. The browser MCP server requires a live browser
session; the published soak recorded startup failures without one, and no headed-browser
journey is verified.

A running agent session loads new MCP servers only after restart. Tell the user that
`pickforge-lab` tools appear in the next session; do not treat their absence in the current
session as a failure.

## 4. Install system packages (desktop profiles)

Check what is missing:

```sh
pickforge-lab doctor
```

Desktop sessions require `Xvfb`, `xdotool`, and one screenshot tool (`import` from
ImageMagick, `scrot`, or `xwd` plus `convert`). `x11vnc` is optional and recommended for
live viewing. These packages require `sudo`; show the user the command and ask before
running it:

| Distro | Command |
| --- | --- |
| Debian/Ubuntu | `sudo apt install xvfb xdotool imagemagick x11vnc` |
| Arch | `sudo pacman -S --needed xorg-server-xvfb xdotool imagemagick x11vnc` |
| Fedora | `sudo dnf install xorg-x11-server-Xvfb xdotool ImageMagick x11vnc` |

Brontes prefers Chromium for headed sessions. Page tools and Learn require the bundled
Manifest V3 extension and its native messaging host. The Linux bundle supplies Node
for host and sandbox sessions. The sandbox mounts only the runtime executable
read-only. The Brontes container image supplies its own `/usr/bin/node`.

[Official Google Chrome 137 and later](https://groups.google.com/a/chromium.org/g/chromium-extensions/c/1-g8EFx2BBY/m/S0ET5wPjCAAJ)
ignore the extension launch flag. Without a connected extension, use desktop tools and
the viewer. Published release packets do not verify stable headed browser support.

Android profiles require an Android SDK with `cmdline-tools`, `platform-tools` (ADB),
`emulator`, a system image, and a dedicated AVD. `pickforge-lab doctor` prints SDK setup
steps. The passing beta.1 setup used Linux x86_64, working KVM, and an API 37 x86_64 guest
with 3072 MiB RAM. Allocate 3072 MiB guest RAM to match that tested setup: the 2 GB guest
failed twice, including a confirmed lowmemorykiller kill in the background. That 3 GB
result is one passing run, not a portable minimum, host RAM floor, or automatic default.
`--wait-ready` did not prevent the 2 GB failures. Physical devices, ARM guests, and macOS
Android hosting are unverified.

## 5. Initialize the lab project

Ask which profile fits the app, then run inside the project:

```sh
pickforge-lab init --profile <flutter-desktop|android|desktop+android|generic> --yes
```

Without `--profile`, `init` defaults to `generic` and prompts only before privileged
provisioning. In agent or non-interactive sessions, pass `--yes`. This writes project
config and plans provisioning. Privileged lab-user creation runs only with explicit
`--yes --create-lab-user` and is optional for every profile.

## 6. Provision lab resources

Pickforge can provision two dedicated resources:

- **Lab user (`pickforge-lab`, desktop profiles):** optional, created with `sudo` after
  explicit user approval (`pickforge-lab setup lab-user`). Sessions still run as the
  invoking user until uid isolation ships.
- **AVD (`pickforge-avd`, Android profiles):** dedicated emulator image, no `sudo`
  (`pickforge-lab setup android --create-avd`). Ports allocate from 5556 so an existing
  emulator on 5554 stays untouched.

In text and `--json` modes, `pickforge-lab doctor` exits `1` when any required check is
`missing` (`ok: false`) or `--fix` fails, and `0` otherwise. Warnings alone do not fail.
Checks reflect state before repairs; rerun `doctor` after `--fix` to confirm readiness.

`pickforge-lab init` plans the AVD automatically for Android profiles and plans the lab
user only with `--create-lab-user`. `pickforge-lab doctor --fix` offers both.

## 7. Verify everything

```sh
pickforge-lab doctor
```

Every check required by the chosen profile must be `[ok]`. Review `[warn]` lines against
the chosen surface: `x11vnc` is needed for VNC, and the verified Android setup needs KVM.
The lab user is optional. Then smoke-test a session:

```sh
pickforge-lab session create --type desktop   # or android / desktop+android
pickforge-lab session status
pickforge-lab desktop screenshot
pickforge-lab session destroy --all
```

For a desktop runner that spawns its own GUI, setting `DISPLAY` alone is not enough. Use
the session environment so `WAYLAND_DISPLAY` points at the non-existent
`pickforge-no-wayland` socket (preventing libwayland's fallback to `wayland-0`), other
inherited `WAYLAND_*` variables are cleared, and Electron, GLFW, GTK, Qt, SDL, winit, and
session type select X11:

```sh
pickforge-lab desktop exec --session <id> -- flutter run -d linux
# Or, when the current shell must be the parent:
recipe="$(pickforge-lab desktop env --session <id>)" && eval "$recipe" && flutter run -d linux
```

`desktop exec` waits a bounded time for a client window. If none appears while the command
is running, it stops the process group and warns of a possible escape to the real desktop.
Increase `--window-timeout` for slow first builds. Desktop screenshots report the
client-window count and warn when it is zero; if `xdotool` is missing, capture still
succeeds and warns that the count is unavailable. See
[desktop session guidance](README.md#running-development-commands-in-a-desktop-session)
for environment and isolation details.

Remind the user to restart the agent so `pickforge-lab` MCP tools load, and note that
`session_status` over MCP is the fastest end-to-end check.

Desktop, browser, and Android session logs stay on disk after teardown while runtime
sockets, locks, permits, ephemeral profiles, and temporary files are removed once processes
stop. Failed starts keep logs and an error record. Logs are never pruned automatically:
after destroying sessions, run `pickforge-lab session prune --older-than 7d` or
`--all-stopped`. Age starts at successful teardown (`stopped.json`). Pruning keeps
registry-backed sessions, symlinks, unknown files, and legacy directories without
`stopped.json`.

## Report back

Report the install location and version, which agent config changed, which system packages
were installed or remain missing, whether the AVD and optional lab user exist, and the
`doctor` result. Keep it direct and accurate: unresolved `[missing]` checks are pending
setup items the user must approve, not non-blockers.
