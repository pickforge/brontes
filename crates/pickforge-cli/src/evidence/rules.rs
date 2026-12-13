//! Structured rule verdicts tied to plain-Markdown rule sources and run evidence (#353).

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use super::capture::{observed_summary, Capture};
use super::{
    bad, bounded_line, bounded_text, normalize_markdown, redact_secrets, Artifact, EvidenceError,
    Phase, Step, UNKNOWN,
};

pub(super) const MAX_RULE_RESULTS: usize = 64;
const MAX_RULE_EVIDENCE_LINKS: usize = 16;
const LOG_SEARCH_NOT_FOUND_PHRASE: &str = "not found in this run";
const LOG_SEARCH_FINDING_NOTE: &str = "not found in this run; log search is not proof of absence";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(super) enum RuleMethod {
    TreeCheck,
    LogSearch,
    ScreenshotReview,
    Uncheckable,
}

impl RuleMethod {
    fn name(self) -> &'static str {
        match self {
            Self::TreeCheck => "tree-check",
            Self::LogSearch => "log-search",
            Self::ScreenshotReview => "screenshot-review",
            Self::Uncheckable => "uncheckable",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum RuleStatus {
    Passed,
    Failed,
    Unverified,
}

impl RuleStatus {
    fn name(self) -> &'static str {
        match self {
            Self::Passed => "passed",
            Self::Failed => "failed",
            Self::Unverified => "unverified",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum PhaseRef {
    Before,
    Step(usize),
    After,
}

#[derive(Debug, Clone)]
pub(super) struct ResolvedRuleRefs {
    pub(super) phase: Option<PhaseRef>,
    pub(super) device_state_phase: Option<PhaseRef>,
    pub(super) artifacts: Vec<(PhaseRef, usize)>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RuleResultInput {
    pub(super) id: String,
    pub(super) title: String,
    pub(super) source: String,
    pub(super) version: String,
    pub(super) method: RuleMethod,
    pub(super) status: RuleStatus,
    pub(super) scope: String,
    #[serde(default)]
    pub(super) phase: Option<String>,
    #[serde(default)]
    pub(super) device_state: Option<String>,
    #[serde(default)]
    pub(super) evidence: Vec<String>,
    pub(super) summary: String,
    /// Pre-redaction resolved artifact indices and phase identity.
    #[serde(skip)]
    pub(super) resolved: Option<ResolvedRuleRefs>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RuleEvidenceLink {
    pub(super) label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) path: Option<String>,
    pub(super) status: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RuleResult {
    pub(super) id: String,
    pub(super) title: String,
    pub(super) source: String,
    pub(super) version: String,
    pub(super) method: RuleMethod,
    pub(super) status: RuleStatus,
    pub(super) scope: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) phase: Option<String>,
    pub(super) device_state: String,
    pub(super) evidence: Vec<RuleEvidenceLink>,
    pub(super) summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) finding_note: Option<&'static str>,
}

fn validate_rule_semantics(rule: &RuleResultInput) -> Result<(), EvidenceError> {
    if rule.method == RuleMethod::Uncheckable && rule.status != RuleStatus::Unverified {
        return bad("an uncheckable rule must be marked unverified, never passed or failed");
    }
    if rule.method == RuleMethod::LogSearch
        && rule.status == RuleStatus::Passed
        && !rule
            .summary
            .to_ascii_lowercase()
            .contains(LOG_SEARCH_NOT_FOUND_PHRASE)
    {
        return bad(
            "a passing log-search rule summary must state \"not found in this run\" (not proof of absence)",
        );
    }
    if rule.status != RuleStatus::Unverified && rule.evidence.is_empty() {
        return bad("passed or failed rule results must link at least one evidence artifact");
    }
    Ok(())
}

fn phase_matches_steps(phase: &str, step_labels: &BTreeSet<&str>) -> bool {
    if phase == "before" || phase == "after" || step_labels.contains(phase) {
        return true;
    }
    phase
        .strip_prefix("step:")
        .is_some_and(|stripped| step_labels.contains(stripped))
}

fn phase_matches_owned_steps(phase: &str, step_labels: &BTreeSet<String>) -> bool {
    if phase == "before" || phase == "after" || step_labels.contains(phase) {
        return true;
    }
    phase
        .strip_prefix("step:")
        .is_some_and(|stripped| step_labels.contains(stripped))
}

fn normalize_phase_key<'a>(phase: &'a str, step_labels: &BTreeSet<&str>) -> &'a str {
    if step_labels.contains(phase) {
        return phase;
    }
    phase
        .strip_prefix("step:")
        .filter(|stripped| step_labels.contains(*stripped))
        .unwrap_or(phase)
}

fn validate_one_rule_input(
    rule: &RuleResultInput,
    step_labels: &BTreeSet<&str>,
) -> Result<(), EvidenceError> {
    bounded_line(&rule.id, 80, "rule id")?;
    bounded_line(&rule.title, 200, "rule title")?;
    bounded_line(&rule.source, 300, "rule source")?;
    bounded_line(&rule.version, 120, "rule version")?;
    bounded_line(&rule.scope, 240, "rule scope")?;
    bounded_text(&rule.summary, 2000, "rule summary")?;
    if rule.summary.trim().is_empty() {
        return bad("rule summary must be nonempty");
    }
    if let Some(phase) = &rule.phase {
        bounded_line(phase, 120, "rule phase")?;
        if !phase_matches_steps(phase, step_labels) {
            return bad(
                "rule phase must be \"before\", \"after\", a known step label, or \"step:<label>\"",
            );
        }
    }
    if let Some(device_state) = &rule.device_state {
        bounded_line(device_state, 400, "rule deviceState")?;
    }
    if rule.evidence.len() > MAX_RULE_EVIDENCE_LINKS {
        return bad(&format!(
            "a rule result may link at most {MAX_RULE_EVIDENCE_LINKS} evidence artifacts"
        ));
    }
    for label in &rule.evidence {
        bounded_line(label, 120, "rule evidence label")?;
    }
    validate_rule_semantics(rule)
}

pub(super) fn validate_rule_inputs(
    rules: &[RuleResultInput],
    step_labels: &BTreeSet<&str>,
) -> Result<(), EvidenceError> {
    if rules.len() > MAX_RULE_RESULTS {
        return bad(&format!(
            "at most {MAX_RULE_RESULTS} ruleResults are allowed"
        ));
    }
    let mut seen = BTreeSet::new();
    for rule in rules {
        validate_one_rule_input(rule, step_labels)?;
        let phase_key = rule
            .phase
            .as_deref()
            .map(|p| normalize_phase_key(p, step_labels));
        if !seen.insert((rule.id.as_str(), phase_key)) {
            return bad("ruleResults must have unique (id, phase) entries");
        }
    }
    Ok(())
}

pub(super) fn validate_redacted_rule_references(
    rules: &[RuleResultInput],
    redacted_steps: &BTreeSet<String>,
) -> Result<(), EvidenceError> {
    let mut seen = BTreeSet::new();
    for rule in rules {
        let id = redact_secrets(&rule.id);
        let phase = rule.phase.as_deref().map(redact_secrets);
        if let Some(label) = &phase {
            if !phase_matches_owned_steps(label, redacted_steps) {
                return bad("rule phase references unknown step label after redaction");
            }
        }
        let normalized_phase = phase.map(|p| {
            if redacted_steps.contains(&p) {
                return p;
            }
            p.strip_prefix("step:")
                .filter(|s| redacted_steps.contains(*s))
                .map_or(p.clone(), str::to_owned)
        });
        if !seen.insert((id, normalized_phase)) {
            return bad("ruleResults must remain unique after redaction");
        }
    }
    Ok(())
}

pub(super) fn sanitize_rule_inputs(rules: &mut [RuleResultInput]) {
    for rule in rules {
        rule.id = redact_secrets(&rule.id);
        rule.title = redact_secrets(&rule.title);
        rule.source = redact_secrets(&rule.source);
        rule.version = redact_secrets(&rule.version);
        rule.scope = redact_secrets(&rule.scope);
        if let Some(phase) = &mut rule.phase {
            *phase = redact_secrets(phase);
        }
        if let Some(device_state) = &mut rule.device_state {
            *device_state = redact_secrets(device_state);
        }
        for item in &mut rule.evidence {
            *item = redact_secrets(item);
        }
        rule.summary = redact_secrets(&rule.summary);
    }
}

fn artifact_link(artifact: &Artifact) -> RuleEvidenceLink {
    match artifact {
        Artifact::Image(img) => RuleEvidenceLink {
            label: img.label.clone(),
            path: Some(img.path.clone()),
            status: "captured",
        },
        Artifact::Text(txt) => RuleEvidenceLink {
            label: txt.label.clone(),
            path: Some(txt.path.clone()),
            status: "captured",
        },
        Artifact::Unavailable(missing) => RuleEvidenceLink {
            label: missing.label.clone(),
            path: None,
            status: "unavailable",
        },
    }
}

fn resolve_phase_ref(raw: &str, step_labels: &[&str]) -> Option<PhaseRef> {
    if raw == "before" {
        return Some(PhaseRef::Before);
    }
    if raw == "after" {
        return Some(PhaseRef::After);
    }
    if let Some(idx) = step_labels.iter().position(|&label| label == raw) {
        return Some(PhaseRef::Step(idx));
    }
    let stripped = raw.strip_prefix("step:")?;
    step_labels
        .iter()
        .position(|&label| label == stripped)
        .map(PhaseRef::Step)
}

fn input_phase_labels<'a>(
    phase_ref: PhaseRef,
    before: &'a [&'a str],
    steps: &'a [Vec<&'a str>],
    after: &'a [&'a str],
) -> &'a [&'a str] {
    match phase_ref {
        PhaseRef::Before => before,
        PhaseRef::Step(idx) => steps.get(idx).map_or(&[], Vec::as_slice),
        PhaseRef::After => after,
    }
}

