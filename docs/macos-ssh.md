# Use a temporary Mac from Linux

The experimental `brontes-lab macos` commands check Xcode and build an existing
project for the iOS Simulator. They can display and control a logged-in Mac.
They need no provider API key. Start the VM yourself. Builds use no signing identity.

## Choose a Mac

For a personal Mac you maintain, use the open-source tailscaled service with
persistent state and a dedicated tagged account. Use a login service to start it
when the account signs in. Keep its state folder private. Check the same node ID
after a restart. Never copy state between machines. Use the SSH policy below.

For a provider VM, keep the ephemeral setup below. Its identity ends when the
daemon stops. After replacement, verify the new node and run `macos use` again.

## Isolate the Mac first

Use a disposable VM and a project you trust. Xcode builds can run project scripts.
Keep signing keys, personal logins and production data off the VM.

Ask the tailnet owner to reserve `tag:brontes-mac` for temporary Macs.
Allow TCP 22 only from the chosen Linux client to the tag. Add a
[Tailscale SSH rule](https://tailscale.com/docs/features/tailscale-ssh)
for the operator and the Mac's exact non-root account. For unattended builds,
use `"action": "accept"` only within this narrow rule. If policy requires
`"check"`, authenticate interactively with Tailscale SSH first. Run Brontes
within the check period. It cannot answer a browser prompt on each connection.

Give the tag no outbound
access to other peers or subnets. Grants add up. Check existing wildcard grants
and test the policy before enrollment. Use a separate tailnet if isolation is uncertain.

Create a single-use, ephemeral, short-lived auth key with only that tag.
Never paste the key into a prompt, command line, build script or saved environment.
Use a private terminal with recording disabled. If the provider records input,
use its protected secret input or stop.

## On the Mac

Use the open source Homebrew package. Run the following in zsh as the build user.
Keep this terminal open. The daemon uses memory for node state and a private socket.
[Cloud VMs require userspace networking](https://docs.grok.com/build/agents-window/cloud-agent/vpn).

```zsh
brew install tailscale
id -un
umask 077
work=$(mktemp -d /tmp/brontes.XXXXXXXX) || exit 1
sock="$work/tailscaled.sock"
tailscaled --tun=userspace-networking --state=mem: --socket="$sock" --statedir="$work" &
daemon=$!
```

When the socket is ready, enter the key at the hidden prompt.

```zsh
read -rs 'key?One-time Tailscale key: ' && print -rn -- "$key" |
  tailscale --socket="$sock" up --auth-key=file:/dev/stdin --ssh --accept-dns=false --accept-routes=false --hostname=brontes-mac
unset key
tailscale --socket="$sock" status --json | /usr/bin/plutil -extract Self.ID raw -o - -
```

## On Linux

Use the node ID and account printed on the Mac. The client needs a running
Tailscale connection and OpenSSH. It checks the node ID, OS, tag, online state
and SSH host key on each call. It never changes local routes or SSH settings.

```sh
brontes-lab macos doctor --node "$NODE_ID" --user "$MAC_USER" --json
brontes-lab macos build --node "$NODE_ID" --user "$MAC_USER" --project Code/App --scheme App
```

The path is relative to the remote home. Choose a directory with one Xcode
project, an explicit `.xcodeproj`, or a workspace such as `Code/App/ios/Runner.xcworkspace` with
`--scheme Runner`. Prepare Flutter dependencies on the Mac before building. Inspect build errors on the Mac.
Brontes discards remote logs. The build timeout is 20 minutes. A disconnect
does not guarantee that remote work stopped. Check before retrying.

## Save a primary Mac and control its screen

Run `macos use` to verify a machine and save its node ID and account in
`mac.json` under the Brontes state directory. Pass both options to any command
to override that selection once. A failed selection keeps the previous Mac.

```sh
brontes-lab macos use --node "$NODE_ID" --user "$MAC_USER"
brontes-lab macos simulators
brontes-lab macos view --simulator "$UDID"
```

Omit `--simulator` for the desktop alone. Grant Screen Recording and Accessibility
to the process running Swift on the Mac. The Mac needs an unlocked graphical
session and Xcode. Linux needs Python 3, GTK 3, PyGObject and Pycairo.
The session shows the entire main screen, including notifications. Use a dedicated
account. Anyone who controls this session controls the Mac as that account.

Open the returned desktop in the Brontes Remote Hub. Click or drag in the
simulator as on the Mac. Ctrl acts as Command. Simulator keyboard input assumes a US layout.
Some non-ASCII characters only work in native Mac apps. Run
`brontes-lab session destroy "$SESSION_ID"` to end viewing. This closes SSH.
The simulator remains running. If the Mac sleeps, destroy the session and reopen it.

## Build a trusted commit

From the repository root, send a reviewed commit over the same pinned connection.

```sh
brontes-lab macos build --revision "$(git rev-parse HEAD)" --project App.xcodeproj --scheme App
```

This sends the Git archive, up to 64 MiB compressed, including tracked files
outside the project folder. Check for private data before running it. Submodule
contents and untracked dependencies stay local. This mode does not run
`flutter pub get` or `pod install`. Use a prepared workspace for those projects. Brontes creates a temporary
directory for sources and derived data and removes it on shell exit. This
does not isolate build scripts from the Mac account. Use only trusted sources.

## Disconnect

In the original Mac terminal, run the following while the daemon is active.

```zsh
tailscale --socket="$sock" logout
kill "$daemon"
```

Verify removal in the tailnet admin console. Revoke any unused auth key.
If the VM sleeps, check the daemon before reconnecting. A new enrollment
requires a fresh key and node ID. Never reuse an address as proof of identity.
