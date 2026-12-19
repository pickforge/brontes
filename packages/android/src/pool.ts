import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isPidAlive,
  pickforgeHome,
  processIdentityMatches,
  readProcessStartTicks,
  writeFileAtomic,
  type EnvLike,
} from "@pickforge/lab-core";
import { assertPackageName, assertSerial, resolveAdb, runAdb } from "./adb.js";
import { detectHostGpuAvailable, startEmulator, stopEmulator, waitForBoot } from "./emulator.js";
import {
  assertGenymotionDeviceName,
  detectGenymotion,
  GenymotionStartError,
  reserveGenymotionDevice,
  startGenymotionDevice,
  stopGenymotionDevice,
  type GenymotionPartialOwnership,
} from "./genymotion.js";
import {
  probeRedroidEnvironment,
  REDROID_DEFAULT_MEMORY_MB,
  RedroidStartError,
  startRedroidSlot,
  stopRedroidSlot,
  type RedroidEnvironment,
  type RedroidPartialOwnership,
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
 * - Tier 3 (`genymotion`): Genymotion devices via `gmtool` where installed.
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
  totalMemBytes?: number;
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

/** Sum the reserved memory across all active pool slots regardless of tier. */
export function computeUsedPoolMemoryMb(existing: readonly AndroidPoolSlotRecord[]): number {
  let total = 0;
  for (const slot of existing) {
    total += TIER_RAM_CAP_MB[slot.tier];
  }
  return total;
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
      recommendedMaxSlots: computeSafePoolCapacity("redroid", opts.totalMemBytes),
    };
  }
  if (requested === "avd") {
    return {
      tier: "avd",
      reason: "explicitly requested AVD -read-only Tier 2",
      hostGpuAvailable: avdGpu,
      recommendedMaxSlots: computeSafePoolCapacity("avd", opts.totalMemBytes),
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
    recommendedMaxSlots: computeSafePoolCapacity("genymotion", opts.totalMemBytes),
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
      recommendedMaxSlots: computeSafePoolCapacity("avd", opts.totalMemBytes),
    };
  }
  if (redroid.ready) {
    return {
      tier: "redroid",
      reason: "selected Redroid Tier 1 for maximum parallel density",
      hostGpuAvailable: redroid.hasHostGpu,
      recommendedMaxSlots: computeSafePoolCapacity("redroid", opts.totalMemBytes),
    };
  }
  return {
    tier: "avd",
    reason: `fell back to AVD Tier 2 (${redroid.reason ?? "Redroid unavailable"})`,
    hostGpuAvailable: avdGpu,
    recommendedMaxSlots: computeSafePoolCapacity("avd", opts.totalMemBytes),
  };
}

export interface AndroidPoolSlotRecord {
  slot: number;
  tier: AndroidPoolTier;
  serial: string;
  startedAt: string;
  redroid?: RedroidSlotHandle;
  avd?: { avdName: string; pid: number; startTicks?: number; consolePort: number };
  genymotion?: { deviceName: string; pid: number; startTicks?: number; uuid?: string };
}

function poolRegistryPath(env: EnvLike): string {
  return path.join(pickforgeHome(env), "android-pool.json");
}

function poolLockPath(env: EnvLike): string {
  return path.join(pickforgeHome(env), "android-pool.lock");
}

function isLockOwnerAlive(lockPath: string): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, "utf8").trim();
  } catch {
    return false;
  }
  if (raw === "") {
    // Recently created lock file whose writer may not have flushed yet.
    const stat = fs.statSync(lockPath, { throwIfNoEntry: false });
    return stat !== undefined && Date.now() - stat.mtimeMs < 2_000;
  }
  const [pidStr, ticksStr] = raw.split(":");
  const pid = Number(pidStr);
  const startTicks = Number(ticksStr);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (Number.isInteger(startTicks) && startTicks > 0) {
    return processIdentityMatches({ pid, startTicks });
  }
  return isPidAlive(pid);
}

function evictStalePoolLock(lockPath: string): void {
  const stalePath = `${lockPath}.stale.${randomUUID()}`;
  try {
    fs.renameSync(lockPath, stalePath);
    fs.rmSync(stalePath, { force: true });
  } catch {
    // Another process already moved or replaced the stale lock.
  }
}

