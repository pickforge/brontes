#!/usr/bin/env node
/**
 * Read plain-Markdown rules from `./rules.md` (no custom policy language),
 * evaluate them against captured Android UI-tree XML and logcat artifacts, and
 * emit a schema v4 `pickforge evidence record` payload with linked `ruleResults`.
 *
 * Uses only synthetic patient canaries (`PAT-SYNTH-0042`, `SYNTH-MRN-9001`).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs as parseCliArgs } from "node:util";
import {
  ANDROID_A11Y_HEURISTIC_CHECKS,
  analyzeUiTreeAccessibility,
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

function collectLevelTwoHeadings(content) {
  const headings = [];
  const lines = content.split(/\r?\n/);
  let offset = 0;
  let fence = null;
  for (const line of lines) {
    const lineEnd = offset + line.length;
    const fenceMatch = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (fence === null) fence = { ch: marker[0], len: marker.length };
      else if (marker[0] === fence.ch && marker.length >= fence.len && /^\s*$/.test(line.slice(fenceMatch[0].length))) {
        fence = null;
      }
    } else if (fence === null) {
      const heading = /^[ ]{0,3}##[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
      if (heading) headings.push({ text: heading[1].trim(), start: offset, bodyStart: lineEnd });
    }
    offset = lineEnd + 1;
  }
  return headings;
}

function parseSections(content, rulesPath) {
  const sections = new Map();
  const headings = collectLevelTwoHeadings(content);
  for (let i = 0; i < headings.length; i += 1) {
    const heading = headings[i];
    const named = /^([^:\s][^:]*?):\s+(.+)$/.exec(heading.text);
    const id = named ? named[1].trim() : `RULE-HEADING-${i + 1}`;
    const title = named ? named[2].trim() : heading.text;
    if (sections.has(id)) {
      throw new Error(`Rules file ${rulesPath} defines duplicate rule heading "## ${id}:"`);
    }
    const bodyEnd = i + 1 < headings.length ? headings[i + 1].start : content.length;
    const body = normalizeClause(content.slice(heading.bodyStart, bodyEnd));
    sections.set(id, { title, body });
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
  const content = fs.readFileSync(absolute, "utf8");
  const versionMatch = /^Version:\s*(.+)$/m.exec(content);
  if (!versionMatch || versionMatch[1].trim() === "") {
    throw new Error(`Rules file ${rulesPath} is missing a "Version: <version>" header line`);
  }
  const version = versionMatch[1].trim();
  const sections = parseSections(content, rulesPath);
  const rules = new Map();
  const matchesImplemented = new Map();
  for (const id of REQUIRED_RULE_IDS) {
    const section = sections.get(id);
    if (!section) {
      throw new Error(`Rules file ${rulesPath} is missing required rule heading "## ${id}: <title>"`);
    }
    rules.set(id, section.title);
    const fixed = IMPLEMENTED_RULE_CLAUSES.get(id);
    const sameVersion = version === IMPLEMENTED_RULES_VERSION;
    const sameClause = section.title === fixed.title && section.body === fixed.body;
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
  return { source, version, rules, matchesImplemented, extraRules };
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

const MAX_XML_DEPTH = 512;
const XML_DECL_RE =
  /<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.[0-9]+"|'1\.[0-9]+')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"([A-Za-z][A-Za-z0-9._-]*)"|'([A-Za-z][A-Za-z0-9._-]*)'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*\?>/y;
const XML_ENTITIES = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
]);

function isXmlSpace(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isValidXmlCharCode(cp) {
  if (cp === 0x9 || cp === 0xa || cp === 0xd) return true;
  if (cp >= 0x20 && cp <= 0xd7ff) return true;
  if (cp >= 0xe000 && cp <= 0xfffd) return true;
  return cp >= 0x10000 && cp <= 0x10ffff;
}

function hasOnlyValidXmlChars(xml, start) {
  for (let i = start; i < xml.length; i += 1) {
    const code = xml.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = xml.charCodeAt(i + 1);
      if (low < 0xdc00 || low > 0xdfff) return false;
      i += 1;
      continue;
    }
    if (!isValidXmlCharCode(code)) return false;
  }
  return true;
}

function decodeXmlEntity(token) {
  if (XML_ENTITIES.has(token)) return XML_ENTITIES.get(token);
  if (token.startsWith("#x")) {
    const hex = token.slice(2);
    if (!/^[0-9A-Fa-f]+$/.test(hex)) return null;
    const cp = Number.parseInt(hex, 16);
    return isValidXmlCharCode(cp) ? String.fromCodePoint(cp) : null;
  }
  if (token.startsWith("#")) {
    const dec = token.slice(1);
    if (!/^[0-9]+$/.test(dec)) return null;
    const cp = Number.parseInt(dec, 10);
    return isValidXmlCharCode(cp) ? String.fromCodePoint(cp) : null;
  }
  return null;
}

function decodeStrictXmlAttrValue(raw) {
  if (raw.includes("<")) return null;
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const amp = raw.indexOf("&", i);
    if (amp === -1) return out + raw.slice(i);
    out += raw.slice(i, amp);
    const semi = raw.indexOf(";", amp + 1);
    if (semi === -1) return null;
    const decoded = decodeXmlEntity(raw.slice(amp + 1, semi));
    if (decoded === null) return null;
    out += decoded;
    i = semi + 1;
  }
  return out;
}

function encodeXmlAttr(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function skipWs(xml, pos) {
  while (pos < xml.length && isXmlSpace(xml[pos])) pos += 1;
  return pos;
}

function readXmlName(xml, pos) {
  const re = /[A-Za-z_][\w:.-]*/y;
  re.lastIndex = pos;
  const match = re.exec(xml);
  return match ? { name: match[0], next: re.lastIndex } : null;
}

