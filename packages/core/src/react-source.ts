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
const SRC_VALUE_RE = /^([A-Za-z0-9_./@-]+\.[A-Za-z0-9]{1,10}):(\d+)(?::(\d+))?$/;

/** Format a project-confined `data-brontes-src` attribute value for a JSX node. */
export function formatBrontesSourceAttr(
  filePath: string,
  line: number,
  column?: number,
  projectRoot?: string,
): string | undefined {
  if (!Number.isInteger(line) || line < 1) return undefined;
  let relative = filePath.trim();
  if (projectRoot !== undefined) {
    const absRoot = path.resolve(projectRoot);
    const absFile = path.isAbsolute(relative) ? path.resolve(relative) : path.resolve(absRoot, relative);
    relative = path.relative(absRoot, absFile);
  }
  const normalized = relative.split(path.sep).join("/");
  if (normalized === "" || normalized.startsWith("..") || normalized.startsWith("/")) {
    return undefined;
  }
  const colSuffix = column !== undefined && Number.isInteger(column) && column >= 1 ? `:${column}` : "";
  return `${normalized}:${line}${colSuffix}`;
}

/** Parse a `data-brontes-src` attribute value back into an `UnslopSourceLocation`. */
export function parseBrontesSourceAttr(raw: string | undefined): UnslopSourceLocation | undefined {
  if (raw === undefined) return undefined;
  const match = SRC_VALUE_RE.exec(raw.trim());
  if (match === null) return undefined;
  const file = match[1]!;
  if (file.includes("..") || file.startsWith("/")) return undefined;
  const line = Number(match[2]);
  const col = match[3] === undefined ? undefined : Number(match[3]);
  if (!Number.isInteger(line) || line < 1) return undefined;
  return {
    file,
    line,
    ...(col !== undefined && Number.isInteger(col) && col >= 1 ? { column: col } : {}),
    confidence: "exact",
  };
}
