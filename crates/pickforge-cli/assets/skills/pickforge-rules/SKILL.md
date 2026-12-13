---
name: pickforge-rules
description: >-
  Read plain-Markdown product or compliance rules, map each rule to a Pickforge
  UI-tree check, log search, screenshot review, or unverified verdict, and
  record rule results tied to runtime evidence.
---

<!-- pickforge-managed: pickforge-rules -->

# Pickforge local rules to verdicts workflow

Use this workflow when verifying a running app against rules written in a local
Markdown file (or returned as plain Markdown by a knowledge-context MCP server).
Rules stay plain Markdown — never invent a policy language or schema wrapper
for the rules file itself.

## 1. Read the Markdown rules and capture provenance

Before running the app, record for every rule in scope:
- Rule `id` and `title` directly from the Markdown file.
- `source`: the project-relative path (for example `rules.md`) or source URI.
- `version`: the rule document version, revision, or commit identifier.
- `scope`: the exact screen, flow, or user journey being tested.
- Synthetic test data only: never use real patient, customer, or production
  records. Use synthetic identifiers and log canaries (for example
  `PAT-SYNTH-0042` or `SYNTH-MRN-9001`).

## 2. Map every rule to one explicit check method

Classify each rule into exactly one method:

| Method | Use when | Required evidence | Verdict discipline |
| --- | --- | --- | --- |
| `tree-check` | Inspecting UI semantics, labels, roles, or touch-target bounds (`pickforge-lab android ui-tree --raw --out /absolute/path.xml` + `analyzeUiTreeAccessibility`, or DevTools accessibility tree). | Captured raw XML UI tree (`android-ui-tree` / `devtools-accessibility`) and observed `density` for `dp` calculations. | `passed` or `failed` with exact node findings; `unverified` if the tree or density is unavailable. |
| `log-search` | Checking runtime logs (`adb logcat` / `pickforge-lab android logcat` or `devtools-console`) for forbidden synthetic canaries or leaks. | Captured log artifact (`android-logcat` / `devtools-console`, redacted on storage/output). | `failed` if any canary matches; `passed` ONLY with `"not found in this run"` in the summary after searching the unredacted run-scoped stream from an observed run-start marker (never claim proof of absence); `unverified` if the start marker is missing or redaction could hide a canary. |
| `screenshot-review` | Visual layout, overlap, clipping, or rendered state inspected from a real screenshot (`pickforge-lab android screenshot` / `desktop screenshot`). | Captured screenshot artifact reviewed by the agent. | `passed` or `failed` citing what was visually observed. |
| `uncheckable` | Pickforge cannot verify the rule from available runtime artifacts (for example color contrast ratio without pixel sampling, encryption at rest, or server-side retention). | Optional supporting context; never fabricate artifacts. | ALWAYS `unverified` — NEVER mark an uncheckable rule `passed`. |

## 3. Standard Android rule checks

For the three core local rules on Android:
1. **Every tappable control has a label** (`tree-check`): capture the raw XML
   UI tree with `pickforge-lab android ui-tree --raw --out /absolute/path.xml`
   (the default compact text output omits the XML nodes that the analyzer parses).
   Check the command's `truncated` flag and confirm the XML closes cleanly
   (`</hierarchy>`); if truncated, retry with a higher `--max-chars` limit, and
   if the tree is still incomplete mark the rule `unverified` (never `passed`).
   Confirm from the captured XML that the target screen/package and its expected
   controls are actually rendered (not a loading placeholder, launcher, or
   unrelated screen with `clickableNodes: 0`); if the capture cannot establish
   that the scoped screen and expected controls are present, mark the tree rules
   `unverified` instead of passing them.
   Run `pickforge-lab android a11y-check /absolute/path.xml --density <dpi> --strict-labels --package <app-package> --json`
   (`heuristic:android-unlabeled-clickable`) on that saved XML file so foreign
   system or navigation-bar controls from other packages do not falsely fail
   app-scoped rules (and the check fails closed if the target package is absent
   from the capture). Link the same file as the evidence artifact, and pass the
   returned `sourceSha256` on that artifact when calling
   `pickforge evidence record` so the recorded verdict is bound to the exact
   bytes that were checked. Every clickable node in the scoped app screen must
   carry its own visible, non-control `text`, `content-desc`, or `hint`
   (invisible characters such as U+200B, blank Braille U+2800, and text on
   non-clickable child nodes do not pass).
2. **Tap targets are at least 48dp** (`tree-check`): record observed `density`
   from `wm density` and inspect `heuristic:android-small-touch-target` (using
   `dp = px * 160 / density`) from the same `pickforge-lab android a11y-check /absolute/path.xml --density <dpi> --strict-labels --package <app-package> --json`
   run on that complete, non-truncated raw XML tree after confirming the scoped
   screen and its expected controls are present. Any clickable node in the
   scoped app screen narrower or shorter than `48dp` fails the rule. If density,
   a complete tree, or the scoped screen is unavailable, mark the rule
   `unverified`.
