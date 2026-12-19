import fs from "node:fs";
import { readPickforgeEnv, runCommand, type EnvLike } from "@pickforge/lab-core";
import { assertSerial, resolveAdb } from "./adb.js";
import { findOnPath, sleep } from "./util.js";

/**
 * Tier 1 parallel Android backend using Redroid Docker containers (#659).
 *
 * Security & resource invariants:
 * - Binds ADB strictly to loopback `127.0.0.1:<port>:5555`, never `0.0.0.0`.
 * - Caps CPU (`--cpus`) and memory (`--memory`) per container to keep the host
 *   desktop responsive during dense parallel runs.
 * - Tags every container with `brontes.pool=1` and `brontes.slot=<n>` so
 *   teardown only stops containers Brontes owns.
 */

export const DEFAULT_REDROID_IMAGE = "redroid/redroid:15.0.0-latest";
export const REDROID_BASE_PORT = 15555;
export const REDROID_MAX_SLOTS = 16;
const CONTAINER_NAME_PREFIX = "brontes-redroid-slot-";
const IMAGE_PATTERN = /^[A-Za-z0-9._:/@-]{3,200}$/;
const DEFAULT_CPUS = "2.0";
const DEFAULT_MEMORY = "2g";
const DEFAULT_WIDTH = 720;
const DEFAULT_HEIGHT = 1600;
const DEFAULT_DPI = 320;
const DEFAULT_FPS = 60;

export interface RedroidEnvironment {
  docker: string | null;
  hasBinderfs: boolean;
  hasHostGpu: boolean;
  ready: boolean;
  reason?: string;
}

export interface RedroidSlotOptions {
  slot: number;
  image?: string;
  cpus?: string;
  memory?: string;
  width?: number;
  height?: number;
  dpi?: number;
  fps?: number;
  gpuMode?: "host" | "guest";
  renderNode?: string;
  binderfsDir?: string;
}

export interface RedroidSlotHandle {
  slot: number;
  containerName: string;
  serial: string;
  port: number;
  gpuMode: "host" | "guest";
}

export function assertRedroidSlot(slot: number): void {
  if (!Number.isInteger(slot) || slot < 1 || slot > REDROID_MAX_SLOTS) {
    throw new Error(
      `Invalid Redroid slot ${slot}: expected an integer between 1 and ${REDROID_MAX_SLOTS}`,
    );
  }
}

export function assertRedroidImage(image: string): void {
  if (!IMAGE_PATTERN.test(image) || image.startsWith("-")) {
    throw new Error(`Invalid Redroid image "${image}"`);
  }
}

export function redroidContainerName(slot: number): string {
  assertRedroidSlot(slot);
  return `${CONTAINER_NAME_PREFIX}${slot}`;
}

export function redroidPortForSlot(slot: number): number {
  assertRedroidSlot(slot);
  return REDROID_BASE_PORT + (slot - 1);
}

export function redroidSerialForSlot(slot: number): string {
  return `127.0.0.1:${redroidPortForSlot(slot)}`;
}

function pathAccessible(filePath: string, mode: number): boolean {
  try {
    fs.accessSync(filePath, mode);
    return true;
  } catch {
    return false;
  }
}

export function detectRedroidEnvironment(
  env: EnvLike = process.env,
  opts: { binderControl?: string; renderNode?: string } = {},
): RedroidEnvironment {
  const docker = findOnPath("docker", env);
  const binderControl = opts.binderControl ?? "/dev/binderfs/binder-control";
  const renderNode = opts.renderNode ?? "/dev/dri/renderD128";
  const hasBinderfs = pathAccessible(binderControl, fs.constants.F_OK);
  const hasHostGpu = pathAccessible(renderNode, fs.constants.R_OK | fs.constants.W_OK);
  if (docker === null) {
    return { docker, hasBinderfs, hasHostGpu, ready: false, reason: "docker not found on PATH" };
  }
  if (!hasBinderfs) {
    return {
      docker,
      hasBinderfs,
      hasHostGpu,
      ready: false,
      reason: `${binderControl} is not mounted`,
    };
  }
  return { docker, hasBinderfs, hasHostGpu, ready: true };
}

export function resolveRedroidImage(env: EnvLike = process.env): string {
  const configured = readPickforgeEnv(env, "REDROID_IMAGE")?.trim();
  const image = configured && configured !== "" ? configured : DEFAULT_REDROID_IMAGE;
  assertRedroidImage(image);
  return image;
}

