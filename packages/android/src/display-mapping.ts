import { runCommand, type EnvLike, type SanitizedDisplayMapping } from "@pickforge/lab-core";
import { assertSerial, resolveAdb } from "./adb.js";
import {
  buildDisplayDumpArgs,
  buildWindowDisplaysArgs,
  buildWmSizeArgs,
  parseWmSize,
  type RotationDegrees,
} from "./device-controls.js";

/**
 * Fail-closed verification of Android's default logical display mapping (#230).
 *
 * `adb shell input tap x y` injects into the default logical display (`displayId=0`)
 * in its current rotated logical coordinates, without multiplying by display density.
 * `adb exec-out screencap -p` (without `-d`) captures the primary physical display's
 * current logical layer stack. A tap marker is only trustworthy when:
 *   1. Display 0 is affirmatively identified as `type INTERNAL` with a non-empty
 *      stable `uniqueId` from `DisplayInfo{...}` (either in `dumpsys window displays`
 *      or in `dumpsys display`'s `Logical Displays:` section).
 *   2. Every observed rotation and logical size field across display 0's display
 *      records agrees with no conflicts, and matches `wm size` rotated by that
 *      rotation (without density multiplication).
 *   3. No secondary display in either dump has a non-VIRTUAL/non-OVERLAY or
 *      unknown display type that makes default physical capture selection ambiguous.
 *   4. Probe command outputs are non-truncated (`stdoutTruncated === false`).
 */
export interface AndroidDisplayMapping {
  displayId: 0;
  /** Stable uniqueId from `DisplayInfo{...}` for before/after identity checks. */
  uniqueId: string;
  rotation: RotationDegrees;
  /** Current rotated logical display width in pixels. */
  width: number;
  /** Current rotated logical display height in pixels. */
  height: number;
}

export interface ProbeAndroidDisplayMappingOptions {
  serial: string;
  sdk?: string | null;
  env?: EnvLike;
  timeoutMs?: number;
}

interface Extent {
  width: number;
  height: number;
}

interface ParsedDisplayInfo {
  displayId?: number;
  type?: string;
  uniqueId?: string;
  rotation?: RotationDegrees;
  realSize?: Extent;
  conflict: boolean;
}

interface DisplayEvidence {
  types: string[];
  uniqueIds: string[];
  rotations: RotationDegrees[];
  sizes: Extent[];
  conflict: boolean;
}