function readXmlAttrPair(xml, pos) {
  const nameToken = readXmlName(xml, pos);
  if (nameToken === null) return null;
  let i = skipWs(xml, nameToken.next);
  if (xml[i] !== "=") return null;
  i = skipWs(xml, i + 1);
  const quote = xml[i];
  if (quote !== '"' && quote !== "'") return null;
  const close = xml.indexOf(quote, i + 1);
  if (close === -1) return null;
  const value = decodeStrictXmlAttrValue(xml.slice(i + 1, close));
  if (value === null) return null;
  return { name: nameToken.name, value, next: close + 1 };
}

function readXmlOpenTagTail(xml, start) {
  const attrs = new Map();
  let pos = start;
  while (pos < xml.length) {
    const afterWs = skipWs(xml, pos);
    if (xml[afterWs] === ">") return { attrs, selfClosing: false, next: afterWs + 1 };
    if (xml[afterWs] === "/" && xml[afterWs + 1] === ">") {
      return { attrs, selfClosing: true, next: afterWs + 2 };
    }
    if (afterWs === pos) return null;
    const pair = readXmlAttrPair(xml, afterWs);
    if (pair === null || attrs.has(pair.name)) return null;
    attrs.set(pair.name, pair.value);
    pos = pair.next;
  }
  return null;
}

function readXmlCloseTag(xml, start, stack) {
  const nameToken = readXmlName(xml, start);
  if (nameToken === null) return null;
  const afterWs = skipWs(xml, nameToken.next);
  if (xml[afterWs] !== ">") return null;
  const top = stack.pop();
  if (top === undefined || top.name !== nameToken.name) return null;
  return afterWs + 1;
}

function stripXmlProlog(xml) {
  const start = xml.startsWith("\uFEFF") ? 1 : 0;
  if (!hasOnlyValidXmlChars(xml, start)) return null;
  let pos = start;
  if (xml.startsWith("<?xml", pos)) {
    XML_DECL_RE.lastIndex = pos;
    const match = XML_DECL_RE.exec(xml);
    if (!match) return null;
    const declaredEncoding = match[1] ?? match[2];
    if (declaredEncoding !== undefined && declaredEncoding.toLowerCase() !== "utf-8") {
      return null;
    }
    pos = XML_DECL_RE.lastIndex;
  }
  return skipWs(xml, pos);
}

function readXmlOpenTag(xml, start, stack, hasRoot) {
  if (stack.length >= MAX_XML_DEPTH) return null;
  const nameToken = readXmlName(xml, start);
  if (nameToken === null) return null;
  const expected = stack.length === 0 ? "hierarchy" : "node";
  if (nameToken.name !== expected || (stack.length === 0 && hasRoot)) return null;
  const tail = readXmlOpenTagTail(xml, nameToken.next);
  if (tail === null) return null;
  const elem = { name: nameToken.name, attrs: tail.attrs, children: [] };
  if (stack.length > 0) stack.at(-1).children.push(elem);
  if (!tail.selfClosing) stack.push(elem);
  return { elem, next: tail.next, isRoot: stack.length === (tail.selfClosing ? 0 : 1) && !hasRoot };
}

function stepStrictXmlTag(xml, pos, stack, root) {
  if (xml[pos + 1] === "/") {
    const next = readXmlCloseTag(xml, pos + 2, stack);
    return next === null ? null : { next, root };
  }
  const opened = readXmlOpenTag(xml, pos + 1, stack, root !== null);
  if (opened === null) return null;
  return { next: opened.next, root: opened.isRoot ? opened.elem : root };
}

function parseStrictUiTreeXml(xml) {
  let pos = stripXmlProlog(xml);
  if (pos === null) return null;
  const stack = [];
  let root = null;
  while (pos < xml.length) {
    pos = skipWs(xml, pos);
    if (pos >= xml.length) break;
    if (xml[pos] !== "<") return null;
    const stepped = stepStrictXmlTag(xml, pos, stack, root);
    if (stepped === null) return null;
    root = stepped.root;
    pos = stepped.next;
  }
  return root !== null && stack.length === 0 ? root : null;
}

