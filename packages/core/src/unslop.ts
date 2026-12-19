import { redactSecrets } from "./redact.js";

/**
 * Brontes Unslop measured UI/UX defect engine (#660).
 *
 * Principles (#350):
 * - Every finding is backed by measured tree, lossless pixel, or runtime-error
 *   evidence — never subjective LLM aesthetic scores.
 * - Any check lacking required inputs (e.g. no lossless pixels, invalid scale,
 *   no bounded nodes, omitted runtime errors) reports `unknown`, never `passed`.
 * - Labels and components are redacted before quoting or truncating.
 */

export type UnslopFramework =
  | "flutter"
  | "react"
  | "react-native"
  | "android"
  | "web"
  | "desktop";

export interface UnslopBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UnslopSourceLocation {
  file: string;
  line: number;
  column?: number;
  confidence: "exact" | "inferred";
}

export interface UnslopNodeTokens {
  color?: string;
  backgroundColor?: string;
  spacingPx?: number;
}

export interface UnslopNode {
  ref: string;
  role: string;
  label?: string;
  bounds?: UnslopBounds;
  clickable?: boolean;
  enabled?: boolean;
  focused?: boolean;
  inScrollable?: boolean;
  framework: UnslopFramework;
  component?: string;
  source?: UnslopSourceLocation;
  tokens?: UnslopNodeTokens;
  textSizePx?: number;
}

export type UnslopFindingKind =
  | "contrast"
  | "overlap"
  | "overflow"
  | "small-touch-target"
  | "unlabeled-clickable"
  | "dead-control"
  | "token-drift"
  | "runtime-error";

export type UnslopCheckStatus = "passed" | "failed" | "unknown";

export interface UnslopFinding {
  kind: UnslopFindingKind;
  nodeRef?: string;
  component?: string;
  source?: UnslopSourceLocation;
  bounds?: UnslopBounds;
  measured?: Record<string, number | string>;
  message: string;
}

export interface UnslopCheckSummary {
  name: string;
  status: UnslopCheckStatus;
  summary: string;
}

export interface UnslopMatrixCell {
  id: string;
  darkMode: boolean;
  fontScale: number;
  viewport: "phone" | "fold-open" | "tablet" | "desktop";
  rtl: boolean;
}

/** Focused 8-cell verification matrix covering the highest-yield AI UI regressions. */
export const DEFAULT_UNSLOP_MATRIX: readonly UnslopMatrixCell[] = [
  { id: "light-1x-phone", darkMode: false, fontScale: 1.0, viewport: "phone", rtl: false },
  { id: "dark-1x-phone", darkMode: true, fontScale: 1.0, viewport: "phone", rtl: false },
  { id: "light-1.3x-phone", darkMode: false, fontScale: 1.3, viewport: "phone", rtl: false },
  { id: "dark-2x-phone", darkMode: true, fontScale: 2.0, viewport: "phone", rtl: false },
  { id: "light-1x-fold", darkMode: false, fontScale: 1.0, viewport: "fold-open", rtl: false },
  { id: "dark-1.3x-fold", darkMode: true, fontScale: 1.3, viewport: "fold-open", rtl: false },
  { id: "light-1x-rtl", darkMode: false, fontScale: 1.0, viewport: "phone", rtl: true },
  { id: "dark-1x-desktop", darkMode: true, fontScale: 1.0, viewport: "desktop", rtl: false },
];

export interface LosslessRgbaFrame {
  width: number;
  height: number;
  /** Raw 4-byte-per-pixel RGBA buffer from a lossless capture (never H.264/JPEG). */
  rgba: Uint8Array;
  lossless: true;
}

export interface DesignTokenPalette {
  colors?: readonly string[];
  spacingPx?: readonly number[];
}

