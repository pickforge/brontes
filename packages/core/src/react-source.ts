import path from "node:path";
import type { UnslopSourceLocation } from "./unslop.js";

/**
 * React 19 / Next.js / Vite / React Native source-location contract (#660).
 *
 * React 19 removed `_debugSource` from JSX elements. Dev-only Babel/SWC/Vite
 * transforms emit `data-brontes-src="<project-relative-file>:<line>[:<col>]"`
 * (or `testID` suffix on React Native), allowing Brontes to map rendered DOM
 * or mobile nodes directly back to exact source lines without touching private
 * React internals.
 */

export const BRONTES_SRC_ATTRIBUTE = "data-brontes-src";
/** Matches project-relative paths including Next.js route groups `(auth)` and dynamic `[...slug]` segments. */
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_.@()[\]$-]+$/;
const SRC_VALUE_RE = /^(.+\.[A-Za-z0-9]{1,10}):(\d+)(?::(\d+))?$/;

function normalizeSafeRelativePath(rawFile: string, projectRoot?: string): string | undefined {
  let candidate = rawFile.trim().replaceAll("\\", "/");
  if (candidate === "") return undefined;
  if (projectRoot !== undefined) {
    const absRoot = path.resolve(projectRoot);
    const absFile = path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(absRoot, candidate);
    candidate = path.relative(absRoot, absFile).split(path.sep).join("/");
  }
  if (candidate === "" || candidate.startsWith("/") || /^[A-Za-z]:/.test(candidate)) return undefined;
  const rawSegments = candidate.split("/");
  if (rawSegments.some((seg) => seg === "..")) return undefined;
  const normalized = path.posix.normalize(candidate);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    return undefined;
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === ".." || !SAFE_SEGMENT_RE.test(seg))) {
    return undefined;
  }
  return normalized;
}

/** Format a project-confined `data-brontes-src` attribute value for a JSX node. */
export function formatBrontesSourceAttr(
  filePath: string,
  line: number,
  column?: number,
  projectRoot?: string,
): string | undefined {
  if (!Number.isInteger(line) || line < 1) return undefined;
  const normalized = normalizeSafeRelativePath(filePath, projectRoot);
  if (normalized === undefined) return undefined;
  const colSuffix = column !== undefined && Number.isInteger(column) && column >= 1 ? `:${column}` : "";
  const formatted = `${normalized}:${line}${colSuffix}`;
  return parseBrontesSourceAttr(formatted) === undefined ? undefined : formatted;
}

/** Parse a `data-brontes-src` attribute value back into an `UnslopSourceLocation`. */
export function parseBrontesSourceAttr(raw: string | undefined): UnslopSourceLocation | undefined {
  if (raw === undefined) return undefined;
  const match = SRC_VALUE_RE.exec(raw.trim());
  if (match === null) return undefined;
  const file = normalizeSafeRelativePath(match[1]!);
  if (file === undefined) return undefined;
  const line = Number(match[2]);
  const col = match[3] === undefined ? undefined : Number(match[3]);
  if (!Number.isInteger(line) || line < 1) return undefined;
  if (col !== undefined && (!Number.isInteger(col) || col < 1)) return undefined;
  return {
    file,
    line,
    ...(col !== undefined ? { column: col } : {}),
    confidence: "exact",
  };
}
