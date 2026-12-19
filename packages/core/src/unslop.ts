import { redactSecrets } from "./redact.js";

/**
 * Brontes Unslop measured UI/UX defect engine (#660).
 *
 * Principles (#350):
 * - Every finding is backed by measured tree, lossless pixel, or runtime-error
 *   evidence — never subjective LLM aesthetic scores.
 * - Any check lacking required inputs (e.g. no lossless pixels for contrast,
 *   no density for dp sizing) reports `unknown`, never `pass`.
 * - Labels are redacted before quoting or truncating.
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

/**
 * Sample foreground/background contrast ratio inside `bounds` from a lossless
 * RGBA buffer using 5th/95th luminance percentiles. Returns `null` when the
 * region is empty, out of frame, or uniform.
 */
export function measureContrastFromRgba(
  frame: LosslessRgbaFrame,
  bounds: UnslopBounds,
): number | null {
  if (!frame.lossless || frame.width <= 0 || frame.height <= 0) return null;
  const x0 = Math.max(0, Math.floor(bounds.x));
  const y0 = Math.max(0, Math.floor(bounds.y));
  const x1 = Math.min(frame.width, Math.ceil(bounds.x + bounds.width));
  const y1 = Math.min(frame.height, Math.ceil(bounds.y + bounds.height));
  if (x1 - x0 < 2 || y1 - y0 < 2) return null;
  const stepX = Math.max(1, Math.floor((x1 - x0) / 32));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 32));
  const lums: number[] = [];
  for (let y = y0; y < y1; y += stepY) {
    for (let x = x0; x < x1; x += stepX) {
      const idx = (y * frame.width + x) * 4;
      if (idx + 3 >= frame.rgba.length) continue;
      lums.push(relativeLuminance(frame.rgba[idx]!, frame.rgba[idx + 1]!, frame.rgba[idx + 2]!));
    }
  }
  if (lums.length < 4) return null;
  lums.sort((a, b) => a - b);
  const low = lums[Math.floor(lums.length * 0.05)]!;
  const high = lums[Math.min(lums.length - 1, Math.floor(lums.length * 0.95))]!;
  if (Math.abs(high - low) < 0.005) return null;
  return Number(contrastRatio(high, low).toFixed(2));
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
  const base = node.component ?? node.role;
  return safeLabel === "" ? `${base} (${node.ref})` : `${base} "${safeLabel}" (${node.ref})`;
}

function intersectionArea(a: UnslopBounds, b: UnslopBounds): number {
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return ix * iy;
}

function isActiveClickableWithBounds(node: UnslopNode): boolean {
  if (node.clickable !== true || node.enabled === false) return false;
  return node.bounds !== undefined && node.bounds.width > 0 && node.bounds.height > 0;
}

function checkOverlaps(nodes: readonly UnslopNode[]): UnslopFinding[] {
  const clickables = nodes.filter(isActiveClickableWithBounds);
  const findings: UnslopFinding[] = [];
  for (let i = 0; i < clickables.length; i += 1) {
    const a = clickables[i]!;
    const areaA = a.bounds!.width * a.bounds!.height;
    for (let j = i + 1; j < clickables.length; j += 1) {
      const b = clickables[j]!;
      const overlap = intersectionArea(a.bounds!, b.bounds!);
      const minArea = Math.min(areaA, b.bounds!.width * b.bounds!.height);
      if (minArea > 0 && overlap / minArea >= OVERLAP_RATIO_THRESHOLD) {
        findings.push({
          kind: "overlap",
          nodeRef: a.ref,
          component: a.component,
          source: a.source,
          bounds: a.bounds,
          measured: { overlapRatio: Number((overlap / minArea).toFixed(2)), otherRef: b.ref },
          message: `Clickable target ${formatNodeTag(a)} overlaps ${formatNodeTag(b)} by ${Math.round((overlap / minArea) * 100)}%`,
        });
      }
    }
  }
  return findings;
}

function checkNodeOverflow(
  node: UnslopNode,
  viewport: { width: number; height: number },
): UnslopFinding | undefined {
  const b = node.bounds;
  if (b === undefined) return undefined;
  const right = b.x + b.width;
  const bottom = b.y + b.height;
  if (right <= viewport.width + OVERFLOW_TOLERANCE_PX && bottom <= viewport.height + OVERFLOW_TOLERANCE_PX) {
    return undefined;
  }
  return {
    kind: "overflow",
    nodeRef: node.ref,
    component: node.component,
    source: node.source,
    bounds: b,
    measured: { right, bottom, viewportWidth: viewport.width, viewportHeight: viewport.height },
    message: `${formatNodeTag(node)} overflows viewport (${viewport.width}x${viewport.height})`,
  };
}

function checkNodeTouchSize(
  node: UnslopNode,
  densityDpi: number | null | undefined,
): UnslopFinding | undefined {
  if (node.bounds === undefined || densityDpi == null || densityDpi <= 0) return undefined;
  if (node.clickable !== true || node.enabled === false) return undefined;
  const wDp = (node.bounds.width * 160) / densityDpi;
  const hDp = (node.bounds.height * 160) / densityDpi;
  if (wDp >= MIN_TOUCH_TARGET_DP && hDp >= MIN_TOUCH_TARGET_DP) return undefined;
  return {
    kind: "small-touch-target",
    nodeRef: node.ref,
    component: node.component,
    source: node.source,
    bounds: node.bounds,
    measured: { widthDp: Number(wDp.toFixed(1)), heightDp: Number(hDp.toFixed(1)), minDp: MIN_TOUCH_TARGET_DP },
    message: `${formatNodeTag(node)} touch target is ${wDp.toFixed(1)}x${hDp.toFixed(1)}dp (<${MIN_TOUCH_TARGET_DP}dp)`,
  };
}

