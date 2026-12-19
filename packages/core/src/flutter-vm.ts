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
    return filePath.startsWith("/") ? path.basename(filePath) : filePath;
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

const CLICKABLE_WIDGET_RE = /(Button|InkWell|GestureDetector|Switch|Checkbox|Radio|ListTile|Tab|IconButton|FloatingActionButton)$/i;

function buildFlutterNode(
  node: FlutterInspectorNode,
  seq: number,
  projectRoot?: string,
): UnslopNode | undefined {
  const component = node.widgetRuntimeType ?? node.description;
  const source = parseCreationLocation(node.creationLocation, projectRoot);
  const label = node.textPreview ? redactSecrets(node.textPreview) : undefined;
  const clickable = component !== undefined && CLICKABLE_WIDGET_RE.test(component);
  if (source === undefined && label === undefined && !clickable) return undefined;
  return {
    ref: node.valueId ?? `f${seq}`,
    role: clickable ? "button" : "widget",
    ...(label === undefined ? {} : { label }),
    bounds: parseBounds(node.bounds),
    clickable,
    enabled: true,
    framework: "flutter",
    ...(component === undefined ? {} : { component }),
    ...(source === undefined ? {} : { source }),
  };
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
const DART_LOC_RE = /(?:file:\/\/|package:[^/]+\/)?([A-Za-z0-9_./-]+\.dart):(\d+)(?::(\d+))?/;

/** Parse a `Flutter.Error` log line into a structured overflow or runtime error with Dart `file:line`. */
export function parseFlutterRuntimeError(
  rawMessage: string,
  projectRoot?: string,
): { kind: "overflow" | "runtime-error"; message: string; source?: UnslopSourceLocation } {
  const safe = redactSecrets(rawMessage);
  const overflowMatch = RENDERFLEX_OVERFLOW_RE.exec(safe);
  const locMatch = DART_LOC_RE.exec(safe);
  let source: UnslopSourceLocation | undefined;
  if (locMatch !== null) {
    const file = confineSourceFile(locMatch[1]!, projectRoot);
    const line = Number(locMatch[2]);
    const col = locMatch[3] === undefined ? undefined : Number(locMatch[3]);
    if (file !== undefined && Number.isInteger(line) && line >= 1) {
      source = {
        file,
        line,
        ...(col !== undefined && Number.isInteger(col) && col >= 1 ? { column: col } : {}),
        confidence: "exact",
      };
    }
  }
  return {
    kind: overflowMatch !== null ? "overflow" : "runtime-error",
    message: safe.slice(0, 240),
    ...(source === undefined ? {} : { source }),
  };
}
