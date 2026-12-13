import { runCommand, type EnvLike, type SanitizedDisplayMapping } from "@pickforge/lab-core";
import { assertSerial, resolveAdb } from "./adb.js";
import {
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
 *   1. `dumpsys window displays` explicitly reports `Display: mDisplayId=0` with a
 *      known rotation (0/90/180/270) and current logical size (`cur=WxH`).
 *   2. If multiple display blocks exist, display 0 is not an external/virtual display
 *      and no other active internal/external physical display makes `screencap -p`
 *      display selection ambiguous.
 *   3. `wm size` (override if set, else physical) rotated by the observed rotation
 *      matches `cur=WxH` exactly.
 *   4. No automatic density multiplication is applied.
 */
export interface AndroidDisplayMapping {
  displayId: 0;
  /** Optional stable uniqueId from `mDisplayInfo` / `mBaseDisplayInfo` for equality checks. */
  uniqueId?: string;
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

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const MAX_DISPLAY_EXTENT = 65_535;
const DISPLAY_BLOCK_HEADER_RE = /(?:^|\n)\s*Display:\s*mDisplayId=(\d+)\b/gi;

interface DisplayBlock {
  displayId: number;
  body: string;
}

function splitDisplayBlocks(output: string): DisplayBlock[] {
  const matches = [...output.matchAll(DISPLAY_BLOCK_HEADER_RE)];
  const blocks: DisplayBlock[] = [];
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

function rotationFromIndex(index: number): RotationDegrees | undefined {
  if (index === 0) return 0;
  if (index === 1) return 90;
  if (index === 2) return 180;
  if (index === 3) return 270;
  return undefined;
}

function parseBlockRotation(block: string): RotationDegrees | undefined {
  const named = /\bmCurrentRotation=ROTATION_(0|90|180|270)\b/i.exec(block);
  if (named !== null) return Number(named[1]) as RotationDegrees;
  const numeric =
    /\bmCurrentRotation=([0-3])\b/i.exec(block) ??
    /\bSurfaceOrientation:\s*([0-3])\b/i.exec(block) ??
    /\brotation\s+([0-3])\b/i.exec(block);
  return numeric === null ? undefined : rotationFromIndex(Number(numeric[1]));
}

function isValidExtent(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_DISPLAY_EXTENT;
}

function parsePositivePair(match: RegExpExecArray | null): { width: number; height: number } | undefined {
  if (match === null) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!isValidExtent(width) || !isValidExtent(height)) return undefined;
  return { width, height };
}

function parseBlockLogicalSize(block: string): { width: number; height: number } | undefined {
  return (
    parsePositivePair(/\bcur=(\d+)x(\d+)\b/i.exec(block)) ??
    parsePositivePair(/\breal\s+(\d+)\s*x\s*(\d+)\b/i.exec(block))
  );
}

function parseBlockUniqueId(block: string): string | undefined {
  const match = /\buniqueId\s+"([^"\r\n]+)"/i.exec(block);
  return match === null || match[1] === "" ? undefined : match[1];
}

function parseBlockDisplayType(block: string): string | undefined {
  const match = /\btype\s+([A-Z_]+)\b/.exec(block);
  return match?.[1];
}

function isAmbiguousSecondaryDisplay(block: DisplayBlock): boolean {
  if (block.displayId === 0) return false;
  const kind = parseBlockDisplayType(block.body);
  // Secondary virtual/overlay displays do not take over `screencap -p`'s primary physical
  // display slot, whereas another physical display (INTERNAL/EXTERNAL) or unknown display
  // makes default physical capture selection ambiguous.
  return kind !== "VIRTUAL" && kind !== "OVERLAY";
}

function expectedRotatedSize(
  wmSize: { width: number; height: number },
  rotation: RotationDegrees,
): { width: number; height: number } {
  return rotation === 90 || rotation === 270
    ? { width: wmSize.height, height: wmSize.width }
    : { width: wmSize.width, height: wmSize.height };
}

/**
 * Parse and cross-check `dumpsys window displays` against `wm size` to verify
 * the default display (`mDisplayId=0`), its current rotation, and its rotated
 * logical size. Returns `undefined` whenever any field is missing, inconsistent,
 * or ambiguous (fail closed).
 */
export function parseVerifiedAndroidDisplayMapping(
  windowDisplaysOutput: string,
  wmSizeOutput: string,
): AndroidDisplayMapping | undefined {
  const blocks = splitDisplayBlocks(windowDisplaysOutput);
  const primaryBlocks = blocks.filter((b) => b.displayId === 0);
  if (primaryBlocks.length !== 1) return undefined;
  if (blocks.some(isAmbiguousSecondaryDisplay)) return undefined;

  const primary = primaryBlocks[0]!;
  const primaryType = parseBlockDisplayType(primary.body);
  if (primaryType !== undefined && primaryType !== "INTERNAL") return undefined;

  const rotation = parseBlockRotation(primary.body);
  const logical = parseBlockLogicalSize(primary.body);
  const wmSize = parseWmSize(wmSizeOutput);
  if (rotation === undefined || logical === undefined || wmSize === null) return undefined;

  const expected = expectedRotatedSize(wmSize, rotation);
  if (logical.width !== expected.width || logical.height !== expected.height) {
    return undefined;
  }
  const uniqueId = parseBlockUniqueId(primary.body);
  return {
    displayId: 0,
    ...(uniqueId === undefined ? {} : { uniqueId }),
    rotation,
    width: logical.width,
    height: logical.height,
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

/**
 * Evidence-only live display probe for an Android device/emulator.
 * Never throws; returns `undefined` if adb fails or the mapping cannot be verified.
 */
export async function probeAndroidDisplayMapping(
  opts: ProbeAndroidDisplayMappingOptions,
): Promise<AndroidDisplayMapping | undefined> {
  try {
    assertSerial(opts.serial);
    const adb = resolveAdb(opts);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const [displaysRes, sizeRes] = await Promise.all([
      runCommand(adb, buildWindowDisplaysArgs(opts.serial), { env: opts.env, timeoutMs }),
      runCommand(adb, buildWmSizeArgs(opts.serial), { env: opts.env, timeoutMs }),
    ]);
    if (!displaysRes.ok || !sizeRes.ok) return undefined;
    return parseVerifiedAndroidDisplayMapping(displaysRes.stdout, sizeRes.stdout);
  } catch {
    return undefined;
  }
}