export interface UnslopEvaluationInput {
  viewport: { width: number; height: number };
  /** Coordinate unit of `viewport` and `nodes[].bounds` (default `"physical"`). */
  boundsUnit?: "physical" | "logical";
  /** Device pixel ratio required to map logical bounds onto a physical RGBA frame. */
  pixelRatio?: number;
  densityDpi?: number | null;
  nodes: readonly UnslopNode[];
  frame?: LosslessRgbaFrame;
  palette?: DesignTokenPalette;
  runtimeErrors?: readonly { message: string; source?: UnslopSourceLocation; kind?: "overflow" | "runtime-error" }[];
  maxFindings?: number;
}

export interface UnslopReport {
  passed: boolean;
  counts: { passed: number; failed: number; unknown: number };
  findings: UnslopFinding[];
  totalFindings: number;
  truncated: boolean;
  checks: UnslopCheckSummary[];
}

const MIN_TOUCH_TARGET_DP = 48;
const NORMAL_TEXT_CONTRAST_MIN = 4.5;
const LARGE_TEXT_CONTRAST_MIN = 3.0;
const LARGE_TEXT_PX = 24;
const OVERLAP_RATIO_THRESHOLD = 0.25;
const OVERFLOW_TOLERANCE_PX = 2;
const DEFAULT_MAX_FINDINGS = 64;
const MAX_CONTRAST_SAMPLES = 4096;

function srgbToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

