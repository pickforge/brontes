import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pickforgeHome, writeFileAtomic, type EnvLike } from "@pickforge/lab-core";
import { assertPackageName, assertSerial, runAdb } from "./adb.js";
import { detectHostGpuAvailable, startEmulator, stopEmulator } from "./emulator.js";
import { assertGenymotionDeviceName, detectGenymotion } from "./genymotion.js";
import {
  probeRedroidEnvironment,
  REDROID_DEFAULT_MEMORY_MB,
  startRedroidSlot,
  stopRedroidSlot,
  type RedroidEnvironment,
  type RedroidSlotHandle,
} from "./redroid.js";

/**
 * Hybrid tiered parallel Android pool manager and warm-slot hygiene (#659).
 *
 * Tiers:
 * - Tier 1 (`redroid`): Docker Android 15 (1.5 GiB capped, 4–8 s boot) for
 *   dense parallel UI/APK runs when `/dev/binderfs` and local Docker are ready.
 * - Tier 2 (`avd`): Headless `-read-only -gpu host -no-snapshot-save` AVD pool
 *   for Google Play Services, foldables, or hosts without binderfs.
 * - Tier 3 (`genymotion`): Linked-clone Genymotion devices where `gmtool` is
 *   installed and explicitly requested or configured.
 */

export const ANDROID_POOL_TIERS = ["redroid", "avd", "genymotion"] as const;
export type AndroidPoolTier = (typeof ANDROID_POOL_TIERS)[number];
export type AndroidPoolBackendSelection = "auto" | AndroidPoolTier;

const TIER_RAM_CAP_MB: Record<AndroidPoolTier, number> = {
  redroid: REDROID_DEFAULT_MEMORY_MB,
  avd: 2048,
  genymotion: 2200,
};

/** Reserve at least 4 GiB for the host desktop, compositor, and coding agents. */
const HOST_HEADROOM_MB = 4096;
const MAX_POOL_CAPACITY = 10;

export interface SelectPoolTierOptions {
  backend?: AndroidPoolBackendSelection;
  requiresGapps?: boolean;
  requiresFoldable?: boolean;
  env?: EnvLike;
  redroidEnv?: RedroidEnvironment;
}

export interface PoolTierDecision {
  tier: AndroidPoolTier;
  reason: string;
  hostGpuAvailable: boolean;
  recommendedMaxSlots: number;
}

/**
 * Compute how many parallel instances of `tier` fit within host memory while
 * strictly preserving the 4 GiB host reserve. Returns `0` when host memory
 * leaves less than one slot's effective memory cap.
 */
export function computeSafePoolCapacity(
  tier: AndroidPoolTier,
  totalMemBytes: number = os.totalmem(),
  slotMemoryMb?: number,
): number {
  const totalMb = Math.floor(totalMemBytes / (1024 * 1024));
  const usableMb = Math.max(0, totalMb - HOST_HEADROOM_MB);
  const perSlot = slotMemoryMb ?? TIER_RAM_CAP_MB[tier];
  if (perSlot <= 0 || usableMb < perSlot) return 0;
  return Math.min(MAX_POOL_CAPACITY, Math.floor(usableMb / perSlot));
}

async function selectExplicitPoolTier(
  requested: AndroidPoolTier,
  opts: SelectPoolTierOptions,
  env: EnvLike,
  redroid: RedroidEnvironment,
  avdGpu: boolean,
): Promise<PoolTierDecision> {
  if (requested === "redroid") {
    if (opts.requiresGapps === true || opts.requiresFoldable === true) {
      const cap = opts.requiresFoldable === true ? "foldable posture" : "Google Play Services";
      throw new Error(`Redroid Tier 1 does not support ${cap}; use AVD Tier 2`);
    }
    if (!redroid.ready) {
      throw new Error(`Redroid backend requested but unavailable: ${redroid.reason}`);
    }
    return {
      tier: "redroid",
      reason: "explicitly requested Redroid Tier 1",
      hostGpuAvailable: redroid.hasHostGpu,
      recommendedMaxSlots: computeSafePoolCapacity("redroid"),
    };
  }
  if (requested === "avd") {
    return {
      tier: "avd",
      reason: "explicitly requested AVD -read-only Tier 2",
      hostGpuAvailable: avdGpu,
      recommendedMaxSlots: computeSafePoolCapacity("avd"),
    };
  }
  const gm = await detectGenymotion({ env });
  if (!gm.healthy) {
    throw new Error(`Genymotion backend requested but unavailable: ${gm.error ?? "gmtool not found"}`);
  }
  return {
    tier: "genymotion",
    reason: "explicitly requested Genymotion Tier 3",
    hostGpuAvailable: avdGpu,
    recommendedMaxSlots: computeSafePoolCapacity("genymotion"),
  };
}

