import path from "node:path";
import { redactSecrets } from "./redact.js";
import type { UnslopBounds, UnslopNode, UnslopSourceLocation } from "./unslop.js";

/**
 * Flutter Dart VM Service semantic/widget tree & error parser (#660).
 *
 * Converts `ext.flutter.inspector.getRootWidgetSummaryTreeWithPreviews` JSON
 * and `Flutter.Error` events into unified `UnslopNode` entries with exact
 * project-relative `creationLocation` (`file:line:col`) while stripping any
 * host paths outside `projectRoot`.
 */

const MAX_LABEL_CHARS = 120;
const MAX_COMPONENT_CHARS = 80;
const MAX_DESCENDANT_DEPTH = 6;

export interface FlutterInspectorNode {
  valueId?: string;
  description?: string;
  widgetRuntimeType?: string;
  textPreview?: string;
  creationLocation?: {
    file?: string;
    line?: number;
    column?: number;
  };
  bounds?: { x?: number; y?: number; width?: number; height?: number };
  properties?: Array<{ name?: string; description?: string }>;
  children?: FlutterInspectorNode[];
}

function confineSourceFile(rawFile: string, projectRoot?: string): string | undefined {
  let filePath = rawFile.trim();
  if (filePath.startsWith("file://")) {
    try {
      filePath = decodeURIComponent(new URL(filePath).pathname);
    } catch {
      return undefined;
    }
  }
  if (filePath === "") return undefined;
  if (projectRoot === undefined) {
    const normalized = filePath.replaceAll("\\", "/");
    if (normalized.split("/").some((seg) => seg === "..")) return undefined;
    return normalized.startsWith("/") ? path.posix.basename(normalized) : path.posix.normalize(normalized);
  }
  const absRoot = path.resolve(projectRoot);
  const absFile = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(absRoot, filePath);
  const rel = path.relative(absRoot, absFile);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    return undefined;
  }
  return rel.split(path.sep).join("/");
}