3. **Synthetic patient identifiers never reach logcat** (`log-search`): scope
   logcat to the current run before driving the action by emitting an observable
   unique run-start marker (for example, optionally clearing with
   `pickforge-lab android logcat --clear` and then always writing
   `adb shell log -t PickforgeRulesStart "<unique-run-id>"` before exercising
   the flow). Capture the log stream with a large enough window so that exact
   marker appears **exactly once**, discard all lines at or before that marker,
   and **stop at the next `PickforgeRulesStart` run-start marker** (if another
   run starts later in the same log capture) so a later run's canary or save
   event can never decide the current run; if the current run's marker is
   missing (evicted or omitted) or appears more than once, mark the rule
   `unverified` (never `passed`). Because `pickforge-lab android logcat` redacts
   secrets before returning output (for example turning `token=PAT-SYNTH-0042`
   into `token=[REDACTED]`), search only the unredacted slice between the
   current run's start marker and the next run-start marker (or end of log) for
   the known synthetic canaries **before** redaction while keeping redaction
   enabled for any output or stored evidence artifact (`pickforge evidence record`
   always redacts ingested text files before storing them). Save the run-scoped
   logcat stream to a file, compute its SHA-256 digest
   (`sha256sum /absolute/path/logcat.txt`) and search those exact bytes, then
   pass that `sourceSha256` on the `android-logcat` artifact in
   `pickforge evidence record` so the recorded verdict is bound to the exact log
   bytes checked. If only redacted log text is available and it cannot confirm
   whether a canary appeared before masking (for example `[REDACTED]` appears in
   the run-scoped interval), mark the rule `unverified`. Before marking a
   log-search rule `passed`, confirm positive evidence inside that same bounded
   interval (after the current run's start marker and before any next run-start
   marker) that the scoped action or flow actually completed (for example, an
   app submission/save log event or paired post-action state inside the
   interval); if only the run-start marker is present with no completion
   evidence before the next run-start marker, mark the rule `unverified` (never
   `passed`), and keep both the run-start marker and the completion evidence in
   the recorded log. If any canary matches inside that bounded interval, mark
   `failed`; if none match across the confirmed unredacted interval after the
   flow completed, mark `passed` and state `"not found in this run"` (never
   claim proof of absence across untested code paths).

## 4. Fix and re-verify

When a seeded or discovered failure is fixed:
1. Make the smallest source-only fix, rebuild/reinstall the app, and rerun the
   exact same scenario in the same device state.
2. Capture fresh artifacts and record a new evidence run so both the failing run
   and the passing rerun keep full provenance and artifact links.

## 5. Record rule verdicts with `pickforge evidence record`

Pass `ruleResults` inside the schema v4 evidence envelope:

```sh
pickforge evidence record --project-dir "$PWD" --input - <<'JSON'
{
  "schemaVersion": 4,
  "scenario": "Patient intake rules check",
  "outcome": "failed",
  "before": {
    "summary": "Captured patient intake screen and run-scoped logcat after exercising the save flow.",
    "capture": {
      "capturedAt": "2026-10-28T16:00:00Z",
      "appBuild": "0.1.0-debug",
      "observed": { "density": 420, "fontScale": 1.0, "darkMode": false, "locale": "en-US" }
    },
    "observations": [],
    "artifacts": [
      { "kind": "tree", "origin": "android-ui-tree", "label": "Intake UI tree", "source": "/abs/ui-tree.xml", "sourceSha256": "<sourceSha256 from pickforge-lab android a11y-check>", "capturedAt": "2026-10-28T16:00:00Z" },
      { "kind": "log", "origin": "android-logcat", "label": "Intake logcat", "source": "/abs/logcat.txt", "sourceSha256": "<sha256 of the searched logcat file>", "capturedAt": "2026-10-28T16:00:01Z" }
    ]
  },
  "after": { "summary": "Completed intake rules pass.", "observations": [], "artifacts": [] },
  "sourceChanges": [],
  "checks": [],
  "ruleResults": [
    {
      "id": "R-A11Y-LABEL",
      "title": "Every tappable control has a label",
      "source": "rules.md",
      "version": "1.0",
      "method": "tree-check",
      "status": "failed",
      "scope": "PatientIntakeActivity intake form",
      "phase": "before",
      "evidence": ["Intake UI tree"],
      "summary": "Unlabeled clickable ImageButton btn_quick_note has empty text, content-desc, and hint."
    },
    {
      "id": "R-PRIV-LOGCAT-CANARY",
      "title": "Synthetic patient identifiers never reach logcat",
      "source": "rules.md",
      "version": "1.0",
      "method": "log-search",
      "status": "passed",
      "scope": "PatientIntakeActivity submit flow",
      "phase": "before",
      "evidence": ["Intake logcat"],
      "summary": "Intake save completed after the run-start marker; synthetic canary SYNTH-MRN-9001 was not found in this run."
    },
    {
      "id": "R-A11Y-CONTRAST",
      "title": "Text contrast ratio is at least 4.5:1",
      "source": "rules.md",
      "version": "1.0",
      "method": "uncheckable",
      "status": "unverified",
      "scope": "PatientIntakeActivity intake form",
      "phase": "before",
      "evidence": [],
      "summary": "Pickforge UI tree cannot measure rendered foreground/background color contrast; verify with Android Accessibility Scanner or ATF."
    }
  ],
  "limitations": []
}
JSON
```
