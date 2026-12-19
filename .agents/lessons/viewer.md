---
read_when: changing native viewer or Remote Hub layout, hover, stack order or takeover
paths:
  - "crates/pickforge-viewer/**"
  - "packages/cli/src/viewer/**"
  - "packages/cli/src/remote/**"
  - "packages/cli/test/*viewer*"
---

# Native viewer

- Queue timeout and cancellation placement with other host actions. Recheck pending takeover requests inside the queue. A stale collapse can hide a newer request.
  _Session review · 2026-10-31_ _Enforced:_ review
- Keep window order and `stackedAt` in sync. Repeated collapse must preserve both. Test delayed placements and unequal card heights with the pointer on a visible strip.
  _Session review · 2026-10-31_ _Enforced:_ review
- Require movement away from the pointer entry position before starting hover. Moving a window under a stationary pointer can synthesize a motion event and restart the animation.
  _Session review · 2026-10-31_ _Enforced:_ review
- Check the session label with an attention banner on a collapsed viewer. Include a name that needs a fallback font. Users must still identify the active session.
  _Session review · 2026-10-28_ _Enforced:_ review
- Keep a key the viewer consumes during control, such as the paste shortcut, consumed until its release. Track it by physical key, because a modifier change during repeat must not forward it to the session.
  _Session review · 2026-12-17_ _Enforced:_ review
- Gate a session display event on control only through the X event stream. Send a grant marker on the session display and accept only events ordered after it. A late event from before the grant must not pass.
  _Session review · 2026-12-18_ _Enforced:_ review
- Key per-grant state on `Controller::grant_started`, not the lease id. A grant after an expiry keeps its id but is a new grant. Reset that state on every control end, including `end_session`, `close` and `quit`, which skip `control_changed`.
  _Session review · 2026-12-18_ _Enforced:_ review
- Keep a worker slot busy until the event loop handles its result. A `JoinHandle::is_finished` check lets a newer job start before the older result arrives.
  _Session review · 2026-12-18_ _Enforced:_ review
- Check Remote Hub toolbars at 360 and 390 px in both control states. Let the session label shrink with `min-width: 0` and keep the actions fixed, so the page never scrolls sideways.
  _PR #653 · 2026-12-19_ _Enforced:_ review
