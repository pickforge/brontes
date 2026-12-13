# Local Rules to Verdicts Example (`#353`)

This example demonstrates Pickforge's **rules in, verdicts out** workflow using
plain Markdown rules (`rules.md`), synthetic patient records only, and real
Pickforge evidence recording (`pickforge evidence record`).

## What is in this directory

- [`rules.md`](./rules.md) — plain Markdown rules (Version `1.0`), with no new
  policy language:
  - `R-A11Y-LABEL`: every tappable control has a label (`tree-check`)
  - `R-A11Y-TARGET-48DP`: tap targets are at least `48dp` (`tree-check`)
  - `R-PRIV-LOGCAT-CANARY`: synthetic patient identifiers never reach logcat (`log-search`)
  - `R-A11Y-CONTRAST`: body text contrast ratio is at least 4.5:1 (`uncheckable` -> always `unverified`)
- [`app/`](./app) — minimal Android intake activity (`PatientIntakeActivity.kt`
  and `activity_patient_intake.xml`) with seeded failures using synthetic
  canaries (`PAT-SYNTH-0042`, `SYNTH-MRN-9001`).
- [`fixtures/`](./fixtures) — synthetic `uiautomator dump` XML and Android
  logcat captures before and after fixing the seeded failures.
- [`verify-rules.mjs`](./verify-rules.mjs) — runs `@pickforge/lab-android`'s
  `analyzeUiTreeAccessibility` + synthetic log canary search and prints a schema
  v4 evidence envelope ready to pipe into `pickforge evidence record`.

## Run the example

Build the workspace once (`bun run build`), then pipe the presets into
`pickforge evidence record`:

```sh
# 1. Detect all three seeded failures (plus one uncheckable rule marked unverified)
node examples/local-rules-verdicts/verify-rules.mjs --preset seeded-failure \
  | pickforge evidence record --project-dir /path/to/initialized/project --input -

# 2. Fix one failure (remove synthetic canary from logcat) and verify the rerun
node examples/local-rules-verdicts/verify-rules.mjs --preset after-fixing-logcat \
  | pickforge evidence record --project-dir /path/to/initialized/project --input -

# 3. Fix all checkable failures; R-A11Y-CONTRAST stays unverified
node examples/local-rules-verdicts/verify-rules.mjs --preset after-fix \
  | pickforge evidence record --project-dir /path/to/initialized/project --input -
```

You can also pass live captures from an Android emulator:

```sh
node examples/local-rules-verdicts/verify-rules.mjs \
  --ui-tree /abs/path/to/ui-tree.xml \
  --logcat /abs/path/to/logcat.txt \
  --density 420
```
