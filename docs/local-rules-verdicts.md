# Local Rules to Verdicts (`rules in, verdicts out`)

Pickforge lets an agent read plain-Markdown product or compliance rules from a
local file (or a knowledge-context MCP server), verify them against real
runtime artifacts, and attach structured `ruleResults` directly to a schema v4
evidence run.

Rules stay **plain Markdown** — Pickforge does not introduce a policy DSL or
require rewriting existing docs into a custom schema.

## Workflow (`pickforge-rules` skill)

`pickforge init` installs the `pickforge-rules` skill alongside the Android and
Flutter packs. The skill maps every rule in scope to one of four explicit
verification methods:

| Method | Runtime check | Verdict discipline |
| --- | --- | --- |
| `tree-check` | Inspect captured UI semantics (`android-ui-tree` / `devtools-accessibility`) with `analyzeUiTreeAccessibility` and observed display `density`. | `passed` or `failed` with linked tree artifact; `unverified` if tree or density is missing. |
| `log-search` | Inspect captured logs (`android-logcat` / `devtools-console`) for forbidden synthetic canaries. | `failed` if any canary matches; `passed` **must** state `"not found in this run"` (never proof of absence). |
| `screenshot-review` | Visual review of a captured screenshot artifact. | `passed` or `failed` with linked screenshot artifact. |
| `uncheckable` | Any rule Pickforge cannot check from captured runtime artifacts (e.g., per-pixel contrast ratio or server-side retention). | **Always `unverified`** — `pickforge evidence record` rejects `passed` or `failed` on `uncheckable` rules. |

## Schema v4 `ruleResults` contract

Each entry in `ruleResults` (optional on schema v4 `pickforge evidence record`
input) records:

- `id` and `title`: rule identifier and name from the Markdown source.
- `source` and `version`: rule file path/URI and document version or commit.
- `method`: `tree-check`, `log-search`, `screenshot-review`, or `uncheckable`.
- `status`: `passed`, `failed`, or `unverified`.
- `scope`: screen, component, or flow exercised in the run.
- `phase` (optional): `before`, `after`, or `step:<label>` (defaults to deriving
  device state from the matching capture phase).
- `deviceState` (optional): explicit device state summary; when omitted,
  `pickforge evidence record` automatically fills it from the matching phase's
  `capture.observed` fields (or `"unknown"`).
- `evidence`: list of artifact labels captured in the same run. `pickforge
  evidence record` resolves each label to its stored
  `{ phase, artifactIndex, label, path, status }` artifact link — where
  `artifactIndex` is the zero-based slot index in that phase's full `artifacts`
  array (including screenshots) — and rejects unknown or ambiguous labels.
  `passed` and `failed` verdicts must reference at least one captured artifact.
- `summary`: redacted verdict explanation (`pickforge evidence record` automatically attaches an output-only `findingNote` of `"not found in this run; log search is not proof of absence"` to passing `log-search` rules).

### Hard epistemic guardrails enforced by `pickforge evidence record`

1. **`uncheckable` is never `passed` or `failed`**: attempting to record
   `method: "uncheckable"` with `status: "passed"` or `status: "failed"` is
   rejected with an error.
2. **Log searches never claim proof of absence**: a `method: "log-search"` rule
   with `status: "passed"` must include `"not found in this run"` in its
   `summary`, and both the Rust `report.md` and TypeScript
   `renderRustEvidenceReport` render the explicit qualifier
   `not found in this run; log search is not proof of absence`.
3. **Verdicts stay grounded in real run artifacts**: `passed` and `failed`
   verdicts must link at least one artifact with `status: "captured"` in the
   same evidence run.
4. **Synthetic data only**: use synthetic records and synthetic log canaries
   (for example `PAT-SYNTH-0042`, `SYNTH-MRN-9001`), never real patient or
   production data.

## End-to-end example

See [`examples/local-rules-verdicts/`](../examples/local-rules-verdicts/README.md)
for a complete plain-Markdown rules file (`rules.md`), synthetic Android intake
screen with seeded failures, before/after captures, and the runnable
`verify-rules.mjs` script.