fn push_label_matches(
    phase_ref: PhaseRef,
    labels: &[&str],
    label: &str,
    matches: &mut Vec<(PhaseRef, usize)>,
) {
    for (idx, &candidate) in labels.iter().enumerate() {
        if candidate == label {
            matches.push((phase_ref, idx));
        }
    }
}

fn find_raw_artifact_ref(
    label: &str,
    phase: Option<PhaseRef>,
    before: &[&str],
    steps: &[Vec<&str>],
    after: &[&str],
) -> Result<(PhaseRef, usize), EvidenceError> {
    let mut matches = Vec::new();
    if let Some(phase_ref) = phase {
        let labels = input_phase_labels(phase_ref, before, steps, after);
        push_label_matches(phase_ref, labels, label, &mut matches);
        return match matches.len() {
            1 => Ok(matches[0]),
            0 => bad(&format!(
                "rule evidence label \"{label}\" was not found in the specified rule phase"
            )),
            _ => bad(&format!(
                "rule evidence label \"{label}\" is ambiguous within the specified rule phase"
            )),
        };
    }
    push_label_matches(PhaseRef::Before, before, label, &mut matches);
    for (step_idx, step_artifacts) in steps.iter().enumerate() {
        push_label_matches(
            PhaseRef::Step(step_idx),
            step_artifacts,
            label,
            &mut matches,
        );
    }
    push_label_matches(PhaseRef::After, after, label, &mut matches);
    match matches.len() {
        1 => Ok(matches[0]),
        0 => bad(&format!(
            "rule evidence references unknown artifact label \"{label}\""
        )),
        _ => bad(&format!(
            "rule evidence label \"{label}\" is ambiguous across phases; set rule phase or use unique artifact labels"
        )),
    }
}

