import os from "node:os";
import { type EnvLike } from "@pickforge/lab-core";
import { assertPackageName, assertSerial, runAdb } from "./adb.js";
import { detectHostGpuAvailable } from "./emulator.js";
import { assertGenymotionDeviceName, detectGenymotion } from "./genymotion.js";
import { detectRedroidEnvironment, type RedroidEnvironment } from "./redroid.js";

/**
 * Hybrid tiered parallel Android pool planner and warm-slot hygiene (#659).
 *
 * Tiers:
 * - Tier 1 (`redroid`): Docker Android 15 (450–850 MB RAM, 4–8 s boot) for
 *   dense parallel UI/APK runs when `/dev/binderfs` and Docker are ready.
 * - Tier 2 (`avd`): Headless `-read-only -gpu host -no-snapshot-save` AVD pool
 *   for Google Play Services, foldables, or hosts without binderfs.
 * - Tier 3 (`genymotion`): Linked-clone Genymotion devices where `gmtool` is
 *   installed and explicitly requested or configured.
 */

export const ANDROID_POOL_TIERS = ["redroid", "avd", "genymotion"] as const;
export type AndroidPoolTier = (typeof ANDROID_POOL_TIERS)[number];
export type AndroidPoolBackendSelection = "auto" | AndroidPoolTier;

const TIER_RAM_ESTIMATE_MB: Record<AndroidPoolTier, number> = {
  redroid: 850,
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
 * Compute how many parallel instances of `tier` fit comfortably within host
 * memory while keeping at least 4 GiB reserved for desktop responsiveness.
 */
export function computeSafePoolCapacity(
  tier: AndroidPoolTier,
  totalMemBytes: number = os.totalmem(),
): number {
  const totalMb = Math.floor(totalMemBytes / (1024 * 1024));
  const usableMb = Math.max(0, totalMb - HOST_HEADROOM_MB);
  const perSlot = TIER_RAM_ESTIMATE_MB[tier];
  return Math.max(1, Math.min(MAX_POOL_CAPACITY, Math.floor(usableMb / perSlot)));
}

async function selectExplicitPoolTier(
  requested: AndroidPoolTier,
  env: EnvLike,
  redroid: RedroidEnvironment,
  avdGpu: boolean,
): Promise<PoolTierDecision> {
  if (requested === "redroid") {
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
    hostGpuAvailable: true,
    recommendedMaxSlots: computeSafePoolCapacity("genymotion"),
  };
}

export async function selectAndroidPoolTier(
  opts: SelectPoolTierOptions = {},
): Promise<PoolTierDecision> {
  const env = opts.env ?? process.env;
  const requested = opts.backend ?? "auto";
  const redroid = opts.redroidEnv ?? detectRedroidEnvironment(env);
  const avdGpu = detectHostGpuAvailable(env);

  if (requested !== "auto") {
    return selectExplicitPoolTier(requested, env, redroid, avdGpu);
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
