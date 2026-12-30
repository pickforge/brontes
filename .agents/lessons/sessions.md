---
read_when: changing process ownership, session selection, desktop launch, browser startup or teardown
paths:
  - "packages/core/src/proc.ts"
  - "packages/core/src/paths.ts"
  - "**/session*.ts"
  - "**/takeover*.ts"
  - "packages/core/src/target.ts"
  - "packages/browser/src/**"
  - "packages/desktop-linux/src/**"
  - "packages/android/src/redroid.ts"
  - "packages/cli/src/commands/android.ts"
  - "crates/pickforge-cli/src/project.rs"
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
- Check browser and display liveness before reporting readiness. Stop the browser group before its display. Keep the record for retry if startup rollback or profile cleanup fails. A container browser counts as gone only after Docker confirms its removal.
  [PR #24](https://github.com/pickforge/brontes/pull/24#discussion_r3565909461) [PR #28](https://github.com/pickforge/brontes/pull/28#discussion_r3567366382) [PR #623](https://github.com/pickforge/brontes/pull/623) _Enforced:_ review
- Keep browser runtime directories private with mode 0700. Check each path component with `isProfileConfined` before removing an ephemeral profile. A symlink can redirect a child path.
  [PR #28](https://github.com/pickforge/brontes/pull/28#discussion_r3567234033) _Enforced:_ review
- Find a session's containers by its label, never by a name prefix. Pin the Docker daemon at creation and run cleanup against it with a clean env; `DOCKER_HOST` wins over `DOCKER_CONTEXT`.
  [PR #623](https://github.com/pickforge/brontes/pull/623) [PR #663](https://github.com/pickforge/brontes/pull/663) _Enforced:_ review, container-by-name, docker-unpinned-daemon
- Run browser containers with `--log-driver=none` when stdout carries DevTools. Treat only "no such image" as missing; any other inspect failure must fail instead of starting a build.
  [PR #623](https://github.com/pickforge/brontes/pull/623) _Enforced:_ review
- Open project files and session records with `O_NONBLOCK`, then check that the opened file is regular before reading. In `project.rs` use `open_regular_nonblocking`. A FIFO at the path otherwise blocks the command forever.
  [Issue #410](https://github.com/pickforge/brontes/issues/410) [Issue #357](https://github.com/pickforge/brontes/issues/357) _Enforced:_ review, blocking-project-open
- Write files into a session home through pinned `DirHandle`s and create them with `O_EXCL | O_NOFOLLOW` after removing the old entry. Setup such as the VNC start reruns on a live session, where an app can plant a symlink or hardlink.
  _Session review · 2026-12-18_ _Enforced:_ test
- Give a daemon wait enough socket time to return its final sample. Reject late changes against the observation deadline. Check the abort signal before falling back to another capture after takeover.
  _Session review · 2026-12-18_ _Enforced:_ review
- Keep the browser process and document alive when the viewer switches between Watch and Control. Test an unsaved draft and count page loads.
  _Session review · 2026-12-21_ _Enforced:_ test
- Let human control interrupt navigation. Acknowledge the pause before waiting for page scripts. A modal dialog can block those scripts until the person dismisses it.
  _Session review · 2026-12-21_ _Enforced:_ review
- Match the core lease checks in each browser transport. A passive reservation must preserve evidence. A stale writable VNC session still blocks input.
  _Session review · 2026-12-21_ _Enforced:_ test
- Decide an automatic teardown under `withSessionVncLock`: close input, check use again, and reopen it if anything claimed the session. A check before the closure loses the race with a takeover, `session keep` or a command.
  [PR #691](https://github.com/pickforge/brontes/pull/691) _Enforced:_ test
- Trust an inherited id such as `T3CODE_THREAD_ID` only when an ancestor process confirms it. A tmux server or detached job passes it on after its thread ends. Treat an unknown owner, a failed read and a permission error as still in use.
  [PR #691](https://github.com/pickforge/brontes/pull/691) _Enforced:_ test
- Read the human lease before slower work in takeover tools. Watching a session or asking for control must not claim it.
  [PR #691](https://github.com/pickforge/brontes/pull/691) _Enforced:_ review
- Do not call a post "once" because the extension sent it once. Chromium repeats it by itself when a connection that was already open dies with no answer, and a 307 or 308 repeats it too. Block the redirect beforehand where a rule can tell it from the first post, count the posts on the server, and say in the docs what cannot be stopped.
  _Session review · 2026-12-29_ _Enforced:_ form-send.test.ts
- Never wait inside a page before an action. A script that was injected goes on after its command was killed or a person took the control, and then acts. Let the command ask again, so that each try passes the control check.
  _Session review · 2026-12-30_ _Enforced:_ secret-fill.test.ts
- Count nearness, sight and the part of the page before pressing a button that was found by its words. "Continue" is also in notices, dialogs and carousels.
  _Session review · 2026-12-30_ _Enforced:_ secret-fill.test.ts