fn resolve_one_rule_refs(
    rule: &RuleResultInput,
    step_labels: &[&str],
    before: &[&str],
    steps: &[Vec<&str>],
    after: &[&str],
) -> Result<ResolvedRuleRefs, EvidenceError> {
    let phase = match rule.phase.as_deref() {
        Some(raw) => Some(resolve_phase_ref(raw, step_labels).ok_or_else(|| {
            EvidenceError::Input(
                "rule phase must be \"before\", \"after\", a known step label, or \"step:<label>\""
                    .into(),
            )
        })?),
        None => None,
    };
    let mut artifacts = Vec::with_capacity(rule.evidence.len());
    let mut linked_phases = BTreeSet::new();
    for label in &rule.evidence {
        let found = find_raw_artifact_ref(label, phase, before, steps, after)?;
        linked_phases.insert(found.0);
        artifacts.push(found);
    }
    let device_state_phase = if let Some(explicit_phase) = phase {
        Some(explicit_phase)
    } else if linked_phases.len() == 1 {
        linked_phases.into_iter().next()
    } else if linked_phases.len() > 1 {
        if rule.device_state.is_none() {
            return bad(
                "rule evidence spans multiple phases; set rule phase or explicit deviceState",
            );
        }
        None
    } else {
        None
    };
    Ok(ResolvedRuleRefs {
        phase,
        device_state_phase,
        artifacts,
    })
}

/// Resolve all rule evidence labels and phase bindings against raw pre-redaction
/// artifact labels so redaction can never alias an unknown label to a present one.
pub(super) fn resolve_rule_refs(
    rules: &mut [RuleResultInput],
    step_labels: &[&str],
    before: &[&str],
    steps: &[Vec<&str>],
    after: &[&str],
) -> Result<(), EvidenceError> {
    for rule in rules {
        let resolved = resolve_one_rule_refs(rule, step_labels, before, steps, after)?;
        rule.resolved = Some(resolved);
    }
    Ok(())
}

fn stored_artifact<'a>(
    (phase_ref, idx): (PhaseRef, usize),
    before: &'a Phase,
    steps: &'a [Step],
    after: &'a Phase,
) -> Option<&'a Artifact> {
    match phase_ref {
        PhaseRef::Before => before.artifacts.get(idx),
        PhaseRef::Step(step_idx) => steps.get(step_idx).and_then(|s| s.artifacts.get(idx)),
        PhaseRef::After => after.artifacts.get(idx),
    }
}

