# Android Accessibility Heuristics

Pickforge's compact Android UI tree (`android_get_ui_tree`, `compactUiTree`, and
`analyzeUiTreeAccessibility`) runs two **heuristic** checks over a `uiautomator dump`
hierarchy so agents catch common touch-target and label defects during inspection.

## What Pickforge checks (heuristic only)

| Check name | What it flags | When it reports `unknown` |
| --- | --- | --- |
| `heuristic:android-small-touch-target` | Any `clickable="true"` node narrower or shorter than `48dp` (`dp = px * 160 / density`). | Screen density (`wm density`) is unavailable, the dump has no nodes, or clickable nodes lack parseable bounds and no smaller target was found. |
| `heuristic:android-unlabeled-clickable` | Any `clickable="true"` node without non-empty `text`, `content-desc`, or `hint` on itself or its non-clickable descendants. Nested clickable descendants are checked independently and do not label an outer container. | The dump has no nodes. |

Findings always set `heuristic: true` and use `heuristic:android-*` check names, never
Google's Accessibility Test Framework (ATF) names.

## What Pickforge cannot check (`unknown`)

A `uiautomator` XML dump does not expose rendered pixels, font metrics, clipping regions,
or z-order occlusion. Pickforge never marks these checks as passing; they always report
`unknown`:

- `heuristic:android-clipping` (`unknown`): text truncation and view clipping require
  visual inspection or instrumentation.
- `heuristic:android-overlap` (`unknown`): visual overlap or occlusion requires visual
  inspection or instrumentation.
- `heuristic:android-contrast` (`unknown`): foreground/background contrast cannot be
  computed from a UI tree alone.

## Full accessibility coverage: use Google's Accessibility Test Framework (ATF)

These heuristics are an early signal during agent runs, not a full accessibility audit.
For full native Android coverage (contrast, rendered touch targets, traversal order,
duplicate descriptions, editable labels), run **Google's Accessibility Test Framework
(ATF)** in instrumentation tests (`AccessibilityChecks.enable()` in Espresso, Compose
testing integration, or Android Accessibility Scanner on device).

> **Note on axe (`axe-core` / DevTools axe):** axe covers **web content only** (HTML/DOM
> pages and WebViews), not native Android Views, Jetpack Compose semantics, or Flutter
> Android semantics. Use ATF for native Android and axe for web content.

## Recording heuristic checks in evidence (`#352`)

`analyzeUiTreeAccessibility` and `compactUiTree(..., { accessibility: true })` emit a
`checks` array compatible with Pickforge schema v4 evidence (`name`, `status` in
`passed` | `failed` | `unknown`, `summary`, optional `step`):

```ts
import {
  analyzeUiTreeAccessibility,
  toAndroidAccessibilityEvidenceChecks,
} from "@pickforge/lab-android";

const report = analyzeUiTreeAccessibility(xml, { density: 420 });
const checks = toAndroidAccessibilityEvidenceChecks(report, { step: "checkout" });
```

Pass those entries directly into an evidence document's `checks` array;
`heuristic:android-clipping`, `heuristic:android-overlap`, and
`heuristic:android-contrast` stay `"unknown"` in both `evidence.json` and `report.md`.
