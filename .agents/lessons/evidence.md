---
read_when: changing evidence, UI trees, captured actions, reports or redaction
paths:
  - "**/*evidence*"
  - "**/evidence/**"
  - "**/*redact*"
  - "**/*ui-tree*"
  - "packages/cli/src/commands/desktop.ts"
  - "packages/mcp-server/src/tools/desktop.ts"
  - "crates/pickforge-cli/assets/skills/**"
  - "dive/**"
---

# Evidence

- Redact decoded labels before quoting or truncating them. Cover complete authorization values across schemes, escaped quotes and angle brackets. Cutting first can expose a prefix.
  [PR #2](https://github.com/pickforge/brontes/pull/2#discussion_r3493102627) [PR #1](https://github.com/pickforge/brontes/pull/1#discussion_r3482783172) _Session review · 2026-10-28_ [PR #686](https://github.com/pickforge/brontes/pull/686) _Enforced:_ review, cut-before-redact
- Check nested JSON in prefixed logs as well as standalone files. Keep unrelated number literals, XML structure and boolean UI flags intact. Parse the stored result in tests.
  _Session review · 2026-10-28_ _Enforced:_ review
- Enforce `MAX_TEXT_ARTIFACT_BYTES` on input and stored text. Redaction can expand short values beyond the limit.
  _Session review · 2026-10-28_ _Enforced:_ review
- Omit unobserved capture fields so the recorder supplies `unknown`. Keep timestamps for unavailable artifacts in both reports. Strip terminal controls from report fields read from disk.
  _Session review · 2026-10-28_ _Enforced:_ review
- Route desktop input through `inputWithEvidence` so refusals are recorded too. Check `INTERACTION_TOOLS` when adding actions that can establish an outcome.
  _Session review · 2026-10-28_ _Enforced:_ review
- Request `capture: "both"` when waiting against the before image. A timeout can mean a late redraw. Check the screen before repeating an action.
  _Session review · 2026-10-28_ _Enforced:_ review
- Before screen data goes to a cloud model, check every route it takes: labels, background tabs, history, session memory, steering text, clipboard and the exact captured pixels. A gate on the active window alone lets older or neighbouring data through.
  [PR #686](https://github.com/pickforge/brontes/pull/686) _Session review · 2026-12-21_ _Enforced:_ review
- Count "back" as a way to the screen. Chromium fills text fields again when a page is reopened from history, and the new document has none of the state an extension kept in the old one. Empty the field on `pagehide`, and keep the guard for the whole session.
  _Session review · 2026-12-29_ _Enforced:_ secret-fill.test.ts
- In a pair of lock and flag, look at the lock first, on both sides. A capture that read the flag first could pass between the moment another capture removed it and the moment the fill wrote it again.
  _Session review · 2026-12-29_ _Enforced:_ review