export async function selectAndroidPoolTier(
  opts: SelectPoolTierOptions = {},
): Promise<PoolTierDecision> {
  const env = opts.env ?? process.env;
  const requested = opts.backend ?? "auto";
  const redroid = opts.redroidEnv ?? (await probeRedroidEnvironment(env));
  const avdGpu = detectHostGpuAvailable(env);

  if (requested !== "auto") {
    return selectExplicitPoolTier(requested, opts, env, redroid, avdGpu);
  }
  if (opts.requiresGapps === true || opts.requiresFoldable === true) {
    const why = opts.requiresFoldable === true ? "foldable posture" : "Google Play Services";
    return {
      tier: "avd",
      reason: `selected AVD Tier 2 because ${why} requires a full AVD image`,
      hostGpuAvailable: avdGpu,
      recommendedMaxSlots: computeSafePoolCapacity("avd"),
    };
  }
  if (redroid.ready) {
    return {
      tier: "redroid",
      reason: "selected Redroid Tier 1 for maximum parallel density",
      hostGpuAvailable: redroid.hasHostGpu,
      recommendedMaxSlots: computeSafePoolCapacity("redroid"),
    };
  }
  return {
    tier: "avd",
    reason: `fell back to AVD Tier 2 (${redroid.reason ?? "Redroid unavailable"})`,
    hostGpuAvailable: avdGpu,
    recommendedMaxSlots: computeSafePoolCapacity("avd"),
  };
}

export interface AndroidPoolSlotRecord {
  slot: number;
  tier: "redroid" | "avd";
  serial: string;
  startedAt: string;
  redroid?: RedroidSlotHandle;
  avd?: { avdName: string; pid: number; consolePort: number };
}

function poolRegistryPath(env: EnvLike): string {
  return path.join(pickforgeHome(env), "android-pool.json");
}

export function listAndroidPoolSlots(env: EnvLike = process.env): AndroidPoolSlotRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(poolRegistryPath(env), "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as AndroidPoolSlotRecord[]) : [];
  } catch {
    return [];
  }
}

async function saveAndroidPoolSlots(
  slots: readonly AndroidPoolSlotRecord[],
  env: EnvLike,
): Promise<void> {
  const filePath = poolRegistryPath(env);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  await writeFileAtomic(filePath, `${JSON.stringify(slots, null, 2)}\n`);
}

export interface StartAndroidPoolOptions extends SelectPoolTierOptions {
  count?: number;
  avdName?: string;
  sdk?: string | null;
}

async function stopPoolSlotRecord(
  record: AndroidPoolSlotRecord,
  env: EnvLike,
  sdk?: string | null,
): Promise<boolean> {
  if (record.tier === "redroid" && record.redroid !== undefined) {
    return stopRedroidSlot(record.redroid, { env, registryEnv: env, sdk });
  }
  if (record.avd !== undefined) {
    return stopEmulator({
      serial: record.serial,
      pid: record.avd.pid,
      sdk,
      env,
      registryEnv: env,
    });
  }
  return true;
}

async function provisionPoolSlot(
  slot: number,
  tier: "redroid" | "avd",
  opts: StartAndroidPoolOptions,
  env: EnvLike,
  logDir: string,
): Promise<AndroidPoolSlotRecord> {
  if (tier === "redroid") {
    const handle = await startRedroidSlot({ slot, env, registryEnv: env, sdk: opts.sdk });
    return {
      slot,
      tier: "redroid",
      serial: handle.serial,
      startedAt: new Date().toISOString(),
      redroid: handle,
    };
  }
  const handle = await startEmulator({
    avdName: opts.avdName,
    sdk: opts.sdk,
    headless: true,
    readOnly: true,
    noSnapshotSave: true,
    logDir,
    env,
    registryEnv: env,
  });
  return {
    slot,
    tier: "avd",
    serial: handle.serial,
    startedAt: new Date().toISOString(),
    avd: { avdName: opts.avdName ?? "pickforge-avd", pid: handle.pid, consolePort: handle.consolePort },
  };
}

async function rollbackStartedSlots(
  started: readonly AndroidPoolSlotRecord[],
  existing: readonly AndroidPoolSlotRecord[],
  env: EnvLike,
  sdk?: string | null,
): Promise<void> {
  const survivors: AndroidPoolSlotRecord[] = [];
  for (const record of started) {
    const stopped = await stopPoolSlotRecord(record, env, sdk).catch(() => false);
    if (!stopped) survivors.push(record);
  }
  if (survivors.length > 0) {
    await saveAndroidPoolSlots([...existing, ...survivors], env);
  }
}

