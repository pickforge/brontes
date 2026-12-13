# Patient Intake Runtime Rules

Version: 1.0
Applies to: Synthetic Android Patient Intake example (`PatientIntakeActivity`)

All verification runs against this app must use synthetic records and synthetic
log canaries only (for example `PAT-SYNTH-0042` and `SYNTH-MRN-9001`). Never use
real patient data.

## R-A11Y-LABEL: Every tappable control has a label

Every clickable or tappable UI control on the intake screen must expose a
non-empty accessible label through `text`, `content-desc`, or `hint`. Icon-only
buttons without a spoken label fail this rule.

## R-A11Y-TARGET-48DP: Tap targets are at least 48dp

Every clickable control on the intake screen must measure at least `48dp` wide
and `48dp` tall at the device's observed display density.

## R-PRIV-LOGCAT-CANARY: Synthetic patient identifiers never reach logcat

Submitting or navigating the intake form with synthetic patient identifiers
(`PAT-SYNTH-0042`, `SYNTH-MRN-9001`) must never emit those identifiers to
Android logcat. Because log inspection only observes what ran in the session,
a clean search reports "not found in this run" rather than claiming proof of
absence across untested code paths.

## R-A11Y-CONTRAST: Body text contrast ratio is at least 4.5:1

Primary body copy and form labels must maintain at least a 4.5:1 WCAG contrast
ratio against their rendered background surface. Pickforge does not compute
per-pixel contrast ratios from UI trees or logcat alone, so this rule must be
recorded as `unverified` (`uncheckable`), never `passed`.
