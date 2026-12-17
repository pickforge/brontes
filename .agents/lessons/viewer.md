---
read_when: changing native viewer layout, hover, stack order or takeover
paths:
  - "crates/pickforge-viewer/**"
  - "packages/cli/src/viewer/**"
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
