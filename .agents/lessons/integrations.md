---
read_when: changing agent registration, telemetry, CLI startup, remote diagnostics or CI and release jobs
paths:
  - "packages/agent-installers/**"
  - "packages/cli/src/*mcp*.ts"
  - "packages/cli/src/telemetry.ts"
  - "packages/cli/src/commands/macos.ts"
  - "packages/cli/test/telemetry*"
  - ".github/workflows/**"
---

# Integrations

- Verify the expected server entry before skipping an install. Keep detection of user-managed sections separate from ownership checks so repair preserves other entries.
  [PR #6](https://github.com/pickforge/brontes/pull/6#discussion_r3523338765) [PR #6](https://github.com/pickforge/brontes/pull/6#discussion_r3523377510) _Enforced:_ review
- Keep telemetry integrations explicit. Default collectors can attach console output or host details even when the exception message is clean.
  [PR #11](https://github.com/pickforge/brontes/pull/11#discussion_r3544507832) _Enforced:_ telemetry-collectors
- Initialize telemetry before dynamic server imports so startup failures are reported. Preserve strict rejection handling so enabling telemetry cannot turn a crash into a successful exit.
  [PR #11](https://github.com/pickforge/brontes/pull/11#discussion_r3544507835) [PR #11](https://github.com/pickforge/brontes/pull/11#discussion_r3544835619) _Enforced:_ review
- Pass release inputs through environment variables and quote them in shell commands. Direct interpolation can make a tag part of the script.
  [PR #1](https://github.com/pickforge/brontes/pull/1#discussion_r3482783167) _Enforced:_ review
- Keep coverage artifacts available after a failed gate. Report optional source map upload failures without blocking publication of verified artifacts.
  [PR #7](https://github.com/pickforge/brontes/pull/7#discussion_r3525656407) [PR #11](https://github.com/pickforge/brontes/pull/11#discussion_r3544835627) _Enforced:_ review
- Delimit remote diagnostic output before parsing it. Shell startup files can print a banner even without a terminal. Test that the parser ignores the banner and keeps it out of the report.
  [Issue #676](https://github.com/pickforge/brontes/issues/676) _Enforced:_ test
- Close the socket yourself when an HTTP answer can come before the upload ends, and keep the server reading until then. Node marks the request as done, so `request.destroy()` does nothing, and an unread upload hides that the other side hung up.
  _PR review · 2026-12-28_ _Enforced:_ test
- Point a user service at the installed command, not at `process.argv[1]`. An update moves the program to another folder.
  _Session review · 2026-12-28_ _Enforced:_ review
