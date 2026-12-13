#!/usr/bin/env node
/**
 * Read plain-Markdown rules from `./rules.md` (no custom policy language),
 * evaluate them against captured Android UI-tree XML and logcat artifacts, and
 * emit a schema v4 `pickforge evidence record` payload with linked `ruleResults`.
 *
 * Uses only synthetic patient canaries (`PAT-SYNTH-0042`, `SYNTH-MRN-9001`).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCliArgs } from "node:util";
import {
  ANDROID_A11Y_HEURISTIC_CHECKS,
  analyzeUiTreeAccessibility,
  toAndroidAccessibilityEvidenceChecks,
} from "../../packages/android/dist/index.js";

const EXAMPLE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(EXAMPLE_DIR, "../..");
const DEFAULT_RULES_PATH = path.join(EXAMPLE_DIR, "rules.md");
const SYNTHETIC_CANARIES = ["PAT-SYNTH-0042", "SYNTH-MRN-9001"];
const MAX_RULE_SUMMARY_CHARS = 2000;
const IMPLEMENTED_RULES_VERSION = "1.0";
const REQUIRED_RULE_IDS = [
  "R-A11Y-LABEL",
  "R-A11Y-TARGET-48DP",
  "R-PRIV-LOGCAT-CANARY",
  "R-A11Y-CONTRAST",
];
const IMPLEMENTED_RULE_CLAUSES = new Map([
  [
    "R-A11Y-LABEL",
    {
      title: "Every tappable control has a label",
      requiredTokens: ["text", "content-desc", "hint"],
    },
  ],
  [
    "R-A11Y-TARGET-48DP",
    {
      title: "Tap targets are at least 48dp",
      requiredTokens: ["48dp"],
    },
  ],
  [
    "R-PRIV-LOGCAT-CANARY",
    {
      title: "Synthetic patient identifiers never reach logcat",
      requiredTokens: ["PAT-SYNTH-0042", "SYNTH-MRN-9001"],
    },
  ],
  [
    "R-A11Y-CONTRAST",
    {
      title: "Body text contrast ratio is at least 4.5:1",
      requiredTokens: ["4.5:1", "unverified"],
    },
  ],
]);

const PRESETS = {
  "seeded-failure": {
    scenario: "Patient intake rules check (seeded failures)",
    uiTree: path.join(EXAMPLE_DIR, "fixtures/seeded-failure/ui-tree.xml"),
    logcat: path.join(EXAMPLE_DIR, "fixtures/seeded-failure/logcat.txt"),
    capturedAt: "2026-10-28T16:00:00Z",
    appBuild: "examples-intake-0.1.0-debug",
    observed: { density: 420, fontScale: 1.0, darkMode: false, locale: "en-US" },
  },
  "after-fixing-logcat": {
    scenario: "Patient intake rules check (logcat canary leak fixed)",
    uiTree: path.join(EXAMPLE_DIR, "fixtures/seeded-failure/ui-tree.xml"),
    logcat: path.join(EXAMPLE_DIR, "fixtures/after-fix/logcat.txt"),
    capturedAt: "2026-10-28T16:05:00Z",
    appBuild: "examples-intake-0.1.0-debug",
    observed: { density: 420, fontScale: 1.0, darkMode: false, locale: "en-US" },
  },
  "after-fix": {
    scenario: "Patient intake rules check (all seeded failures fixed)",
    uiTree: path.join(EXAMPLE_DIR, "fixtures/after-fix/ui-tree.xml"),
    logcat: path.join(EXAMPLE_DIR, "fixtures/after-fix/logcat.txt"),
    capturedAt: "2026-10-28T16:10:00Z",
    appBuild: "examples-intake-0.1.0-debug",
    observed: { density: 420, fontScale: 1.0, darkMode: false, locale: "en-US" },
  },
};

function normalizeClause(text) {
  return text.replace(/\s+/g, " ").trim();
}

function loadBaselineSections() {
  return parseSections(fs.readFileSync(DEFAULT_RULES_PATH, "utf8"));
}

function parseSections(content) {
  const sections = new Map();
  const matches = [...content.matchAll(/^##\s+([A-Z0-9-]+):\s+(.+)$/gm)];
  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    const id = match[1].trim();
    const title = match[2].trim();
    const bodyStart = match.index + match[0].length;
    const bodyEnd = i + 1 < matches.length ? matches[i + 1].index : content.length;
    const body = normalizeClause(content.slice(bodyStart, bodyEnd));
    sections.set(id, { title, body });
  }
  return sections;
}

export function parseMarkdownRules(rulesPath) {
  const absolute = path.resolve(rulesPath);
  const content = fs.readFileSync(absolute, "utf8");
  const versionMatch = /^Version:\s*(.+)$/m.exec(content);
  if (!versionMatch || versionMatch[1].trim() === "") {
    throw new Error(`Rules file ${rulesPath} is missing a "Version: <version>" header line`);
  }
  const version = versionMatch[1].trim();
  const sections = parseSections(content);
  const baseline = loadBaselineSections();
  const rules = new Map();
  const matchesImplemented = new Map();
  for (const id of REQUIRED_RULE_IDS) {
    const section = sections.get(id);
    if (!section) {
      throw new Error(`Rules file ${rulesPath} is missing required rule heading "## ${id}: <title>"`);
    }
    rules.set(id, section.title);
    const expected = baseline.get(id);
    const clause = IMPLEMENTED_RULE_CLAUSES.get(id);
    const sameVersion = version === IMPLEMENTED_RULES_VERSION;
    const sameClause =
      expected !== undefined &&
      section.title === expected.title &&
      section.body === expected.body &&
      clause.requiredTokens.every((token) => `${section.title} ${section.body}`.includes(token));
    matchesImplemented.set(id, sameVersion && sameClause);
  }
  const rel = path.relative(REPO_ROOT, absolute);
  const source = !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : path.basename(absolute);
  return { source, version, rules, matchesImplemented };
}

function parseOptionalNumber(raw, flag) {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`${flag} must be a positive finite number`);
  }
  return num;
}

function parseOptionalBool(raw, flag) {
  if (raw === undefined) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`${flag} must be "true" or "false"`);
}

function buildLiveObserved(values) {
  const observed = {};
  const density = parseOptionalNumber(values.density, "--density");
  const fontScale = parseOptionalNumber(values["font-scale"], "--font-scale");
  const darkMode = parseOptionalBool(values["dark-mode"], "--dark-mode");
  if (density !== undefined) observed.density = density;
  if (fontScale !== undefined) observed.fontScale = fontScale;
  if (darkMode !== undefined) observed.darkMode = darkMode;
  if (values.locale !== undefined) observed.locale = values.locale;
  return observed;
}

function hasLiveFlags(values) {
  const keys = ["ui-tree", "logcat", "density", "app-build", "locale", "font-scale", "dark-mode", "captured-at"];
  return keys.some((key) => values[key] !== undefined);
}

function parseOptions(argv) {
  const { values } = parseCliArgs({
    args: argv,
    options: {
      preset: { type: "string" },
      rules: { type: "string", default: DEFAULT_RULES_PATH },
      "ui-tree": { type: "string" },
      logcat: { type: "string" },
      density: { type: "string" },
      "font-scale": { type: "string" },
      "dark-mode": { type: "string" },
      locale: { type: "string" },
      "app-build": { type: "string" },
      "captured-at": { type: "string" },
      scenario: { type: "string" },
    },
  });
  const liveMode = hasLiveFlags(values);
  if (liveMode && values.preset !== undefined) {
    throw new Error("Do not combine --preset with live capture flags (--ui-tree, --logcat, --density, etc.)");
  }
  if (liveMode) {
    if (!values["ui-tree"] || !values.logcat) {
      throw new Error("Live mode requires both --ui-tree and --logcat so fixture evidence is never mixed in");
    }
    return {
      rulesPath: values.rules,
      scenario: values.scenario ?? "Patient intake rules check",
      uiTree: path.resolve(values["ui-tree"]),
      logcat: path.resolve(values.logcat),
      capturedAt: values["captured-at"],
      appBuild: values["app-build"],
      observed: buildLiveObserved(values),
    };
  }
  const presetName = values.preset ?? "seeded-failure";
  const preset = PRESETS[presetName];
  if (!preset) {
    throw new Error(`Unknown preset ${presetName}; expected one of: ${Object.keys(PRESETS).join(", ")}`);
  }
  return {
    rulesPath: values.rules,
    scenario: values.scenario ?? preset.scenario,
    uiTree: preset.uiTree,
    logcat: preset.logcat,
    capturedAt: preset.capturedAt,
    appBuild: preset.appBuild,
    observed: preset.observed,
  };
}

function checkStatusToRuleStatus(check) {
  if (check?.status === "passed") return "passed";
  if (check?.status === "failed") return "failed";
  return "unverified";
}

function formatCappedSummary(prefix, messages, maxLen = MAX_RULE_SUMMARY_CHARS) {
  const base = prefix.length <= maxLen ? prefix : `${prefix.slice(0, maxLen - 3)}...`;
  if (messages.length === 0) return base;
  const included = [];
  let current = base;
  for (let i = 0; i < messages.length; i += 1) {
    const remaining = messages.length - i - 1;
    const sep = included.length === 0 ? " " : "; ";
    const tail = remaining > 0 ? `; ... (+${remaining} more)` : "";
    const candidate = `${current}${sep}${messages[i]}${tail}`;
    if (candidate.length > maxLen) {
      const skipped = messages.length - included.length;
      const note = included.length === 0 ? ` (${skipped} finding(s) omitted)` : `; ... (+${skipped} more)`;
      return current.length + note.length <= maxLen ? `${current}${note}` : current;
    }
    current = `${current}${sep}${messages[i]}`;
    included.push(messages[i]);
  }
  return current;
}

function unverifiedRuleMismatch(id, meta, method, scope, evidenceLabel) {
  return {
    id,
    title: meta.rules.get(id),
    source: meta.source,
    version: meta.version,
    method,
    status: "unverified",
    scope,
    phase: "before",
    evidence: [evidenceLabel],
    summary: `Rule definition in ${meta.source} (version ${meta.version}) differs from the implemented check in verify-rules.mjs; update the evaluator before recording a pass or failure.`,
  };
}

function validateIntakeTreeCapture(xml, report) {
  if (!/<hierarchy\b[\s\S]*<\/hierarchy>\s*$/.test(xml)) {
    return "Captured UI tree XML is truncated or missing a closing </hierarchy> tag; tree rules could not be verified.";
  }
  const hasIntakePackage = xml.includes("dev.pickforge.examples.intake");
  const hasSaveControl = xml.includes("dev.pickforge.examples.intake:id/btn_save_intake");
  if (!hasIntakePackage || !hasSaveControl || report.clickableNodes < 1) {
    return "Captured UI tree does not contain a complete PatientIntakeActivity screen with interactive controls; tree rules could not be verified.";
  }
  return undefined;
}

function buildTreeRule(id, meta, check, findings, treeCaptureError) {
  const scope = "PatientIntakeActivity intake form";
  if (!meta.matchesImplemented.get(id)) {
    return unverifiedRuleMismatch(id, meta, "tree-check", scope, "Intake UI tree");
  }
  if (treeCaptureError !== undefined) {
    return {
      id,
      title: meta.rules.get(id),
      source: meta.source,
      version: meta.version,
      method: "tree-check",
      status: "unverified",
      scope,
      phase: "before",
      evidence: ["Intake UI tree"],
      summary: treeCaptureError,
    };
  }
  const status = checkStatusToRuleStatus(check);
  const baseSummary = check?.summary ?? "UI tree accessibility check did not produce a result.";
  const summary =
    status === "failed"
      ? formatCappedSummary(baseSummary, findings.map((f) => f.message))
      : baseSummary.slice(0, MAX_RULE_SUMMARY_CHARS);
  return {
    id,
    title: meta.rules.get(id),
    source: meta.source,
    version: meta.version,
    method: "tree-check",
    status,
    scope,
    phase: "before",
    evidence: ["Intake UI tree"],
    summary,
  };
}

function hasExercisedSaveLogRecord(logs) {
  const lines = logs
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("--------- beginning of "));
  return lines.some((line) => /\bPatientIntake\b.*Saved intake record/i.test(line));
}

function buildLogcatRule(meta, logs) {
  const id = "R-PRIV-LOGCAT-CANARY";
  const scope = "PatientIntakeActivity save flow";
  if (!meta.matchesImplemented.get(id)) {
    return unverifiedRuleMismatch(id, meta, "log-search", scope, "Intake logcat");
  }
  const matched = SYNTHETIC_CANARIES.filter((canary) => logs.includes(canary));
  if (matched.length > 0) {
    return {
      id,
      title: meta.rules.get(id),
      source: meta.source,
      version: meta.version,
      method: "log-search",
      status: "failed",
      scope,
      phase: "before",
      evidence: ["Intake logcat"],
      summary: `Synthetic canary identifier(s) matched in logcat: ${matched.join(", ")}.`,
    };
  }
  if (!hasExercisedSaveLogRecord(logs)) {
    return {
      id,
      title: meta.rules.get(id),
      source: meta.source,
      version: meta.version,
      method: "log-search",
      status: "unverified",
      scope,
      phase: "before",
      evidence: ["Intake logcat"],
      summary:
        "Captured logcat does not contain an exercised PatientIntake save-flow record (empty or buffer header only); synthetic canary check could not be verified.",
    };
  }
  return {
    id,
    title: meta.rules.get(id),
    source: meta.source,
    version: meta.version,
    method: "log-search",
    status: "passed",
    scope,
    phase: "before",
    evidence: ["Intake logcat"],
    summary: `Synthetic canaries (${SYNTHETIC_CANARIES.join(", ")}) were not found in this run.`,
  };
}

function buildContrastRule(meta) {
  const id = "R-A11Y-CONTRAST";
  return {
    id,
    title: meta.rules.get(id),
    source: meta.source,
    version: meta.version,
    method: "uncheckable",
    status: "unverified",
    scope: "PatientIntakeActivity intake form",
    phase: "before",
    evidence: ["Intake UI tree"],
    summary: "Pickforge cannot measure per-pixel contrast ratio from UI tree or logcat alone.",
  };
}

function resolveOutcome(ruleResults) {
  if (ruleResults.some((r) => r.status === "failed")) return "failed";
  if (ruleResults.some((r) => r.method !== "uncheckable" && r.status === "unverified")) {
    return "inconclusive";
  }
  return "passed";
}

function fileTimestamp(filePath, explicit) {
  if (explicit !== undefined) return explicit;
  return fs.statSync(filePath).mtime.toISOString();
}

export function evaluateLocalRules(options) {
  const { scenario, uiTree, logcat, observed = {}, appBuild, capturedAt } = options;
  const meta = parseMarkdownRules(options.rulesPath ?? DEFAULT_RULES_PATH);
  const xml = fs.readFileSync(uiTree, "utf8");
  const logs = fs.readFileSync(logcat, "utf8");
  const density = observed.density;
  const hasDensity = typeof density === "number" && Number.isFinite(density) && density > 0;
  const report = analyzeUiTreeAccessibility(xml, hasDensity ? { density } : {});
  const byCheck = new Map(report.checks.map((c) => [c.name, c]));
  const unlabeled = report.findings.filter((f) => f.kind === "unlabeled-clickable");
  const smallTargets = report.findings.filter((f) => f.kind === "small-touch-target");

  const treeCaptureError = validateIntakeTreeCapture(xml, report);

  const ruleResults = [
    buildTreeRule("R-A11Y-LABEL", meta, byCheck.get(ANDROID_A11Y_HEURISTIC_CHECKS.unlabeledClickable), unlabeled, treeCaptureError),
    buildTreeRule("R-A11Y-TARGET-48DP", meta, byCheck.get(ANDROID_A11Y_HEURISTIC_CHECKS.smallTouchTarget), smallTargets, treeCaptureError),
    buildLogcatRule(meta, logs),
    buildContrastRule(meta),
  ];
  const outcome = resolveOutcome(ruleResults);
  const treeTs = fileTimestamp(uiTree, capturedAt);
  const logTs = fileTimestamp(logcat, capturedAt);
  return {
    schemaVersion: 4,
    scenario,
    outcome,
    before: {
      summary: "Captured Android intake UI tree and logcat using synthetic patient canaries only.",
      capture: {
        ...(capturedAt !== undefined ? { capturedAt } : {}),
        ...(appBuild !== undefined ? { appBuild } : {}),
        observed,
      },
      observations: [],
      artifacts: [
        { kind: "tree", origin: "android-ui-tree", label: "Intake UI tree", source: uiTree, capturedAt: treeTs },
        { kind: "log", origin: "android-logcat", label: "Intake logcat", source: logcat, capturedAt: logTs },
      ],
    },
    after: {
      summary:
        outcome === "passed"
          ? "All checkable rules passed on rerun; uncheckable rules remain unverified."
          : outcome === "failed"
            ? "Detected rule failure(s) tied to runtime artifacts."
            : "One or more checkable rules could not be verified from the supplied artifacts.",
      observations: [],
      artifacts: [],
    },
    sourceChanges: [],
    checks: toAndroidAccessibilityEvidenceChecks(report),
    limitations: [
      "R-PRIV-LOGCAT-CANARY inspects logcat captured during this run only; not found in this run is not proof of absence.",
      "R-A11Y-CONTRAST cannot be verified by Pickforge and stays unverified.",
    ],
    ruleResults,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const payload = evaluateLocalRules(parseOptions(process.argv.slice(2)));
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}