/** WCAG 2.1 relative luminance for 8-bit sRGB channels. */
export function relativeLuminance(r: number, g: number, b: number): number {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

/** WCAG 2.1 contrast ratio (`1.0` to `21.0`). */
export function contrastRatio(l1: number, l2: number): number {
  const bright = Math.max(l1, l2);
  const dark = Math.min(l1, l2);
  return (bright + 0.05) / (dark + 0.05);
}

function isValidLosslessFrame(frame: LosslessRgbaFrame): boolean {
  if (!frame.lossless) return false;
  if (!Number.isInteger(frame.width) || !Number.isInteger(frame.height)) return false;
  if (frame.width <= 0 || frame.height <= 0) return false;
  return frame.rgba.length === frame.width * frame.height * 4;
}

function regionIsFullyOpaque(
  frame: LosslessRgbaFrame,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): boolean {
  for (let y = y0; y < y1; y += 1) {
    const rowBase = y * frame.width * 4;
    for (let x = x0; x < x1; x += 1) {
      if (frame.rgba[rowBase + x * 4 + 3] !== 255) return false;
    }
  }
  return true;
}

function sampleRegionLuminances(
  frame: LosslessRgbaFrame,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number[] | null {
  if (!regionIsFullyOpaque(frame, x0, y0, x1, y1)) return null;
  const insetX = x1 - x0 >= 12 ? 2 : 0;
  const insetY = y1 - y0 >= 12 ? 2 : 0;
  const ix0 = x0 + insetX;
  const iy0 = y0 + insetY;
  const ix1 = x1 - insetX;
  const iy1 = y1 - insetY;
  const area = (ix1 - ix0) * (iy1 - iy0);
  const stride = Math.max(1, Math.ceil(Math.sqrt(area / MAX_CONTRAST_SAMPLES)));
  const lums: number[] = [];
  for (let y = iy0; y < iy1; y += stride) {
    for (let x = ix0; x < ix1; x += stride) {
      const idx = (y * frame.width + x) * 4;
      lums.push(relativeLuminance(frame.rgba[idx]!, frame.rgba[idx + 1]!, frame.rgba[idx + 2]!));
    }
  }
  return lums;
}

/**
 * Sample full-precision foreground/background contrast ratio inside `bounds`
 * from an opaque lossless RGBA buffer. Returns `null` when invalid,
 * transparent, out of frame, or uniform.
 */
export function measureContrastFromRgba(
  frame: LosslessRgbaFrame,
  bounds: UnslopBounds,
): number | null {
  if (!isValidLosslessFrame(frame)) return null;
  const x0 = Math.max(0, Math.floor(bounds.x));
  const y0 = Math.max(0, Math.floor(bounds.y));
  const x1 = Math.min(frame.width, Math.ceil(bounds.x + bounds.width));
  const y1 = Math.min(frame.height, Math.ceil(bounds.y + bounds.height));
  if (x1 - x0 < 2 || y1 - y0 < 2) return null;
  const lums = sampleRegionLuminances(frame, x0, y0, x1, y1);
  if (lums === null || lums.length < 4) return null;
  lums.sort((a, b) => a - b);
  const low = lums[Math.floor(lums.length * 0.05)]!;
  const high = lums[Math.min(lums.length - 1, Math.floor(lums.length * 0.95))]!;
  if (Math.abs(high - low) < 0.005) return null;
  return contrastRatio(high, low);
}

function normalizeHex(value: string): string | undefined {
  const trimmed = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
  if (/^#[0-9a-f]{3}$/.test(trimmed)) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
  }
  return undefined;
}

function formatNodeTag(node: UnslopNode): string {
  const safeLabel = node.label ? redactSecrets(node.label).slice(0, 60) : "";
  const safeComp = redactSecrets(node.component ?? node.role).slice(0, 60);
  return safeLabel === "" ? `${safeComp} (${node.ref})` : `${safeComp} "${safeLabel}" (${node.ref})`;
}

function intersectionArea(a: UnslopBounds, b: UnslopBounds): number {
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return ix * iy;
}

function boxStrictlyContains(outer: UnslopBounds, inner: UnslopBounds): boolean {
  const outerArea = outer.width * outer.height;
  const innerArea = inner.width * inner.height;
  if (outerArea <= innerArea * 1.1) return false;
  return (
    outer.x <= inner.x &&
    outer.y <= inner.y &&
    outer.x + outer.width >= inner.x + inner.width &&
    outer.y + outer.height >= inner.y + inner.height
  );
}

function isActiveClickable(node: UnslopNode): boolean {
  return node.clickable === true && node.enabled !== false;
}

function hasValidBounds(node: UnslopNode): boolean {
  return node.bounds !== undefined && node.bounds.width > 0 && node.bounds.height > 0;
}

function measureOverlapRatio(a: UnslopNode, b: UnslopNode): number | undefined {
  if (boxStrictlyContains(a.bounds!, b.bounds!) || boxStrictlyContains(b.bounds!, a.bounds!)) return undefined;
  const minArea = Math.min(a.bounds!.width * a.bounds!.height, b.bounds!.width * b.bounds!.height);
  if (minArea <= 0) return undefined;
  const ratio = intersectionArea(a.bounds!, b.bounds!) / minArea;
  return ratio >= OVERLAP_RATIO_THRESHOLD ? ratio : undefined;
}

function checkOverlaps(
  nodes: readonly UnslopNode[],
  limit: number,
): { status: UnslopCheckStatus; findings: UnslopFinding[]; total: number } {
  const clickables = nodes.filter((n) => isActiveClickable(n) && hasValidBounds(n));
  if (clickables.length < 2) {
    return { status: "unknown", findings: [], total: 0 };
  }
  const findings: UnslopFinding[] = [];
  let total = 0;
  for (let i = 0; i < clickables.length; i += 1) {
    const a = clickables[i]!;
    for (let j = i + 1; j < clickables.length; j += 1) {
      const b = clickables[j]!;
      const ratio = measureOverlapRatio(a, b);
      if (ratio === undefined) continue;
      total += 1;
      if (findings.length < limit) {
        findings.push({
          kind: "overlap",
          nodeRef: a.ref,
          component: a.component,
          source: a.source,
          bounds: a.bounds,
          measured: { overlapRatio: Number(ratio.toFixed(2)), otherRef: b.ref },
          message: `Clickable target ${formatNodeTag(a)} overlaps ${formatNodeTag(b)} by ${Math.round(ratio * 100)}%`,
        });
      }
    }
  }
  return { status: total === 0 ? "passed" : "failed", findings, total };
}

function checkNodeOverflow(
  node: UnslopNode,
  viewport: { width: number; height: number },
): UnslopFinding | undefined {
  const b = node.bounds;
  if (b === undefined) return undefined;
  const right = b.x + b.width;
  const bottom = b.y + b.height;
  const horizClip = b.x < -OVERFLOW_TOLERANCE_PX || right > viewport.width + OVERFLOW_TOLERANCE_PX;
  const vertClip =
    node.inScrollable === true
      ? false
      : b.y < -OVERFLOW_TOLERANCE_PX || bottom > viewport.height + OVERFLOW_TOLERANCE_PX;
  if (!horizClip && !vertClip) return undefined;
  return {
    kind: "overflow",
    nodeRef: node.ref,
    component: node.component,
    source: node.source,
    bounds: b,
    measured: { x: b.x, y: b.y, right, bottom, viewportWidth: viewport.width, viewportHeight: viewport.height },
    message: `${formatNodeTag(node)} overflows viewport (${viewport.width}x${viewport.height})`,
  };
}

function resolveTouchTargetDp(
  bounds: UnslopBounds,
  boundsUnit: "physical" | "logical",
  densityDpi: number | null | undefined,
): { wDp: number; hDp: number } | undefined {
  if (boundsUnit === "logical") {
    return { wDp: bounds.width, hDp: bounds.height };
  }
  if (densityDpi == null || !Number.isFinite(densityDpi) || densityDpi <= 0) return undefined;
  return { wDp: (bounds.width * 160) / densityDpi, hDp: (bounds.height * 160) / densityDpi };
}

function checkNodeTouchSize(
  node: UnslopNode,
  boundsUnit: "physical" | "logical",
  densityDpi: number | null | undefined,
): { measured: boolean; finding?: UnslopFinding } {
  if (!isActiveClickable(node) || !hasValidBounds(node)) return { measured: false };
  const dp = resolveTouchTargetDp(node.bounds!, boundsUnit, densityDpi);
  if (dp === undefined) return { measured: false };
  if (dp.wDp >= MIN_TOUCH_TARGET_DP && dp.hDp >= MIN_TOUCH_TARGET_DP) return { measured: true };
  return {
    measured: true,
    finding: {
      kind: "small-touch-target",
      nodeRef: node.ref,
      component: node.component,
      source: node.source,
      bounds: node.bounds,
      measured: { widthDp: Number(dp.wDp.toFixed(1)), heightDp: Number(dp.hDp.toFixed(1)), minDp: MIN_TOUCH_TARGET_DP },
      message: `${formatNodeTag(node)} touch target is ${dp.wDp.toFixed(1)}x${dp.hDp.toFixed(1)}dp (<${MIN_TOUCH_TARGET_DP}dp)`,
    },
  };
}

interface NodeGeometryResults {
  overflow: UnslopFinding[];
  boundedNodes: number;
  touch: UnslopFinding[];
  touchMeasured: number;
  unlabeled: UnslopFinding[];
  clickableCount: number;
}

function checkUnlabeledClickable(node: UnslopNode): UnslopFinding | undefined {
  if (!isActiveClickable(node)) return undefined;
  if (node.label !== undefined && node.label.trim() !== "") return undefined;
  return {
    kind: "unlabeled-clickable",
    nodeRef: node.ref,
    component: node.component,
    source: node.source,
    bounds: node.bounds,
    message: `Interactive ${formatNodeTag(node)} has no accessible label`,
  };
}

function checkNodeGeometry(
  nodes: readonly UnslopNode[],
  viewport: { width: number; height: number },
  boundsUnit: "physical" | "logical",
  densityDpi: number | null | undefined,
): NodeGeometryResults {
  const overflow: UnslopFinding[] = [];
  const touch: UnslopFinding[] = [];
  const unlabeled: UnslopFinding[] = [];
  let boundedNodes = 0;
  let touchMeasured = 0;
  let clickableCount = 0;

  for (const node of nodes) {
    if (hasValidBounds(node)) {
      boundedNodes += 1;
      const ov = checkNodeOverflow(node, viewport);
      if (ov !== undefined) overflow.push(ov);
    }
    const touchRes = checkNodeTouchSize(node, boundsUnit, densityDpi);
    if (touchRes.measured) touchMeasured += 1;
    if (touchRes.finding !== undefined) touch.push(touchRes.finding);
    if (isActiveClickable(node)) {
      clickableCount += 1;
      const missing = checkUnlabeledClickable(node);
      if (missing !== undefined) unlabeled.push(missing);
    }
  }
  return { overflow, boundedNodes, touch, touchMeasured, unlabeled, clickableCount };
}

function scaleBoundsForFrame(
  bounds: UnslopBounds,
  boundsUnit: "physical" | "logical",
  pixelRatio: number | undefined,
): UnslopBounds | undefined {
  if (boundsUnit === "physical") return bounds;
  if (pixelRatio === undefined || !Number.isFinite(pixelRatio) || pixelRatio <= 0) return undefined;
  return {
    x: bounds.x * pixelRatio,
    y: bounds.y * pixelRatio,
    width: bounds.width * pixelRatio,
    height: bounds.height * pixelRatio,
  };
}

function checkNodeContrast(
  node: UnslopNode,
  frame: LosslessRgbaFrame,
  boundsUnit: "physical" | "logical",
  pixelRatio: number | undefined,
): { measured: boolean; finding?: UnslopFinding } {
  if (!node.bounds || !node.label || node.label.trim() === "") return { measured: false };
  const frameBounds = scaleBoundsForFrame(node.bounds, boundsUnit, pixelRatio);
  if (frameBounds === undefined) return { measured: false };
  const exactRatio = measureContrastFromRgba(frame, frameBounds);
  if (exactRatio === null) return { measured: false };
  const minRatio = (node.textSizePx ?? 14) >= LARGE_TEXT_PX ? LARGE_TEXT_CONTRAST_MIN : NORMAL_TEXT_CONTRAST_MIN;
  if (exactRatio >= minRatio) return { measured: true };
  const displayRatio = Number(exactRatio.toFixed(2));
  return {
    measured: true,
    finding: {
      kind: "contrast",
      nodeRef: node.ref,
      component: node.component,
      source: node.source,
      bounds: node.bounds,
      measured: { ratio: displayRatio, minRatio },
      message: `${formatNodeTag(node)} contrast ${displayRatio}:1 is below ${minRatio}:1`,
    },
  };
}

function checkContrast(
  nodes: readonly UnslopNode[],
  frame: LosslessRgbaFrame | undefined,
  boundsUnit: "physical" | "logical",
  pixelRatio: number | undefined,
): { status: UnslopCheckStatus; findings: UnslopFinding[]; measuredCount: number } {
  if (frame === undefined || !isValidLosslessFrame(frame)) {
    return { status: "unknown", findings: [], measuredCount: 0 };
  }
  const findings: UnslopFinding[] = [];
  let measuredCount = 0;
  for (const node of nodes) {
    const res = checkNodeContrast(node, frame, boundsUnit, pixelRatio);
    if (res.measured) measuredCount += 1;
    if (res.finding !== undefined) findings.push(res.finding);
  }
  if (measuredCount === 0) return { status: "unknown", findings: [], measuredCount: 0 };
  return { status: findings.length === 0 ? "passed" : "failed", findings, measuredCount };
}

function inspectNodeColors(
  node: UnslopNode,
  allowedColors: ReadonlySet<string>,
  findings: UnslopFinding[],
): number {
  const tokens = node.tokens;
  if (tokens === undefined || allowedColors.size === 0) return 0;
  let inspected = 0;
  for (const raw of [tokens.color, tokens.backgroundColor]) {
    const hex = raw === undefined ? undefined : normalizeHex(raw);
    if (hex === undefined) continue;
    inspected += 1;
    if (!allowedColors.has(hex)) {
      findings.push({
        kind: "token-drift",
        nodeRef: node.ref,
        component: node.component,
        source: node.source,
        measured: { color: hex },
        message: `${formatNodeTag(node)} uses off-palette color ${hex}`,
      });
    }
  }
  return inspected;
}

function inspectNodeTokens(
  node: UnslopNode,
  allowedColors: ReadonlySet<string>,
  allowedSpacing: ReadonlySet<number>,
  findings: UnslopFinding[],
): number {
  const tokens = node.tokens;
  if (tokens === undefined) return 0;
  let inspected = inspectNodeColors(node, allowedColors, findings);
  if (tokens.spacingPx !== undefined && allowedSpacing.size > 0) {
    inspected += 1;
    if (!allowedSpacing.has(tokens.spacingPx)) {
      findings.push({
        kind: "token-drift",
        nodeRef: node.ref,
        component: node.component,
        source: node.source,
        measured: { spacingPx: tokens.spacingPx },
        message: `${formatNodeTag(node)} uses off-scale spacing ${tokens.spacingPx}px`,
      });
    }
  }
  return inspected;
}

function checkTokenDrift(
  nodes: readonly UnslopNode[],
  palette: DesignTokenPalette | undefined,
): { status: UnslopCheckStatus; findings: UnslopFinding[] } {
  if (palette === undefined || (palette.colors === undefined && palette.spacingPx === undefined)) {
    return { status: "unknown", findings: [] };
  }
  const allowedColors = new Set(
    (palette.colors ?? []).map(normalizeHex).filter((c): c is string => c !== undefined),
  );
  const allowedSpacing = new Set(palette.spacingPx ?? []);
  const findings: UnslopFinding[] = [];
  let inspected = 0;
  for (const node of nodes) {
    inspected += inspectNodeTokens(node, allowedColors, allowedSpacing, findings);
  }
  if (inspected === 0) return { status: "unknown", findings: [] };
  return { status: findings.length === 0 ? "passed" : "failed", findings };
}

function isNonEmptyDigest(value: string): boolean {
  return value.trim().length > 0;
}

/** Detect a dead interactive control when valid before/after tree and frame digests are unchanged. */
export function detectDeadControl(params: {
  node: UnslopNode;
  beforeTreeDigest: string;
  afterTreeDigest: string;
  beforeFrameDigest: string;
  afterFrameDigest: string;
}): UnslopFinding | null {
  if (!isActiveClickable(params.node)) return null;
  if (!isNonEmptyDigest(params.beforeTreeDigest) || !isNonEmptyDigest(params.afterTreeDigest)) return null;
  if (!isNonEmptyDigest(params.beforeFrameDigest) || !isNonEmptyDigest(params.afterFrameDigest)) return null;
  if (params.beforeTreeDigest !== params.afterTreeDigest) return null;
  if (params.beforeFrameDigest !== params.afterFrameDigest) return null;
  return {
    kind: "dead-control",
    nodeRef: params.node.ref,
    component: params.node.component,
    source: params.node.source,
    bounds: params.node.bounds,
    message: `Activating ${formatNodeTag(params.node)} caused no semantic tree or pixel change`,
  };
}

function resolveFindingLimit(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_MAX_FINDINGS;
  return Math.max(1, Math.min(1024, Math.floor(raw)));
}

function makeMeasuredCheck(
  name: string,
  measured: boolean,
  failCount: number,
  unknownSummary: string,
  measuredSummary: string,
): UnslopCheckSummary {
  if (!measured) return { name, status: "unknown", summary: unknownSummary };
  return { name, status: failCount === 0 ? "passed" : "failed", summary: measuredSummary };
}

function buildUnslopChecks(params: {
  geom: NodeGeometryResults;
  overlaps: { status: UnslopCheckStatus; total: number };
  contrast: { status: UnslopCheckStatus; findings: UnslopFinding[]; measuredCount: number };
  drift: { status: UnslopCheckStatus; findings: UnslopFinding[] };
  runtimeObserved: boolean;
  runtimeFindings: readonly UnslopFinding[];
}): UnslopCheckSummary[] {
  const { geom, overlaps, contrast, drift, runtimeObserved, runtimeFindings } = params;
  const overflowFails = geom.overflow.length + runtimeFindings.filter((f) => f.kind === "overflow").length;
  return [
    makeMeasuredCheck(
      "unslop:overflow",
      geom.boundedNodes > 0 || runtimeObserved || overflowFails > 0,
      overflowFails,
      "no bounded nodes or runtime observations",
      `${geom.overflow.length} viewport overflow(s)`,
    ),
    {
      name: "unslop:overlap",
      status: overlaps.status,
      summary: overlaps.status === "unknown" ? "fewer than two bounded clickables" : `${overlaps.total} clickable overlap(s)`,
    },
    {
      name: "unslop:contrast",
      status: contrast.status,
      summary:
        contrast.status === "unknown"
          ? "no lossless text regions measured"
          : `${contrast.findings.length} low-contrast node(s) across ${contrast.measuredCount} measured`,
    },
    makeMeasuredCheck(
      "unslop:touch-target",
      geom.touchMeasured > 0,
      geom.touch.length,
      "no scaled clickable targets measured",
      `${geom.touch.length} small touch target(s)`,
    ),
    makeMeasuredCheck(
      "unslop:unlabeled-clickable",
      geom.clickableCount > 0,
      geom.unlabeled.length,
      "no active clickable controls observed",
      `${geom.unlabeled.length} unlabeled clickable(s)`,
    ),
    {
      name: "unslop:token-drift",
      status: drift.status,
      summary: drift.status === "unknown" ? "no design token palette or token metadata supplied" : `${drift.findings.length} off-token node(s)`,
    },
    makeMeasuredCheck(
      "unslop:runtime-errors",
      runtimeObserved,
      runtimeFindings.length,
      "runtime error log not observed",
      `${runtimeFindings.length} runtime error(s)`,
    ),
  ];
}

export function evaluateUnslopSnapshot(input: UnslopEvaluationInput): UnslopReport {
  const limit = resolveFindingLimit(input.maxFindings);
  const boundsUnit = input.boundsUnit ?? "physical";
  const geom = checkNodeGeometry(input.nodes, input.viewport, boundsUnit, input.densityDpi);
  const overlaps = checkOverlaps(input.nodes, limit);
  const contrast = checkContrast(input.nodes, input.frame, boundsUnit, input.pixelRatio);
  const drift = checkTokenDrift(input.nodes, input.palette);
  const runtimeObserved = input.runtimeErrors !== undefined;
  const runtimeFindings: UnslopFinding[] = (input.runtimeErrors ?? []).map((err) => ({
    kind: err.kind ?? "runtime-error",
    source: err.source,
    message: redactSecrets(err.message).slice(0, 240),
  }));

  const checks = buildUnslopChecks({ geom, overlaps, contrast, drift, runtimeObserved, runtimeFindings });
  const nonOverlapTotal =
    runtimeFindings.length + geom.overflow.length + contrast.findings.length + geom.touch.length + geom.unlabeled.length + drift.findings.length;
  const totalFindings = nonOverlapTotal + overlaps.total;
  const findings = [
    ...runtimeFindings,
    ...geom.overflow,
    ...overlaps.findings,
    ...contrast.findings,
    ...geom.touch,
    ...geom.unlabeled,
    ...drift.findings,
  ].slice(0, limit);
  const counts = {
    passed: checks.filter((c) => c.status === "passed").length,
    failed: checks.filter((c) => c.status === "failed").length,
    unknown: checks.filter((c) => c.status === "unknown").length,
  };
  return {
    passed: counts.failed === 0 && counts.passed > 0,
    counts,
    findings,
    totalFindings,
    truncated: totalFindings > limit,
    checks,
  };
}
