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
        if phase != "before" && phase != "after" && !step_labels.contains(phase.as_str()) {
            return bad("rule phase must be \"before\", \"after\", or a known step label");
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
        if !seen.insert((rule.id.as_str(), rule.phase.as_deref())) {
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
            if label != "before" && label != "after" && !redacted_steps.contains(label) {
                return bad("rule phase references unknown step label after redaction");
            }
        }
        if !seen.insert((id, phase)) {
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

fn phase_artifacts<'a>(
    phase_name: &str,
    before: &'a Phase,
    steps: &'a [Step],
    after: &'a Phase,
) -> Option<&'a [Artifact]> {
    if phase_name == "before" {
        return Some(&before.artifacts);
    }
    if phase_name == "after" {
        return Some(&after.artifacts);
    }
    steps
        .iter()
        .find(|step| step.label == phase_name)
        .map(|step| step.artifacts.as_slice())
}

fn phase_capture<'a>(
    phase_name: &str,
    before: &'a Phase,
    steps: &'a [Step],
    after: &'a Phase,
) -> Option<&'a Capture> {
    if phase_name == "before" {
        return Some(&before.capture);
    }
    if phase_name == "after" {
        return Some(&after.capture);
    }
    steps
        .iter()
        .find(|step| step.label == phase_name)
        .map(|step| &step.capture)
}

fn resolve_artifact_link(
    label: &str,
    phase: Option<&str>,
    before: &Phase,
    steps: &[Step],
    after: &Phase,
) -> Result<RuleEvidenceLink, EvidenceError> {
    if let Some(phase_name) = phase {
        if let Some(artifacts) = phase_artifacts(phase_name, before, steps, after) {
            let matches: Vec<_> = artifacts
                .iter()
                .map(artifact_link)
                .filter(|link| link.label == label)
                .collect();
            if matches.len() == 1 {
                return Ok(matches.into_iter().next().unwrap());
            }
            if matches.len() > 1 {
                return bad(&format!(
                    "rule evidence label \"{label}\" is ambiguous within phase \"{phase_name}\""
                ));
            }
        }
    }
    let all_matches: Vec<_> = before
        .artifacts
        .iter()
        .chain(steps.iter().flat_map(|step| step.artifacts.iter()))
        .chain(after.artifacts.iter())
        .map(artifact_link)
        .filter(|link| link.label == label)
        .collect();
    match all_matches.len() {
        1 => Ok(all_matches.into_iter().next().unwrap()),
        0 => bad(&format!(
            "rule evidence references unknown artifact label \"{label}\""
        )),
        _ => bad(&format!(
            "rule evidence label \"{label}\" is ambiguous across phases; set rule phase or use unique artifact labels"
        )),
    }
}

fn resolve_device_state(
    rule: &RuleResultInput,
    before: &Phase,
    steps: &[Step],
    after: &Phase,
) -> String {
    if let Some(explicit) = &rule.device_state {
        return explicit.clone();
    }
    if let Some(phase_name) = rule.phase.as_deref() {
        return phase_capture(phase_name, before, steps, after)
            .map(observed_summary)
            .unwrap_or_else(|| UNKNOWN.into());
    }
    let after_state = observed_summary(&after.capture);
    if after_state != UNKNOWN {
        return after_state;
    }
    observed_summary(&before.capture)
}

pub(super) fn resolve_rule_results(
    inputs: Vec<RuleResultInput>,
    before: &Phase,
    steps: &[Step],
    after: &Phase,
) -> Result<Vec<RuleResult>, EvidenceError> {
    let mut results = Vec::with_capacity(inputs.len());
    for rule in inputs {
        let mut evidence = Vec::with_capacity(rule.evidence.len());
        let mut has_captured = false;
        for label in &rule.evidence {
            let link = resolve_artifact_link(label, rule.phase.as_deref(), before, steps, after)?;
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
        let device_state = resolve_device_state(&rule, before, steps, after);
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
            phase: rule.phase,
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
