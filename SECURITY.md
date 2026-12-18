# Security

Pickforge drives real software on your machine: it spawns native desktop apps and Android
emulators, starts local X displays (Xvfb) and optional VNC servers, and runs ADB. Run it on
hardware you control against code you trust.

This file summarizes the security boundaries. See the [README](README.md#security-model)
for full usage details.

## Boundaries

- MCP tools never invoke `sudo`. Privileged provisioning runs only from the CLI with
  explicit consent.
- User input is passed as argument arrays, never interpolated into shell strings.
- Logcat and other artifacts are redacted by default. Only `android adb` is raw, and its
  help says so.
- Agent config edits are atomic and back up the previous config first.

## Recorded evidence and screenshots

Computer-use evidence is stored locally, by default under
`~/.pickforge/lab/projects/<projectId>/runs/<runId>/` outside your project (see
[Run storage](README.md#run-storage)). Writes and reads share one trust boundary: every
path component below the project directory, Pickforge home, or custom root must be a real
directory, so a symlinked `.picklab` committed in a repository cannot redirect
`project-local` writes. Unsafe entries fail with an error and are never replaced or
deleted.

Sensitive run writes (manifests, action journal, lock and truncation sentinel, active-run
pointer, HTML reports, screenshots, and other artifacts) are bound to the verified
directory descriptor rather than a pathname. Each directory is opened once with
`O_DIRECTORY|O_NOFOLLOW`, verified via `/proc/self/fd/<fd>`, and written through that
descriptor so swapping an ancestor mid-run cannot redirect writes: a write lands in the
verified directory or fails. Screenshots stage in a process-private directory and publish
through the held descriptor, because an external capture tool cannot take a descriptor.
This mechanism is Linux-only (as is the lab); where `/proc/self/fd` is unavailable,
run-storage writes fail closed instead of falling back to pathname writes.

Reads (listing runs, reading manifests and journals) and retention pruning enforce the
`lstat`/`realpath` trust boundary, without descriptor-bound handles.

`actions.jsonl` is the authoritative sanitized timeline. Finalization renders an escaped
`report.html` with a restrictive CSP and no external requests, allowing one inline script
pinned by SHA-256 hash. Filters, capture inspection, and navigation work with scripts
blocked; text search and arrow-key browsing use that pinned script. `report-share.html`
uses the same viewer with a hash-pinned hydration script and `data:`-only images,
embedding original PNG bytes once per content hash via bounded reads through the verified
screenshot directory. Symlinks, hardlinks, unsafe paths, and files without a PNG
signature or with incomplete or corrupt PNG data are omitted and listed. Limits are
32 MiB per image and 256 MiB total; text stays escaped and redacted while image bytes are
unchanged. Without JavaScript, report text stays readable with a notice that embedded
captures cannot be displayed.

The recorder stores allowlisted metadata only:

- Typed and filled text becomes length plus input type.
- Failed network records keep method, URL origin and path without query string, status,
  resource type, timing, and sanitized error classification. Headers and bodies are
  dropped.
- Cookie, authorization, session, JWT, CSRF, OTP, query-token, and CDP capability values
  are redacted or omitted before persistence.

**Screenshots cannot be redacted.** Explicit desktop, Android, or DevTools screenshots save
raw pixels and can expose passwords, tokens, personal data, or other secrets. Pickforge
never takes implicit screenshots for typing or fill actions; do not capture sensitive
screens. Desktop video (`desktop record start`, MCP `desktop_record_start`) also captures raw
pixels. Never record a screen that shows secrets.

Evidence files are plain local files, not encrypted storage; anyone who can read
the evidence or project directory can read them.

Action evidence is enabled by default. Disable it per project in `.picklab/config.json`:

```json
{
  "evidence": {
    "enabled": false
  }
}
```

Disabling evidence turns off the action timeline and screenshot linking; standalone
screenshot commands still work. The journal and artifacts have a 100 MiB per-run threshold
(the crossing record may exceed it, after which Pickforge writes a metadata-only truncation
marker and stops appending). Only the latest 20 finalized runs are kept; active and legacy
runs are never pruned.

The native `pickforge-viewer` starts no network server. It connects to the session's local
X socket with empty authorization and never reads `~/.Xauthority`. Before launch, the host
verifies the session's Xvfb arguments, UID, process start time, lock PID, and socket
ownership. The window uses the caller's graphical environment; capture targets pass through
explicit launch arguments. The detached host uses stdio for viewer commands and a mode
`0600` Unix socket inside the mode `0700` `viewer` directory for local watch operations.
Readiness records pin host and viewer process identities plus socket inode. The socket
accepts only status, expand, collapse, and shutdown; it cannot grant control or inject
input. Teardown verifies process identities before sending SIGTERM and falls back to
SIGKILL.

During control, **Paste** in the native viewer types host clipboard text into the session:

- Reads the clipboard only after a click on Paste, or Ctrl+Shift+V or Shift+Insert, during
  a live grant. The shortcut is not forwarded to the session. A read whose paste stopped
  starts no further step, reads no further byte, and drops its result (on Wayland, a stop
  can still let the source write into a pipe that the viewer closes unread). A read that
  never answers blocks new reads instead of starting concurrent ones.
- Uses normal host authorization on X11 `DISPLAY` (empty authorization applies only to the
  session display). On Wayland, uses data-control when offered; otherwise (such as GNOME)
  uses the viewer window's `wl_data_device` while focused. The viewer notes each
  selection's text types and asks the source for text only after the click. It drops the
  selection on focus loss and shows "Paste unavailable" when a click ends without focus or
  when the compositor supports neither method (a second `wl_keyboard` on the same queue
  tracks focus in order with the selection and ignores keys).
- Requests UTF-8 text only (up to 16 KiB within 1 s), rejecting INCR transfers, other
  formats, and text over 4096 characters.
- Never sends text over the host channel or writes it to logs, errors, protocol events, or
  evidence. Owns no selection on the session display, so session apps cannot read a
  clipboard. Session apps receive typed keys normally, and resume screenshots show what is
  visible on screen.
- Missing keysyms bind to spare keycodes that stay bound, exposing which characters were
  mapped (not their order). Viewer buffers are zeroed after typing, though X11 client and
  typing libraries keep short-lived copies; a viewer core dump can contain them, just as
  its frame buffer holds the screen.
- The VNC fallback does not support Paste.

During control, a copy inside the session also reaches the host clipboard:

- The viewer watches the session CLIPBOARD owner through XFixes. It reads the text only
  when an app there takes the CLIPBOARD during a live grant, so copies the agent makes
  without a human in control stay in the session. Each new grant sends a client message
  through the session X server, which orders it after every earlier owner change, so a
  late event from before the grant never counts. A read refuses a selection that another
  owner took since, and control loss stops a copy before it offers anything.
- Reads UTF-8 text only (up to 1 MiB within 1 s), rejecting INCR transfers and other
  formats, and makes it the host clipboard: through data-control on Wayland, or by owning
  `CLIPBOARD` on the host X11 display until another client takes it. Wayland compositors
  without data-control (such as GNOME) show "Copy unavailable".
- Never sends the text over the host channel or writes it to logs, errors, protocol events,
  or evidence. The serving buffer is not zeroed, and host clipboard managers may keep the
  text like any other copy.

## VNC binds to loopback (SEC-01, mitigated)

`x11vnc` starts with `-localhost` (listening on `127.0.0.1` only) and `-nopw`, which is
safe only because it never binds to a network interface. Normal `--vnc` and fallback
`pickforge-lab watch` observation is server-enforced read-only (`-viewonly`). Fallback
`watch` starts `x11vnc` lazily; closing the host viewer leaves VNC, Xvfb, and the session
running. `--vnc-control` is an explicit writable escape hatch for entering a password, API
key, or OTP directly into the lab app. Writable VNC does not pause or coordinate agent
input, so pause agent actions yourself. `watch` refuses to reuse a writable VNC server.
For remote viewing, tunnel over SSH:

```sh
# `session status` prints the VNC port (5900 + display number)
ssh -N -L <vncPort>:127.0.0.1:<vncPort> you@host
```

VNC PIDs are reused, reported alive, and stopped only when their recorded process start
time matches. VNC creation and desktop or browser destruction share one per-session
mutation lock so teardown cannot orphan a late `x11vnc` process.

Native viewer control holds the human lease and drains agent permits without starting
writable `x11vnc`, leaving existing read-only VNC read-only. Returning control releases
held keys and buttons on the session's explicit `DISPLAY` before taking the resume
screenshot. Stale viewer recovery stops the verified owner process group first, then
releases input; it keeps the lease if stopping cannot be verified. The host sends a grant
each heartbeat (valid for twice the heartbeat interval); on lease loss it revokes, waits
up to 1 second for `controlAck`, and kills an unresponsive viewer.

The private host socket accepts attention, cancellation, and lifecycle subscriptions, and
never grants control or injects input. Only viewer stdio or explicit CLI `--control`
startup acquires a lease. Attention messages are capped at 500 characters with no control
characters and never enter logs or evidence. Notifications use argv arrays, and expansion
and notifications never take focus. MCP opens a missing viewer only with global
`viewer.mode: "auto"`, a matching native binary, and a graphical session; otherwise it
returns a CLI command.

MCP and CLI desktop screenshots and waits fail closed during a live human lease, just like
input. Each screenshot and wait capture holds an agent permit that takeover drains;
takeover also aborts an in-flight wait with a busy error. Only the internal capture
primitive remains available for the resume shot. `request_takeover` and `takeover_wait`
capture only after the lease ends, through the same guarded observation path. Timeout or
cancellation keeps human control active, does not capture its pixels, and returns
`screenshot: null`.

Never strip `-localhost` to expose VNC on a network. An unauthenticated all-interface VNC
server allows remote takeover.

## desktop_launch runs as you (SEC-02, known limitation)

`desktop_launch` and `desktop_*` tools run apps as the invoking user, with your filesystem
and network permissions. Pickforge can provision a locked `pickforge-lab` user and a
dedicated `pickforge-avd`, but sessions do not yet run under that user (uid isolation is
planned). Launch only trusted apps, or use a throwaway user or VM for untrusted binaries.

New managed desktops use a private `HOME` and XDG directories (`config`, `data`, `cache`,
`state`) under `<session>/runtime/home` (mode `0700`). This isolates app config writes from
your home directory, but does not prevent reading or writing other paths, reaching the
network, or using other inherited environment variables. Desktop environments are not a
secret-variable allowlist. Do not launch untrusted apps.

Pass CLI `--inherit-home` or MCP `session_create.inheritHome` at creation time to inherit
caller `HOME`/XDG values (including absent or empty XDG variables) for managed launches.
`desktop.homePolicy` is immutable through the CLI and MCP, reported in status, and
recorded in new evidence manifests as `meta.desktopHomePolicy` (an enum, not host paths).
Inherited-home sessions support human takeover without relabeling their apps private. No
inherited-home process starts during a live human lease; VNC control processes always use
private home storage, and takeover starts require the matching human lease authority
instead of an agent permit. Runtime, dead D-Bus endpoints, and other desktop guards still
apply.

Legacy sessions without `homePolicy` report `legacy-inherit`; their running apps stay
untouched and are never claimed private, new managed launches require recreating the
session, and old evidence stays unchanged. Invalid policies fail closed. Private home
creation refuses symlinks, verifies ownership before setting mode `0700`, and binds writes
and `chmod` to verified directory descriptors. Teardown removes the private home with the
runtime only after ownership and process cleanup succeed. Pickforge never copies or
migrates your home. The shell recipe from `desktop env` cannot revoke a shell's
environment later; do not reuse it during human takeover.

## Desktop session containment and runtime isolation

Desktop sessions track every process they start and confirm cleanup before reporting
success:

- **Containment scope:** uses a dedicated cgroup v2 directory inside the delegated cgroup,
  or falls back to a 256-bit `PICKFORGE_CONTAINMENT_TOKEN`. A supervisor joins the scope
  before spawning the app so a double-fork or `setsid` descendant cannot escape it. The
  supervisor does not trust a `cgroup.procs` write alone: it confirms membership via
  `/proc/self/cgroup` and exits `126` without spawning if joining fails. Neither path needs
  `sudo`, and MCP never calls it.
- **Verified targeting:** cleanup selects members by cgroup or exact `/proc/<pid>/environ`
  token match, re-checking token and process start time before each signal. Exited PIDs are
  ignored, recycled PIDs with changed start times are refused, and transiently unreadable
  PIDs (dying or mid-exec) are deferred to a later pass. Recorded cgroup paths must match
  `pickforge-<scope id>` on cgroup v2 so a tampered session record cannot aim cgroup freeze
  or member cleanup at an unrelated directory.
- **Caller protection:** cleanup never signals itself or its ancestors. When
  `session destroy` runs inside a contained shell (such as one started with
  `desktop exec xterm`), cleanup moves its ancestor chain to the parent cgroup first,
  confirms removal via `cgroup.procs`, and only then freezes the cgroup (where supported)
  and sends SIGKILL to proven members. If moving fails, cleanup refuses and asks you to run
  from outside the session.
- **Confirmed cleanup:** `session destroy` succeeds only when the scope is empty. Otherwise
  it reports surviving or refused PIDs, sets status `error` with a reaper retry marker, and
  keeps the runtime directory until contained apps, `x11vnc`, and Xvfb are confirmed dead.
- **Per-session runtime and D-Bus:** each session gets its own mode `0700`
  `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`/`DBUS_SYSTEM_BUS_ADDRESS` pointing at
  non-existent sockets so toolkits and portals fail closed instead of reaching the real
  user session, with other `DBUS_*` variables stripped. Every `x11vnc` start (session
  create, `desktop watch`, human takeover, and revert) uses one helper that attaches this
  runtime so a server started after create never inherits the caller's bus. Teardown
  refuses to delete any runtime path not confined to the session directory, including
  through a symlink.
- **Supervisor hardening:** `NODE_OPTIONS`, `NODE_PATH`, `NODE_REPL_EXTERNAL_MODULE`, and
  `BUN_OPTIONS` are stripped from the desktop environment so a hostile caller environment
  cannot run code inside the Node supervisor before it joins the scope. Contained apps do
  not receive them either, and `desktop env` lists them under `unset`.
- **Xvfb teardown:** signals and verifies the entire Xvfb process group; an exited daemon
  is not reported gone while any member of its process group is still alive.

Limits: containment covers descendants of Pickforge launches, does not sandbox them (see
SEC-02), and without cgroup delegation cannot track a descendant that clears its
environment or execs a setuid binary. The marker fallback has a narrow race window between
token verification and `kill(2)`; cgroup v2 does not. `PICKFORGE_CONTAINMENT=marker` forces
the fallback for testing and reports `marker`.

## Browser sessions run as you (SEC-03, known limitation)

Browser sessions run headed Chrome/Chromium inside a private Xvfb display. Launch is
hardened for trusted development and QA, not as a sandbox for untrusted websites.

Named profiles persist cookies, tokens, history, local storage, and site settings using
Chrome's basic store (fixed encryption key, protected only by `0700` user-owned directory
permissions; symlinks and group/other bits are refused). Other processes running as your
user can still read them. Keep banking, payment, and primary email accounts out of agent
profiles.

Each named profile allows one holding session at a time. Teardown releases the hold after
process cleanup; crash recovery verifies the previous owner is dead before reclaiming the
hold or clearing Chrome singleton files. `profile list` reports size, last use, and holder.
`profile delete <name>` refuses held profiles and requires `--yes` without a TTY. MCP
exposes only read-only `profile_list`.

What Pickforge enforces:

- **Private profiles:** ephemeral profiles live inside the session directory and are
  deleted on destroy; named profiles (`--profile`) persist under
  `~/.pickforge/lab/profiles/<name>` (or `PICKFORGE_HOME`). Personal browser profiles are
  never borrowed. Chrome temporary files stay in the session directory, reached through a
  short private `/tmp` symlink so Chrome's Unix-socket path limit works with deeply nested
  Pickforge homes; the symlink's identity is verified before removal on destroy.
- **Scrubbed environment (`cleanEnv`):** only the isolated display, isolated `HOME`/`XDG_*`
  paths, `PATH`, and locale reach Chrome. Shell secrets are excluded.
- **Pipe and Unix-socket CDP:** Chrome uses `--remote-debugging-pipe` with no TCP port. The
  browser supervisor exposes `cdp.sock` (mode `0600`) inside the session's `0700` temp
  directory and writes the socket path plus random WebSocket path to `cdp-endpoint` (mode
  `0600`).
- **Single-client isolation:** the socket serves `GET /json/version` from a cached
  `Browser.getVersion` reply, one WebSocket client at a time (refusing a second client),
  and `POST /close` (closing Chrome so named profiles flush cookies). Each client gets its
  own browser session while Chrome's pipe session stays with the supervisor; commands for
  unattached sessions (including an earlier client's) are rejected before reaching Chrome.
  Disconnecting detaches the client's session (ending child sessions, auto-attach, target
  discovery, tracing, download behavior, and `disposeOnDetach` contexts), and late attach
  replies after disconnect are detached too. Open tabs, non-disposed contexts, and profile
  data persist across clients. A client can have at most 1024 in-flight commands; exceeding
  the limit closes the client, and leaving drops its pending commands.
- **Hidden capability:** the WebSocket path is a browser-control capability and never
  appears in session records or diagnostics.
- **Session-bound DevTools relay:** `pickforge-lab browser devtools-mcp` finds the
  project's single live browser session, reads `cdp-endpoint` in memory (accepting no
  arbitrary URL and storing no endpoint), holds the sole client slot (a second relay fails
  with "already attached"; ending drops the WebSocket immediately), and passes a per-relay
  `ws+unix:` `--wsEndpoint` on the child's command line. Legacy TCP CDP sessions still
  appear in status and destroy, but the relay refuses them and asks you to recreate them.
  The endpoint names that session's socket (removed on teardown), so it cannot reach a
  later browser. Before every tool call, the relay verifies the session is running, input
  is open, and Chrome is the same live process; once that check fails, all later calls
  return a session-ended error (an unreadable session check refuses only that call).
- **Permits and takeover:** each forwarded call holds an agent permit until answered and
  polls session state every ~100 ms so teardown stops the child, releases permits, and
  finishes within ~1 s regardless of call length. A killed relay leaves permits that the
  next drain sweeps once the owner is dead. Human takeover releases relay permits
  immediately so its 5-second drain succeeds; an already-running call can finish, while
  later calls return busy. If teardown starts while that call runs, the relay stops its
  child without teardown waiting; if the call retries after Chrome exits, the socket is
  gone and it fails.
- **Pinned upstream binary:** the relay checks `chrome-devtools-mcp` package name, exact
  `1.5.0` version, bin entry, and confined real path, then spawns Node directly
  (`shell: false`) with runtime `npx`, update checks, and usage statistics disabled.
- **Bounded protocol framing:** stdout carries validated LF-delimited JSON-RPC only (16 MiB
  pending record cap). Upstream stderr lines cap at 64 KiB, are redacted, and forward to
  stderr; over-limit lines are dropped with a safe notice. Malformed or incomplete protocol
  input fails closed and terminates the child.
- **Confirmed teardown:** if the supervisor dies, Chrome loses its pipe and exits; destroy
  kills and verifies the entire Chrome process group (by PID and `/proc` start time) before
  deleting ephemeral profiles.
- **Proxy egress (`--egress proxy:`):** the browser runs in a sandbox netns with only
  loopback and no DNS. Its one port, `127.0.0.1:1080`, splices to a per-session SOCKS5
  bridge on host loopback that dials the upstream proxy. The bridge allows CONNECT only,
  sends hostnames to the proxy unresolved, and has no direct fallback. The credentials
  file (`0600`/`0400`, owned by you, no symlinks) is read only by the bridge; only its path
  appears on argv. The bridge refuses peers owned by other users and exits when the
  session's browser process is gone.

What it does not enforce:

- **Same-user access:** Chrome, its supervisor, and `cdp.sock` run as your user. Any
  same-user process can read the endpoint file, connect while no client holds the socket,
  and drive the browser; file modes block other users, not same-user processes.
- **No uid sandbox:** same limitation as SEC-02. Use a throwaway user or VM for untrusted
  content.
- **Same-user use of a proxy bridge:** while a proxy session runs, any same-user process can
  connect to its bridge port and use the upstream proxy with your credentials. Such a
  process can already read the credentials file.
- **Full DevTools surface:** `pickforge-lab-browser` exposes the upstream Chrome DevTools
  MCP tools without method filtering. Grant it only to trusted agents.

Per-session uid isolation is tracked separately.

## Updates

Brontes never updates on its own. `brontes update` trusts the built-in minisign key. It reads `update.json` from the latest
published GitHub release and stops unless the signature matches. The manifest
names the version, size and SHA-256 of each binary and the complete Linux bundle. A binary that
does not match is refused before the install changes.

Limits:

- Initial installation checks the signature when minisign is present. Set
  `BRONTES_INSTALL_REQUIRE_SIGNATURE=1` to reject a missing verifier.
- The manifest has no expiry date. Someone who can answer for GitHub can serve
  an older signed manifest and so hide a newer release. They cannot make a
  client install an older or a changed release.
- The single binary uses an operating system lock. The Linux bundle uses a
  link that names a process id. After a crash, another program can get that process id. The update then
  stops and names the lock file to remove.
- The daily lookup tells GitHub the address of the machine and the installed
  version. `PICKFORGE_NO_UPDATE_CHECK` turns it off.

### The update key

The secret key lives in the `PICKFORGE_UPDATE_KEY` GitHub Actions secret (read only by the
"Sign the update manifest" step), with one offline maintainer backup.

To rotate the key if lost or exposed:

1. Generate a passwordless keypair: `minisign -G -W -p update.pub -s update.key`.
2. Copy line 2 of `update.pub` into `UPDATE_PUBLIC_KEY` in
   `packages/cli/src/update/release.ts`.
3. Upload the secret: `gh secret set PICKFORGE_UPDATE_KEY --repo pickforge/pickforge < update.key`.
4. Publish a release. The workflow fails if secret and public keys do not match.

Installs carrying the old public key reject releases signed by the new key and must rerun
the installer once; note this in release notes. The secret key alone cannot redirect
updates because `pickforge-lab update` fetches only from `github.com/pickforge/pickforge`.

## Reporting a vulnerability

Report security issues privately; do not open public issues.

- GitHub private advisory:
  <https://github.com/pickforge/pickforge/security/advisories/new>
- Email: <security@pickforge.dev>

We aim to acknowledge reports within a few days and credit reporters on request.

---

<p align="center">
  <a href="https://pickforge.dev">
    <img src="assets/brand/pickforge-studio-footer.svg" alt="Pickforge Studio: local-first, open source, built for people who ship" width="560">
  </a>
</p>
