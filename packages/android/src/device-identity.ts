import type { EnvLike } from "@pickforge/lab-core";
import { assertSerial, runAdb } from "./adb.js";

const HARDWARE_ID_CACHE_TTL_MS = 60_000;
const HARDWARE_ID_CACHE_MAX = 64;
const HARDWARE_ID_PROPS = ["ro.serialno", "ro.boot.serialno"] as const;

const hardwareIdCache = new Map<string, { id: string; expiresAt: number }>();

/**
 * Extract a deterministic fallback identity directly from an ADB serial
 * without shelling out:
 * - Emulator serials (`emulator-5554`) stay `emu:emulator-5554`.
 * - mDNS wireless TLS serials (`adb-RQCX701G0JP-xxxx._adb-tls-connect._tcp`)
 *   normalize to `hw:RQCX701G0JP`, matching the USB serial `RQCX701G0JP`.
 * - Plain USB hardware serials (`RQCX701G0JP`) normalize to `hw:RQCX701G0JP`.
 * - TCP serials (`127.0.0.1:15555`) normalize to `tcp:127.0.0.1:15555`.
 */
export function isTcpSerial(serial: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(serial) || serial.includes(":");
}

export function normalizeSerialIdentity(serial: string): string {
  assertSerial(serial);
  if (/^emulator-\d+$/.test(serial)) {
    return `emu:${serial}`;
  }
  const tlsMatch = /^adb-([A-Za-z0-9_-]+)-[^.-]+\._adb-tls-(?:connect|pairing)\._tcp$/.exec(serial);
  if (tlsMatch !== null) {
    return `hw:${tlsMatch[1]}`;
  }
  if (isTcpSerial(serial)) {
    return `tcp:${serial}`;
  }
  return `hw:${serial}`;
}

function readCachedIdentity(key: string): string | undefined {
  const entry = hardwareIdCache.get(key);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= Date.now()) {
    hardwareIdCache.delete(key);
    return undefined;
  }
  return entry.id;
}

function writeCachedIdentity(key: string, id: string): void {
  if (hardwareIdCache.size >= HARDWARE_ID_CACHE_MAX && !hardwareIdCache.has(key)) {
    const oldest = hardwareIdCache.keys().next().value;
    if (oldest !== undefined) hardwareIdCache.delete(oldest);
  }
  hardwareIdCache.set(key, { id, expiresAt: Date.now() + HARDWARE_ID_CACHE_TTL_MS });
}

function sanitizeHardwareProp(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed === "" || /^unknown$/i.test(trimmed)) return undefined;
  if (!/^[A-Za-z0-9._:-]{3,128}$/.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Resolve the canonical device identity for an ADB serial. Links USB and
 * wireless TLS connections pointing at the same physical phone so session
 * ownership and `HumanLease` cannot be bypassed across transports.
 */
export async function resolveCanonicalDeviceId(opts: {
  serial: string;
  sdk?: string | null;
  env?: EnvLike;
  probeHardware?: boolean;
}): Promise<string> {
  const heuristic = normalizeSerialIdentity(opts.serial);
  if (opts.probeHardware !== true || heuristic.startsWith("emu:")) {
    return heuristic;
  }
  const cacheKey = `${opts.serial}\0${opts.env?.PATH ?? ""}`;
  const cached = readCachedIdentity(cacheKey);
  if (cached !== undefined) return cached;
  for (const prop of HARDWARE_ID_PROPS) {
    const res = await runAdb({
      serial: opts.serial,
      args: ["shell", "getprop", prop],
      sdk: opts.sdk,
      env: opts.env,
      timeoutMs: 2_000,
    }).catch(() => undefined);
    const val = res?.ok ? sanitizeHardwareProp(res.stdout) : undefined;
    if (val !== undefined) {
      const id = `hw:${val}`;
      writeCachedIdentity(cacheKey, id);
      return id;
    }
  }
  writeCachedIdentity(cacheKey, heuristic);
  return heuristic;
}

/** True when two ADB serials refer to the same underlying physical or virtual device. */
export function sameAndroidDeviceSerial(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return normalizeSerialIdentity(a) === normalizeSerialIdentity(b);
  } catch {
    return false;
  }
}

export function clearDeviceIdentityCache(): void {
  hardwareIdCache.clear();
}
