# Signing and notarization policy

This document states the current release signing behavior. `scripts/smoke/macos-asset-policy.sh`
enforces it in CI and fails the macOS candidate smoke if the binary drifts in either
direction.

## macOS (`pickforge-macos-arm64`)

- **Ad-hoc signed, not notarized, no Developer ID.** The ad-hoc signature is re-applied
  after `strip` because stripping invalidates it and Apple silicon refuses unsigned arm64
  Mach-O binaries. The smoke verifies `codesign --verify --strict` and executes the binary.
- **Integrity:** verified via the published `.sha256` file and npm provenance, not Apple
  notarization. `scripts/install.sh` checks the SHA-256 before installing.
- **User experience:** `curl` or `wget` installs carry no quarantine attribute and run
  directly. Browser downloads are quarantined by Gatekeeper: verify the `.sha256` file,
  then run `xattr -d com.apple.quarantine ./pickforge-macos-arm64`.
- **Rationale:** Developer ID signing and notarization require a paid Apple Developer
  account, certificate distribution, and CI secrets. Deferring this is an explicit cost
  decision for the 0.4, 0.5.0, 0.6.0, and 0.7 trains.

## Decision for 0.4.0, 0.5.0, 0.6.0, and 0.7.x

Continue shipping ad-hoc signed, un-notarized macOS binaries with SHA-256 checksums and
npm provenance through 0.7.1. Revisit before advertising macOS as a full installed app
rather than a verified CLI download.

Changing this policy requires updating three files in one PR: this document,
`scripts/smoke/macos-asset-policy.sh`, and `.github/workflows/candidate-artifacts.yml`.

## Linux (`pickforge-linux-x86_64`)

No OS signing scheme applies. Integrity comes from the published `.sha256` file checked by
`scripts/install.sh`.

## npm (`pickforge`)

Published from GitHub Actions via npm trusted publishing (OIDC) with `--provenance`. The
publish job verifies the SHA-256 of the exact tarball smoked in CI before uploading.