export function buildRedroidRunArgs(opts: RedroidSlotOptions): string[] {
  assertRedroidSlot(opts.slot);
  const image = opts.image ?? DEFAULT_REDROID_IMAGE;
  assertRedroidImage(image);
  const name = redroidContainerName(opts.slot);
  const port = redroidPortForSlot(opts.slot);
  const cpus = opts.cpus ?? DEFAULT_CPUS;
  const memory = opts.memory ?? DEFAULT_MEMORY;
  const width = opts.width ?? DEFAULT_WIDTH;
  const height = opts.height ?? DEFAULT_HEIGHT;
  const dpi = opts.dpi ?? DEFAULT_DPI;
  const fps = opts.fps ?? DEFAULT_FPS;
  const gpuMode = opts.gpuMode ?? "guest";
  const binderfsDir = opts.binderfsDir ?? "/dev/binderfs";
  const renderNode = opts.renderNode ?? "/dev/dri/renderD128";

  const args = [
    "run",
    "-d",
    "--privileged",
    "--name",
    name,
    "--label",
    "brontes.pool=1",
    "--label",
    `brontes.slot=${opts.slot}`,
    `--cpus=${cpus}`,
    `--memory=${memory}`,
    "-p",
    `127.0.0.1:${port}:5555`,
    "-v",
    `${binderfsDir}:/dev/binderfs`,
  ];
  if (gpuMode === "host") {
    args.push("--device", `${renderNode}:${renderNode}`);
  }
  args.push(
    image,
    `androidboot.redroid_gpu_mode=${gpuMode}`,
    `androidboot.redroid_width=${width}`,
    `androidboot.redroid_height=${height}`,
    `androidboot.redroid_dpi=${dpi}`,
    `androidboot.redroid_fps=${fps}`,
  );
  return args;
}

async function waitForRedroidBoot(
  serial: string,
  adb: string,
  env: EnvLike,
  timeoutMs: number,
): Promise<void> {
  assertSerial(serial);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await runCommand(adb, ["connect", serial], { env, timeoutMs: 5_000 }).catch(() => undefined);
    const prop = await runCommand(
      adb,
      ["-s", serial, "shell", "getprop", "sys.boot_completed"],
      { env, timeoutMs: 5_000 },
    ).catch(() => undefined);
    if (prop?.ok && prop.stdout.trim() === "1") {
      return;
    }
    await sleep(1_000);
  }
  throw new Error(`Redroid container ${serial} did not finish booting within ${timeoutMs}ms`);
}

export async function startRedroidSlot(
  opts: RedroidSlotOptions & { env?: EnvLike; sdk?: string | null; bootTimeoutMs?: number },
): Promise<RedroidSlotHandle> {
  const env = opts.env ?? process.env;
  const status = detectRedroidEnvironment(env, { renderNode: opts.renderNode });
  if (!status.ready || status.docker === null) {
    throw new Error(`Redroid unavailable: ${status.reason ?? "missing prerequisites"}`);
  }
  const adb = resolveAdb({ sdk: opts.sdk, env });
  const containerName = redroidContainerName(opts.slot);
  const port = redroidPortForSlot(opts.slot);
  const serial = redroidSerialForSlot(opts.slot);
  const gpuMode = opts.gpuMode ?? (status.hasHostGpu ? "host" : "guest");

  await runCommand(status.docker, ["rm", "-f", containerName], { env, timeoutMs: 15_000 }).catch(
    () => undefined,
  );
  const args = buildRedroidRunArgs({
    ...opts,
    image: opts.image ?? resolveRedroidImage(env),
    gpuMode,
  });
  const started = await runCommand(status.docker, args, { env, timeoutMs: 30_000 });
  if (!started.ok) {
    throw new Error(`Failed to start Redroid slot ${opts.slot}: ${started.stderr || started.stdout}`);
  }
  try {
    await waitForRedroidBoot(serial, adb, env, opts.bootTimeoutMs ?? 45_000);
  } catch (error) {
    await runCommand(status.docker, ["rm", "-f", containerName], { env, timeoutMs: 15_000 }).catch(
      () => undefined,
    );
    throw error;
  }
  return { slot: opts.slot, containerName, serial, port, gpuMode };
}

export async function stopRedroidSlot(
  slot: number,
  opts: { env?: EnvLike; sdk?: string | null } = {},
): Promise<boolean> {
  assertRedroidSlot(slot);
  const env = opts.env ?? process.env;
  const docker = findOnPath("docker", env);
  if (docker === null) return false;
  const serial = redroidSerialForSlot(slot);
  try {
    const adb = resolveAdb({ sdk: opts.sdk, env });
    await runCommand(adb, ["disconnect", serial], { env, timeoutMs: 5_000 }).catch(() => undefined);
  } catch {
    // Best effort disconnect.
  }
  const res = await runCommand(docker, ["rm", "-f", redroidContainerName(slot)], {
    env,
    timeoutMs: 15_000,
  });
  return res.ok;
}