function parseCreationLocation(
  raw: FlutterInspectorNode["creationLocation"],
  projectRoot?: string,
): UnslopSourceLocation | undefined {
  if (raw?.file === undefined || typeof raw.line !== "number" || raw.line < 1) return undefined;
  const file = confineSourceFile(raw.file, projectRoot);
  if (file === undefined) return undefined;
  return {
    file,
    line: Math.floor(raw.line),
    ...(typeof raw.column === "number" && raw.column >= 1 ? { column: Math.floor(raw.column) } : {}),
    confidence: "exact",
  };
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function parseBounds(raw: FlutterInspectorNode["bounds"]): UnslopBounds | undefined {
  if (raw === undefined) return undefined;
  if (!isNum(raw.x) || !isNum(raw.y)) return undefined;
  if (!isNum(raw.width) || !isNum(raw.height)) return undefined;
  return { x: raw.x, y: raw.y, width: raw.width, height: raw.height };
}

const CLICKABLE_WIDGET_RE = /(Button|InkWell|GestureDetector|Switch|Checkbox|Radio|Tab|IconButton|FloatingActionButton)$/i;
const DISABLED_PROP_RE = /^(onPressed|onTap|onChanged|enabled)$/i;

function extractDescendantLabel(node: FlutterInspectorNode, depth: number): string | undefined {
  if (node.textPreview !== undefined && node.textPreview.trim() !== "") {
    return node.textPreview.trim();
  }
  if (depth <= 0 || node.children === undefined) return undefined;
  for (const child of node.children) {
    const found = extractDescendantLabel(child, depth - 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function inferFlutterEnabled(node: FlutterInspectorNode): boolean | undefined {
  for (const prop of node.properties ?? []) {
    if (prop.name === undefined || !DISABLED_PROP_RE.test(prop.name)) continue;
    const desc = (prop.description ?? "").trim().toLowerCase();
    if (desc === "null" || desc === "false" || desc === "disabled") return false;
    if (desc === "true" || desc === "enabled") return true;
  }
  return undefined;
}

function redactBounded(value: string | undefined, maxChars: number): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : redactSecrets(trimmed).slice(0, maxChars);
}

function buildFlutterNode(
  node: FlutterInspectorNode,
  seq: number,
  projectRoot?: string,
): UnslopNode | undefined {
  const component = redactBounded(node.widgetRuntimeType ?? node.description, MAX_COMPONENT_CHARS);
  const source = parseCreationLocation(node.creationLocation, projectRoot);
  const clickable = component !== undefined && CLICKABLE_WIDGET_RE.test(component);
  const rawLabel = clickable ? extractDescendantLabel(node, MAX_DESCENDANT_DEPTH) : node.textPreview;
  const label = redactBounded(rawLabel, MAX_LABEL_CHARS);
  const enabled = inferFlutterEnabled(node);
  if (source === undefined && label === undefined && !clickable) return undefined;
  const out: UnslopNode = {
    ref: node.valueId ?? `f${seq}`,
    role: clickable ? "button" : "widget",
    bounds: parseBounds(node.bounds),
    clickable,
    framework: "flutter",
  };
  if (label !== undefined) out.label = label;
  if (enabled !== undefined) out.enabled = enabled;
  if (component !== undefined) out.component = component;
  if (source !== undefined) out.source = source;
  return out;
}

/** Flatten a Flutter Inspector summary tree into bounded, redacted `UnslopNode[]`. */
export function parseFlutterSummaryTree(
  root: FlutterInspectorNode,
  opts: { projectRoot?: string; maxNodes?: number } = {},
): UnslopNode[] {
  const maxNodes = opts.maxNodes ?? 500;
  const out: UnslopNode[] = [];
  let seq = 0;

  const visit = (node: FlutterInspectorNode): void => {
    if (out.length >= maxNodes) return;
    const entry = buildFlutterNode(node, seq + 1, opts.projectRoot);
    if (entry !== undefined) {
      seq += 1;
      out.push(entry);
    }
    for (const child of node.children ?? []) {
      visit(child);
    }
  };

  visit(root);
  return out;
}

const RENDERFLEX_OVERFLOW_RE = /A RenderFlex overflowed by ([\d.]+) pixels on the (right|left|top|bottom)/i;
const DART_URI_LOC_RE = /(file:\/\/[^\n)'":]+?\.dart|package:([A-Za-z0-9_]+)\/([^\s:'")]+?\.dart)|(?:^|[\s(])([A-Za-z0-9_./-]+\.dart)):(\d+)(?::(\d+))?/g;
const HOST_PATH_RE = /file:\/\/[^\n)'":]+?(?=:\d+|[\n)'"]|$)|(?<![A-Za-z0-9_.:/-])\/[^\n)'":]+?\.dart(?=:\d+|[\s)'"]|$)|(?<![A-Za-z0-9_.:/-])\/(?:[^\s:'")/]+\/)+[^\s:'")/]+/g;

function extractDartTarget(match: RegExpExecArray, appPackageName?: string): string | undefined {
  const fullToken = match[1]!;
  if (match[2] !== undefined && match[3] !== undefined) {
    return appPackageName !== undefined && match[2] === appPackageName ? `lib/${match[3]}` : undefined;
  }
  if (fullToken.startsWith("file://")) return fullToken;
  if (match[4] !== undefined && !match[4].startsWith("/")) return match[4];
  return undefined;
}

function resolveDartUriMatch(
  match: RegExpExecArray,
  projectRoot?: string,
  appPackageName?: string,
): UnslopSourceLocation | undefined {
  const line = Number(match[5]);
  const col = match[6] === undefined ? undefined : Number(match[6]);
  if (!Number.isInteger(line) || line < 1) return undefined;
  const rawTarget = extractDartTarget(match, appPackageName);
  const file = rawTarget === undefined ? undefined : confineSourceFile(rawTarget, projectRoot);
  if (file === undefined) return undefined;
  const out: UnslopSourceLocation = { file, line, confidence: "exact" };
  if (col !== undefined && Number.isInteger(col) && col >= 1) out.column = col;
  return out;
}

function sanitizeHostPaths(text: string, projectRoot?: string): string {
  return text.replace(HOST_PATH_RE, (token) => {
    if (projectRoot !== undefined) {
      const confined = confineSourceFile(token, projectRoot);
      if (confined !== undefined) return confined;
    }
    return "<external-path>";
  });
}

/** Parse a `Flutter.Error` log line into a structured overflow or runtime error with Dart `file:line`. */
export function parseFlutterRuntimeError(
  rawMessage: string,
  projectRoot?: string,
  opts: { appPackageName?: string } = {},
): { kind: "overflow" | "runtime-error"; message: string; source?: UnslopSourceLocation } {
  const redacted = redactSecrets(rawMessage);
  const overflowMatch = RENDERFLEX_OVERFLOW_RE.exec(redacted);
  const sanitized = sanitizeHostPaths(redacted, projectRoot);
  let source: UnslopSourceLocation | undefined;
  DART_URI_LOC_RE.lastIndex = 0;
  for (let match = DART_URI_LOC_RE.exec(sanitized); match !== null; match = DART_URI_LOC_RE.exec(sanitized)) {
    const candidate = resolveDartUriMatch(match, projectRoot, opts.appPackageName);
    if (candidate !== undefined) {
      source = candidate;
      break;
    }
  }
  return {
    kind: overflowMatch !== null ? "overflow" : "runtime-error",
    message: sanitized.slice(0, 240),
    ...(source === undefined ? {} : { source }),
  };
}
