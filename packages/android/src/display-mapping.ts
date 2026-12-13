import { runCommand, type EnvLike, type SanitizedDisplayMapping } from "@pickforge/lab-core";
import { assertSerial, resolveAdb } from "./adb.js";
import {
  buildDisplayDumpArgs,
  buildWindowDisplaysArgs,
  buildWmSizeArgs,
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
 *      stable `uniqueId` from `DisplayInfo{...}`, matching the sole physical
 *      display device in `dumpsys display`'s `Display Devices:` section.
 *   2. Every observed rotation and logical size field across display 0's trusted
 *      records agrees with no invalid values or conflicts, and matches `wm size`
 *      rotated by that rotation (without density multiplication).
 *   3. No secondary logical or physical display has a non-VIRTUAL/non-OVERLAY or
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
  signal?: AbortSignal;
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

interface DisplayDeviceRecord {
  type?: string;
  uniqueId?: string;
  isLocalAdapter: boolean;
  hasPhysicalId: boolean;
  conflict: boolean;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const MAX_DISPLAY_EXTENT = 65_535;
const WINDOW_DISPLAY_HEADER_RE = /(?:^|\n)[ \t]*Display:\s*mDisplayId=(\d+)\b/gi;
const WINDOW_SECTION_STOP_RE =
  /^[ \t]*(?:Display areas\b|Task display areas\b|Application tokens\b|PinnedTaskController\b|DisplayFrames\b|DisplayPolicy\b|DisplayRotation\b|FoldController\b|Window #\d+|Tasks\b)/i;
const UNTRUSTED_WINDOW_LINE_RE =
  /\b(?:Window\{|ActivityRecord\{|Task\{|TaskFragment\{|overrideConfig=\{|mCurrentFocus=|mFocusedApp=|deepestLastOrientationSource=)/;
const DISPLAY_FRAMES_LINE_RE = /^[ \t]*DisplayFrames(?:\s|$)/;
const DISPLAY_FRAMES_VALUES_RE = /^[ \t]*DisplayFrames\s+w=(\d+)\s+h=(\d+)\s+r=([0-3])(?:\s|$)/;
const LOGICAL_DISPLAYS_HEADER_RE = /^([ \t]*)Logical Displays:(?:\s*size=(\d+))?[ \t]*$/gm;
const DISPLAY_DEVICES_HEADER_RE = /^([ \t]*)Display Devices:(?:\s*size=(\d+))?[ \t]*$/gm;
const WM_SIZE_LINE_RE = /^[ \t]*(Physical|Override)\s+size\s*:(.*)$/i;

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

function parseRotationToken(token: string): RotationDegrees | undefined {
  const match = /^(?:ROTATION_(0|90|180|270)|([0-3]))$/i.exec(token);
  if (match === null) return undefined;
  return match[1] !== undefined
    ? (Number(match[1]) as RotationDegrees)
    : rotationFromIndex(Number(match[2]));
}

function isValidExtent(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_DISPLAY_EXTENT;
}

function toExtent(wRaw: string, hRaw: string): Extent | undefined {
  const width = Number(wRaw);
  const height = Number(hRaw);
  return isValidExtent(width) && isValidExtent(height) ? { width, height } : undefined;
}

function parseStrictExtentToken(raw: string): Extent | undefined {
  const match = /^(\d+)x(\d+)$/i.exec(raw.trim());
  return match === null ? undefined : toExtent(match[1]!, match[2]!);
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

function parseStrictWmSize(wmSizeOutput: string): Extent | undefined {
  let physical: Extent | undefined;
  let override: Extent | undefined;
  for (const line of wmSizeOutput.split(/\r?\n/)) {
    const match = WM_SIZE_LINE_RE.exec(line);
    if (match === null) continue;
    const extent = parseStrictExtentToken(match[2]!);
    if (extent === undefined) return undefined;
    if (match[1]!.toLowerCase() === "override") {
      const assigned = assignUnique(override, extent, sameExtent);
      if (assigned.conflict) return undefined;
      override = assigned.value;
    } else {
      const assigned = assignUnique(physical, extent, sameExtent);
      if (assigned.conflict) return undefined;
      physical = assigned.value;
    }
  }
  return override ?? physical;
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

function assignInfoField<K extends "displayId" | "type" | "uniqueId" | "rotation" | "realSize">(
  info: ParsedDisplayInfo,
  key: K,
  value: ParsedDisplayInfo[K] | undefined,
  same?: (a: NonNullable<ParsedDisplayInfo[K]>, b: NonNullable<ParsedDisplayInfo[K]>) => boolean,
): void {
  if (value === undefined) {
    info.conflict = true;
    return;
  }
  const assigned = assignUnique(
    info[key] as NonNullable<ParsedDisplayInfo[K]> | undefined,
    value as NonNullable<ParsedDisplayInfo[K]>,
    same,
  );
  info[key] = assigned.value;
  info.conflict ||= assigned.conflict;
}

function applyDisplayInfoSegment(info: ParsedDisplayInfo, seg: string): void {
  if (/^displayId\b/i.test(seg)) {
    const m = /^displayId\s+(\d+)$/i.exec(seg);
    assignInfoField(info, "displayId", m === null ? undefined : Number(m[1]));
    return;
  }
  if (/^type\b/.test(seg)) {
    const m = /^type\s+([A-Z_]+)$/.exec(seg);
    assignInfoField(info, "type", m?.[1]);
    return;
  }
  if (/^uniqueId\b/i.test(seg)) {
    const m = /^uniqueId(?:\s*=\s*|\s+)"([^"\r\n]+)"$/i.exec(seg);
    assignInfoField(info, "uniqueId", m?.[1]);
    return;
  }
  if (/^rotation\b/i.test(seg)) {
    const m = /^rotation\s+([0-3])$/i.exec(seg);
    assignInfoField(info, "rotation", m === null ? undefined : rotationFromIndex(Number(m[1])));
    return;
  }
  if (/^real\b/i.test(seg)) {
    const m = /^real\s+(\d+)\s*x\s*(\d+)$/i.exec(seg);
    assignInfoField(info, "realSize", m === null ? undefined : toExtent(m[1]!, m[2]!), sameExtent);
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
  const re = new RegExp(`\\b${label}=`, "g");
  let match = re.exec(text);
  let found: ParsedDisplayInfo | undefined;
  while (match !== null) {
    const valueStart = match.index + match[0].length;
    const rest = text.slice(valueStart);
    if (/^null(?:\s|$|,)/.test(rest)) {
      if (found !== undefined) return { conflict: true };
      match = re.exec(text);
      continue;
    }
    if (!rest.startsWith("DisplayInfo{")) return { conflict: true };
    const parsed = parseDisplayInfoAt(text, valueStart + "DisplayInfo".length);
    if (parsed === undefined || found !== undefined) return { conflict: true };
    found = parsed;
    match = re.exec(text);
  }
  return found;
}

function collectLineRotations(line: string, out: RotationDegrees[]): boolean {
  for (const m of line.matchAll(/\bmCurrentRotation=([^\s,;]*)/gi)) {
    const deg = parseRotationToken(m[1]!);
    if (deg === undefined) return false;
    out.push(deg);
  }
  for (const m of line.matchAll(/\bSurfaceOrientation:[ \t]*([^\s,;]*)/gi)) {
    const idx = /^([0-3])$/.exec(m[1]!);
    const deg = idx === null ? undefined : rotationFromIndex(Number(idx[1]));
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
  for (const m of line.matchAll(/\bmRotation=([^\s,;]*)/gi)) {
    const deg = parseRotationToken(m[1]!);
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
  for (const cur of line.matchAll(/\bcur=([^\s,;]*)/gi)) {
    const extent = parseStrictExtentToken(cur[1]!);
    if (extent === undefined) evidence.conflict = true;
    else evidence.sizes.push(extent);
  }
  if (!collectLineRotations(line, evidence.rotations)) evidence.conflict = true;
}

function tryParseDisplayFramesLine(line: string, evidence: DisplayEvidence): boolean {
  if (!DISPLAY_FRAMES_LINE_RE.test(line)) return false;
  if (line.trim() === "DisplayFrames") return true;
  const framesMatch = DISPLAY_FRAMES_VALUES_RE.exec(line);
  if (framesMatch === null) {
    evidence.conflict = true;
    return true;
  }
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

function extractUniqueSectionHeader(
  text: string,
  pattern: RegExp,
): { sectionIndent: number; declaredSize?: number; rest: string } | undefined {
  const matches = [...text.matchAll(pattern)];
  if (matches.length !== 1) return undefined;
  const header = matches[0]!;
  return {
    sectionIndent: lineIndent(header[1]!),
    declaredSize: header[2] === undefined ? undefined : Number(header[2]),
    rest: text.slice((header.index ?? 0) + header[0].length),
  };
}

function parseLogicalEnabledState(text: string): { disabled: boolean; conflict: boolean } {
  let enabled: boolean | undefined;
  for (const m of text.matchAll(/\bmIsEnabled=([^\s,;]*)/g)) {
    const raw = m[1]!;
    if (raw !== "true" && raw !== "false") return { disabled: false, conflict: true };
    const next = raw === "true";
    const assigned = assignUnique(enabled, next);
    if (assigned.conflict) return { disabled: false, conflict: true };
    enabled = assigned.value;
  }
  return { disabled: enabled === false, conflict: false };
}

function parseLogicalDisplayBlock(block: { displayId: number; lines: string[] }): LogicalDisplayRecord {
  const text = block.lines.join("\n");
  let conflict = false;
  for (const m of text.matchAll(/\bmDisplayId=([^\s,;]*)/g)) {
    if (!/^\d+$/.test(m[1]!) || Number(m[1]) !== block.displayId) conflict = true;
  }
  const enabledState = parseLogicalEnabledState(text);
  conflict ||= enabledState.conflict;
  return {
    displayId: block.displayId,
    disabled: enabledState.disabled,
    baseInfo: parseLabeledDisplayInfo(text, "mBaseDisplayInfo"),
    overrideInfo: parseLabeledDisplayInfo(text, "mOverrideDisplayInfo"),
    conflict,
  };
}

interface RawSectionBlock<T> {
  header: T;
  lines: string[];
}

function stepSectionBlock<T>(
  state: { blocks: RawSectionBlock<T>[]; current?: RawSectionBlock<T>; itemIndent?: number },
  line: string,
  sectionIndent: number,
  parseHeader: (line: string) => { indent: number; header: T } | undefined,
): boolean {
  const parsed = parseHeader(line);
  if (parsed !== undefined) {
    if (state.itemIndent === undefined && parsed.indent >= sectionIndent) {
      state.itemIndent = parsed.indent;
    }
    if (parsed.indent === state.itemIndent) {
      state.current = { header: parsed.header, lines: [] };
      state.blocks.push(state.current);
      return true;
    }
    if (parsed.indent < (state.itemIndent ?? sectionIndent)) return false;
  }
  const indent = lineIndent(line);
  if (indent <= sectionIndent || state.itemIndent === undefined || indent <= state.itemIndent) {
    return false;
  }
  state.current?.lines.push(line);
  return true;
}

function collectIndentedSectionBlocks<T>(
  rest: string,
  sectionIndent: number,
  parseHeader: (line: string) => { indent: number; header: T } | undefined,
): RawSectionBlock<T>[] {
  const state: { blocks: RawSectionBlock<T>[]; current?: RawSectionBlock<T>; itemIndent?: number } = {
    blocks: [],
  };
  for (const line of rest.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    if (!stepSectionBlock(state, line, sectionIndent, parseHeader)) break;
  }
  return state.blocks;
}

function parseLogicalDisplaysSection(
  displayDumpOutput: string,
): { records: LogicalDisplayRecord[]; valid: boolean } {
  const section = extractUniqueSectionHeader(displayDumpOutput, LOGICAL_DISPLAYS_HEADER_RE);
  if (section === undefined) return { records: [], valid: false };
  const rawBlocks = collectIndentedSectionBlocks(section.rest, section.sectionIndent, (line) => {
    const m = /^([ \t]*)Display\s+(\d+):[ \t]*$/.exec(line);
    return m === null ? undefined : { indent: lineIndent(m[1]!), header: Number(m[2]) };
  });
  if (section.declaredSize !== undefined && rawBlocks.length !== section.declaredSize) {
    return { records: [], valid: false };
  }
  return {
    records: rawBlocks.map((b) => parseLogicalDisplayBlock({ displayId: b.header, lines: b.lines })),
    valid: true,
  };
}

function applyDisplayDeviceSegment(record: DisplayDeviceRecord, seg: string): void {
  const namedUid = /^"[^"\r\n]*":\s*uniqueId(?:\s*=\s*|\s+)"([^"\r\n]+)"$/i.exec(seg);
  if (namedUid !== null) {
    const assigned = assignUnique(record.uniqueId, namedUid[1]!);
    record.uniqueId = assigned.value;
    record.conflict ||= assigned.conflict;
    return;
  }
  if (/^"[^"\r\n]*":\s*uniqueId\b/i.test(seg) || /^uniqueId\b/i.test(seg)) {
    const uid = /^uniqueId(?:\s*=\s*|\s+)"([^"\r\n]+)"$/i.exec(seg);
    if (uid === null) {
      record.conflict = true;
      return;
    }
    const assigned = assignUnique(record.uniqueId, uid[1]!);
    record.uniqueId = assigned.value;
    record.conflict ||= assigned.conflict;
    return;
  }
  if (/^type\b/.test(seg)) {
    const m = /^type\s+([A-Z_]+)$/.exec(seg);
    if (m === null) {
      record.conflict = true;
      return;
    }
    const assigned = assignUnique(record.type, m[1]!);
    record.type = assigned.value;
    record.conflict ||= assigned.conflict;
  }
}

function parseDisplayDeviceBlock(headerLine: string, detailLines: string[]): DisplayDeviceRecord {
  const record: DisplayDeviceRecord = {
    isLocalAdapter: false,
    hasPhysicalId: false,
    conflict: false,
  };
  const openIdx = headerLine.indexOf("DisplayDeviceInfo{");
  const body =
    openIdx === -1
      ? undefined
      : extractBalancedBraces(headerLine, openIdx + "DisplayDeviceInfo".length);
  if (body === undefined) {
    record.conflict = true;
    return record;
  }
  for (const segment of splitTopLevelCommas(body)) {
    applyDisplayDeviceSegment(record, segment);
  }
  const detail = detailLines.join("\n");
  for (const m of detail.matchAll(/^[ \t]*mUniqueId=([^\r\n]*)$/gm)) {
    const raw = m[1]!.trim();
    if (raw === "") {
      record.conflict = true;
      continue;
    }
    const assigned = assignUnique(record.uniqueId, raw);
    record.uniqueId = assigned.value;
    record.conflict ||= assigned.conflict;
  }
  if (/\bmAdapter=LocalDisplayAdapter\b/.test(detail)) record.isLocalAdapter = true;
  if (/\bmPhysicalDisplayId=/.test(detail)) record.hasPhysicalId = true;
  return record;
}

function parseDisplayDevicesSection(
  displayDumpOutput: string,
): { devices: DisplayDeviceRecord[]; valid: boolean } {
  const section = extractUniqueSectionHeader(displayDumpOutput, DISPLAY_DEVICES_HEADER_RE);
  if (section === undefined) return { devices: [], valid: false };
  const rawBlocks = collectIndentedSectionBlocks(section.rest, section.sectionIndent, (line) => {
    const m = /^([ \t]*)DisplayDeviceInfo\{/.exec(line);
    return m === null ? undefined : { indent: lineIndent(m[1]!), header: line };
  });
  if (section.declaredSize !== undefined && rawBlocks.length !== section.declaredSize) {
    return { devices: [], valid: false };
  }
  const devices = rawBlocks.map((b) => parseDisplayDeviceBlock(b.header, b.lines));
  return { devices, valid: devices.length > 0 };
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

function isBenignSecondaryDevice(device: DisplayDeviceRecord): boolean {
  return (
    !device.isLocalAdapter &&
    !device.hasPhysicalId &&
    isBenignSecondaryType(device.type)
  );
}

function verifyPhysicalDisplayDevices(
  devices: readonly DisplayDeviceRecord[],
  primaryUniqueId: string,
): boolean {
  const physical: DisplayDeviceRecord[] = [];
  for (const device of devices) {
    if (device.conflict || device.type === undefined) return false;
    if (!isBenignSecondaryDevice(device)) physical.push(device);
  }
  if (physical.length !== 1) return false;
  return physical[0]!.type === "INTERNAL" && physical[0]!.uniqueId === primaryUniqueId;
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

function parseDisplayDump(displayDumpOutput: string): {
  byId: Map<number, LogicalDisplayRecord>;
  primary: LogicalDisplayRecord;
  devices: DisplayDeviceRecord[];
} | undefined {
  const logicalParsed = parseLogicalDisplaysSection(displayDumpOutput);
  const devicesParsed = parseDisplayDevicesSection(displayDumpOutput);
  if (!logicalParsed.valid || !devicesParsed.valid) return undefined;
  const byId = new Map<number, LogicalDisplayRecord>();
  for (const record of logicalParsed.records) {
    if (byId.has(record.displayId)) return undefined;
    byId.set(record.displayId, record);
  }
  const primary = byId.get(0);
  return primary === undefined ? undefined : { byId, primary, devices: devicesParsed.devices };
}

/**
 * Parse and cross-check `dumpsys window displays`, `wm size`, and
 * `dumpsys display` (`Logical Displays:` and `Display Devices:`) to verify the
 * sole physical internal display (`displayId=0`), its stable `uniqueId`, its
 * current rotation, and its rotated logical size. Fails closed (`undefined`)
 * whenever any required field is absent, invalid, conflicting, or ambiguous.
 */
export function parseVerifiedAndroidDisplayMapping(
  windowDisplaysOutput: string,
  wmSizeOutput: string,
  displayDumpOutput: string,
): AndroidDisplayMapping | undefined {
  const windowBlocks = splitWindowDisplayBlocks(windowDisplaysOutput);
  const primaryWindowBlocks = windowBlocks.filter((b) => b.displayId === 0);
  if (primaryWindowBlocks.length !== 1) return undefined;

  const displayDump = parseDisplayDump(displayDumpOutput);
  if (displayDump === undefined) return undefined;
  if (!verifySecondaryDisplays(windowBlocks, displayDump.byId)) return undefined;

  const evidence = parseWindowDisplayRecord(0, primaryWindowBlocks[0]!.body);
  mergeLogicalPrimaryEvidence(evidence, displayDump.primary);
  if (evidence.conflict) return undefined;

  const primaryType = allEqual(evidence.types);
  const uniqueId = allEqual(evidence.uniqueIds);
  if (primaryType !== "INTERNAL" || uniqueId === undefined) return undefined;
  if (!verifyPhysicalDisplayDevices(displayDump.devices, uniqueId)) return undefined;

  const rotation = allEqual(evidence.rotations);
  const size = allEqual(evidence.sizes, sameExtent);
  const wmSize = parseStrictWmSize(wmSizeOutput);
  if (rotation === undefined || size === undefined || wmSize === undefined) return undefined;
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
  if (opts.signal?.aborted) return undefined;
  try {
    assertSerial(opts.serial);
    const adb = resolveAdb(opts);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const cmdOpts = { env: opts.env, timeoutMs, signal: opts.signal };
    const [windowDisplaysRes, displayRes, sizeRes] = await Promise.all([
      runCommand(adb, buildWindowDisplaysArgs(opts.serial), cmdOpts),
      runCommand(adb, buildDisplayDumpArgs(opts.serial), cmdOpts),
      runCommand(adb, buildWmSizeArgs(opts.serial), cmdOpts),
    ]);
    if (opts.signal?.aborted) return undefined;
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
