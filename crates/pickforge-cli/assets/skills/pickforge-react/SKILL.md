---
name: pickforge-react
description: >-
  Inspect, fix, and verify React and Vite web apps with Brontes Unslop source
  mapping (`data-brontes-src`) and evidence recording.
---

<!-- pickforge-managed: pickforge-react -->

# Brontes React workflow

1. Protect pre-existing work before editing JSX, TypeScript, or styles.
2. In development builds, attach `data-brontes-src="<relative-file>:<line>"` to
   rendered elements (React 19 removed `_debugSource`) so Brontes maps DOM,
   accessibility, and visual defects directly to source lines.
3. Run the affected journey in an isolated Brontes lab browser session across
   light/dark, narrow mobile, and zoomed text states.
4. Fix the smallest source change, verify hot reload clears console errors and
   measured Unslop checks (contrast, overlap, overflow, token drift), and record
   the bounded v4 evidence envelope.
