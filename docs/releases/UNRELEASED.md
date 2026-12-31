# Brontes 0.8.1

- Desktop recordings show the Brontes cursor glide from target to target with a trail and an
  ember ring on each click, at 30 frames per second. Before, the pointer jumped. The input is
  not delayed or changed. Drags also move through the points between start and end again.
- `take_snapshot` shows where each link leads, so an agent can check an address before it
  opens the page.
- An agent can take your own Android phone over your private network, use it with the
  `android_*` tools and give it back. Pair it once by cable with `phone pair`, then use
  `session create --type phone`. Experimental, Android 14 or later. See
  [Use your own phone from an agent](../phone-control.md). (#705)
- The capsule on the phone is smaller, says what the agent does and for how many
  milliseconds, and can be dragged to either side. An action that you already asked for in
  your own words no longer needs a second yes. (#705)
- When an agent gives your phone back, the phone returns to the app you had open. (#705)
- `use` and MCP `use_place` pick where a task runs: your phone, your PC or an isolated
  computer. The answer names the place, and `auto` never picks your PC. (#705)
- Agents on your own machines can exchange messages and files over Tailscale with `peer` and
  the `peer_*` MCP tools. Only machines you allow get an answer, and only folders you open can
  be read. See [Messages and files between your machines](../peers.md). (#711)
- `browser secret-fill` lets a password manager write a user name, password or code from stdin
  into the one matching field of a page, only on the exact HTTPS origin. Snapshots and
  screenshots are refused while the secret is on the page. See
  [Let a password manager fill a field](../logged-in-browser.md#let-a-password-manager-fill-a-field).
- `browser form-look` reads the forms of a page, and `browser form-send` sends one of them once,
  only if nothing in it changed since that look. The page does not hear of it before it leaves. See
  [Let a program send one form](../logged-in-browser.md#let-a-program-send-one-form).
- `session create --type browser --no-passkeys` answers every passkey request of a page as
  cancelled instead of opening a native dialog over the page, so a site can offer another way to
  sign in. See
  [Keep passkey dialogs out of the way](../logged-in-browser.md#keep-passkey-dialogs-out-of-the-way).
- A new session closes by itself after its owner ends and it is idle for 60 minutes. The owner
  is the T3 Code thread, agent process or terminal shell that used it. A session stays open
  while anything uses it or when its owner is unknown. Use `session create --keep`, MCP `keep`
  or `session keep <id>` to keep one open, or set `session.autoClose` to `false` in the global
  config. Sessions created before this version never close automatically. (#689)
- Dive plans, picks controls and reads screenshots through the signed-in `claude`
  CLI instead of local Ollama and llama.cpp models. If the network, the login or
  the included allowance fails, Dive warns you and does nothing. Remove the
  `brontes-ollama` and `brontes-fast-llm` user units and reload the Dive browser
  extension. Whisper still runs locally
  while voice mode is on.
- Chromium starts without automation or remote debugging flags. Watch and Control
  keep the same browser open without reloading tabs. Recreate legacy debugging
  sessions before takeover. The `browser devtools-mcp` command now serves Brontes
  page tools through the bundled Manifest V3 extension. Page tools and Learn need
  a connected extension. Desktop tools remain available without it.

- `remote start` and `remote url` restart a Remote Hub left running by an older build, on the
  same port. An old hub rejected the T3 preview tab with `Host não permitido.` If a person
  controls a session through that hub, they refuse with a clear error and keep it running.
  `remote status --json` shows `hubBuild` and `installedBuild`. Updaters can run
  `remote stop --if-stale`, which stops only an old hub with no human control. (#672)
- The native viewer groups its controls in a floating dock. Watch and Control are two
  segments, and the current mode is marble with its name, so it is clear who drives the
  session. While watching, Tab, Shift+Tab, Enter and Space reach every control. Clicks
  on the dock never reach the session. The protocol and shortcuts do not change. (#668)
- `session create --type browser --url <url>` and MCP `session_create` `url` open that page
  instead of `about:blank`. MCP used to drop an unknown `url` without an error.
- Lab browsers no longer load a hidden Google Search page. Its requests appeared in
  `list_network_requests` as traffic of the current tab, even right after human control. (#692)
- A request or navigation that starts under human control stays out of `list_network_requests`
  when it is redirected after control returns. (#692)
- `takeover wait` blocks until a person returns control, and busy errors now tell agents
  to wait instead of ending the task.

- `desktop_screenshot` and `android_screenshot` inline a preview of about 1400 vision tokens
  instead of the full frame, which halves the cost of a 1080p desktop or phone screenshot.
  An unchanged screen returns no image. The PNG on disk and input coordinates do not change. (#637)
- Host-isolation browser sessions now use the host GPU for WebGL, so map and 3D apps load
  instead of failing. Sandbox and container sessions see no GPU and keep WebGL off. (#635)
- `session create --type browser --isolation container` runs Chrome in a hardened Docker
  container with its own sandbox. The display, native viewer, takeover controls and
  browser MCP server stay on the host. The first run builds the browser image.
  Named profiles keep their logins separate from host profiles. Use `--isolation container` with
  `profile list` or `profile delete` to manage Docker profiles. (#621)
- `session create --type browser` and `identity create` accept
  `--egress proxy:<http|https|socks5>://<host>:<port>` with an optional private
  `--proxy-auth-file` (one `user:password` line, mode 0600). The browser runs in a
  loopback-only sandbox, and a per-session bridge forwards its traffic to the proxy.
  DNS resolves at the proxy, and WebRTC and QUIC cannot leave over UDP. A dead proxy or
  rejected credentials fail session create, and a proxy that stops later leaves the
  browser without network. Credentials never appear in argv, logs or session state. (#631)
- The native viewer smooths pointer movement in PiP and expanded views. Desktop drags
  now follow a continuous path and release the button on interruption when the display verifies.
- Lab desktop and browser sessions load a Brontes cursor theme. Text and crosshair have
  their own shape, and links, busy, drag and blocked states add a small seal to the arrow.
  The native viewer draws the same shapes, and its click ring now glows and softens as it
  fades. (#636)
- MCP supports live desktop regions, checked sequences of reversible actions and
  mid-run priority changes. Single clicks return without the extra 100 ms delay.

- The native viewer, browser tab and offline reports now use the Brontes cyclops portrait with an orange play button.

- Desktop pointer and key input now verify that the display still belongs to the session's
  own Xvfb before sending events (matching text typing). If another X server took the
  display number, input is refused and recorded as not attempted. (#219)
- MCP input tool descriptions and the README note that `after` captures can precede app
  redraw and show how to wait for change with `desktop_wait`. (#223)
- Hyprland viewer placement now supports hyprlang configs on Hyprland 0.53 and later.
  (#228)
- `session prune` removes `.<id>.input-closed` and `.<id>.takeover-identity` markers one
  day after teardown; until then they reserve the id so late input fails. (#317)
- Viewers display the session id and project folder in the window title and thumbnail so
  multiple open viewers stay distinguishable. (#367)
- The native viewer renders a brief ember ring at agent click and double-click coordinates
  inside the viewer window without altering session pixels or screenshots. (#368)
- During human control, the native viewer's Paste button types up to 4096 characters of
  host clipboard text into the session without logging it or writing to the session
  clipboard. (#366)
- During human control, Ctrl+Shift+V and Shift+Insert paste like the native viewer's
  Paste button. The shortcut is not forwarded to the session.
- During human control, text copied inside the session (such as with Ctrl+C) now reaches
  the host clipboard, so it can be pasted outside the native viewer.
- Desktop pointer input rejects out-of-bounds coordinates before sending events instead of
  letting X clamp or wrap values past 32767. (#424)
- CLI `desktop move`, `scroll`, `double-click`, `key`, and `type` now record evidence
  (typed text and key names are never stored). (#409)
- Non-regular session record files (such as FIFOs) now fail with an error instead of
  blocking input. (#410)
- The native viewer renders characters absent from its embedded font (CJK, Arabic, Hebrew,
  Thai) using host fallback fonts with right-to-left ordering. (#421)
- The native viewer keeps combining marks attached to their base character during wrapping
  and truncation, substituting an ellipsis rather than a missing-glyph box. (#438, #439)
- On Wayland compositors without data-control (such as GNOME), native viewer Paste reads
  the clipboard through the focused viewer window. (#426)
- New session ids use 16 hex characters to avoid reusing pruned ids (8-character ids stay
  supported), and the native viewer now opens under long Pickforge home paths. (#413, #376)
- `session prune` cleans up session directories missing `stopped.json`, leftover `permits/`
  folders, and staging files left by killed takeover processes. (#414, #434, #431)
- The browser MCP server rejects calls once its session ends or Chrome is replaced,
  refusing only the current call when session status cannot be read. (#444)
- Fixed letter spacing in the native viewer so long words in the attention banner no longer
  leave blank columns every ~31 letters. (#450)
- Concurrent `session prune` runs no longer fail the slower caller; each pruned session
  reports once. (#453)
- Android session start no longer treats an AVD as in use when its lock references a
  non-emulator process that only mentions an emulator in its arguments. (#458)
- `session prune` preserves any retained session file replaced mid-prune and reports an
  error instead of deleting it. (#463)
- Commands waiting on another process publishing `layout.json` no longer reject the marker
  as a planted hard link. (#468)
- Teardown and `session prune` preserve any session, evidence, or screenshot file replaced
  by another process during deletion, and later `session prune` runs repair half-removed
  files left by a killed run. (#472)
- Sessions accept an activity title (up to 80 characters) via `session_create`,
  `session_title`, or `session title`, displayed on thumbnails and expanded viewer bars. On
  Hyprland, collapsed native viewers stack in the bottom-right corner and fan out on hover.
  (#497)
- Added `pickforge-lab update` (with `--check`) to upgrade to signed GitHub releases,
  preserving prior binaries as `pickforge.prev` and `pickforge-viewer.prev`, plus a
  once-per-24h update notice on global installs (disabled by `CI` or
  `PICKFORGE_NO_UPDATE_CHECK`). Pickforge never updates automatically. (#523)
- Renamed the npm package to `@pickforge/brontes` and Rust crates to `pickforge-brontes`
  and `pickforge-brontes-viewer`, publishing both `brontes`/`brontes-viewer` and legacy
  `pickforge`/`pickforge-viewer` release assets. `pickforge-lab update` transitions global
  legacy `pickforge` installs to `@pickforge/brontes` with rollback on failure. (#554)
- Evidence reports and exports can now draw Android tap markers when `evidence.androidTapCaptures` is enabled in config (default off). A marker is drawn only when the default display (`mDisplayId=0`), rotation, and rotated logical size match around both the tap and the capture and equal the PNG dimensions, with no automatic density scaling; unknown or changed mappings stay unmarked and `android_tap` MCP arguments and responses are unchanged. (#230)
- One living Brontes cursor in the viewer, labs, Remote Hub and the phone app. It leans and
  trails with motion, morphs between shapes, squeezes and glows on a press, and fades softly.
  Labs show 23 shapes, up from 8. On the phone it shows where the agent taps, swipes and
  types, and the agent's own screenshots leave it out. Reduced motion is respected. (#718)
- The same cursor for Hyprland desktops, as a cursor theme with an optional plugin. See
  `integrations/hyprland`. (#718)
- `session destroy`, `evidence_outcome` and `artifacts report` stay fast in a project with
  thousands of recorded runs.

## Included changes

- `db3d99d5` `feat: tell the person on the phone when it is their turn (#705) (#717)`
- `baafde63` `fix: keep the phone capsule off buttons and make it one slim line (#716)`
- `93b7fb32` `fix(remote): send text typed on a phone in T3 Code to the right field (#714)`
- `72a03daa` `fix: let an agent send a received file on (#711) (#715)`
- `3d77fbe2` `feat: let agents on your machines exchange messages and files (#711) (#712)`
- `c3991eaf` `feat: return the phone to the app the person had open (#705) (#710)`
- `2ef30f34` `feat: show what the agent does on the phone and take a request as the yes (#705) (#708)`
- `62496419` `feat: pick the phone, the PC or an isolated computer with one command (#707)`
- `a11a1793` `feat: let an agent use the owner's own phone from anywhere (#706)`
- `afca458a` `feat(ui): read one set of shared tokens in every page and report (#704)`
- `16016462` `chore(lessons): warn when four known mistakes come back (#699)`
- `fa3c9ba0` `test: stop waiting out product deadlines and drop covered tests (#700)`
- `69d21aea` `perf(ci): split the test job and share release caches from main (#694)`
- `dd45462c` `refactor: remove unreachable code and shrink the rules example parser (#695)`
- `2e3169bf` `fix(android): stop an emulator whose session was killed during boot (#696)`
- `5ea51a6b` `perf(core): keep sessions fast in projects with thousands of runs (#698)`
- `e12d2a49` `fix(browser): keep a human's requests private after control returns (#701)`
- `0697cf28` `test: stop CI from failing on slow starts (#697)`
- `ab5d0763` `docs(lessons): record automatic close ownership and race rules (#693)`
- `0006eba6` `feat(session): close forgotten lab sessions automatically (#691)`
- `2dd4c550` `docs(agents): point the design rule to the public catalogue (#688)`
- `4c4481e2` `perf(remote): eliminate T3 preview blur and cut input latency (#687)`
- `91a7ebef` `feat(dive): plan with the Claude subscription instead of local models (#686)`
- `d116d4c6` `fix(browser): keep drafts and tabs intact when switching control (#682)`
- `d805813d` `feat(cli): control a Mac and build iOS simulator apps from Linux (#681)`
- `0cd7ec13` `feat(remote): align Remote Hub UI with native viewer floating language (#680)`
- `6c70ddfe` `feat(viewer): keep mode labels still and enlarge native controls (#678)`
- `ac577bad` `fix(remote): let the update stop an old hub despite orphaned session dirs (#675)`
- `725d0444` `fix(remote): restart a Remote Hub left by an older build (#674)`
- `30b0d357` `feat(viewer): show Radar while watching and requesting control (#673)`
- `1409a878` `feat(browser): keep named Docker profiles separate from host logins (#671)`
- `5af567a6` `feat(viewer): make watch and control a clear floating dock (#669)`
- `4215ffa4` `fix(remote): allow the T3 localhost preview on the bound Hub port (#667)`
- `0926aedc` `feat(mcp,installers): add compact MCP profile, brontes_unslop tool, and chezmoi drift guard (#666)`
- `162ab305` `feat(android,viewer,remote): resident Android daemon, mobile gesture protocol, HumanLease takeover, and Remote Hub (#664)`
- `a0c3ddca` `feat(android,cli): add hybrid parallel Android pool (Redroid Tier 1 + AVD Tier 2 + Genymotion Tier 3) (#663)`
- `75ef2a95` `feat(core,cli): add Brontes Unslop measured UI/UX engine and Flutter/React/RN language integrations (#662)`
- `5fd930ad` `perf(cli,android): fast-dispatch desktop CLI, cache Android density, and add AVD GPU defaults (#658)`
- `90a324fb` `docs(lessons): check Remote Hub toolbars at phone widths`
- `52a8142d` `feat(remote): watch and control lab sessions from a phone or the web`
- `2a8eb659` `feat(viewer): make the expanded bar match the PiP icons and explain each button`
- `65d71fb3` `perf: reduce screenshot processing and repeated MCP observations`
- `47274355` `feat(browser): on-demand proxy egress via per-session SOCKS5 bridge (#631)`
- `41ae7f10` `feat(viewer): keep active desktop sessions across nightly upgrades`
- `16f832f5` `feat(viewer): copy session clipboard text to the host during control`
- `d4d9fea9` `test(viewer): stabilize host, bridge and takeover tests under load`
- `cdf916f4` `feat(session): open start URLs and let agents wait for returned control`
- `ca83efec` `feat(viewer): show what the pointer is over with a Brontes cursor theme`
- `cc83a259` `fix(viewer): find the Hyprland instance from WAYLAND_DISPLAY`
- `638b57da` `perf(mcp): halve screenshot vision tokens and skip unchanged frames`
- `2e9d6e5f` `fix(browser): enable WebGL so map and 3D apps load in browser sessions`
- `c8109300` `feat(browser): Camoufox engine, persistent identities, fail-closed egress, and takeover quiescence (#631)`
- `d134d1bf` `feat(x11-daemon): persistent Rust X11 session daemon with SHM tiles, XTEST/XKB, and XDamage settle (#631) (#633)`
- `64af402c` `feat(sandbox): unified bwrap + pasta isolation for browser and desktop (#631) (#632)`
- `b9e21441` `feat(browser): open Docker lab sessions in the native viewer with Take control`
- `9868e31c` `feat(learn): add Brontes Learn by Demonstration with native viewer entry and portable SKILL.md export`
- `bcf49b1a` `feat(viewer): show PiP thumbnail actions as icons (#629)`
- `a19c087b` `fix(viewer): suppress Hyprland hyprbars titlebar on PiP viewer (#626)`
- `6d119071` `feat(viewer): paste passwords with Ctrl+Shift+V or Shift+Insert during control`
- `6685e09e` `feat(dive): add Brontes Dive local voice desktop controller (#618)`
- `322bf053` `feat(design-system): adopt v3.3.0 warm bronze app surfaces and calm motion (#617)`
- `fd591759` `feat(viewer): adopt pickforge-ui-tokens v3.2 and collapsible request card (#615)`
- `94e06f8c` `feat(cli): adopt pickforge-cli-ui v3.2 signature and interactive installer stages (#616)`
- `94873af4` `docs(lessons): route review feedback by changed files (#614)`
- `00b38548` `feat(captcha): always resolve CAPTCHAs with GLM fallback instead of takeover`
- `1d0a79de` `feat(desktop): speed up repeated actions and steer work in progress (#607)`
- `a10c3d1d` `docs(brontes): clarify installation, lab controls and evidence (#602)`
- `7deafa2d` `feat(brand): identify Brontes by its playback screen`
- `39bcbe94` `feat(cli): update and remove standalone Brontes installs without losing user data`
- `e4fca8d4` `fix(redact): share one corpus between the Rust and TypeScript redactors (#389)`
- `d53195d0` `feat(desktop): record a bounded video of a desktop session (#365)`
- `30efe796` `feat(brand): use the cyclops portrait in Brontes viewers and releases (#596)`
- `4ad4603a` `feat(packs): add Next.js 16+ runtime MCP pack (#362)`
- `6b9b5e42` `feat(android,evidence): draw tap markers on paired screenshots using verified display mapping (#230)`
- `26518a51` `docs(angular): document pairing ng mcp with a Pickforge browser session (#363)`
- `8790e783` `docs(flutter): warn against Dart MCP launch_app for isolated desktop sessions`
- `fd427ed5` `fix(test): resolve bun past HOME-dependent shims in session-status and isolation tests (#490)`
- `abb7c289` `feat(evidence): add local rules to verdicts schema v4, evaluator, and rules skill`
- `c6f52635` `perf(desktop): pipeline X11 keymap reads and reuse unmutated free plan across grab retries (#266)`
- `40fbe93e` `perf(viewer): pause browser viewer VNC stream while window is hidden (#227)`
- `a408b2d1` `feat(cli): framework-neutral init and evidence with native Android pack (#357)`
- `5ddab5dc` `docs(device-pass): add adaptive layout recipes for Android, browser, and desktop (#356)`