fn stored_phase_capture<'a>(
    phase_ref: PhaseRef,
    before: &'a Phase,
    steps: &'a [Step],
    after: &'a Phase,
) -> Option<&'a Capture> {
    match phase_ref {
        PhaseRef::Before => Some(&before.capture),
        PhaseRef::Step(step_idx) => steps.get(step_idx).map(|s| &s.capture),
        PhaseRef::After => Some(&after.capture),
    }
}

fn stored_phase_name(phase_ref: PhaseRef, steps: &[Step]) -> Option<String> {
    match phase_ref {
        PhaseRef::Before => Some("before".into()),
        PhaseRef::After => Some("after".into()),
        PhaseRef::Step(step_idx) => steps.get(step_idx).map(|s| s.label.clone()),
    }
}

pub(super) fn resolve_rule_results(
    inputs: Vec<RuleResultInput>,
    before: &Phase,
    steps: &[Step],
    after: &Phase,
) -> Result<Vec<RuleResult>, EvidenceError> {
    let mut results = Vec::with_capacity(inputs.len());
    for rule in inputs {
        let resolved = rule.resolved.ok_or_else(|| {
            EvidenceError::Input("internal error: rule references were not resolved".into())
        })?;
        let mut evidence = Vec::with_capacity(resolved.artifacts.len());
        let mut has_captured = false;
        for target in resolved.artifacts {
            let artifact = stored_artifact(target, before, steps, after).ok_or_else(|| {
                EvidenceError::Input("rule evidence references missing stored artifact".into())
            })?;
            let link = artifact_link(artifact);
            if link.status == "captured" {
                has_captured = true;
            }
            evidence.push(link);
        }
        if rule.status != RuleStatus::Unverified && !has_captured {
            return bad(
                "passed or failed rule results must link at least one captured evidence artifact",
            );
        }
        let device_state = match &rule.device_state {
            Some(explicit) => explicit.clone(),
            None => resolved
                .device_state_phase
                .and_then(|p| stored_phase_capture(p, before, steps, after))
                .map(observed_summary)
                .unwrap_or_else(|| UNKNOWN.into()),
        };
        let phase = resolved
            .phase
            .and_then(|p| stored_phase_name(p, steps))
            .or(rule.phase);
        let finding_note = (rule.method == RuleMethod::LogSearch
            && rule.status == RuleStatus::Passed)
            .then_some(LOG_SEARCH_FINDING_NOTE);
        results.push(RuleResult {
            id: rule.id,
            title: rule.title,
            source: rule.source,
            version: rule.version,
            method: rule.method,
            status: rule.status,
            scope: rule.scope,
            phase,
            device_state,
            evidence,
            summary: rule.summary,
            finding_note,
        });
    }
    Ok(results)
}

pub(super) fn render_rule_results(out: &mut String, rules: &[RuleResult]) {
    if rules.is_empty() {
        return;
    }
    out.push_str("\n## Rule verdicts\n\n");
    for rule in rules {
        let phase_note = rule
            .phase
            .as_deref()
            .map(|p| format!("; phase: {}", normalize_markdown(p)))
            .unwrap_or_default();
        out.push_str(&format!(
            "- **{} — {}** ({}, {}{phase_note})\n",
            normalize_markdown(&rule.id),
            normalize_markdown(&rule.title),
            rule.status.name(),
            rule.method.name(),
        ));
        out.push_str(&format!(
            "  - **Source:** {} (version {})\n",
            normalize_markdown(&rule.source),
            normalize_markdown(&rule.version),
        ));
        out.push_str(&format!(
            "  - **Scope:** {}\n",
            normalize_markdown(&rule.scope),
        ));
        out.push_str(&format!(
            "  - **Device state:** {}\n",
            normalize_markdown(&rule.device_state),
        ));
        out.push_str("  - **Evidence:** ");
        if rule.evidence.is_empty() {
            out.push_str("none\n");
        } else {
            let links: Vec<String> = rule
                .evidence
                .iter()
                .map(|link| match &link.path {
                    Some(path) => format!(
                        "[{}]({})",
                        normalize_markdown(&link.label),
                        normalize_markdown(path),
                    ),
                    None => format!("{} (unavailable)", normalize_markdown(&link.label)),
                })
                .collect();
            out.push_str(&links.join(", "));
            out.push('\n');
        }
        if let Some(note) = rule.finding_note {
            out.push_str(&format!(
                "  - **Finding:** {} ({note})\n",
                normalize_markdown(&rule.summary),
            ));
        } else {
            out.push_str(&format!(
                "  - **Finding:** {}\n",
                normalize_markdown(&rule.summary),
            ));
        }
    }
}
