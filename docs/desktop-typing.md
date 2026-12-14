# Desktop text typing internals

Desktop text input prepares stable key bindings on the session's owned Linux Xvfb before
running the literal `xdotool type --delay 50 -- TEXT` command. Preparation and dispatch
share the agent permit and 60-second budget. Only empty-auth local sockets are supported.
Session, process start identity, UID, display lock, and socket ownership are checked (not
cryptographic peer authentication).

The bounded X11 client reads modifier, core, and XKB maps and plans bindings before
grabbing the server. Under a server grab capped at 250 ms (including sync replies), it
rereads the maps and reuses the plan only if every reply is byte-identical apart from its
sequence number; otherwise it replans under the grab. On grab timeout, preparation retries
on a fresh connection up to three total attempts, with a 3-second cap on connection setup
inside the shared budget. Parsing enforces fixed byte, packet, and component limits against
the absolute deadline. Typing never holds the server grab: after ungrabbing, the connection
stays open as a passive action-scoped anchor (keeping the original deadline and sending no
requests) until dispatch settles.

Only empty non-modifier keycodes are allocated (highest first, reserving the minimum code
for `desktop_key`), sized from the live map. Usable legacy, group, and case mappings are
reused. New text/case levels repeat across two explicit groups and verify via XKB lookup,
including the pinned newer client's final-entry exclusion. No sacrificial key is injected.
If setup or verification fails, nothing is typed; partial bindings remain allocated rather
than risking queued-event corruption by restoring or recycling them.

Lookup compatibility is checked for `xdotool` 3.20160805.1 and 4.20260303.1; unknown
versions fail closed. Version strings select the pinned model and do not attest to
downstream patches. Input is not normalized; invalid UTF-16, NUL bytes, and strings over
65,536 UTF-16 units fail without echoing input.

The passive anchor bridges preparation and `xdotool` startup so a cold Xvfb display does
not reset between them. Bindings persist for that server generation unless another client
alters them; if Xvfb resets after its last client disconnects, the next call re-preflights
the live map.

Anchor EOF, parser or traffic errors, timeout, or lost process identity signal loss of the
guarantee (not proof Xvfb died). Before dispatch, this refuses to send; during dispatch,
it terminates the owned process group and reports possible partial input even if exit `0`
races with cancellation. Cancellation cannot retract delivered input, pair socket health
atomically with child startup, or block every late event. Commands are never replayed, and
errors never echo input text, abort reasons, or server payloads.

This removes Pickforge's transient mapping mechanism, not every delivery race. Shared
clients (including `x11vnc`) can add or remove mappings. Core empty-key allocation is a
managed virtual-keyboard policy, not a guarantee that custom layouts stay untouched. Real
application verification is separate from fake-server unit tests.