interface LogicalDisplayRecord {
  displayId: number;
  disabled: boolean;
  baseInfo?: ParsedDisplayInfo;
  overrideInfo?: ParsedDisplayInfo;
  conflict: boolean;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const MAX_DISPLAY_EXTENT = 65_535;
const WINDOW_DISPLAY_HEADER_RE = /(?:^|\n)[ \t]*Display:\s*mDisplayId=(\d+)\b/gi;
const WINDOW_SECTION_STOP_RE =
  /^[ \t]*(?:Display areas\b|Task display areas\b|Application tokens\b|PinnedTaskController\b|DisplayFrames\b|DisplayPolicy\b|DisplayRotation\b|FoldController\b|Window #\d+|Tasks\b)/i;
const UNTRUSTED_WINDOW_LINE_RE =
  /\b(?:Window\{|ActivityRecord\{|Task\{|TaskFragment\{|overrideConfig=\{|mCurrentFocus=|mFocusedApp=|deepestLastOrientationSource=)/;
const DISPLAY_FRAMES_RE = /^[ \t]*DisplayFrames\s+w=(\d+)\s+h=(\d+)\s+r=([0-3])\b/;
const LOGICAL_DISPLAYS_HEADER_RE = /^([ \t]*)Logical Displays:(?:\s*size=(\d+))?/m;

function lineIndent(line: string): number {
  let width = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === " ") width += 1;
    else if (line[i] === "\t") width += 4;
    else break;
  }
  return width;
}

function rotationFromIndex(index: number): RotationDegrees | undefined {
  if (index === 0) return 0;
  if (index === 1) return 90;
  if (index === 2) return 180;
  if (index === 3) return 270;
  return undefined;
}

function isValidExtent(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_DISPLAY_EXTENT;
}

function toExtent(wRaw: string, hRaw: string): Extent | undefined {
  const width = Number(wRaw);
  const height = Number(hRaw);
  return isValidExtent(width) && isValidExtent(height) ? { width, height } : undefined;
}

function extractBalancedBraces(text: string, openBraceIndex: number): string | undefined {
  if (text[openBraceIndex] !== "{") return undefined;
  let depth = 0;
  let inQuote = false;
  for (let i = openBraceIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '"') {
      inQuote = !inQuote;
    } else if (!inQuote) {
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return text.slice(openBraceIndex + 1, i);
      }
    }
  }
  return undefined;
}

function splitTopLevelCommas(body: string): string[] {
  const parts: string[] = [];
  let braceDepth = 0;
  let bracketDepth = 0;
  let inQuote = false;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === '"') {
      inQuote = !inQuote;
    } else if (!inQuote) {
      if (ch === "{") braceDepth += 1;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === "," && braceDepth === 0 && bracketDepth === 0) {
        parts.push(body.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  parts.push(body.slice(start).trim());
  return parts.filter((part) => part !== "");
}

function assignUnique<T>(
  current: T | undefined,
  next: T,
  same: (a: T, b: T) => boolean = (a, b) => a === b,
): { value: T; conflict: boolean } {
  if (current === undefined) return { value: next, conflict: false };
  return same(current, next) ? { value: current, conflict: false } : { value: current, conflict: true };
}

function sameExtent(a: Extent, b: Extent): boolean {
  return a.width === b.width && a.height === b.height;
}

function applyDisplayInfoSegment(info: ParsedDisplayInfo, seg: string): void {
  const idMatch = /^displayId\s+(\d+)$/i.exec(seg);
  if (idMatch !== null) {
    const assigned = assignUnique(info.displayId, Number(idMatch[1]));
    info.displayId = assigned.value;
    info.conflict ||= assigned.conflict;
    return;
  }
  const typeMatch = /^type\s+([A-Z_]+)$/.exec(seg);
  if (typeMatch !== null) {
    const assigned = assignUnique(info.type, typeMatch[1]!);
    info.type = assigned.value;
    info.conflict ||= assigned.conflict;
    return;
  }
  const uidMatch = /^uniqueId\s+"([^"\r\n]+)"$/i.exec(seg);
  if (uidMatch !== null) {
    const assigned = assignUnique(info.uniqueId, uidMatch[1]!);
    info.uniqueId = assigned.value;
    info.conflict ||= assigned.conflict;
    return;
  }
  const rotMatch = /^rotation\s+([0-3])$/i.exec(seg);
  if (rotMatch !== null) {
    const deg = rotationFromIndex(Number(rotMatch[1]));
    if (deg === undefined) {
      info.conflict = true;
      return;
    }
    const assigned = assignUnique(info.rotation, deg);
    info.rotation = assigned.value;
    info.conflict ||= assigned.conflict;
    return;
  }
  const realMatch = /^real\s+(\d+)\s*x\s*(\d+)$/i.exec(seg);
  if (realMatch !== null) {
    const extent = toExtent(realMatch[1]!, realMatch[2]!);
    if (extent === undefined) {
      info.conflict = true;
      return;
    }
    const assigned = assignUnique(info.realSize, extent, sameExtent);
    info.realSize = assigned.value;
    info.conflict ||= assigned.conflict;
  }
}

function parseDisplayInfoAt(text: string, openBraceIndex: number): ParsedDisplayInfo | undefined {
  const body = extractBalancedBraces(text, openBraceIndex);
  if (body === undefined) return undefined;
  const info: ParsedDisplayInfo = { conflict: false };
  for (const segment of splitTopLevelCommas(body)) {
    applyDisplayInfoSegment(info, segment);
  }
  return info;
}

function parseLabeledDisplayInfo(text: string, label: string): ParsedDisplayInfo | undefined {
  const re = new RegExp(`\\b${label}=DisplayInfo\\{`, "g");
  let match = re.exec(text);
  let found: ParsedDisplayInfo | undefined;
  while (match !== null) {
    const parsed = parseDisplayInfoAt(text, match.index + match[0].length - 1);
    if (parsed === undefined) return { conflict: true };
    if (found !== undefined) return { conflict: true };
    found = parsed;
    match = re.exec(text);
  }
  return found;
}

function collectLineRotations(line: string, out: RotationDegrees[]): boolean {
  for (const m of line.matchAll(/\bmCurrentRotation=(?:ROTATION_(0|90|180|270)|([0-3]))\b/gi)) {
    const deg =
      m[1] !== undefined
        ? (Number(m[1]) as RotationDegrees)
        : rotationFromIndex(Number(m[2]));
    if (deg === undefined) return false;
    out.push(deg);
  }
  for (const m of line.matchAll(/\bSurfaceOrientation:\s*([0-3])\b/gi)) {
    const deg = rotationFromIndex(Number(m[1]));
    if (deg === undefined) return false;
    out.push(deg);
  }
  return true;
}

function splitWindowDisplayBlocks(output: string): Array<{ displayId: number; body: string }> {
  const matches = [...output.matchAll(WINDOW_DISPLAY_HEADER_RE)];
  const blocks: Array<{ displayId: number; body: string }> = [];
  for (let i = 0; i < matches.length; i += 1) {
    const entry = matches[i]!;
    const id = Number(entry[1]);
    if (!Number.isSafeInteger(id) || id < 0) continue;
    const start = entry.index ?? 0;
    const end = matches[i + 1]?.index ?? output.length;
    blocks.push({ displayId: id, body: output.slice(start, end) });
  }
  return blocks;
}

function addDisplayInfoEvidence(
  evidence: DisplayEvidence,
  info: ParsedDisplayInfo,
  expectedDisplayId: number,
  includeGeometry: boolean,
): void {
  if (info.conflict) {
    evidence.conflict = true;
    return;
  }
  if (info.displayId !== undefined && info.displayId !== expectedDisplayId) {
    evidence.conflict = true;
    return;
  }
  if (info.type !== undefined) evidence.types.push(info.type);
  if (info.uniqueId !== undefined) evidence.uniqueIds.push(info.uniqueId);
  if (includeGeometry) {
    if (info.rotation !== undefined) evidence.rotations.push(info.rotation);
    if (info.realSize !== undefined) evidence.sizes.push(info.realSize);
  }
}

function parseRotationSectionLine(line: string, evidence: DisplayEvidence): void {
  const directRot = /^\s*mRotation=([0-3])\b/.exec(line);
  if (directRot !== null) {
    const deg = rotationFromIndex(Number(directRot[1]));
    if (deg === undefined) evidence.conflict = true;
    else evidence.rotations.push(deg);
  }
  if (!collectLineRotations(line, evidence.rotations)) evidence.conflict = true;
}

function parseWindowHeaderLine(
  line: string,
  displayId: number,
  evidence: DisplayEvidence,
): void {
  if (UNTRUSTED_WINDOW_LINE_RE.test(line)) return;
  const info = parseLabeledDisplayInfo(line, "mDisplayInfo");
  if (info !== undefined) {
    addDisplayInfoEvidence(evidence, info, displayId, true);
  }
  for (const cur of line.matchAll(/\bcur=(\d+)x(\d+)\b/gi)) {
    const extent = toExtent(cur[1]!, cur[2]!);
    if (extent === undefined) evidence.conflict = true;
    else evidence.sizes.push(extent);
  }
  if (!collectLineRotations(line, evidence.rotations)) evidence.conflict = true;
}

function tryParseDisplayFramesLine(line: string, evidence: DisplayEvidence): boolean {
  const framesMatch = DISPLAY_FRAMES_RE.exec(line);
  if (framesMatch === null) return false;
  const extent = toExtent(framesMatch[1]!, framesMatch[2]!);
  const deg = rotationFromIndex(Number(framesMatch[3]));
  if (extent === undefined || deg === undefined) {
    evidence.conflict = true;
    return true;
  }
  evidence.sizes.push(extent);
  evidence.rotations.push(deg);
  return true;
}

function parseWindowDisplayRecord(displayId: number, body: string): DisplayEvidence {
  const evidence: DisplayEvidence = {
    types: [],
    uniqueIds: [],
    rotations: [],
    sizes: [],
    conflict: false,
  };
  const lines = body.split(/\r?\n/);
  let inHeader = true;
  let rotationSectionIndent: number | null = null;

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    const indent = lineIndent(line);

    if (rotationSectionIndent !== null && indent > rotationSectionIndent) {
      parseRotationSectionLine(line, evidence);
      continue;
    }
    rotationSectionIndent = null;

    if (/^[ \t]*DisplayRotation\b/.test(line)) {
      inHeader = false;
      rotationSectionIndent = indent;
    } else if (tryParseDisplayFramesLine(line, evidence) || WINDOW_SECTION_STOP_RE.test(line)) {
      inHeader = false;
    } else if (inHeader) {
      parseWindowHeaderLine(line, displayId, evidence);
    }
  }

  return evidence;
}

function parseLogicalDisplaysSection(
  displayDumpOutput: string,
): { records: LogicalDisplayRecord[]; valid: boolean } {
  const header = LOGICAL_DISPLAYS_HEADER_RE.exec(displayDumpOutput);
  if (header === null) return { records: [], valid: false };
  const sectionIndent = lineIndent(header[1]!);
  const declaredSize = header[2] === undefined ? undefined : Number(header[2]);
  const afterHeader = displayDumpOutput.slice(header.index + header[0].length);
  const lines = afterHeader.split(/\r?\n/);

  const rawBlocks: Array<{ displayId: number; lines: string[] }> = [];
  let current: { displayId: number; lines: string[] } | undefined;

  for (const line of lines) {
    if (line.trim() === "") continue;
    const indent = lineIndent(line);
    const displayMatch = /^([ \t]*)Display\s+(\d+):\s*$/.exec(line);
    if (displayMatch !== null && lineIndent(displayMatch[1]!) === sectionIndent) {
      current = { displayId: Number(displayMatch[2]), lines: [] };
      rawBlocks.push(current);
      continue;
    }
    if (indent <= sectionIndent) break;
    current?.lines.push(line);
  }

  if (declaredSize !== undefined && rawBlocks.length !== declaredSize) {
    return { records: [], valid: false };
  }

  const records = rawBlocks.map((block): LogicalDisplayRecord => {
    const text = block.lines.join("\n");
    const idMatches = [...text.matchAll(/\bmDisplayId=(\d+)\b/g)];
    const idMismatch = idMatches.some((m) => Number(m[1]) !== block.displayId);
    const baseInfo = parseLabeledDisplayInfo(text, "mBaseDisplayInfo");
    const overrideInfo = parseLabeledDisplayInfo(text, "mOverrideDisplayInfo");
    return {
      displayId: block.displayId,
      disabled: /\bmIsEnabled=false\b/.test(text),
      baseInfo,
      overrideInfo,
      conflict: idMismatch,
    };
  });

  return { records, valid: true };
}

function allEqual<T>(
  values: readonly T[],
  same: (a: T, b: T) => boolean = (a, b) => a === b,
): T | undefined {
  if (values.length === 0) return undefined;
  const first = values[0]!;
  for (let i = 1; i < values.length; i += 1) {
    if (!same(first, values[i]!)) return undefined;
  }
  return first;
}

function isBenignSecondaryType(kind: string | undefined): boolean {
  return kind === "VIRTUAL" || kind === "OVERLAY";
}

function logicalRecordType(record: LogicalDisplayRecord): string | undefined {
  const types: string[] = [];
  if (record.baseInfo?.conflict || record.overrideInfo?.conflict || record.conflict) {
    return undefined;
  }
  if (record.baseInfo?.type !== undefined) types.push(record.baseInfo.type);
  if (record.overrideInfo?.type !== undefined) types.push(record.overrideInfo.type);
  return allEqual(types);
}

function mergeLogicalPrimaryEvidence(
  evidence: DisplayEvidence,
  logical: LogicalDisplayRecord,
): void {
  if (logical.conflict || logical.disabled) {
    evidence.conflict = true;
    return;
  }
  const effective = logical.overrideInfo ?? logical.baseInfo;
  if (effective === undefined) {
    evidence.conflict = true;
    return;
  }
  if (logical.baseInfo !== undefined && logical.overrideInfo !== undefined) {
    addDisplayInfoEvidence(evidence, logical.baseInfo, 0, false);
    addDisplayInfoEvidence(evidence, logical.overrideInfo, 0, true);
  } else {
    addDisplayInfoEvidence(evidence, effective, 0, true);
  }
}

function expectedRotatedSize(wmSize: Extent, rotation: RotationDegrees): Extent {
  return rotation === 90 || rotation === 270
    ? { width: wmSize.height, height: wmSize.width }
    : { width: wmSize.width, height: wmSize.height };
}

function isSecondaryWindowBlockBenign(
  block: { displayId: number; body: string },
  logicalById: ReadonlyMap<number, LogicalDisplayRecord>,
): boolean {
  const winEvidence = parseWindowDisplayRecord(block.displayId, block.body);
  if (winEvidence.conflict) return false;
  const types = [...winEvidence.types];
  const logical = logicalById.get(block.displayId);
  if (logical !== undefined) {
    const logicalType = logicalRecordType(logical);
    if (logicalType === undefined) return false;
    types.push(logicalType);
  }
  return isBenignSecondaryType(allEqual(types));
}

function verifySecondaryDisplays(
  windowBlocks: ReadonlyArray<{ displayId: number; body: string }>,
  logicalById: ReadonlyMap<number, LogicalDisplayRecord>,
): boolean {
  for (const [id, record] of logicalById.entries()) {
    if (id !== 0 && !isBenignSecondaryType(logicalRecordType(record))) return false;
  }
  for (const block of windowBlocks) {
    if (block.displayId !== 0 && !isSecondaryWindowBlockBenign(block, logicalById)) return false;
  }
  return true;
}

function indexLogicalDisplays(
  displayDumpOutput: string | undefined,
): { byId: Map<number, LogicalDisplayRecord>; primary?: LogicalDisplayRecord } | undefined {
  const byId = new Map<number, LogicalDisplayRecord>();
  if (displayDumpOutput === undefined) return { byId };
  const parsed = parseLogicalDisplaysSection(displayDumpOutput);
  if (!parsed.valid) return undefined;
  for (const record of parsed.records) {
    if (byId.has(record.displayId)) return undefined;
    byId.set(record.displayId, record);
  }
  const primary = byId.get(0);
  return primary === undefined ? undefined : { byId, primary };
}

/**
 * Parse and cross-check `dumpsys window displays`, `wm size`, and optionally
 * `dumpsys display` (`Logical Displays:`) to verify the default internal display
 * (`displayId=0`), its stable `uniqueId`, its current rotation, and its rotated
 * logical size. Fails closed (`undefined`) whenever any required field is absent,
 * conflicting, or ambiguous.
 */
export function parseVerifiedAndroidDisplayMapping(
  windowDisplaysOutput: string,
  wmSizeOutput: string,
  displayDumpOutput?: string,
): AndroidDisplayMapping | undefined {
  const windowBlocks = splitWindowDisplayBlocks(windowDisplaysOutput);
  const primaryWindowBlocks = windowBlocks.filter((b) => b.displayId === 0);
  if (primaryWindowBlocks.length !== 1) return undefined;

  const logical = indexLogicalDisplays(displayDumpOutput);
  if (logical === undefined) return undefined;
  if (!verifySecondaryDisplays(windowBlocks, logical.byId)) return undefined;

  const evidence = parseWindowDisplayRecord(0, primaryWindowBlocks[0]!.body);
  if (logical.primary !== undefined) {
    mergeLogicalPrimaryEvidence(evidence, logical.primary);
  }
  if (evidence.conflict) return undefined;

  const primaryType = allEqual(evidence.types);
  const uniqueId = allEqual(evidence.uniqueIds);
  if (primaryType !== "INTERNAL" || uniqueId === undefined) return undefined;

  const rotation = allEqual(evidence.rotations);
  const size = allEqual(evidence.sizes, sameExtent);
  const wmSize = parseWmSize(wmSizeOutput);
  if (rotation === undefined || size === undefined || wmSize === null) return undefined;
  if (!sameExtent(size, expectedRotatedSize(wmSize, rotation))) return undefined;

  return {
    displayId: 0,
    uniqueId,
    rotation,
    width: size.width,
    height: size.height,
  };
}

export function sameAndroidDisplayMapping(
  a: AndroidDisplayMapping,
  b: AndroidDisplayMapping,
): boolean {
  if (a.displayId !== b.displayId || a.uniqueId !== b.uniqueId) return false;
  if (a.rotation !== b.rotation) return false;
  return a.width === b.width && a.height === b.height;
}

export function toSanitizedDisplayMapping(
  mapping: AndroidDisplayMapping,
): SanitizedDisplayMapping {
  return {
    displayId: mapping.displayId,
    rotation: mapping.rotation,
    width: mapping.width,
    height: mapping.height,
  };
}

function isCompleteProbeResult(res: { ok: boolean; stdoutTruncated: boolean }): boolean {
  return res.ok && !res.stdoutTruncated;
}

/**
 * Evidence-only live display probe for an Android device/emulator.
 * Never throws; returns `undefined` if adb fails, stdout is truncated, or the
 * mapping cannot be affirmatively verified.
 */
export async function probeAndroidDisplayMapping(
  opts: ProbeAndroidDisplayMappingOptions,
): Promise<AndroidDisplayMapping | undefined> {
  try {
    assertSerial(opts.serial);
    const adb = resolveAdb(opts);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const [windowDisplaysRes, displayRes, sizeRes] = await Promise.all([
      runCommand(adb, buildWindowDisplaysArgs(opts.serial), { env: opts.env, timeoutMs }),
      runCommand(adb, buildDisplayDumpArgs(opts.serial), { env: opts.env, timeoutMs }),
      runCommand(adb, buildWmSizeArgs(opts.serial), { env: opts.env, timeoutMs }),
    ]);
    if (![windowDisplaysRes, displayRes, sizeRes].every(isCompleteProbeResult)) {
      return undefined;
    }
    return parseVerifiedAndroidDisplayMapping(
      windowDisplaysRes.stdout,
      sizeRes.stdout,
      displayRes.stdout,
    );
  } catch {
    return undefined;
  }
}