function assertPoolStartCapacity(
  count: number,
  existingCount: number,
  decision: PoolTierDecision,
): "redroid" | "avd" {
  if (!Number.isInteger(count) || count < 1 || count > MAX_POOL_CAPACITY) {
    throw new Error(`Invalid pool count ${count}: expected integer 1..${MAX_POOL_CAPACITY}`);
  }
  if (decision.recommendedMaxSlots === 0) {
    throw new Error(`Insufficient host memory to start Android pool (${decision.tier}) while preserving 4 GiB headroom`);
  }
  if (decision.tier === "genymotion") {
    throw new Error("Genymotion pool provisioning requires explicit pre-cloned devices via gmtool");
  }
  if (existingCount + count > decision.recommendedMaxSlots) {
    throw new Error(
      `Requested ${count} ${decision.tier} slot(s) with ${existingCount} active, exceeding host-safe cap of ${decision.recommendedMaxSlots}`,
    );
  }
  return decision.tier;
}

export async function startAndroidPool(
  opts: StartAndroidPoolOptions = {},
): Promise<{ decision: PoolTierDecision; slots: AndroidPoolSlotRecord[] }> {
  const env = opts.env ?? process.env;
  const count = opts.count ?? 2;
  const decision = await selectAndroidPoolTier(opts);
  const existing = listAndroidPoolSlots(env);
  const tier = assertPoolStartCapacity(count, existing.length, decision);
  const usedSlots = new Set(existing.map((s) => s.slot));
  const started: AndroidPoolSlotRecord[] = [];
  const logDir = path.join(pickforgeHome(env), "pool-logs");
  fs.mkdirSync(logDir, { recursive: true });

  try {
    for (let slot = 1; started.length < count && slot <= MAX_POOL_CAPACITY; slot += 1) {
      if (usedSlots.has(slot)) continue;
      started.push(await provisionPoolSlot(slot, tier, opts, env, logDir));
    }
    if (started.length < count) {
      throw new Error(`Unable to allocate ${count} free slot(s) within 1..${MAX_POOL_CAPACITY}`);
    }
  } catch (error) {
    await rollbackStartedSlots(started, existing, env, opts.sdk);
    throw error;
  }
  await saveAndroidPoolSlots([...existing, ...started], env);
  return { decision, slots: started };
}

export async function stopAndroidPool(
  opts: { slot?: number; env?: EnvLike; sdk?: string | null } = {},
): Promise<{ stopped: number; remaining: AndroidPoolSlotRecord[] }> {
  const env = opts.env ?? process.env;
  const current = listAndroidPoolSlots(env);
  const remaining: AndroidPoolSlotRecord[] = [];
  let stopped = 0;
  for (const record of current) {
    if (opts.slot !== undefined && record.slot !== opts.slot) {
      remaining.push(record);
      continue;
    }
    const ok = await stopPoolSlotRecord(record, env, opts.sdk);
    if (ok) stopped += 1;
    else remaining.push(record);
  }
  await saveAndroidPoolSlots(remaining, env);
  return { stopped, remaining };
}

/** Build `gmtool admin clone` argv array for Tier 3 Genymotion parallel worker templates. */
export function buildGenymotionCloneArgs(sourceTemplate: string, cloneName: string): string[] {
  assertGenymotionDeviceName(sourceTemplate);
  assertGenymotionDeviceName(cloneName);
  return ["admin", "clone", sourceTemplate, cloneName];
}

/**
 * Fast warm-slot recycle (<250 ms): stops and clears app state between
 * parallel runs without rebooting the Android instance.
 */
export async function recycleAndroidSlot(opts: {
  serial: string;
  packageName: string;
  sdk?: string | null;
  env?: EnvLike;
}): Promise<{ ok: boolean; durationMs: number }> {
  assertSerial(opts.serial);
  assertPackageName(opts.packageName);
  const started = Date.now();
  const stopRes = await runAdb({
    serial: opts.serial,
    args: ["shell", "am", "force-stop", opts.packageName],
    sdk: opts.sdk,
    env: opts.env,
    timeoutMs: 5_000,
  });
  const clearRes = await runAdb({
    serial: opts.serial,
    args: ["shell", "pm", "clear", opts.packageName],
    sdk: opts.sdk,
    env: opts.env,
    timeoutMs: 10_000,
  });
  return {
    ok: stopRes.ok && clearRes.ok,
    durationMs: Date.now() - started,
  };
}
