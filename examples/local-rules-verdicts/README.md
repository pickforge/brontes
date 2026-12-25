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

  Write each rule as an unindented `## <id>: <title>`, and `Version:` as its own
  paragraph. The script stops with an error on underlined headings, HTML blocks,
  `<!--`, unclosed code fences, and fences or rule headings that are indented or
  inside a list or quote.
- [`settings.gradle.kts`](./settings.gradle.kts), [`build.gradle.kts`](./build.gradle.kts),
  [`gradle.properties`](./gradle.properties), and [`app/`](./app) — minimal
  buildable Android intake app (`dev.pickforge.examples.intake`,
  `PatientIntakeActivity.kt`, `activity_patient_intake.xml`,
  `AndroidManifest.xml`) with seeded failures using synthetic canaries
  (`PAT-SYNTH-0042`, `SYNTH-MRN-9001`).
- [`fixtures/`](./fixtures) — synthetic `uiautomator dump` XML and Android
  logcat captures before and after fixing the seeded failures.
- [`verify-rules.mjs`](./verify-rules.mjs) — runs `@pickforge/lab-android`'s
  `analyzeUiTreeAccessibility` + synthetic log canary search and prints a schema
  v4 evidence envelope ready to pipe into `pickforge evidence record`.

## Build, run, fix, and rerun on an Android emulator

With the Android SDK, Google's `android` CLI on `PATH` (required by `pickforge init --pack android`), Gradle, `adb`, and an Android emulator available:

```sh
# 1. Build the workspace + Rust CLI and initialize Pickforge for this Android example project
bun run build
cargo build -p pickforge-brontes --bin pickforge
export PICKFORGE_BIN="$PWD/target/debug/pickforge"
"$PICKFORGE_BIN" init --project-dir examples/local-rules-verdicts --pack android

# 2. Build and install the debug APK with seeded failures
(cd examples/local-rules-verdicts && gradle :app:assembleDebug)
adb install -r examples/local-rules-verdicts/app/build/outputs/apk/debug/app-debug.apk

# 3. Capture into a private temporary directory, clear logcat, emit a unique run-start marker, launch the intake screen, and tap "Save intake"
TMP_CAPTURE="$(mktemp -d)"
chmod 700 "$TMP_CAPTURE"
RUN_MARKER="intake-run-$(date -u +%Y%m%dT%H%M%SZ)-$$"
adb logcat -c
adb shell log -t PickforgeRulesStart "$RUN_MARKER"
adb shell am start -n dev.pickforge.examples.intake/.PatientIntakeActivity
adb shell uiautomator dump /sdcard/intake-ui.xml
adb exec-out cat /sdcard/intake-ui.xml > "$TMP_CAPTURE/intake-ui.xml"
adb shell rm -f /sdcard/intake-ui.xml
# Tap the "Save intake" button on the emulator (or via Pickforge Android tap), then capture the raw logcat buffer
# (verify-rules.mjs searches the raw run-scoped stream before pickforge evidence record redacts it for storage):
adb logcat -d -v threadtime > "$TMP_CAPTURE/intake-logcat.txt"
DENSITY="$(adb shell wm density | awk '/Override density|Physical density/{d=$NF} END{print d}')"

# 4. Evaluate rules.md against the live captures, record redacted evidence, and remove the raw capture directory
node examples/local-rules-verdicts/verify-rules.mjs \
  --ui-tree "$TMP_CAPTURE/intake-ui.xml" \
  --logcat "$TMP_CAPTURE/intake-logcat.txt" \
  --log-marker "$RUN_MARKER" \
  --density "$DENSITY" \
  --app-build examples-intake-0.1.0-debug \
  | "$PICKFORGE_BIN" evidence record --project-dir examples/local-rules-verdicts --input -
rm -rf "$TMP_CAPTURE"
```

To verify a fix and rerun:

1. In `app/src/main/res/layout/activity_patient_intake.xml`, add
   `android:contentDescription="Add clinical note"` to `btn_quick_note` and raise
   `android:layout_width` / `android:layout_height` from `36dp` to `56dp`
   (leaving room for pixel rounding above the 48dp minimum across densities).
2. In `app/src/main/java/dev/pickforge/examples/intake/PatientIntakeActivity.kt`,
   replace the canary log line in `onSaveIntake` with
   `Log.i(TAG, "Saved intake record status=ok")`.
3. Rebuild and reinstall the APK, then repeat both steps 3 and 4 above with a
   fresh `RUN_MARKER` (`adb shell log -t PickforgeRulesStart "$RUN_MARKER"`) and
   a fresh private `$TMP_CAPTURE` directory (removing `$TMP_CAPTURE` after
   recording). The three checkable rules now pass while `R-A11Y-CONTRAST` stays
   `unverified`.

## Replay saved fixtures (no emulator required)

Build the JavaScript packages and the Rust `pickforge` CLI once, point
`PICKFORGE_BIN` at the built binary so both initialization and recording use
the same recorder, initialize a base project receipt for the example directory
(no Android SDK or emulator needed), then pipe the presets into
`"$PICKFORGE_BIN" evidence record`:

```sh
# 0. Build the workspace + Rust CLI and initialize the example project once
bun run build
cargo build -p pickforge-brontes --bin pickforge
export PICKFORGE_BIN="$PWD/target/debug/pickforge"
"$PICKFORGE_BIN" init --pack base --harness codex --project-dir examples/local-rules-verdicts

# 1. Detect all three seeded failures (plus one uncheckable rule marked unverified)
node examples/local-rules-verdicts/verify-rules.mjs --preset seeded-failure \
  | "$PICKFORGE_BIN" evidence record --project-dir examples/local-rules-verdicts --input -

# 2. Fix one failure (remove synthetic canary from logcat) and verify the rerun
node examples/local-rules-verdicts/verify-rules.mjs --preset after-fixing-logcat \
  | "$PICKFORGE_BIN" evidence record --project-dir examples/local-rules-verdicts --input -

# 3. Fix all checkable failures; R-A11Y-CONTRAST stays unverified
node examples/local-rules-verdicts/verify-rules.mjs --preset after-fix \
  | "$PICKFORGE_BIN" evidence record --project-dir examples/local-rules-verdicts --input -
```
