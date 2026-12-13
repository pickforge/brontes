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
const REQUIRED_RULE_IDS = [
  "R-A11Y-LABEL",
  "R-A11Y-TARGET-48DP",
  "R-PRIV-LOGCAT-CANARY",
  "R-A11Y-CONTRAST",
];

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

export function parseMarkdownRules(rulesPath) {
  const absolute = path.resolve(rulesPath);
  const content = fs.readFileSync(absolute, "utf8");
  const versionMatch = /^Version:\s*(.+)$/m.exec(content);
  if (!versionMatch || versionMatch[1].trim() === "") {
    throw new Error(`Rules file ${rulesPath} is missing a "Version: <version>" header line`);
  }
  const rules = new Map();
  const headingRe = /^##\s+([A-Z0-9-]+):\s+(.+)$/gm;
  for (const match of content.matchAll(headingRe)) {
    rules.set(match[1].trim(), match[2].trim());
  }
  for (const id of REQUIRED_RULE_IDS) {
    if (!rules.has(id)) {
      throw new Error(`Rules file ${rulesPath} is missing required rule heading "## ${id}: <title>"`);
    }
  }
  const rel = path.relative(REPO_ROOT, absolute);
  const source = !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : path.basename(absolute);
  return { source, version: versionMatch[1].trim(), rules };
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

function buildTreeRule(id, meta, check, findings) {
  const status = checkStatusToRuleStatus(check);
  let summary = check?.summary ?? "UI tree accessibility check did not produce a result.";
  if (status === "failed" && findings.length > 0) {
    summary = `${summary} ${findings.map((f) => f.message).join("; ")}`;
  }
  return {
    id,
    title: meta.rules.get(id),
    source: meta.source,
    version: meta.version,
    method: "tree-check",
    status,
    scope: "PatientIntakeActivity intake form",
    phase: "before",
    evidence: ["Intake UI tree"],
    summary,
  };
}

function buildLogcatRule(meta, logs) {
  const id = "R-PRIV-LOGCAT-CANARY";
  if (logs.trim().length === 0) {
    return {
      id,
      title: meta.rules.get(id),
      source: meta.source,
      version: meta.version,
      method: "log-search",
      status: "unverified",
      scope: "PatientIntakeActivity save flow",
      phase: "before",
      evidence: ["Intake logcat"],
      summary: "Captured logcat artifact is empty; synthetic canary check could not be verified.",
    };
  }
  const matched = SYNTHETIC_CANARIES.filter((canary) => logs.includes(canary));
  return {
    id,
    title: meta.rules.get(id),
    source: meta.source,
    version: meta.version,
    method: "log-search",
    status: matched.length === 0 ? "passed" : "failed",
    scope: "PatientIntakeActivity save flow",
    phase: "before",
    evidence: ["Intake logcat"],
    summary:
      matched.length === 0
        ? `Synthetic canaries (${SYNTHETIC_CANARIES.join(", ")}) were not found in this run.`
        : `Synthetic canary identifier(s) matched in logcat: ${matched.join(", ")}.`,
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

  const ruleResults = [
    buildTreeRule("R-A11Y-LABEL", meta, byCheck.get(ANDROID_A11Y_HEURISTIC_CHECKS.unlabeledClickable), unlabeled),
    buildTreeRule("R-A11Y-TARGET-48DP", meta, byCheck.get(ANDROID_A11Y_HEURISTIC_CHECKS.smallTouchTarget), smallTargets),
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