function recordIntakeNodeIdentity(node, state) {
  const resId = node.attrs.get("resource-id");
  if (!resId) return;
  state.intakeIds.add(resId);
  if (node.attrs.get("clickable") === "true") state.clickableIntakeIds.add(resId);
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
    const isIntake = node.attrs.get("package") === "dev.pickforge.examples.intake";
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
    const attrs = [...item.node.attrs.entries()]
      .map(([k, v]) => ` ${k}="${encodeXmlAttr(v)}"`)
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
  const root = parseStrictUiTreeXml(xml);
  if (root === null) {
    return {
      intakeXml: undefined,
      error:
        "Captured UI tree XML is malformed or truncated (invalid tags, attributes, or entities); tree rules could not be verified.",
    };
  }
  const state = { intakeIds: new Set(), clickableIntakeIds: new Set() };
  const intakeNodes = collectIntakeNodes(root.children, state);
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

const THREADTIME_SAVE_RE =
  /^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+\d+\s+[VDIWEFA]\s+PatientIntake\s*:\s*Saved intake record\b/;
const BRIEF_SAVE_RE = /^[VDIWEFA]\/PatientIntake(?:\(\s*\d+\))?:\s*Saved intake record\b/;

function hasExercisedSaveLogRecord(logs) {
  const lines = logs
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("--------- beginning of "));
  return lines.some((line) => THREADTIME_SAVE_RE.test(line) || BRIEF_SAVE_RE.test(line));
}

function buildLogcatRule(meta, decodedLog) {
  const id = "R-PRIV-LOGCAT-CANARY";
  const scope = "PatientIntakeActivity save flow";
  if (!meta.matchesImplemented.get(id)) {
    return unverifiedRuleMismatch(id, meta, "log-search", scope, "Intake logcat");
  }
  if (!decodedLog.ok) {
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
      summary: decodedLog.summary,
    };
  }
  const logs = decodedLog.text;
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

function readCheckedCaptureFile(filePath, label, preserveXmlPasswordFlags, explicitTimestamp) {
  const absolutePath = path.resolve(filePath);
  const fd = fs.openSync(absolutePath, fs.constants.O_RDONLY);
  let capturedAt;
  let readResult;
  try {
    const stat = fs.fstatSync(fd);
    capturedAt = explicitTimestamp ?? stat.mtime.toISOString();
    readResult = readBoundedBytes(fd, MAX_TEXT_ARTIFACT_BYTES);
  } finally {
    fs.closeSync(fd);
  }
  if (readResult.oversized) {
    return {
      ok: false,
      capturedAt,
      unavailableReason: `Captured ${label} file exceeds the 4 MiB evidence limit`,
      summary: `Captured ${label} file exceeds the 4 MiB evidence limit; dependent rule(s) could not be verified.`,
    };
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readResult.buffer);
  } catch {
    return {
      ok: false,
      capturedAt,
      unavailableReason: `Captured ${label} file contains invalid UTF-8 bytes`,
      summary: `Captured ${label} file is not valid UTF-8; dependent rule(s) could not be verified.`,
    };
  }
  const redacted = redactSecrets(
    text,
    preserveXmlPasswordFlags ? { preserveXmlPasswordFlags: true } : {},
  );
  if (Buffer.byteLength(redacted, "utf8") > MAX_TEXT_ARTIFACT_BYTES) {
    return {
      ok: false,
      capturedAt,
      unavailableReason: `Captured ${label} file exceeds the 4 MiB evidence limit after redaction`,
      summary: `Captured ${label} file exceeds the 4 MiB evidence limit after redaction; dependent rule(s) could not be verified.`,
    };
  }
  const sourceSha256 = createHash("sha256").update(readResult.buffer).digest("hex");
  return { ok: true, text, sourcePath: absolutePath, sourceSha256, capturedAt };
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
  const { scenario, uiTree, logcat, observed = {}, appBuild, capturedAt, projectDir } = options;
  const meta = parseMarkdownRules(options.rulesPath ?? DEFAULT_RULES_PATH, projectDir);
  const decodedTree = readCheckedCaptureFile(uiTree, "UI tree", true, capturedAt);
  const decodedLog = readCheckedCaptureFile(logcat, "logcat", false, capturedAt);
  const density = observed.density;
  const hasDensity = typeof density === "number" && Number.isFinite(density) && density > 0;
  const inspected = decodedTree.ok
    ? inspectAndFilterIntakeTree(decodedTree.text)
    : { intakeXml: undefined, error: decodedTree.summary };
  const report = analyzeUiTreeAccessibility(
    inspected.intakeXml ?? "",
    hasDensity ? { density } : {},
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
    buildLogcatRule(meta, decodedLog),
    buildContrastRule(meta),
    ...meta.extraRules.map((extra) => buildUnsupportedRule(extra, meta)),
  ];
  const outcome = resolveOutcome(ruleResults, meta.extraRules.length > 0);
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