function acquirePoolRegistryLock(env: EnvLike): () => void {
  const lockPath = poolLockPath(env);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const myTicks = readProcessStartTicks(process.pid) ?? 0;
  const payload = `${process.pid}:${myTicks}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, payload, { flag: "wx" });
      return () => {
        try {
          if (fs.readFileSync(lockPath, "utf8") === payload) {
            fs.rmSync(lockPath, { force: true });
          }
        } catch {
          // Best-effort lock release.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (isLockOwnerAlive(lockPath)) {
        throw new Error("Another Android pool operation is already in progress");
      }
      evictStalePoolLock(lockPath);
    }
  }
  throw new Error("Unable to acquire Android pool registry lock");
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
  genymotionDevices?: readonly string[];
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
  if (record.tier === "avd" && record.avd !== undefined) {
    if (
      record.avd.startTicks !== undefined &&
      !processIdentityMatches({ pid: record.avd.pid, startTicks: record.avd.startTicks })
    ) {
      // Original emulator process already exited; do not signal a reused PID or serial.
      return true;
    }
    return stopEmulator({
      serial: record.serial,
      pid: record.avd.pid,
      sdk,
      env,
      registryEnv: env,
    });
  }
  if (record.tier === "genymotion" && record.genymotion !== undefined) {
    return stopGenymotionDevice({
      deviceName: record.genymotion.deviceName,
      serial: record.serial,
      pid: record.genymotion.pid,
      startTicks: record.genymotion.startTicks,
      uuid: record.genymotion.uuid,
      sdk,
      env,
    });
  }
  return true;
}

async function provisionPoolSlot(
  slot: number,
  tier: AndroidPoolTier,
  opts: StartAndroidPoolOptions,
  env: EnvLike,
  logDir: string,
  genymotionDevice?: string,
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
  if (tier === "genymotion") {
    if (genymotionDevice === undefined) {
      throw new Error("No available off Genymotion device for pool slot");
    }
    const adbPath = resolveAdb({ sdk: opts.sdk, env });
    const reservation = reserveGenymotionDevice(genymotionDevice, env);
    if (reservation === undefined) {
      throw new Error(`Genymotion device "${genymotionDevice}" is already reserved by another process`);
    }
    try {
      const handle = await startGenymotionDevice({
        deviceName: genymotionDevice,
        logPath: path.join(logDir, `genymotion-slot-${slot}.log`),
        sdk: opts.sdk,
        env,
      });
      await waitForBoot({ serial: handle.serial, adbPath, env, timeoutMs: 60_000 });
      return {
        slot,
        tier: "genymotion",
        serial: handle.serial,
        startedAt: new Date().toISOString(),
        genymotion: {
          deviceName: handle.deviceName,
          pid: handle.pid,
          ...(handle.startTicks === undefined ? {} : { startTicks: handle.startTicks }),
          ...(handle.uuid === undefined ? {} : { uuid: handle.uuid }),
        },
      };
    } finally {
      reservation.release();
    }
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
  const startTicks = readProcessStartTicks(handle.pid);
  return {
    slot,
    tier: "avd",
    serial: handle.serial,
    startedAt: new Date().toISOString(),
    avd: {
      avdName: opts.avdName ?? "pickforge-avd",
      pid: handle.pid,
      ...(startTicks === undefined ? {} : { startTicks }),
      consolePort: handle.consolePort,
    },
  };
}

function partialOwnershipToRecord(partial: RedroidPartialOwnership): AndroidPoolSlotRecord {
  return {
    slot: partial.slot,
    tier: "redroid",
    serial: partial.serial,
    startedAt: new Date().toISOString(),
    redroid: {
      slot: partial.slot,
      instanceId: partial.instanceId,
      containerId: partial.containerId ?? partial.containerName,
      containerName: partial.containerName,
      serial: partial.serial,
      port: partial.port,
      gpuMode: "guest",
      dockerBin: partial.dockerBin,
      ...(partial.dockerHost === undefined ? {} : { dockerHost: partial.dockerHost }),
    },
  };
}

function genymotionPartialToRecord(
  slot: number,
  partial: GenymotionPartialOwnership,
): AndroidPoolSlotRecord {
  return {
    slot,
    tier: "genymotion",
    serial: partial.serial ?? partial.deviceName,
    startedAt: new Date().toISOString(),
    genymotion: {
      deviceName: partial.deviceName,
      pid: partial.pid ?? 0,
      ...(partial.startTicks === undefined ? {} : { startTicks: partial.startTicks }),
      ...(partial.uuid === undefined ? {} : { uuid: partial.uuid }),
    },
  };
}

async function rollbackStartedSlots(
  started: readonly AndroidPoolSlotRecord[],
  existing: readonly AndroidPoolSlotRecord[],
  env: EnvLike,
  sdk: string | null | undefined,
  error: unknown,
  failedSlot: number,
): Promise<void> {
  const survivors: AndroidPoolSlotRecord[] = [];
  for (const record of started) {
    const stopped = await stopPoolSlotRecord(record, env, sdk).catch(() => false);
    if (!stopped) survivors.push(record);
  }
  if (error instanceof RedroidStartError && error.partialOwnership !== undefined) {
    survivors.push(partialOwnershipToRecord(error.partialOwnership));
  } else if (error instanceof GenymotionStartError && error.ownership !== undefined) {
    survivors.push(genymotionPartialToRecord(failedSlot, error.ownership));
  }
  if (survivors.length > 0) {
    await saveAndroidPoolSlots([...existing, ...survivors], env);
  }
}

export function assertPoolStartCapacity(
  count: number,
  existing: readonly AndroidPoolSlotRecord[],
  decision: PoolTierDecision,
  totalMemBytes: number = os.totalmem(),
): AndroidPoolTier {
  if (!Number.isInteger(count) || count < 1 || count > MAX_POOL_CAPACITY) {
    throw new Error(`Invalid pool count ${count}: expected integer 1..${MAX_POOL_CAPACITY}`);
  }
  if (decision.recommendedMaxSlots === 0) {
    throw new Error(`Insufficient host memory to start Android pool (${decision.tier}) while preserving 4 GiB headroom`);
  }
  const totalMb = Math.floor(totalMemBytes / (1024 * 1024));
  const usableMb = Math.max(0, totalMb - HOST_HEADROOM_MB);
  const usedMb = computeUsedPoolMemoryMb(existing);
  const requestedMb = count * TIER_RAM_CAP_MB[decision.tier];
  if (existing.length + count > MAX_POOL_CAPACITY || usedMb + requestedMb > usableMb) {
    throw new Error(
      `Requested ${count} ${decision.tier} slot(s) (${requestedMb} MiB) with ${usedMb} MiB active exceeds host-safe budget of ${usableMb} MiB`,
    );
  }
  return decision.tier;
}

async function resolveGenymotionQueue(
  tier: AndroidPoolTier,
  opts: StartAndroidPoolOptions,
  env: EnvLike,
): Promise<string[]> {
  if (tier !== "genymotion") return [];
  if (opts.genymotionDevices !== undefined) return [...opts.genymotionDevices];
  const status = await detectGenymotion({ env });
  return [...status.usableDevices];
}

export async function startAndroidPool(
  opts: StartAndroidPoolOptions = {},
): Promise<{ decision: PoolTierDecision; slots: AndroidPoolSlotRecord[] }> {
  const env = opts.env ?? process.env;
  const count = opts.count ?? 2;
  const releaseLock = acquirePoolRegistryLock(env);
  try {
    const decision = await selectAndroidPoolTier(opts);
    const existing = listAndroidPoolSlots(env);
    const tier = assertPoolStartCapacity(count, existing, decision, opts.totalMemBytes);
    const gmQueue = await resolveGenymotionQueue(tier, opts, env);
    const usedSlots = new Set(existing.map((s) => s.slot));
    const started: AndroidPoolSlotRecord[] = [];
    const logDir = path.join(pickforgeHome(env), "pool-logs");
    fs.mkdirSync(logDir, { recursive: true });

    let lastAttemptedSlot = 1;
    try {
      for (let slot = 1; started.length < count && slot <= MAX_POOL_CAPACITY; slot += 1) {
        if (usedSlots.has(slot)) continue;
        lastAttemptedSlot = slot;
        const gmDevice = tier === "genymotion" ? gmQueue.shift() : undefined;
        started.push(await provisionPoolSlot(slot, tier, opts, env, logDir, gmDevice));
      }
      if (started.length < count) {
        throw new Error(`Unable to allocate ${count} free slot(s) within 1..${MAX_POOL_CAPACITY}`);
      }
      await saveAndroidPoolSlots([...existing, ...started], env);
      return { decision, slots: started };
    } catch (error) {
      await rollbackStartedSlots(started, existing, env, opts.sdk, error, lastAttemptedSlot);
      throw error;
    }
  } finally {
    releaseLock();
  }
}

export async function stopAndroidPool(
  opts: { slot?: number; env?: EnvLike; sdk?: string | null } = {},
): Promise<{ stopped: number; remaining: AndroidPoolSlotRecord[] }> {
  const env = opts.env ?? process.env;
  const releaseLock = acquirePoolRegistryLock(env);
  try {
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
  } finally {
    releaseLock();
  }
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
