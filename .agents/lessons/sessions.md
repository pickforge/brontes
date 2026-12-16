---
read_when: changing process ownership, session selection, desktop launch, browser startup or teardown
paths:
  - "packages/core/src/proc.ts"
  - "packages/core/src/paths.ts"
  - "**/session*.ts"
  - "packages/browser/src/**"
  - "packages/desktop-linux/src/**"
  - "packages/cli/src/commands/android.ts"
  - "crates/pickforge-cli/assets/skills/pickforge-flutter/**"
---

# Session ownership

- Require an explicit Android target when only other projects have active sessions. An implicit device can belong to another project.
  [PR #1](https://github.com/pickforge/brontes/pull/1#discussion_r3482783175) _Enforced:_ review
- Set `WAYLAND_DISPLAY` to the unavailable display in the isolated app environment. Unsetting it can select the host compositor. Keep the x11vnc exception local to its process.
  [PR #16](https://github.com/pickforge/brontes/pull/16#discussion_r3555818342) _Enforced:_ desktop-wayland
- Check the exit status of `desktop env` before evaluating its output and launching the app. An empty recipe can succeed and leave the host environment active.
  _Session review · 2026-10-28_ _Enforced:_ review
- Verify process start ticks before signaling a saved PID. Check the whole group for surviving children and threads, even when the leader is a zombie.
  [PR #6](https://github.com/pickforge/brontes/pull/6#discussion_r3523377513) [PR #26](https://github.com/pickforge/brontes/pull/26#discussion_r3567095628) _Enforced:_ review
- Check browser and display liveness before reporting readiness. Stop the browser group before its display. Keep the record for retry if startup rollback or profile cleanup fails.
  [PR #24](https://github.com/pickforge/brontes/pull/24#discussion_r3565909461) [PR #28](https://github.com/pickforge/brontes/pull/28#discussion_r3567366382) _Enforced:_ review
- Keep browser runtime directories private with mode 0700. Check each path component with `isProfileConfined` before removing an ephemeral profile. A symlink can redirect a child path.
  [PR #28](https://github.com/pickforge/brontes/pull/28#discussion_r3567234033) _Enforced:_ review
