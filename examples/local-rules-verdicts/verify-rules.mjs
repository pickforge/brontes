#!/usr/bin/env node
/**
 * Evaluate the plain-Markdown rules in `./rules.md` against captured Android
 * UI-tree XML and logcat artifacts, and emit a schema v4 `pickforge evidence
 * record` payload with linked `ruleResults`.
 *
 * Uses only synthetic patient canaries (`PAT-SYNTH-0042`, `SYNTH-MRN-9001`).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCliArgs } from "node:util";
import {
  analyzeUiTreeAccessibility,
  toAndroidAccessibilityEvidenceChecks,
} from "../../packages/android/dist/index.js";

const EXAMPLE_DIR = path.dirname(fileURLToPath(import.meta.url));
const RULE_SOURCE = "examples/local-rules-verdicts/rules.md";
const RULE_VERSION = "1.0";
const SYNTHETIC_CANARIES = ["PAT-SYNTH-0042", "SYNTH-MRN-9001"];

const PRESETS = {
  "seeded-failure": {
    scenario: "Patient intake rules check (seeded failures)",
    uiTree: path.join(EXAMPLE_DIR, "fixtures/seeded-failure/ui-tree.xml"),
    logcat: path.join(EXAMPLE_DIR, "fixtures/seeded-failure/logcat.txt"),
  },
  "after-fixing-logcat": {
    scenario: "Patient intake rules check (logcat canary leak fixed)",
    uiTree: path.join(EXAMPLE_DIR, "fixtures/seeded-failure/ui-tree.xml"),
    logcat: path.join(EXAMPLE_DIR, "fixtures/after-fix/logcat.txt"),
  },
  "after-fix": {
    scenario: "Patient intake rules check (all seeded failures fixed)",
    uiTree: path.join(EXAMPLE_DIR, "fixtures/after-fix/ui-tree.xml"),
    logcat: path.join(EXAMPLE_DIR, "fixtures/after-fix/logcat.txt"),
  },
};

function parseOptions(argv) {
  const { values } = parseCliArgs({
    args: argv,
    options: {
      preset: { type: "string", default: "seeded-failure" },
      "ui-tree": { type: "string" },
      logcat: { type: "string" },
      density: { type: "string", default: "420" },
      scenario: { type: "string" },
    },
  });
  const preset = PRESETS[values.preset];
  const customTree = values["ui-tree"] ? path.resolve(values["ui-tree"]) : undefined;
  const customLogcat = values.logcat ? path.resolve(values.logcat) : undefined;
  if (!preset && (!customTree || !customLogcat)) {
    throw new Error(
      `Unknown preset ${values.preset}; expected one of: ${Object.keys(PRESETS).join(", ")}`,
    );
  }
  return {
    scenario: values.scenario ?? preset?.scenario ?? "Patient intake rules check",
    uiTree: customTree ?? preset.uiTree,
    logcat: customLogcat ?? preset.logcat,
    density: Number(values.density),
  };
}

function buildLabelRule(unlabeled) {
  const summary =
    unlabeled.length === 0
      ? "All clickable controls expose text, content-desc, or hint."
      : `${unlabeled.length} clickable control(s) missing an accessible label: ${unlabeled.map((f) => f.message).join("; ")}`;
  return {
    id: "R-A11Y-LABEL",
    title: "Every tappable control has a label",
    source: RULE_SOURCE,
    version: RULE_VERSION,
    method: "tree-check",
    status: unlabeled.length === 0 ? "passed" : "failed",
    scope: "PatientIntakeActivity intake form",
    phase: "before",
    evidence: ["Intake UI tree"],
    summary,
  };
}

function buildTargetRule(smallTargets, density, hasDensity) {
  let status = "unverified";
  let summary = "Display density was unavailable; 48dp touch-target check could not be verified.";
  if (hasDensity) {
    status = smallTargets.length === 0 ? "passed" : "failed";
    summary =
      smallTargets.length === 0
        ? `All clickable controls meet 48dp at density ${density}.`
        : `${smallTargets.length} clickable control(s) measure below 48dp at density ${density}: ${smallTargets.map((f) => f.message).join("; ")}`;
  }
  return {
    id: "R-A11Y-TARGET-48DP",
    title: "Tap targets are at least 48dp",
    source: RULE_SOURCE,
    version: RULE_VERSION,
    method: "tree-check",
    status,
    scope: "PatientIntakeActivity intake form",
    phase: "before",
    evidence: ["Intake UI tree"],
    summary,
  };
}

function buildLogcatRule(matchedCanaries) {
  return {
    id: "R-PRIV-LOGCAT-CANARY",
    title: "Synthetic patient identifiers never reach logcat",
    source: RULE_SOURCE,
    version: RULE_VERSION,
    method: "log-search",
    status: matchedCanaries.length === 0 ? "passed" : "failed",
    scope: "PatientIntakeActivity save flow",
    phase: "before",
    evidence: ["Intake logcat"],
    summary:
      matchedCanaries.length === 0
        ? `Synthetic canaries (${SYNTHETIC_CANARIES.join(", ")}) were not found in this run.`
        : `Synthetic canary identifier(s) matched in logcat: ${matchedCanaries.join(", ")}.`,
  };
}

function buildContrastRule() {
  return {
    id: "R-A11Y-CONTRAST",
    title: "Body text contrast ratio is at least 4.5:1",
    source: RULE_SOURCE,
    version: RULE_VERSION,
    method: "uncheckable",
    status: "unverified",
    scope: "PatientIntakeActivity intake form",
    phase: "before",
    evidence: ["Intake UI tree"],
    summary: "Pickforge cannot measure per-pixel contrast ratio from UI tree or logcat alone.",
  };
}

export function evaluateLocalRules({ scenario, uiTree, logcat, density = 420 }) {
  const xml = fs.readFileSync(uiTree, "utf8");
  const logs = fs.readFileSync(logcat, "utf8");
  const hasDensity = Number.isFinite(density) && density > 0;
  const report = analyzeUiTreeAccessibility(xml, hasDensity ? { density } : {});
  const unlabeled = report.findings.filter((f) => f.kind === "unlabeled-clickable");
  const smallTargets = report.findings.filter((f) => f.kind === "small-touch-target");
  const matchedCanaries = SYNTHETIC_CANARIES.filter((canary) => logs.includes(canary));
  const ruleResults = [
    buildLabelRule(unlabeled),
    buildTargetRule(smallTargets, density, hasDensity),
    buildLogcatRule(matchedCanaries),
    buildContrastRule(),
  ];
  const anyFailed = ruleResults.some((r) => r.status === "failed");
  const now = new Date().toISOString();
  return {
    schemaVersion: 4,
    scenario,
    outcome: anyFailed ? "failed" : "passed",
    before: {
      summary: "Captured Android intake UI tree and logcat using synthetic patient canaries only.",
      capture: {
        capturedAt: now,
        appBuild: "examples-intake-0.1.0-debug",
        observed: {
          ...(hasDensity ? { density } : {}),
          fontScale: 1.0,
          darkMode: false,
          locale: "en-US",
        },
      },
      observations: [],
      artifacts: [
        { kind: "tree", origin: "android-ui-tree", label: "Intake UI tree", source: uiTree, capturedAt: now },
        { kind: "log", origin: "android-logcat", label: "Intake logcat", source: logcat, capturedAt: now },
      ],
    },
    after: {
      summary: anyFailed
        ? "Detected seeded rule failure(s) tied to runtime artifacts."
        : "All checkable rules passed on rerun; uncheckable rules remain unverified.",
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
