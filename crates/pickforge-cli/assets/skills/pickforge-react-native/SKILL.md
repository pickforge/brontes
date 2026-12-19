---
name: pickforge-react-native
description: >-
  Inspect, fix, and verify React Native and Expo apps on Android with Brontes
  source mapping, Metro logs, and measured Unslop evidence recording.
---

<!-- pickforge-managed: pickforge-react-native -->

# Brontes React Native workflow

1. Protect pre-existing work before editing TSX, native modules, or Gradle files.
2. Drive the running APK in an isolated Brontes Android session (Redroid Tier 1
   for fast parallel checks, or AVD Tier 2 for Google APIs and foldables).
3. Emit `data-brontes-src` or stable `testID` metadata in dev builds to correlate
   Android accessibility nodes and Metro console/RedBox errors back to source lines.
4. Apply the minimal source fix, reload through Metro, re-run the affected Unslop
   matrix cells, and record the bounded v4 evidence envelope.
