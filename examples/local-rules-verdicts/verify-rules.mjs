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

function parseOpeningFence(line) {
  const match = /^[ ]{0,3}(`{3,}|~{3,})([\s\S]*)$/.exec(line);
  if (!match) return null;
  const marker = match[1];
  const info = match[2];
  if (marker[0] === "`" && info.includes("`")) return null;
  return { ch: marker[0], len: marker.length };
}

function isClosingFence(line, fence) {
  const match = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  return match !== null && match[1][0] === fence.ch && match[1].length >= fence.len;
}

function parseAtxHeading(line) {
  const match = /^[ ]{0,3}(#{1,6})(?:[ \t]+([\s\S]*?))?[ \t]*$/.exec(line);
  if (!match) return null;
  const level = match[1].length;
  const text = (match[2] ?? "")
    .replace(/[ \t]+#+[ \t]*$/, "")
    .replace(/^#+$/, "")
    .replace(/^[ \t]+|[ \t]+$/g, "");
  return { level, text };
}

const HTML_TYPE6_TAG =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
const HTML_TYPE6_RE = new RegExp(`^[ ]{0,3}</?(?:${HTML_TYPE6_TAG})(?:[ \\t>]|/>|$)`, "i");
const HTML_TYPE7_RE =
  /^[ ]{0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t\r\n"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/;
const THEMATIC_BREAK_RE = /^[ ]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const LIST_MARKER_RE = /^([ ]{0,3})([-+*]|\d{1,9}[.)])([ \t]+|$)/;

const SETEXT_UNDERLINE_RE = /^[ ]{0,3}(?:=+|-+)[ \t]*$/;

const HTML_BLOCK_OPENERS = [
  { open: /^[ ]{0,3}<!--/, close: (s) => s.includes("-->"), openMinLen: 0, isComment: true },
  { open: /^[ ]{0,3}<\?/, close: (s) => s.includes("?>"), openMinLen: 2, isComment: false },
  { open: /^[ ]{0,3}<![A-Za-z]/, close: (s) => s.includes(">"), openMinLen: 3, isComment: false },
  { open: /^[ ]{0,3}<!\[CDATA\[/, close: (s) => s.includes("]]>"), openMinLen: 9, isComment: false },
  {
    open: /^[ ]{0,3}<(?:pre|script|style|textarea)(?:[ \t>]|$)/i,
    close: (s) => /<\/(?:pre|script|style|textarea)>/i.test(s),
    openMinLen: 0,
    isComment: false,
  },
];

function expandLeadingIndent(text, startCol = 0) {
  let col = startCol;
  let i = 0;
  while (i < text.length) {
    if (text[i] === " ") col += 1;
    else if (text[i] === "\t") col += 4 - (col % 4);
    else break;
    i += 1;
  }
  return " ".repeat(col - startCol) + text.slice(i);
}

function leadingColumnsFrom(line, startCol) {
  let col = startCol;
  for (const ch of line) {
    if (ch === " ") col += 1;
    else if (ch === "\t") col += 4 - (col % 4);
    else break;
  }
  return col - startCol;
}

function leadingColumns(line) {
  return leadingColumnsFrom(line, 0);
}

function columnAfterPrefix(prefix, startCol = 0) {
  let col = startCol;
  for (const ch of prefix) {
    if (ch === "\t") col += 4 - (col % 4);
    else col += 1;
  }
  return col;
}

function stripIndentColumnsFrom(text, startCol, colsToConsume) {
  let col = startCol;
  let consumed = 0;
  let i = 0;
  while (i < text.length && consumed < colsToConsume) {
    if (text[i] === " ") {
      col += 1;
      consumed += 1;
      i += 1;
    } else if (text[i] === "\t") {
      const tabWidth = 4 - (col % 4);
      if (consumed + tabWidth > colsToConsume) {
        const rem = consumed + tabWidth - colsToConsume;
        return { rest: " ".repeat(rem) + text.slice(i + 1), col: startCol + colsToConsume };
      }
      col += tabWidth;
      consumed += tabWidth;
      i += 1;
    } else {
      break;
    }
  }
  return { rest: text.slice(i), col };
}

function consumeBlockquoteMarker(line, startCol = 0) {
  const expanded = expandLeadingIndent(line, startCol);
  const m = /^([ ]{0,3})>/.exec(expanded);
  if (!m) return null;
  const afterGt = m[0].length;
  const colAfterGt = startCol + m[1].length + 1;
  if (expanded[afterGt] === " ") return { rest: expanded.slice(afterGt + 1), col: colAfterGt + 1 };
  if (expanded[afterGt] === "\t") {
    const tabWidth = 4 - (colAfterGt % 4);
    return { rest: " ".repeat(tabWidth - 1) + expanded.slice(afterGt + 1), col: colAfterGt + 1 };
  }
  return { rest: expanded.slice(afterGt), col: colAfterGt };
}

function listItemFirstLineInner(line, relIndent, startCol = 0) {
  const expanded = expandLeadingIndent(line, startCol);
  const m = LIST_MARKER_RE.exec(expanded);
  if (!m) return { rest: "", col: startCol };
  const markerEnd = m[1].length + m[2].length;
  const markerEndCol = columnAfterPrefix(expanded.slice(0, markerEnd), startCol);
  const colsToConsume = Math.max(0, startCol + relIndent - markerEndCol);
  return stripIndentColumnsFrom(expanded.slice(markerEnd), markerEndCol, colsToConsume);
}

function listMarkerIndent(line, startCol = 0) {
  const expanded = expandLeadingIndent(line, startCol);
  const m = LIST_MARKER_RE.exec(expanded);
  if (!m) return null;
  const markerEnd = m[1].length + m[2].length;
  const markerEndCol = columnAfterPrefix(expanded.slice(0, markerEnd), startCol);
  const spaces = m[3];
  if (spaces === "" || /^[ \t]*$/.test(expanded.slice(markerEnd))) return markerEndCol - startCol + 1;
  const afterSpaces = columnAfterPrefix(expanded.slice(0, markerEnd + spaces.length), startCol);
  return afterSpaces - markerEndCol > 4 ? markerEndCol - startCol + 1 : afterSpaces - startCol;
}

function matchHtmlBlockOpener(line, inParagraph) {
  for (const rule of HTML_BLOCK_OPENERS) {
    const m = rule.open.exec(line);
    if (m) {
      const rest = rule.openMinLen > 0 ? line.slice(m.index + m[0].length) : line;
      return { closesOnSameLine: rule.close(rest), close: rule.close, isComment: rule.isComment };
    }
  }
  if (HTML_TYPE6_RE.test(line) || (!inParagraph && HTML_TYPE7_RE.test(line))) {
    return { closesOnSameLine: false, close: (s) => /^[ \t]*$/.test(s), isComment: false, endsOnBlank: true };
  }
  return null;
}

function canListMarkerInterruptParagraph(line) {
  const m = LIST_MARKER_RE.exec(line);
  if (!m) return false;
  const markerEnd = m[1].length + m[2].length;
  if (/^[ \t]*$/.test(line.slice(markerEnd))) return false;
  return /^[-+*]$/.test(m[2]) || /^0*1[.)]$/.test(m[2]);
}

function canInterruptParagraph(line) {
  if (/^[ \t]*$/.test(line)) return true;
  if (parseOpeningFence(line) !== null) return true;
  if (parseAtxHeading(line) !== null) return true;
  if (THEMATIC_BREAK_RE.test(line)) return true;
  if (/^[ ]{0,3}>/.test(line)) return true;
  if (canListMarkerInterruptParagraph(line)) return true;
  return matchHtmlBlockOpener(line, true) !== null;
}

const ASCII_PUNCT_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

function isAsciiPunct(ch) {
  return ch !== undefined && ASCII_PUNCT_RE.test(ch);
}

const LINK_LABEL_RE =
  /^[ ]{0,3}\[((?:\\[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]|[^[\]\\]|\\(?![!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])){1,999})\]:/my;
const INLINE_LINK_LABEL_RE =
  /\[((?:\\[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]|[^[\]\\]|\\(?![!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])){1,999})\]/y;

const UNICODE_CASEFOLD_SPECIALS = new Map(
  Object.entries({
    "\u00b5": "\u03bc", "\u00df": "ss", "\u0149": "\u02bcn", "\u017f": "s", "\u01f0": "j\u030c",
    "\u0345": "\u03b9", "\u0390": "\u03b9\u0308\u0301", "\u03b0": "\u03c5\u0308\u0301", "\u03c2": "\u03c3",
    "\u03d0": "\u03b2", "\u03d1": "\u03b8", "\u03d5": "\u03c6", "\u03d6": "\u03c0", "\u03f0": "\u03ba",
    "\u03f1": "\u03c1", "\u03f5": "\u03b5", "\u0587": "\u0565\u0582", "\u13f8": "\u13f0", "\u13f9": "\u13f1",
    "\u13fa": "\u13f2", "\u13fb": "\u13f3", "\u13fc": "\u13f4", "\u13fd": "\u13f5", "\u1c80": "\u0432",
    "\u1c81": "\u0434", "\u1c82": "\u043e", "\u1c83": "\u0441", "\u1c84": "\u0442", "\u1c85": "\u0442",
    "\u1c86": "\u044a", "\u1c87": "\u0463", "\u1c88": "\ua64b", "\u1e96": "h\u0331", "\u1e97": "t\u0308",
    "\u1e98": "w\u030a", "\u1e99": "y\u030a", "\u1e9a": "a\u02be", "\u1e9b": "\u1e61", "\u1e9e": "ss",
    "\u1f50": "\u03c5\u0313", "\u1f52": "\u03c5\u0313\u0300", "\u1f54": "\u03c5\u0313\u0301", "\u1f56": "\u03c5\u0313\u0342",
    "\u1f80": "\u1f00\u03b9", "\u1f81": "\u1f01\u03b9", "\u1f82": "\u1f02\u03b9", "\u1f83": "\u1f03\u03b9",
    "\u1f84": "\u1f04\u03b9", "\u1f85": "\u1f05\u03b9", "\u1f86": "\u1f06\u03b9", "\u1f87": "\u1f07\u03b9",
    "\u1f88": "\u1f00\u03b9", "\u1f89": "\u1f01\u03b9", "\u1f8a": "\u1f02\u03b9", "\u1f8b": "\u1f03\u03b9",
    "\u1f8c": "\u1f04\u03b9", "\u1f8d": "\u1f05\u03b9", "\u1f8e": "\u1f06\u03b9", "\u1f8f": "\u1f07\u03b9",
    "\u1f90": "\u1f20\u03b9", "\u1f91": "\u1f21\u03b9", "\u1f92": "\u1f22\u03b9", "\u1f93": "\u1f23\u03b9",
    "\u1f94": "\u1f24\u03b9", "\u1f95": "\u1f25\u03b9", "\u1f96": "\u1f26\u03b9", "\u1f97": "\u1f27\u03b9",
    "\u1f98": "\u1f20\u03b9", "\u1f99": "\u1f21\u03b9", "\u1f9a": "\u1f22\u03b9", "\u1f9b": "\u1f23\u03b9",
    "\u1f9c": "\u1f24\u03b9", "\u1f9d": "\u1f25\u03b9", "\u1f9e": "\u1f26\u03b9", "\u1f9f": "\u1f27\u03b9",
    "\u1fa0": "\u1f60\u03b9", "\u1fa1": "\u1f61\u03b9", "\u1fa2": "\u1f62\u03b9", "\u1fa3": "\u1f63\u03b9",
    "\u1fa4": "\u1f64\u03b9", "\u1fa5": "\u1f65\u03b9", "\u1fa6": "\u1f66\u03b9", "\u1fa7": "\u1f67\u03b9",
    "\u1fa8": "\u1f60\u03b9", "\u1fa9": "\u1f61\u03b9", "\u1faa": "\u1f62\u03b9", "\u1fab": "\u1f63\u03b9",
    "\u1fac": "\u1f64\u03b9", "\u1fad": "\u1f65\u03b9", "\u1fae": "\u1f66\u03b9", "\u1faf": "\u1f67\u03b9",
    "\u1fb2": "\u1f70\u03b9", "\u1fb3": "\u03b1\u03b9", "\u1fb4": "\u03ac\u03b9", "\u1fb6": "\u03b1\u0342",
    "\u1fb7": "\u03b1\u0342\u03b9", "\u1fbc": "\u03b1\u03b9", "\u1fbe": "\u03b9", "\u1fc2": "\u1f74\u03b9",
    "\u1fc3": "\u03b7\u03b9", "\u1fc4": "\u03ae\u03b9", "\u1fc6": "\u03b7\u0342", "\u1fc7": "\u03b7\u0342\u03b9",
    "\u1fcc": "\u03b7\u03b9", "\u1fd2": "\u03b9\u0308\u0300", "\u1fd3": "\u03b9\u0308\u0301", "\u1fd6": "\u03b9\u0342",
    "\u1fd7": "\u03b9\u0308\u0342", "\u1fe2": "\u03c5\u0308\u0300", "\u1fe3": "\u03c5\u0308\u0301", "\u1fe4": "\u03c1\u0313",
    "\u1fe6": "\u03c5\u0342", "\u1fe7": "\u03c5\u0308\u0342", "\u1ff2": "\u1f7c\u03b9", "\u1ff3": "\u03c9\u03b9",
    "\u1ff4": "\u03ce\u03b9", "\u1ff6": "\u03c9\u0342", "\u1ff7": "\u03c9\u0342\u03b9", "\u1ffc": "\u03c9\u03b9",
    "\ufb00": "ff", "\ufb01": "fi", "\ufb02": "fl", "\ufb03": "ffi", "\ufb04": "ffl", "\ufb05": "st", "\ufb06": "st",
    "\ufb13": "\u0574\u0576", "\ufb14": "\u0574\u0565", "\ufb15": "\u0574\u056b", "\ufb16": "\u057e\u0576",
    "\ufb17": "\u0574\u056d",
  }),
);

function foldCodePoint(ch) {
  const mapped = UNICODE_CASEFOLD_SPECIALS.get(ch);
  if (mapped !== undefined) return mapped;
  const cp = ch.codePointAt(0);
  if (cp >= 0x13a0 && cp <= 0x13f5) return ch;
  if (cp >= 0xab70 && cp <= 0xabbf) return String.fromCodePoint(cp - 0xab70 + 0x13a0);
  return ch.toLowerCase();
}

function unicodeCaseFold(text) {
  let out = "";
  for (const ch of text) out += foldCodePoint(ch);
  return out;
}

function normalizeLinkLabel(raw) {
  const collapsed = raw
    .replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "")
    .replace(/[ \t\r\n]+/g, " ");
  return unicodeCaseFold(collapsed);
}

const COMMONMARK_NON_WS_RE = /[^ \t\r\n\v\f]/;

function parseLinkLabel(text, start) {
  LINK_LABEL_RE.lastIndex = start;
  const m = LINK_LABEL_RE.exec(text);
  if (!m || !COMMONMARK_NON_WS_RE.test(m[1])) return null;
  return { end: LINK_LABEL_RE.lastIndex, label: normalizeLinkLabel(m[1]) };
}

function parseInlineLinkLabel(text, start) {
  INLINE_LINK_LABEL_RE.lastIndex = start;
  const m = INLINE_LINK_LABEL_RE.exec(text);
  if (!m || !COMMONMARK_NON_WS_RE.test(m[1])) return null;
  return { end: INLINE_LINK_LABEL_RE.lastIndex, label: normalizeLinkLabel(m[1]) };
}

function skipLinkWs(text, from) {
  let i = from;
  let newlines = 0;
  while (i < text.length) {
    if (text[i] === " " || text[i] === "\t") {
      i += 1;
    } else if (text[i] === "\n" && newlines === 0) {
      newlines += 1;
      i += 1;
    } else {
      break;
    }
  }
  return { pos: i, sawNewline: newlines > 0 };
}

function parsePointyLinkDest(text, from) {
  let i = from + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && isAsciiPunct(text[i + 1])) {
      i += 2;
    } else if (ch === ">") {
      return i + 1;
    } else if (ch === "<" || ch === "\n") {
      return -1;
    } else {
      i += 1;
    }
  }
  return -1;
}

function stepBareLinkDestChar(text, i, parens) {
  const ch = text[i];
  if (ch === "\\" && isAsciiPunct(text[i + 1])) return { next: i + 2, parens };
  if (ch <= " " || ch === "\x7f") return null;
  if (ch === "(") return { next: i + 1, parens: parens + 1 };
  if (ch === ")") return { next: i + 1, parens: parens - 1 };
  return { next: i + 1, parens };
}

function parseBareLinkDest(text, from, stopAtCloseParen = false) {
  let i = from;
  let parens = 0;
  while (i < text.length) {
    const step = stepBareLinkDestChar(text, i, parens);
    if (!step) break;
    if (step.parens < 0) return stopAtCloseParen && i > from ? i : -1;
    i = step.next;
    parens = step.parens;
  }
  return i > from && parens === 0 ? i : -1;
}

const LINK_TITLE_RE =
  /(?:"(?:\\[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]|[^"\\]|\\(?![!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]))*"|'(?:\\[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]|[^'\\]|\\(?![!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]))*'|\((?:\\[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]|[^()\\]|\\(?![!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]))*\))/y;

function parseLinkTitle(text, from) {
  LINK_TITLE_RE.lastIndex = from;
  const m = LINK_TITLE_RE.exec(text);
  if (!m || /\n[ \t]*\n/.test(m[0])) return -1;
  return LINK_TITLE_RE.lastIndex;
}

function consumeEolOnly(text, from) {
  let i = from;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
  if (i === text.length) return i;
  return text[i] === "\n" ? i + 1 : -1;
}

function parseOneLinkRefDef(text, start) {
  const parsedLabel = parseLinkLabel(text, start);
  if (!parsedLabel) return null;
  const destWs = skipLinkWs(text, parsedLabel.end);
  const destEnd =
    text[destWs.pos] === "<"
      ? parsePointyLinkDest(text, destWs.pos)
      : parseBareLinkDest(text, destWs.pos);
  if (destEnd < 0) return null;
  const afterDestEol = consumeEolOnly(text, destEnd);
  const titleWs = skipLinkWs(text, destEnd);
  if (titleWs.pos > destEnd) {
    const titleEnd = parseLinkTitle(text, titleWs.pos);
    if (titleEnd >= 0) {
      const afterTitleEol = consumeEolOnly(text, titleEnd);
      if (afterTitleEol >= 0) return { end: afterTitleEol, label: parsedLabel.label };
    }
  }
  return afterDestEol >= 0 ? { end: afterDestEol, label: parsedLabel.label } : null;
}

function stripLeadingLinkRefDefs(paragraphText, linkRefDefs) {
  let pos = 0;
  while (pos < paragraphText.length) {
    const def = parseOneLinkRefDef(paragraphText, pos);
    if (!def || def.end <= pos) break;
    if (linkRefDefs) linkRefDefs.add(def.label);
    pos = def.end;
  }
  return paragraphText.slice(pos);
}

function isInnerParagraphStart(inner, startCol = 0) {
  if (/^[ \t]*$/.test(inner)) return false;
  if (parseOpeningFence(inner) !== null) return false;
  if (parseAtxHeading(inner) !== null) return false;
  if (THEMATIC_BREAK_RE.test(inner)) return false;
  if (/^[ ]{0,3}>/.test(inner)) return false;
  if (listMarkerIndent(inner, startCol) !== null) return false;
  if (matchHtmlBlockOpener(inner, false) !== null) return false;
  return leadingColumnsFrom(inner, startCol) < 4;
}

function countBackticks(line, from) {
  let n = 0;
  while (from + n < line.length && line[from + n] === "`") n += 1;
  return n;
}

function findClosingBackticks(line, from, count) {
  let i = from;
  while (i < line.length) {
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    const run = countBackticks(line, i);
    if (run === count) return i + run;
    i += run;
  }
  return -1;
}

function consumeBacktickSpan(line, from) {
  const run = countBackticks(line, from);
  const close = findClosingBackticks(line, from + run, run);
  return close >= 0 ? close : from + run;
}

function consumeInlineHtmlComment(text, from) {
  if (text.startsWith("<!-->", from)) return from + 5;
  if (text.startsWith("<!--->", from)) return from + 6;
  const end = text.indexOf("-->", from + 4);
  return end >= 0 ? end + 3 : -1;
}

function stripClosedInlineComments(paragraphText) {
  let out = "";
  let i = 0;
  while (i < paragraphText.length) {
    if (paragraphText[i] === "`") {
      const next = consumeBacktickSpan(paragraphText, i);
      out += paragraphText.slice(i, next);
      i = next;
    } else if (paragraphText.startsWith("<!--", i)) {
      const next = consumeInlineHtmlComment(paragraphText, i);
      if (next < 0) {
        out += paragraphText.slice(i);
        break;
      }
      i = next;
    } else {
      out += paragraphText[i];
      i += 1;
    }
  }
  return out;
}

const INLINE_HTML_TAG_RE =
  /<(?:[A-Za-z][A-Za-z0-9-]*(?:[ \t\n]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t\n]*=[ \t\n]*(?:[^ \t\r\n"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t\n]*\/?>|\/[A-Za-z][A-Za-z0-9-]*[ \t\n]*>|\?[\s\S]*?\?>|![A-Za-z][\s\S]*?>|!\[CDATA\[[\s\S]*?\]\]>)/y;

function skipInlineWs(text, from) {
  let i = from;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n")) i += 1;
  return i;
}

const FORBIDDEN_SINGLE_LINE_CHARS_RE =
  /[\p{Cc}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu;
const HAS_FORBIDDEN_SINGLE_LINE_CHAR_RE =
  /[\p{Cc}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

function sanitizeExcludedSpan(raw) {
  const cleaned = raw.replace(FORBIDDEN_SINGLE_LINE_CHARS_RE, " ");
  return cleaned.trim().length > 0 ? cleaned : "#";
}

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

function consumeInlineLinkTail(text, openParen) {
  let pos = skipInlineWs(text, openParen + 1);
  if (text[pos] === ")") return pos + 1;
  const destEnd =
    text[pos] === "<" ? parsePointyLinkDest(text, pos) : parseBareLinkDest(text, pos, true);
  if (destEnd < 0) return -1;
  pos = skipInlineWs(text, destEnd);
  if (text[pos] === ")") return pos + 1;
  if (pos === destEnd) return -1;
  const titleEnd = parseLinkTitle(text, pos);
  if (titleEnd < 0) return -1;
  pos = skipInlineWs(text, titleEnd);
  return text[pos] === ")" ? pos + 1 : -1;
}

function deactivateEnclosingLinks(bracketStack) {
  for (const entry of bracketStack) {
    if (!entry.isImage) entry.active = false;
  }
}

function matchReferenceLinkTail(text, closeBracket, opener, linkRefDefs) {
  if (text[closeBracket + 1] === "[") {
    if (text[closeBracket + 2] === "]") {
      const selfLabel = parseInlineLinkLabel(text, opener.openPos);
      if (selfLabel && selfLabel.end === closeBracket + 1 && linkRefDefs.has(selfLabel.label)) {
        return closeBracket + 3;
      }
      return -1;
    }
    const ref = parseInlineLinkLabel(text, closeBracket + 1);
    if (ref) return linkRefDefs.has(ref.label) ? ref.end : -1;
  }
  const selfLabel = parseInlineLinkLabel(text, opener.openPos);
  if (selfLabel && selfLabel.end === closeBracket + 1 && linkRefDefs.has(selfLabel.label)) {
    return closeBracket + 1;
  }
  return -1;
}

function consumeBracketSpan(text, i, bracketStack, linkRefDefs) {
  const ch = text[i];
  if (ch === "!" && text[i + 1] === "[") {
    bracketStack.push({ isImage: true, active: true, openPos: i + 1 });
    return { next: i + 2, replacement: "![" };
  }
  if (ch === "[") {
    bracketStack.push({ isImage: false, active: true, openPos: i });
    return { next: i + 1, replacement: "[" };
  }
  if (ch !== "]") return null;
  const opener = bracketStack.pop();
  if (!opener || !opener.active) return { next: i + 1, replacement: "]" };
  let tailEnd = text[i + 1] === "(" ? consumeInlineLinkTail(text, i + 1) : -1;
  if (tailEnd < 0) tailEnd = matchReferenceLinkTail(text, i, opener, linkRefDefs);
  if (tailEnd < 0) return { next: i + 1, replacement: "]" };
  if (!opener.isImage) deactivateEnclosingLinks(bracketStack);
  const replacement = tailEnd > i + 1 ? `]${sanitizeExcludedSpan(text.slice(i + 1, tailEnd))}` : "]";
  return { next: tailEnd, replacement };
}

function consumeHtmlOrCommentSpan(text, i) {
  if (text.startsWith("<!--", i)) {
    const next = consumeInlineHtmlComment(text, i);
    if (next >= 0) return { next, replacement: "" };
  }
  if (text[i] === "<") {
    INLINE_HTML_TAG_RE.lastIndex = i;
    const m = INLINE_HTML_TAG_RE.exec(text);
    if (m) return { next: INLINE_HTML_TAG_RE.lastIndex, replacement: sanitizeExcludedSpan(m[0]) };
  }
  return null;
}

function consumeInlineNonVersionSpan(text, i, bracketStack, linkRefDefs) {
  if (text[i] === "`") {
    const run = countBackticks(text, i);
    const close = findClosingBackticks(text, i + run, run);
    return close >= 0
      ? { next: close, replacement: sanitizeExcludedSpan(text.slice(i, close)) }
      : { next: i + run, replacement: text.slice(i, i + run) };
  }
  return consumeBracketSpan(text, i, bracketStack, linkRefDefs) ?? consumeHtmlOrCommentSpan(text, i);
}

function stripInlineSpansForVersionScan(paragraphText, linkRefDefs) {
  let out = "";
  let i = 0;
  const bracketStack = [];
  while (i < paragraphText.length) {
    if (paragraphText[i] === "\\" && isAsciiPunct(paragraphText[i + 1])) {
      out += paragraphText.slice(i, i + 2);
      i += 2;
      continue;
    }
    const span = consumeInlineNonVersionSpan(paragraphText, i, bracketStack, linkRefDefs);
    if (span !== null) {
      out += span.replacement;
      i = span.next;
      continue;
    }
    out += paragraphText[i];
    i += 1;
  }
  return out;
}

function pushBodyLine(state, text) {
  const current = state.sections.at(-1);
  if (current) current.bodyLines.push(text);
}

function markSectionCodeBlock(state) {
  const current = state.sections.at(-1);
  if (current) current.hasCodeBlock = true;
}

function flushContainerPara(state) {
  if (state.containerParaLines.length === 0) return;
  stripLeadingLinkRefDefs(state.containerParaLines.join("\n"), state.linkRefDefs);
  state.containerParaLines = [];
}

function flushParagraph(state) {
  if (state.paraLines.length === 0) return;
  const withoutLinkDefs = stripLeadingLinkRefDefs(state.paraLines.join("\n"), state.linkRefDefs);
  state.paraLines = [];
  if (withoutLinkDefs.length === 0) return;
  if (state.sections.length === 0) {
    state.preambleParagraphs.push(withoutLinkDefs);
  } else {
    pushBodyLine(state, stripClosedInlineComments(withoutLinkDefs));
  }
}

function matchExistingContainers(line, containers) {
  let rest = line;
  let col = 0;
  let matched = 0;
  for (const frame of containers) {
    if (frame.kind === "bq") {
      const next = consumeBlockquoteMarker(rest, col);
      if (next === null) break;
      rest = next.rest;
      col = next.col;
      matched += 1;
    } else if (/^[ \t]*$/.test(rest)) {
      if (frame.startedEmpty) break;
      frame.sawBlank = true;
      matched += 1;
    } else if (leadingColumnsFrom(rest, col) >= frame.indent) {
      const stripped = stripIndentColumnsFrom(rest, col, frame.indent);
      rest = stripped.rest;
      col = stripped.col;
      frame.startedEmpty = false;
      frame.sawBlank = false;
      matched += 1;
    } else {
      break;
    }
  }
  return { matched, rest, col };
}

function openNestedContainers(rest, containers, inPara, startCol = 0) {
  let inner = rest;
  let col = startCol;
  let opened = false;
  let para = inPara;
  while (true) {
    const afterBq = consumeBlockquoteMarker(inner, col);
    if (afterBq !== null) {
      inner = afterBq.rest;
      col = afterBq.col;
      containers.push({ kind: "bq" });
      opened = true;
      para = false;
      continue;
    }
    const expanded = expandLeadingIndent(inner, col);
    if (THEMATIC_BREAK_RE.test(expanded)) break;
    const indent = listMarkerIndent(inner, col);
    if (indent !== null && (!para || canListMarkerInterruptParagraph(expanded))) {
      const stripped = listItemFirstLineInner(inner, indent, col);
      inner = stripped.rest;
      col = stripped.col;
      containers.push({
        kind: "list",
        indent,
        sawBlank: false,
        startedEmpty: /^[ \t]*$/.test(inner),
      });
      opened = true;
      para = false;
      continue;
    }
    break;
  }
  return { inner, col, opened };
}

function canLazyContinue(state, matched, rest, col) {
  if (state.containerParaLines.length === 0) return false;
  if (listMarkerIndent(rest, col) !== null) return false;
  if (canInterruptParagraph(expandLeadingIndent(rest, col))) return false;
  for (let i = matched; i < state.containers.length; i += 1) {
    if (state.containers[i].kind === "list" && state.containers[i].sawBlank) return false;
  }
  return true;
}

function stepContainerLiteral(rest, matched, state) {
  if (state.containerFence !== null) {
    if (matched < state.containerFence.depth) {
      state.containerFence = null;
      return false;
    }
    if (matched === state.containerFence.depth && isClosingFence(rest, state.containerFence)) {
      state.containerFence = null;
    }
    state.containerParaLines = [];
    return true;
  }
  if (state.containerHtmlBlock !== null) {
    if (matched < state.containerHtmlBlock.depth) {
      state.containerHtmlBlock = null;
      return false;
    }
    if (matched === state.containerHtmlBlock.depth && state.containerHtmlBlock.close(rest)) {
      state.containerHtmlBlock = null;
    }
    state.containerParaLines = [];
    return true;
  }
  return false;
}

function updateContainerLeaf(inner, wasInPara, allowSetext, state, col = 0) {
  const expanded = expandLeadingIndent(inner, col);
  if (wasInPara) {
    if (allowSetext && SETEXT_UNDERLINE_RE.test(expanded)) {
      const remaining = stripLeadingLinkRefDefs(state.containerParaLines.join("\n"), state.linkRefDefs);
      if (/[^ \t\r\n]/.test(remaining)) {
        state.containerParaLines = [];
        return;
      }
    }
    if (!canInterruptParagraph(expanded)) {
      state.containerParaLines.push(inner);
      return;
    }
    flushContainerPara(state);
  }
  const fence = parseOpeningFence(expanded);
  if (fence !== null) {
    state.containerFence = { ...fence, depth: state.containers.length };
    flushContainerPara(state);
    return;
  }
  const html = matchHtmlBlockOpener(expanded, false);
  if (html !== null) {
    state.containerHtmlBlock = html.closesOnSameLine ? null : { ...html, depth: state.containers.length };
    flushContainerPara(state);
    return;
  }
  state.containerParaLines = isInnerParagraphStart(expanded, 0) ? [inner] : [];
}

function stepContainerLine(line, state) {
  if (state.containers.length === 0) return false;
  const prevDepth = state.containers.length;
  const { matched, rest, col } = matchExistingContainers(line, state.containers);
  const allMatched = matched === prevDepth;
  if (!allMatched && canLazyContinue(state, matched, rest, col)) {
    state.containerParaLines.push(rest);
    pushBodyLine(state, line);
    return true;
  }
  state.containers.length = matched;
  if (matched < prevDepth) flushContainerPara(state);
  if (matched === 0) {
    state.containerFence = null;
    state.containerHtmlBlock = null;
    return false;
  }
  if (stepContainerLiteral(expandLeadingIndent(rest, col), matched, state)) {
    pushBodyLine(state, line);
    return true;
  }
  const wasInPara = allMatched && state.containerParaLines.length > 0;
  const { inner, col: innerCol, opened } = openNestedContainers(rest, state.containers, wasInPara, col);
  if (opened) flushContainerPara(state);
  updateContainerLeaf(inner, wasInPara && !opened, allMatched && !opened, state, innerCol);
  pushBodyLine(state, line);
  return true;
}

function stepOpenHtmlBlock(line, state) {
  const closes = state.htmlBlock.close(line);
  if (!state.htmlBlock.isComment) {
    markSectionCodeBlock(state);
    pushBodyLine(state, line);
  } else if (closes) {
    const after = stripClosedInlineComments(line.slice(line.indexOf("-->") + 3));
    if (after.trim().length > 0) {
      markSectionCodeBlock(state);
      pushBodyLine(state, after);
    }
  }
  if (closes) state.htmlBlock = null;
}

function tryOpenHtmlBlock(line, state) {
  const html = matchHtmlBlockOpener(line, state.paraLines.length > 0);
  if (!html) return false;
  flushParagraph(state);
  if (!html.closesOnSameLine) state.htmlBlock = html;
  if (!html.isComment) {
    markSectionCodeBlock(state);
    pushBodyLine(state, line);
  } else if (html.closesOnSameLine) {
    const visible = stripClosedInlineComments(line);
    if (visible.trim().length > 0) {
      markSectionCodeBlock(state);
      pushBodyLine(state, visible);
    }
  }
  return true;
}

function stepLiteralBlock(line, state) {
  if (state.fence !== null) {
    pushBodyLine(state, line);
    if (isClosingFence(line, state.fence)) state.fence = null;
    return true;
  }
  if (state.htmlBlock !== null) {
    stepOpenHtmlBlock(line, state);
    return true;
  }
  const opening = parseOpeningFence(line);
  if (opening) {
    flushParagraph(state);
    state.fence = opening;
    markSectionCodeBlock(state);
    pushBodyLine(state, line);
    return true;
  }
  return tryOpenHtmlBlock(line, state);
}

function tryConsumeSetext(line, state) {
  if (state.paraLines.length === 0) return false;
  if (!SETEXT_UNDERLINE_RE.test(line)) return false;
  const remaining = stripLeadingLinkRefDefs(state.paraLines.join("\n"), state.linkRefDefs);
  if (!/[^ \t\r\n]/.test(remaining)) return false;
  if (/^[ ]{0,3}-+[ \t]*$/.test(line)) {
    const stripped = stripClosedInlineComments(remaining);
    const hasForbiddenHeadingChar = HAS_FORBIDDEN_SINGLE_LINE_CHAR_RE.test(stripped.replace(/\n/g, " "));
    const text = normalizeClause(stripped);
    state.paraLines = [];
    state.sections.push({
      rawHeading: stripped,
      headingText: text,
      bodyLines: [],
      hasCodeBlock: false,
      hasForbiddenHeadingChar,
    });
    return true;
  }
  const visibleHeading = stripClosedInlineComments(remaining);
  state.paraLines = [];
  if (state.sections.length > 0) {
    pushBodyLine(state, visibleHeading);
    pushBodyLine(state, line);
  }
  return true;
}

function startContainerOrInterrupt(line, state) {
  if (/^[ \t]*$/.test(line)) {
    flushParagraph(state);
    pushBodyLine(state, "");
    return true;
  }
  const inPara = state.paraLines.length > 0;
  const { inner, col, opened } = openNestedContainers(line, state.containers, inPara, 0);
  if (opened) {
    flushParagraph(state);
    updateContainerLeaf(inner, false, false, state, col);
    pushBodyLine(state, line);
    return true;
  }
  if (THEMATIC_BREAK_RE.test(line)) {
    flushParagraph(state);
    pushBodyLine(state, line);
    return true;
  }
  if (!inPara && leadingColumns(line) >= 4) {
    flushParagraph(state);
    markSectionCodeBlock(state);
    pushBodyLine(state, line);
    return true;
  }
  return false;
}

function stepHeadingLine(line, state) {
  if (stepContainerLine(line, state)) return;
  if (stepLiteralBlock(line, state)) return;
  if (tryConsumeSetext(line, state)) return;
  const atx = parseAtxHeading(line);
  if (atx) {
    flushParagraph(state);
    if (atx.level === 2) {
      const stripped = stripClosedInlineComments(atx.text);
      const hasForbiddenHeadingChar = HAS_FORBIDDEN_SINGLE_LINE_CHAR_RE.test(stripped);
      state.sections.push({
        rawHeading: stripped,
        headingText: normalizeClause(stripped),
        bodyLines: [],
        hasCodeBlock: false,
        hasForbiddenHeadingChar,
      });
    } else {
      pushBodyLine(state, line);
    }
    return;
  }
  if (startContainerOrInterrupt(line, state)) return;
  state.paraLines.push(line);
}

function scanPreambleVersions(preambleParagraphs, linkRefDefs) {
  const versions = [];
  for (const para of preambleParagraphs) {
    const scannable = stripInlineSpansForVersionScan(para, linkRefDefs);
    for (const paraLine of scannable.split("\n")) {
      const versionMatch = /^[ ]{0,3}Version:[ \t]*([\s\S]+?)[ \t]*$/.exec(paraLine);
      if (versionMatch) versions.push(versionMatch[1]);
    }
  }
  return versions;
}

function scanMarkdownDocument(normalizedContent) {
  const state = {
    sections: [],
    preambleParagraphs: [],
    linkRefDefs: new Set(),
    fence: null,
    htmlBlock: null,
    containers: [],
    containerParaLines: [],
    containerFence: null,
    containerHtmlBlock: null,
    paraLines: [],
  };
  for (const line of normalizedContent.split("\n")) {
    stepHeadingLine(line, state);
  }
  flushContainerPara(state);
  flushParagraph(state);
  return {
    rawSections: state.sections,
    versions: scanPreambleVersions(state.preambleParagraphs, state.linkRefDefs),
  };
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
    const named = /^([^:]*):(?:[ \t\n]+([\s\S]*)|[ \t\n]*)$/.exec(entry.rawHeading);
    return {
      entry,
      explicitId: named ? named[1].replace(/^ +| +$/g, "") : null,
      rawTitle: named ? normalizeClause(named[2] ?? "") : entry.headingText,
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
      hasForbiddenChar: item.entry.hasForbiddenHeadingChar || hasForbiddenBodyChar,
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
  const { rawSections, versions } = scanMarkdownDocument(content);
  if (versions.length === 0 || versions[0] === "") {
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

const LABEL_ATTRS = new Set(["text", "content-desc", "hint"]);
const SAFE_NODE_ID_RE = /^[A-Za-z0-9_.:/-]{1,128}$/;
const USABLE_LABEL_STRIP_RE = /[\s\p{Default_Ignorable_Code_Point}\p{Cc}]/gu;

function hasUsableLabel(value) {
  return value.replace(USABLE_LABEL_STRIP_RE, "").length > 0;
}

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
    const isClickable = item.node.attrs.get("clickable") === "true";
    const attrs = [...item.node.attrs.entries()]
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

const THREADTIME_MARKER_RE =
  /^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+\d+\s+[VDIWEFA]\s+PickforgeRulesStart\s*:\s*(.*)$/;
const BRIEF_MARKER_RE = /^[VDIWEFA]\/PickforgeRulesStart(?:\(\s*\d+\))?:\s*(.*)$/;
const THREADTIME_SAVE_RE =
  /^\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+\d+\s+[VDIWEFA]\s+PatientIntake\s*:\s*Saved intake record\b/;
const BRIEF_SAVE_RE = /^[VDIWEFA]\/PatientIntake(?:\(\s*\d+\))?:\s*Saved intake record\b/;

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
