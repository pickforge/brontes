#!/usr/bin/env node
/**
 * Read plain-Markdown rules from `./rules.md` (no custom policy language),
 * evaluate them against captured Android UI-tree XML and logcat artifacts, and
 * emit a schema v4 `pickforge evidence record` payload with linked `ruleResults`.
 *
 * Uses only synthetic patient canaries (`PAT-SYNTH-0042`, `SYNTH-MRN-9001`).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs as parseCliArgs } from "node:util";
import {
  ANDROID_A11Y_HEURISTIC_CHECKS,
  analyzeUiTreeAccessibility,
  hasUsableLabel,
  parseStrictUiHierarchy,
  toAndroidAccessibilityEvidenceChecks,
} from "../../packages/android/dist/index.js";
import { redactSecrets } from "../../packages/core/dist/index.js";

const EXAMPLE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_RULES_PATH = path.join(EXAMPLE_DIR, "rules.md");
const SYNTHETIC_CANARIES = ["PAT-SYNTH-0042", "SYNTH-MRN-9001"];
const MAX_RULE_SUMMARY_CHARS = 2000;
const MAX_TEXT_ARTIFACT_BYTES = 4 * 1024 * 1024;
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
      body: "Every clickable or tappable UI control on the intake screen must expose a non-empty accessible label through `text`, `content-desc`, or `hint`. Icon-only buttons without a spoken label fail this rule.",
    },
  ],
  [
    "R-A11Y-TARGET-48DP",
    {
      title: "Tap targets are at least 48dp",
      body: "Every clickable control on the intake screen must measure at least `48dp` wide and `48dp` tall at the device's observed display density.",
    },
  ],
  [
    "R-PRIV-LOGCAT-CANARY",
    {
      title: "Synthetic patient identifiers never reach logcat",
      body: "Submitting or navigating the intake form with synthetic patient identifiers (`PAT-SYNTH-0042`, `SYNTH-MRN-9001`) must never emit those identifiers to Android logcat. Because log inspection only observes what ran in the session, a clean search reports \"not found in this run\" rather than claiming proof of absence across untested code paths.",
    },
  ],
  [
    "R-A11Y-CONTRAST",
    {
      title: "Body text contrast ratio is at least 4.5:1",
      body: "Primary body copy and form labels must maintain at least a 4.5:1 WCAG contrast ratio against their rendered background surface. Pickforge does not compute per-pixel contrast ratios from UI trees or logcat alone, so this rule must be recorded as `unverified` (`uncheckable`), never `passed`.",
    },
  ],
]);
const EXPECTED_INTAKE_IDS = [
  "dev.pickforge.examples.intake:id/intake_title",
  "dev.pickforge.examples.intake:id/btn_quick_note",
  "dev.pickforge.examples.intake:id/edit_patient_name",
  "dev.pickforge.examples.intake:id/btn_save_intake",
];
const EXPECTED_CLICKABLE_INTAKE_IDS = [
  "dev.pickforge.examples.intake:id/btn_quick_note",
  "dev.pickforge.examples.intake:id/edit_patient_name",
  "dev.pickforge.examples.intake:id/btn_save_intake",
];

const PRESETS = {
  "seeded-failure": {
    scenario: "Patient intake rules check (seeded failures)",
    uiTree: path.join(EXAMPLE_DIR, "fixtures/seeded-failure/ui-tree.xml"),
    logcat: path.join(EXAMPLE_DIR, "fixtures/seeded-failure/logcat.txt"),
    logMarker: "preset-seeded-failure",
    capturedAt: "2026-10-28T16:00:00Z",
    appBuild: "examples-intake-0.1.0-debug",
    observed: { density: 420, fontScale: 1.0, darkMode: false, locale: "en-US" },
  },
  "after-fixing-logcat": {
    scenario: "Patient intake rules check (logcat canary leak fixed)",
    uiTree: path.join(EXAMPLE_DIR, "fixtures/seeded-failure/ui-tree.xml"),
    logcat: path.join(EXAMPLE_DIR, "fixtures/after-fix/logcat.txt"),
    logMarker: "preset-after-fix",
    capturedAt: "2026-10-28T16:05:00Z",
    appBuild: "examples-intake-0.1.0-debug",
    observed: { density: 420, fontScale: 1.0, darkMode: false, locale: "en-US" },
  },
  "after-fix": {
    scenario: "Patient intake rules check (all seeded failures fixed)",
    uiTree: path.join(EXAMPLE_DIR, "fixtures/after-fix/ui-tree.xml"),
    logcat: path.join(EXAMPLE_DIR, "fixtures/after-fix/logcat.txt"),
    logMarker: "preset-after-fix",
    capturedAt: "2026-10-28T16:10:00Z",
    appBuild: "examples-intake-0.1.0-debug",
    observed: { density: 420, fontScale: 1.0, darkMode: false, locale: "en-US" },
  },
};

function normalizeClause(text) {
  return text.replace(/\s+/g, " ").trim();
}

const FORBIDDEN_SINGLE_LINE_CHARS_RE =
  /[\p{Cc}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu;
const HAS_FORBIDDEN_SINGLE_LINE_CHAR_RE =
  /[\p{Cc}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

function sanitizeVersionValue(raw) {
  const cleaned = raw
    .replace(FORBIDDEN_SINGLE_LINE_CHARS_RE, " ")
    .replace(/ +/g, " ")
    .trim();
  const chars = Array.from(cleaned);
  const bounded = chars.length > 120 ? chars.slice(0, 120).join("").trimEnd() : cleaned;
  const value = !isBlankRecorderField(bounded) ? bounded : "invalid";
  return { value, altered: value !== raw };
}

const FENCE_RE = /^(`{3,}(?=[^`]*$)|~{3,})/;
const RULE_HEADING_RE = /^##(?:[ \t]+(.*?))??(?:[ \t]+#+)?[ \t]*$/s;
const VERSION_RE = /^ {0,3}Version:[ \t]*(.+?)[ \t]*$/s;
const UNDERLINE_RE = /^ {0,3}(?:-+|=+)[ \t]*$/;
const HTML_RE = /<!--|^ {0,3}<(?:[!?]|\/?[a-z][a-z0-9-]*(?:[\s/>]|$))/i;
/** A fence or rule heading that is indented, or inside a list or quote. */
const NESTED_RE = /^(?:[ \t]|>|[-+*][ \t]|\d{1,9}[.)][ \t])+(?:`{3}|~{3}|##(?:[ \t]|$))/;
const OTHER_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const INDENTED_CODE_RE = /^(?: {4}| {0,3}\t)/;

/** Name the syntax on this line that the scanner cannot read with certainty. */
function unsupportedSyntax(line, state) {
  if (NESTED_RE.test(line)) return "an indented or nested code fence or rule heading";
  if (state.fence !== null) return null;
  if (HTML_RE.test(line)) return "an HTML block or comment";
  if (state.afterText && UNDERLINE_RE.test(line)) return "an underlined heading";
  if (state.rawSections.length === 0 && VERSION_RE.test(line) && (state.afterText || line.startsWith(" "))) {
    return 'a "Version:" line that is indented or inside a paragraph';
  }
  return null;
}

/** Consume a line that opens, continues or closes a fenced code block. */
function stepFence(line, state) {
  const marker = FENCE_RE.exec(line)?.[1];
  if (state.fence === null) {
    if (marker === undefined) return false;
    state.fence = marker;
  } else if (marker?.startsWith(state.fence) && line.replace(/[ \t]+$/, "") === marker) {
    state.fence = null;
  }
  state.rawSections.at(-1)?.bodyLines.push(line);
  state.afterText = false;
  return true;
}

function stepText(line, state) {
  const isBlank = /^[ \t]*$/.test(line);
  const isIndentedCode = !state.afterText && !isBlank && INDENTED_CODE_RE.test(line);
  const section = state.rawSections.at(-1);
  if (section !== undefined) {
    section.bodyLines.push(line);
    if (isIndentedCode) section.hasCodeBlock = true;
  } else {
    const version = VERSION_RE.exec(line);
    if (version) state.versions.push(version[1]);
  }
  state.afterText = !isBlank && !isIndentedCode && !OTHER_HEADING_RE.test(line);
}

/**
 * Split a rules file into its "Version:" lines and "## <id>: <title>" sections.
 * Only unindented code fences can hide a heading. Syntax that needs a full
 * Markdown parser is rejected, so no rule is skipped silently.
 */
function scanRulesDocument(content, rulesPath) {
  const state = { versions: [], rawSections: [], fence: null, afterText: false };
  for (const [index, line] of content.split("\n").entries()) {
    const unsupported = unsupportedSyntax(line, state);
    if (unsupported !== null) {
      throw new Error(
        `Rules file ${rulesPath} line ${index + 1} has ${unsupported}; write each rule as an unindented "## <id>: <title>"`,
      );
    }
    if (stepFence(line, state)) continue;
    const heading = RULE_HEADING_RE.exec(line);
    if (heading) {
      state.rawSections.push({ rawHeading: heading[1] ?? "", bodyLines: [], hasCodeBlock: false });
      state.afterText = false;
    } else {
      stepText(line, state);
    }
  }
  if (state.fence !== null) {
    throw new Error(`Rules file ${rulesPath} has a code fence that is never closed`);
  }
  return state;
}

function isBlankRecorderField(value) {
  return value.replace(/\uFEFF/g, "").trim().length === 0;
}

function sanitizeRuleTitle(raw) {
  const cleaned = raw
    .replace(FORBIDDEN_SINGLE_LINE_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(cleaned);
  const bounded = chars.length > 200 ? chars.slice(0, 200).join("").trimEnd() : cleaned;
  return !isBlankRecorderField(bounded) ? bounded : "(untitled heading)";
}

function validateExplicitRuleId(id, rulesPath) {
  if (isBlankRecorderField(id)) {
    throw new Error(`Rules file ${rulesPath} defines a blank rule heading ID`);
  }
  if (HAS_FORBIDDEN_SINGLE_LINE_CHAR_RE.test(id)) {
    throw new Error(
      `Rules file ${rulesPath} defines rule heading ID with forbidden control characters`,
    );
  }
  if (Array.from(id).length > 80) {
    throw new Error(
      `Rules file ${rulesPath} defines rule heading ID "${id.slice(0, 40)}..." exceeding 80 characters`,
    );
  }
}

const MAX_RECORDER_RULES = 64;
const MAX_RECORDER_SOURCE_CHARS = 300;

function validateRuleSource(source, rulesPath) {
  if (isBlankRecorderField(source)) {
    throw new Error(`Resolved rule source for ${rulesPath} is blank`);
  }
  if (HAS_FORBIDDEN_SINGLE_LINE_CHAR_RE.test(source)) {
    throw new Error(`Resolved rule source for ${rulesPath} contains forbidden control characters`);
  }
  if (Array.from(source).length > MAX_RECORDER_SOURCE_CHARS) {
    throw new Error(
      `Resolved rule source for ${rulesPath} exceeds the recorder limit of ${MAX_RECORDER_SOURCE_CHARS} characters`,
    );
  }
}

function parseSections(rawSections, rulesPath) {
  if (rawSections.length > MAX_RECORDER_RULES) {
    throw new Error(
      `Rules file ${rulesPath} defines ${rawSections.length} rule sections, exceeding the recorder limit of ${MAX_RECORDER_RULES}`,
    );
  }
  const parsed = rawSections.map((entry) => {
    const named = /^([^:]*):(?:[ \t]+(.*)|[ \t]*)$/s.exec(entry.rawHeading);
    return {
      entry,
      explicitId: named ? named[1].replace(/^ +| +$/g, "") : null,
      rawTitle: named ? normalizeClause(named[2] ?? "") : normalizeClause(entry.rawHeading),
    };
  });
  const explicitIds = new Set();
  for (const item of parsed) {
    if (item.explicitId === null) continue;
    validateExplicitRuleId(item.explicitId, rulesPath);
    if (explicitIds.has(item.explicitId)) {
      throw new Error(`Rules file ${rulesPath} defines duplicate rule heading "## ${item.explicitId}:"`);
    }
    explicitIds.add(item.explicitId);
  }
  const sections = new Map();
  let nextSynthetic = 1;
  for (const item of parsed) {
    let id = item.explicitId;
    if (id === null) {
      while (explicitIds.has(`RULE-HEADING-${nextSynthetic}`) || sections.has(`RULE-HEADING-${nextSynthetic}`)) {
        nextSynthetic += 1;
      }
      id = `RULE-HEADING-${nextSynthetic}`;
      nextSynthetic += 1;
    }
    const rawBody = item.entry.bodyLines.join(" ");
    const hasForbiddenBodyChar = HAS_FORBIDDEN_SINGLE_LINE_CHAR_RE.test(rawBody.replace(/[\t\n]/g, " "));
    const body = normalizeClause(rawBody);
    sections.set(id, {
      title: sanitizeRuleTitle(item.rawTitle),
      rawTitle: item.rawTitle,
      body,
      hasCodeBlock: item.entry.hasCodeBlock,
      hasForbiddenChar: HAS_FORBIDDEN_SINGLE_LINE_CHAR_RE.test(item.entry.rawHeading) || hasForbiddenBodyChar,
    });
  }
  return sections;
}

function resolveRuleSource(absoluteRulesPath, projectDir = EXAMPLE_DIR) {
  const baseDir = path.resolve(projectDir);
  const rel = path.relative(baseDir, absoluteRulesPath);
  if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join("/");
  }
  return pathToFileURL(absoluteRulesPath).href;
}

export function parseMarkdownRules(rulesPath, projectDir = EXAMPLE_DIR) {
  const absolute = path.resolve(rulesPath);
  const content = fs.readFileSync(absolute, "utf8").replace(/\r\n?/g, "\n");
  const { rawSections, versions } = scanRulesDocument(content, rulesPath);
  if (versions.length === 0) {
    throw new Error(`Rules file ${rulesPath} is missing a top-level "Version: <version>" header line`);
  }
  if (versions.length > 1) {
    throw new Error(`Rules file ${rulesPath} defines multiple top-level "Version:" header lines`);
  }
  const sanitizedVersion = sanitizeVersionValue(versions[0]);
  const version = sanitizedVersion.value;
  const sections = parseSections(rawSections, rulesPath);
  const rules = new Map();
  const matchesImplemented = new Map();
  for (const id of REQUIRED_RULE_IDS) {
    const section = sections.get(id);
    if (!section) {
      throw new Error(`Rules file ${rulesPath} is missing required rule heading "## ${id}: <title>"`);
    }
    rules.set(id, section.title);
    const fixed = IMPLEMENTED_RULE_CLAUSES.get(id);
    const sameVersion = !sanitizedVersion.altered && version === IMPLEMENTED_RULES_VERSION;
    const sameClause =
      !section.hasCodeBlock &&
      !section.hasForbiddenChar &&
      section.rawTitle === fixed.title &&
      section.body === fixed.body;
    matchesImplemented.set(id, sameVersion && sameClause);
  }
  const requiredSet = new Set(REQUIRED_RULE_IDS);
  const extraRules = [];
  for (const [id, section] of sections) {
    if (!requiredSet.has(id)) {
      extraRules.push({ id, title: section.title });
    }
  }
  const source = resolveRuleSource(absolute, projectDir);
  validateRuleSource(source, rulesPath);
  return { source, version, rules, matchesImplemented, extraRules };
}

function parseOptionalDensity(raw) {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 10000) {
    throw new Error("--density must be an integer from 1 to 10000");
  }
  return num;
}

function parseOptionalFontScale(raw) {
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0 || num > 10) {
    throw new Error("--font-scale must be a finite number greater than 0 and at most 10");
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
  const density = parseOptionalDensity(values.density);
  const fontScale = parseOptionalFontScale(values["font-scale"]);
  const darkMode = parseOptionalBool(values["dark-mode"], "--dark-mode");
  if (density !== undefined) observed.density = density;
  if (fontScale !== undefined) observed.fontScale = fontScale;
  if (darkMode !== undefined) observed.darkMode = darkMode;
  if (values.locale !== undefined) observed.locale = values.locale;
  return observed;
}

function hasLiveFlags(values) {
  const keys = [
    "ui-tree",
    "logcat",
    "log-marker",
    "density",
    "app-build",
    "locale",
    "font-scale",
    "dark-mode",
    "captured-at",
  ];
  return keys.some((key) => values[key] !== undefined);
}

const LOG_MARKER_RE = /^[A-Za-z0-9._-]+$/;

function isValidLogMarker(value) {
  return typeof value === "string" && value.length >= 1 && value.length <= 200 && LOG_MARKER_RE.test(value);
}

function parseOptionalLogMarker(raw) {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!isValidLogMarker(trimmed)) {
    throw new Error("--log-marker must be a non-empty identifier (1-200 chars matching [A-Za-z0-9._-])");
  }
  return trimmed;
}

function parseOptions(argv) {
  const { values } = parseCliArgs({
    args: argv,
    options: {
      preset: { type: "string" },
      rules: { type: "string", default: DEFAULT_RULES_PATH },
      "ui-tree": { type: "string" },
      logcat: { type: "string" },
      "log-marker": { type: "string" },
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
      logMarker: parseOptionalLogMarker(values["log-marker"]),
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
    logMarker: preset.logMarker,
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

function encodeXmlAttr(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function recordIntakeNodeIdentity(node, state) {
  const resId = node.attrs["resource-id"];
  if (!resId) return;
  state.intakeIds.add(resId);
  if (node.attrs.clickable === "true") state.clickableIntakeIds.add(resId);
}

/**
 * Filter the validated tree to `dev.pickforge.examples.intake` iteratively.
 * Intake nodes directly under excluded foreign nodes are promoted to top-level
 * roots under `<hierarchy>` instead of spliced into an enclosing intake parent,
 * preserving clickable/package boundaries for label inheritance.
 */
function collectIntakeNodes(rootChildren, state) {
  const roots = [];
  const stack = [];
  for (let i = rootChildren.length - 1; i >= 0; i -= 1) {
    stack.push({ node: rootChildren[i], parentTarget: roots });
  }
  while (stack.length > 0) {
    const { node, parentTarget } = stack.pop();
    const isIntake = node.attrs.package === "dev.pickforge.examples.intake";
    let childTarget = roots;
    if (isIntake) {
      recordIntakeNodeIdentity(node, state);
      const copy = { attrs: node.attrs, children: [] };
      parentTarget.push(copy);
      childTarget = copy.children;
    }
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      stack.push({ node: node.children[i], parentTarget: childTarget });
    }
  }
  return roots;
}

const LABEL_ATTRS = new Set(["text", "content-desc", "hint"]);
const SAFE_NODE_ID_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
function sanitizeSerializedAttr(key, value, isClickable) {
  if (LABEL_ATTRS.has(key)) {
    return isClickable && hasUsableLabel(value) ? "label" : "";
  }
  if (key === "resource-id" || key === "class") {
    return SAFE_NODE_ID_RE.test(value) ? value : "";
  }
  return value;
}

function serializeNodes(rootNodes) {
  const parts = [];
  const stack = [];
  for (let i = rootNodes.length - 1; i >= 0; i -= 1) {
    stack.push({ kind: "open", node: rootNodes[i] });
  }
  while (stack.length > 0) {
    const item = stack.pop();
    if (item.kind === "close") {
      parts.push("</node>");
      continue;
    }
    const isClickable = item.node.attrs.clickable === "true";
    const attrs = Object.entries(item.node.attrs)
      .map(([k, v]) => ` ${k}="${encodeXmlAttr(sanitizeSerializedAttr(k, v, isClickable))}"`)
      .join("");
    if (item.node.children.length === 0) {
      parts.push(`<node${attrs} />`);
      continue;
    }
    parts.push(`<node${attrs}>`);
    stack.push({ kind: "close" });
    for (let i = item.node.children.length - 1; i >= 0; i -= 1) {
      stack.push({ kind: "open", node: item.node.children[i] });
    }
  }
  return parts.join("");
}

function inspectAndFilterIntakeTree(xml) {
  const hierarchy = parseStrictUiHierarchy(xml);
  if (hierarchy === null) {
    return {
      intakeXml: undefined,
      error:
        "Captured UI tree XML is malformed or truncated (invalid tags, attributes, or entities); tree rules could not be verified.",
    };
  }
  const state = { intakeIds: new Set(), clickableIntakeIds: new Set() };
  const intakeNodes = collectIntakeNodes(hierarchy.roots, state);
  const missing = EXPECTED_INTAKE_IDS.filter((id) => !state.intakeIds.has(id));
  if (missing.length > 0) {
    return {
      intakeXml: undefined,
      error: `Captured UI tree is missing expected PatientIntakeActivity control(s): ${missing.join(", ")}; tree rules could not be verified.`,
    };
  }
  const missingClickable = EXPECTED_CLICKABLE_INTAKE_IDS.filter(
    (id) => !state.clickableIntakeIds.has(id),
  );
  if (missingClickable.length > 0) {
    return {
      intakeXml: undefined,
      error: `Captured UI tree is missing clickable state on expected PatientIntakeActivity control(s): ${missingClickable.join(", ")}; tree rules could not be verified.`,
    };
  }
  return {
    intakeXml: `<hierarchy>${serializeNodes(intakeNodes)}</hierarchy>`,
    error: undefined,
  };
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

const THREADTIME_MARKER_RE =
  /^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+\d+\s+[VDIWEFA]\s+PickforgeRulesStart\s*:\s*(.*)$/;
const BRIEF_MARKER_RE = /^[VDIWEFA]\/PickforgeRulesStart(?:\(\s*\d+\))?:\s*(.*)$/;
const THREADTIME_SAVE_RE =
  /^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+\d+\s+[VDIWEFA]\s+PatientIntake\s*:\s*Saved intake record status=ok\s*$/;
const BRIEF_SAVE_RE =
  /^[VDIWEFA]\/PatientIntake(?:\(\s*\d+\))?:\s*Saved intake record status=ok\s*$/;

function extractRunMarkerLine(line) {
  const m = THREADTIME_MARKER_RE.exec(line) ?? BRIEF_MARKER_RE.exec(line);
  return m ? m[1].trim() : null;
}

function sliceLogAfterRunMarker(logs, logMarker) {
  if (!logMarker) {
    return {
      ok: false,
      summary:
        "No --log-marker was supplied to confirm the start of this run in logcat; emit a unique PickforgeRulesStart marker before driving the flow so earlier evicted lines cannot masquerade as a clean run.",
    };
  }
  if (!isValidLogMarker(logMarker)) {
    return {
      ok: false,
      summary:
        "The supplied --log-marker is invalid (must be 1-200 chars matching [A-Za-z0-9._-]); synthetic canary check could not be verified.",
    };
  }
  const safeMarker = redactSecrets(logMarker);
  const lines = logs.split(/\r\n|\n|\r/);
  const matches = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (extractRunMarkerLine(lines[i].trim()) === logMarker) matches.push(i);
  }
  if (matches.length === 0) {
    return {
      ok: false,
      summary: `Captured logcat does not contain the run-start marker "${safeMarker}" under tag PickforgeRulesStart; earlier log lines may have been evicted, so the synthetic canary check could not be verified.`,
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      summary: `Captured logcat contains duplicate PickforgeRulesStart markers for "${safeMarker}"; use a unique marker per run so the log interval is unambiguous.`,
    };
  }
  const markerIdx = matches[0];
  let endIdx = lines.length;
  for (let i = markerIdx + 1; i < lines.length; i += 1) {
    if (extractRunMarkerLine(lines[i].trim()) !== null) {
      endIdx = i;
      break;
    }
  }
  return { ok: true, scopedText: lines.slice(markerIdx + 1, endIdx).join("\n") };
}

function hasExercisedSaveLogRecord(logs) {
  const lines = logs
    .split(/\r\n|\n|\r/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("--------- beginning of "));
  return lines.some((line) => THREADTIME_SAVE_RE.test(line) || BRIEF_SAVE_RE.test(line));
}

function unverifiedLogcatResult(id, meta, scope, summary) {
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
    summary,
  };
}

function buildLogcatRule(meta, decodedLog, logMarker) {
  const id = "R-PRIV-LOGCAT-CANARY";
  const scope = "PatientIntakeActivity save flow";
  if (!meta.matchesImplemented.get(id)) {
    return unverifiedRuleMismatch(id, meta, "log-search", scope, "Intake logcat");
  }
  if (!decodedLog.ok) {
    return unverifiedLogcatResult(id, meta, scope, decodedLog.summary);
  }
  const scoped = sliceLogAfterRunMarker(decodedLog.text, logMarker);
  if (!scoped.ok) {
    return unverifiedLogcatResult(id, meta, scope, scoped.summary);
  }
  const logs = scoped.scopedText;
  const safeMarker = redactSecrets(logMarker);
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
      summary: `Synthetic canary identifier(s) matched in logcat after PickforgeRulesStart marker "${safeMarker}": ${matched.join(", ")}.`,
    };
  }
  if (logs.includes("[REDACTED]")) {
    return unverifiedLogcatResult(
      id,
      meta,
      scope,
      `Run-scoped logcat after PickforgeRulesStart marker "${safeMarker}" contains [REDACTED] placeholders that could hide a synthetic canary; inspect the unredacted run-scoped stream before redacting for storage.`,
    );
  }
  if (!hasExercisedSaveLogRecord(logs)) {
    return unverifiedLogcatResult(
      id,
      meta,
      scope,
      `Captured logcat after PickforgeRulesStart marker "${safeMarker}" does not contain an exercised PatientIntake save-flow record; synthetic canary check could not be verified.`,
    );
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
    summary: `Synthetic canaries (${SYNTHETIC_CANARIES.join(", ")}) were not found in this run after PickforgeRulesStart marker "${safeMarker}".`,
  };
}

function buildContrastRule(meta) {
  const id = "R-A11Y-CONTRAST";
  if (!meta.matchesImplemented.get(id)) {
    return {
      id,
      title: meta.rules.get(id),
      source: meta.source,
      version: meta.version,
      method: "uncheckable",
      status: "unverified",
      scope: "Local rules file",
      evidence: [],
      summary: `Rule definition in ${meta.source} (version ${meta.version}) differs from the implemented check in verify-rules.mjs; update the evaluator before recording a pass or failure.`,
    };
  }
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

function buildUnsupportedRule(extra, meta) {
  return {
    id: extra.id,
    title: extra.title,
    source: meta.source,
    version: meta.version,
    method: "uncheckable",
    status: "unverified",
    scope: "Local rules file",
    evidence: [],
    summary: `Rule ${extra.id} is not implemented by verify-rules.mjs and was not verified.`,
  };
}

function resolveOutcome(ruleResults, hasUnsupportedRules) {
  if (ruleResults.some((r) => r.status === "failed")) return "failed";
  if (hasUnsupportedRules) return "inconclusive";
  if (ruleResults.some((r) => r.method !== "uncheckable" && r.status === "unverified")) {
    return "inconclusive";
  }
  return "passed";
}

function readBoundedBytes(fd, maxBytes) {
  const chunks = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const toRead = Math.min(buf.length, maxBytes + 1 - total);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, total);
    if (bytesRead === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    total += bytesRead;
    if (total > maxBytes) return { oversized: true, buffer: undefined };
  }
  return { oversized: false, buffer: Buffer.concat(chunks, total) };
}

function sameFileStat(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

// eslint-disable-next-line no-control-regex
const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

function hasControlOrBidi(value) {
  return CONTROL_OR_BIDI_RE.test(value);
}

function unavailableResult(capturedAt, label, reason) {
  const cleaned = reason.replace(/[\r\n\t]+/g, " ").trim().slice(0, 300) || "unavailable";
  return {
    ok: false,
    capturedAt,
    unavailableReason: cleaned,
    summary: `Captured ${label} file could not be recorded (${cleaned}); dependent rule(s) could not be verified.`,
  };
}

function findRecorderBinary() {
  if (process.env.PICKFORGE_BIN) return process.env.PICKFORGE_BIN;
  const repoRoot = path.resolve(EXAMPLE_DIR, "../..");
  const candidates = [
    path.join(repoRoot, "target/release/pickforge"),
    path.join(repoRoot, "target/debug/pickforge"),
  ]
    .map((candidate) => {
      try {
        const stat = fs.statSync(candidate);
        return stat.isFile() ? { candidate, mtimeMs: stat.mtimeMs } : null;
      } catch {
        return null;
      }
    })
    .filter((entry) => entry !== null)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.candidate ?? "pickforge";
}

function checkWithRecorderCli(absolutePath, origin, expectedSha256) {
  const bin = findRecorderBinary();
  let stdout = "";
  try {
    stdout = execFileSync(
      bin,
      ["evidence", "check-artifact", "--origin", origin, "--path", absolutePath, "--json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (error) {
    if (error && typeof error === "object" && typeof error.stdout === "string" && error.stdout.trim()) {
      stdout = error.stdout;
    } else {
      return null;
    }
  }
  try {
    const parsed = JSON.parse(stdout);
    if (typeof parsed !== "object" || parsed === null || typeof parsed.ok !== "boolean") {
      return null;
    }
    if (!parsed.ok) {
      return {
        ok: false,
        reason:
          typeof parsed.reason === "string"
            ? redactSecrets(parsed.reason)
            : "recorder rejected text artifact",
      };
    }
    if (typeof parsed.sourceSha256 !== "string" || parsed.sourceSha256.toLowerCase() !== expectedSha256) {
      return { ok: false, reason: "source changed while checking with recorder" };
    }
    return { ok: true };
  } catch {
    return null;
  }
}

const FS_ERROR_REASONS = new Map([
  ["ENOENT", "capture file does not exist (ENOENT)"],
  ["EACCES", "permission denied reading capture file (EACCES)"],
  ["EPERM", "operation not permitted reading capture file (EPERM)"],
  ["EISDIR", "capture path is a directory (EISDIR)"],
  ["ENOTDIR", "capture path parent is not a directory (ENOTDIR)"],
  ["ELOOP", "source must be a non-symlink regular file (ELOOP)"],
  ["ENAMETOOLONG", "capture path exceeds system limit (ENAMETOOLONG)"],
  ["EIO", "I/O error reading capture file (EIO)"],
]);

function errorReason(error) {
  const code =
    error && typeof error === "object" && typeof error.code === "string" ? error.code : undefined;
  if (code !== undefined) {
    return FS_ERROR_REASONS.get(code) ?? `filesystem error (${code})`;
  }
  return "filesystem error reading capture file";
}

function closeFdQuietly(fd) {
  try {
    fs.closeSync(fd);
    return undefined;
  } catch (error) {
    return errorReason(error);
  }
}

function readVerifiedFdBody(fd, before) {
  const opened = fs.fstatSync(fd);
  if (!opened.isFile() || !sameFileStat(before, opened)) {
    return { reason: "source changed while opening" };
  }
  if (opened.nlink > 1) return { reason: "hardlinked source is refused" };
  const readResult = readBoundedBytes(fd, MAX_TEXT_ARTIFACT_BYTES);
  if (readResult.oversized) return { reason: "text artifact exceeds 4 MiB" };
  const after = fs.fstatSync(fd);
  if (!sameFileStat(opened, after) || after.size !== readResult.buffer.length) {
    return { reason: "source changed while copying" };
  }
  return { opened, buffer: readResult.buffer };
}

function openAndReadVerifiedFd(absolutePath, before) {
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(absolutePath, openFlags);
  } catch (error) {
    return { reason: errorReason(error) };
  }
  let result;
  try {
    result = readVerifiedFdBody(fd, before);
  } catch (error) {
    result = { reason: errorReason(error) };
  }
  const closeReason = closeFdQuietly(fd);
  if (result.reason === undefined && closeReason !== undefined) {
    return { reason: closeReason };
  }
  return result;
}

function verifyPathAfterRead(absolutePath, opened) {
  let pathAfter;
  try {
    pathAfter = fs.lstatSync(absolutePath);
  } catch (error) {
    return errorReason(error);
  }
  if (pathAfter.isSymbolicLink() || !pathAfter.isFile() || !sameFileStat(opened, pathAfter)) {
    return "source path was replaced while copying";
  }
  if (pathAfter.nlink > 1) return "hardlinked source is refused";
  return null;
}

function readSafeCaptureBytes(absolutePath, label, explicitTimestamp) {
  const fallbackTs = explicitTimestamp ?? new Date().toISOString();
  if (hasControlOrBidi(absolutePath)) {
    return unavailableResult(fallbackTs, label, "artifact source contains a control or bidi-control character");
  }
  let before;
  try {
    before = fs.lstatSync(absolutePath);
  } catch (error) {
    return unavailableResult(fallbackTs, label, errorReason(error));
  }
  const capturedAt = explicitTimestamp ?? before.mtime.toISOString();
  if (before.isSymbolicLink() || !before.isFile()) {
    return unavailableResult(capturedAt, label, "source must be a non-symlink regular file");
  }
  if (before.size > MAX_TEXT_ARTIFACT_BYTES) {
    return unavailableResult(capturedAt, label, "text artifact exceeds 4 MiB");
  }
  const read = openAndReadVerifiedFd(absolutePath, before);
  if (read.reason) return unavailableResult(capturedAt, label, read.reason);
  const afterError = verifyPathAfterRead(absolutePath, read.opened);
  if (afterError) return unavailableResult(capturedAt, label, afterError);
  return { ok: true, buffer: read.buffer, capturedAt };
}

function readCheckedCaptureFile(filePath, label, origin, explicitTimestamp) {
  const absolutePath = path.resolve(filePath);
  const raw = readSafeCaptureBytes(absolutePath, label, explicitTimestamp);
  if (!raw.ok) return raw;
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw.buffer);
  } catch {
    return unavailableResult(raw.capturedAt, label, "text artifact is not valid UTF-8");
  }
  const sourceSha256 = createHash("sha256").update(raw.buffer).digest("hex");
  const cliCheck = checkWithRecorderCli(absolutePath, origin, sourceSha256);
  if (cliCheck === null) {
    return unavailableResult(
      raw.capturedAt,
      label,
      "compatible pickforge recorder preflight check could not run; set PICKFORGE_BIN or build/install pickforge",
    );
  }
  if (!cliCheck.ok) {
    return unavailableResult(raw.capturedAt, label, cliCheck.reason);
  }
  return { ok: true, text, sourcePath: absolutePath, sourceSha256, capturedAt: raw.capturedAt };
}

function buildTextArtifact(decoded, spec) {
  if (decoded.ok) {
    return {
      kind: spec.kind,
      origin: spec.origin,
      label: spec.label,
      source: decoded.sourcePath,
      sourceSha256: decoded.sourceSha256,
      capturedAt: decoded.capturedAt,
    };
  }
  return {
    kind: spec.kind,
    origin: spec.origin,
    label: spec.label,
    unavailable: decoded.unavailableReason,
    capturedAt: decoded.capturedAt,
  };
}

function resolveAfterSummary(outcome) {
  if (outcome === "passed") return "All checkable rules passed on rerun; uncheckable rules remain unverified.";
  if (outcome === "failed") return "Detected rule failure(s) tied to runtime artifacts.";
  return "One or more rules could not be verified from the supplied artifacts or evaluator.";
}

export function evaluateLocalRules(options) {
  const { scenario, uiTree, logcat, logMarker, observed = {}, appBuild, capturedAt, projectDir } = options;
  const meta = parseMarkdownRules(options.rulesPath ?? DEFAULT_RULES_PATH, projectDir);
  const decodedTree = readCheckedCaptureFile(uiTree, "UI tree", "android-ui-tree", capturedAt);
  const decodedLog = readCheckedCaptureFile(logcat, "logcat", "android-logcat", capturedAt);
  const density = observed.density;
  const hasDensity = typeof density === "number" && Number.isFinite(density) && density > 0;
  const inspected = decodedTree.ok
    ? inspectAndFilterIntakeTree(decodedTree.text)
    : { intakeXml: undefined, error: decodedTree.summary };
  const report = analyzeUiTreeAccessibility(
    inspected.intakeXml ?? "",
    hasDensity
      ? { density, redact: redactSecrets, requireOwnUsableLabel: true }
      : { redact: redactSecrets, requireOwnUsableLabel: true },
  );
  const treeCaptureError =
    inspected.error ??
    (report.clickableNodes < EXPECTED_CLICKABLE_INTAKE_IDS.length
      ? "Captured UI tree did not parse all expected clickable PatientIntakeActivity controls; tree rules could not be verified."
      : undefined);
  const byCheck = new Map(report.checks.map((c) => [c.name, c]));
  const unlabeled = report.findings.filter((f) => f.kind === "unlabeled-clickable");
  const smallTargets = report.findings.filter((f) => f.kind === "small-touch-target");

  const ruleResults = [
    buildTreeRule("R-A11Y-LABEL", meta, byCheck.get(ANDROID_A11Y_HEURISTIC_CHECKS.unlabeledClickable), unlabeled, treeCaptureError),
    buildTreeRule("R-A11Y-TARGET-48DP", meta, byCheck.get(ANDROID_A11Y_HEURISTIC_CHECKS.smallTouchTarget), smallTargets, treeCaptureError),
    buildLogcatRule(meta, decodedLog, logMarker),
    buildContrastRule(meta),
    ...meta.extraRules.map((extra) => buildUnsupportedRule(extra, meta)),
  ];
  const hasChangedRequiredRule = REQUIRED_RULE_IDS.some((id) => !meta.matchesImplemented.get(id));
  const outcome = resolveOutcome(ruleResults, meta.extraRules.length > 0 || hasChangedRequiredRule);
  const treeArtifact = buildTextArtifact(decodedTree, {
    kind: "tree",
    origin: "android-ui-tree",
    label: "Intake UI tree",
  });
  const logArtifact = buildTextArtifact(decodedLog, {
    kind: "log",
    origin: "android-logcat",
    label: "Intake logcat",
  });
  const checks =
    treeCaptureError === undefined
      ? toAndroidAccessibilityEvidenceChecks(report)
      : toAndroidAccessibilityEvidenceChecks(report).map((check) => ({
          ...check,
          status: "unknown",
          summary: treeCaptureError,
        }));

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
      artifacts: [treeArtifact, logArtifact],
    },
    after: {
      summary: resolveAfterSummary(outcome),
      observations: [],
      artifacts: [],
    },
    sourceChanges: [],
    checks,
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