function checkOverflowAndTouch(
  nodes: readonly UnslopNode[],
  viewport: { width: number; height: number },
  densityDpi: number | null | undefined,
): { overflow: UnslopFinding[]; touch: UnslopFinding[]; unlabeled: UnslopFinding[] } {
  const overflow: UnslopFinding[] = [];
  const touch: UnslopFinding[] = [];
  const unlabeled: UnslopFinding[] = [];
  for (const node of nodes) {
    const ov = checkNodeOverflow(node, viewport);
    if (ov !== undefined) overflow.push(ov);
    const small = checkNodeTouchSize(node, densityDpi);
    if (small !== undefined) touch.push(small);
    if (node.clickable === true && node.enabled !== false && (!node.label || node.label.trim() === "")) {
      unlabeled.push({
        kind: "unlabeled-clickable",
        nodeRef: node.ref,
        component: node.component,
        source: node.source,
        bounds: node.bounds,
        message: `Interactive ${formatNodeTag(node)} has no accessible label`,
      });
    }
  }
  return { overflow, touch, unlabeled };
}

function checkContrast(
  nodes: readonly UnslopNode[],
  frame: LosslessRgbaFrame | undefined,
): { status: UnslopCheckStatus; findings: UnslopFinding[]; measuredCount: number } {
  if (frame === undefined || !frame.lossless) {
    return { status: "unknown", findings: [], measuredCount: 0 };
  }
  const findings: UnslopFinding[] = [];
  let measuredCount = 0;
  for (const node of nodes) {
    if (!node.bounds || !node.label || node.label.trim() === "") continue;
    const ratio = measureContrastFromRgba(frame, node.bounds);
    if (ratio === null) continue;
    measuredCount += 1;
    const minRatio = (node.textSizePx ?? 14) >= LARGE_TEXT_PX ? LARGE_TEXT_CONTRAST_MIN : NORMAL_TEXT_CONTRAST_MIN;
    if (ratio < minRatio) {
      findings.push({
        kind: "contrast",
        nodeRef: node.ref,
        component: node.component,
        source: node.source,
        bounds: node.bounds,
        measured: { ratio, minRatio },
        message: `${formatNodeTag(node)} contrast ${ratio}:1 is below ${minRatio}:1`,
      });
    }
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

/** Detect a dead interactive control when neither semantic tree nor lossless frame changed. */
export function detectDeadControl(params: {
  node: UnslopNode;
  beforeTreeDigest: string;
  afterTreeDigest: string;
  beforeFrameDigest: string;
  afterFrameDigest: string;
}): UnslopFinding | null {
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

export function evaluateUnslopSnapshot(input: UnslopEvaluationInput): UnslopReport {
  const { overflow, touch, unlabeled } = checkOverflowAndTouch(input.nodes, input.viewport, input.densityDpi);
  const overlaps = checkOverlaps(input.nodes);
  const contrast = checkContrast(input.nodes, input.frame);
  const drift = checkTokenDrift(input.nodes, input.palette);
  const runtimeFindings: UnslopFinding[] = (input.runtimeErrors ?? []).map((err) => ({
    kind: err.kind ?? "runtime-error",
    source: err.source,
    message: redactSecrets(err.message).slice(0, 240),
  }));

  const checks: UnslopCheckSummary[] = [
    {
      name: "unslop:overflow",
      status: overflow.length === 0 && !runtimeFindings.some((f) => f.kind === "overflow") ? "passed" : "failed",
      summary: `${overflow.length} viewport overflow(s)`,
    },
    {
      name: "unslop:overlap",
      status: overlaps.length === 0 ? "passed" : "failed",
      summary: `${overlaps.length} clickable overlap(s)`,
    },
    {
      name: "unslop:contrast",
      status: contrast.status,
      summary:
        contrast.status === "unknown"
          ? "no lossless text regions measured"
          : `${contrast.findings.length} low-contrast node(s) across ${contrast.measuredCount} measured`,
    },
    {
      name: "unslop:touch-target",
      status: input.densityDpi == null ? "unknown" : touch.length === 0 ? "passed" : "failed",
      summary: input.densityDpi == null ? "screen density unknown" : `${touch.length} small touch target(s)`,
    },
    {
      name: "unslop:unlabeled-clickable",
      status: unlabeled.length === 0 ? "passed" : "failed",
      summary: `${unlabeled.length} unlabeled clickable(s)`,
    },
    {
      name: "unslop:token-drift",
      status: drift.status,
      summary: drift.status === "unknown" ? "no design token palette or token metadata supplied" : `${drift.findings.length} off-token node(s)`,
    },
    {
      name: "unslop:runtime-errors",
      status: runtimeFindings.length === 0 ? "passed" : "failed",
      summary: `${runtimeFindings.length} runtime error(s)`,
    },
  ];

  const all = [...runtimeFindings, ...overflow, ...overlaps, ...contrast.findings, ...touch, ...unlabeled, ...drift.findings];
  const limit = input.maxFindings ?? DEFAULT_MAX_FINDINGS;
  const findings = all.slice(0, limit);
  const counts = {
    passed: checks.filter((c) => c.status === "passed").length,
    failed: checks.filter((c) => c.status === "failed").length,
    unknown: checks.filter((c) => c.status === "unknown").length,
  };
  return {
    passed: counts.failed === 0,
    counts,
    findings,
    totalFindings: all.length,
    truncated: all.length > limit,
    checks,
  };
}
