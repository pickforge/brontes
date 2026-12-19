import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isPidAlive,
  pickforgeHome,
  readPickforgeEnv,
  runCommand,
  type EnvLike,
} from "@pickforge/lab-core";
import { assertSerial, resolveAdb } from "./adb.js";
import { findOnPath, sleep } from "./util.js";

/**
 * Tier 1 parallel Android backend using Redroid Docker containers (#659).
 *
 * Security & ownership invariants:
 * - Binds ADB strictly to loopback `127.0.0.1:<port>:5555`, never `0.0.0.0`.
 * - Requires a local Docker daemon (rejects remote `DOCKER_HOST`) and pins the
 *   endpoint at slot creation so teardown targets the exact same daemon.
 * - Reserves slots cross-process via `wx` lockfiles, assigns an immutable
 *   `brontes.instance=<uuid>` label, and removes containers by immutable ID or
 *   instance label — never by a shared fixed name.
 * - Validates `/dev/*` device paths and bounded CPU/RAM caps.
 *
 * Note: Redroid runs `--privileged` to access Android binderfs; override
 * `BRONTES_REDROID_IMAGE` only with trusted images.
 */

export const DEFAULT_REDROID_IMAGE = "redroid/redroid:15.0.0-latest";
export const REDROID_BASE_PORT = 15555;
export const REDROID_MAX_SLOTS = 16;
export const REDROID_DEFAULT_CPUS = 2.0;
export const REDROID_DEFAULT_MEMORY_MB = 1536;
const MIN_CPUS = 0.5;
const MAX_CPUS = 8.0;
const MIN_MEMORY_MB = 512;
const MAX_MEMORY_MB = 8192;
const CONTAINER_NAME_PREFIX = "brontes-redroid-slot-";
const IMAGE_PATTERN = /^[A-Za-z0-9._:/@-]{3,240}$/;
const DEFAULT_WIDTH = 720;
const DEFAULT_HEIGHT = 1600;
const DEFAULT_DPI = 320;
const DEFAULT_FPS = 60;

export interface RedroidEnvironment {
  docker: string | null;
  dockerHost?: string;
  hasBinderfs: boolean;
  hasHostGpu: boolean;
  daemonReachable?: boolean;
  ready: boolean;
  reason?: string;
}

export interface RedroidSlotOptions {
  slot: number;
  instanceId?: string;
  image?: string;
  cpus?: number;
  memoryMb?: number;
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
  instanceId: string;
  containerId: string;
  containerName: string;
  serial: string;
  port: number;
  gpuMode: "host" | "guest";
  dockerBin: string;
  dockerHost?: string;
}

export class RedroidStartError extends Error {
  readonly partialOwnership?: {
    slot: number;
    instanceId: string;
    containerId?: string;
    dockerHost?: string;
  };

  constructor(
    message: string,
    partialOwnership?: {
      slot: number;
      instanceId: string;
      containerId?: string;
      dockerHost?: string;
    },
  ) {
    super(message);
    this.name = "RedroidStartError";
    if (partialOwnership !== undefined) this.partialOwnership = partialOwnership;
  }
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

function assertBoundedResources(cpus: number, memoryMb: number): void {
  if (!Number.isFinite(cpus) || cpus < MIN_CPUS || cpus > MAX_CPUS) {
    throw new Error(`Invalid Redroid cpus ${cpus}: expected ${MIN_CPUS}..${MAX_CPUS}`);
  }
  if (!Number.isInteger(memoryMb) || memoryMb < MIN_MEMORY_MB || memoryMb > MAX_MEMORY_MB) {
    throw new Error(
      `Invalid Redroid memoryMb ${memoryMb}: expected integer ${MIN_MEMORY_MB}..${MAX_MEMORY_MB}`,
    );
  }
}

function assertDevPath(rawPath: string, requiredPrefix: string, label: string): string {
  if (!path.isAbsolute(rawPath)) {
    throw new Error(`Invalid ${label} "${rawPath}": expected an absolute path under ${requiredPrefix}`);
  }
  const normalized = path.posix.normalize(rawPath);
  if (normalized === requiredPrefix || !normalized.startsWith(`${requiredPrefix}/`)) {
    throw new Error(`Invalid ${label} "${rawPath}": must stay under ${requiredPrefix}/`);
  }
  return normalized;
}

/** Resolve and pin a local Docker endpoint; refuse remote daemons. */
export function resolveLocalDockerHost(env: EnvLike = process.env): string | undefined {
  const host = env.DOCKER_HOST?.trim();
  if (host === undefined || host === "") return undefined;
  if (!host.startsWith("unix://")) {
    throw new Error(`Refusing remote DOCKER_HOST "${host}": Redroid requires a local Docker daemon`);
  }
  return host;
}

function pinnedDockerEnv(env: EnvLike, dockerHost: string | undefined): EnvLike {
  const clean: EnvLike = {
    ...(env.PATH === undefined ? {} : { PATH: env.PATH }),
    ...(env.HOME === undefined ? {} : { HOME: env.HOME }),
    ...(env.XDG_RUNTIME_DIR === undefined ? {} : { XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR }),
  };
  if (dockerHost !== undefined) {
    clean.DOCKER_HOST = dockerHost;
  }
  return clean;
}

export function redroidContainerName(slot: number, instanceId: string): string {
  assertRedroidSlot(slot);
  const tag = instanceId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "inst";
  return `${CONTAINER_NAME_PREFIX}${slot}-${tag}`;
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
  opts: { binderfsDir?: string; renderNode?: string } = {},
): RedroidEnvironment {
  const docker = findOnPath("docker", env);
  const binderfsDir = assertDevPath(opts.binderfsDir ?? "/dev/binderfs", "/dev", "binderfsDir");
  const renderNode = assertDevPath(opts.renderNode ?? "/dev/dri/renderD128", "/dev/dri", "renderNode");
  const binderControl = path.posix.join(binderfsDir, "binder-control");
  const hasBinderfs = pathAccessible(binderControl, fs.constants.F_OK);
  const hasHostGpu = pathAccessible(renderNode, fs.constants.R_OK | fs.constants.W_OK);
  let dockerHost: string | undefined;
  try {
    dockerHost = resolveLocalDockerHost(env);
  } catch (error) {
    return {
      docker,
      hasBinderfs,
      hasHostGpu,
      ready: false,
      reason: error instanceof Error ? error.message : "remote DOCKER_HOST refused",
    };
  }
  if (docker === null) {
    return { docker, dockerHost, hasBinderfs, hasHostGpu, ready: false, reason: "docker not found on PATH" };
  }
  if (!hasBinderfs) {
    return {
      docker,
      dockerHost,
      hasBinderfs,
      hasHostGpu,
      ready: false,
      reason: `${binderControl} is not mounted`,
    };
  }
  return { docker, dockerHost, hasBinderfs, hasHostGpu, ready: true };
}

/** Verify both host prerequisites AND that the local Docker daemon actually responds. */
export async function probeRedroidEnvironment(
  env: EnvLike = process.env,
  opts: { binderfsDir?: string; renderNode?: string } = {},
): Promise<RedroidEnvironment> {
  const base = detectRedroidEnvironment(env, opts);
  if (!base.ready || base.docker === null) return base;
  const res = await runCommand(base.docker, ["info", "--format", "{{.ServerVersion}}"], {
    env: pinnedDockerEnv(env, base.dockerHost),
    timeoutMs: 3_000,
  }).catch(() => undefined);
  if (!res?.ok) {
    return {
      ...base,
      daemonReachable: false,
      ready: false,
      reason: "local Docker daemon is not reachable",
    };
  }
  return { ...base, daemonReachable: true, ready: true };
}

export function resolveRedroidImage(env: EnvLike = process.env): string {
  const configured = readPickforgeEnv(env, "REDROID_IMAGE")?.trim();
  const image = configured && configured !== "" ? configured : DEFAULT_REDROID_IMAGE;
  assertRedroidImage(image);
  return image;
}

export function buildRedroidRunArgs(opts: RedroidSlotOptions): string[] {
  assertRedroidSlot(opts.slot);
  const instanceId = opts.instanceId ?? randomUUID();
  const image = opts.image ?? DEFAULT_REDROID_IMAGE;
  assertRedroidImage(image);
  const cpus = opts.cpus ?? REDROID_DEFAULT_CPUS;
  const memoryMb = opts.memoryMb ?? REDROID_DEFAULT_MEMORY_MB;
  assertBoundedResources(cpus, memoryMb);
  const binderfsDir = assertDevPath(opts.binderfsDir ?? "/dev/binderfs", "/dev", "binderfsDir");
  const renderNode = assertDevPath(opts.renderNode ?? "/dev/dri/renderD128", "/dev/dri", "renderNode");

  const name = redroidContainerName(opts.slot, instanceId);
  const port = redroidPortForSlot(opts.slot);
  const width = opts.width ?? DEFAULT_WIDTH;
  const height = opts.height ?? DEFAULT_HEIGHT;
  const dpi = opts.dpi ?? DEFAULT_DPI;
  const fps = opts.fps ?? DEFAULT_FPS;
  const gpuMode = opts.gpuMode ?? "guest";

  const args = [
    "run",
    "-d",
    "--pull=never",
    "--privileged",
    "--name",
    name,
    "--label",
    "brontes.pool=1",
    "--label",
    `brontes.slot=${opts.slot}`,
    "--label",
    `brontes.instance=${instanceId}`,
    `--cpus=${cpus}`,
    `--memory=${memoryMb}m`,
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

function slotLockPath(slot: number, env: EnvLike): string {
  return path.join(pickforgeHome(env), "ports", `redroid-slot-${slot}.lock`);
}

function readSlotLockOwner(lockPath: string): number | null {
  try {
    const parsed = Number(fs.readFileSync(lockPath, "utf8").trim());
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function tryReserveRedroidSlot(
  slot: number,
  env: EnvLike = process.env,
  ownerPid: number = process.pid,
): boolean {
  assertRedroidSlot(slot);
  const lockPath = slotLockPath(slot, env);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, `${ownerPid}\n`, { flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existingPid = readSlotLockOwner(lockPath);
      if (existingPid !== null && isPidAlive(existingPid)) return false;
      fs.rmSync(lockPath, { force: true });
    }
  }
  return false;
}

export function releaseRedroidSlotLock(slot: number, env: EnvLike = process.env): void {
  try {
    fs.rmSync(slotLockPath(slot, env), { force: true });
  } catch {
    // Best-effort lock release.
  }
}

async function removeContainersByInstance(
  docker: string,
  instanceId: string,
  env: EnvLike,
): Promise<boolean> {
  const list = await runCommand(
    docker,
    ["ps", "-aq", "--filter", `label=brontes.instance=${instanceId}`],
    { env, timeoutMs: 10_000 },
  ).catch(() => undefined);
  if (!list?.ok) return false;
  const ids = list.stdout.split(/\s+/).filter(Boolean);
  if (ids.length === 0) return true;
  const rm = await runCommand(docker, ["rm", "-f", ...ids], { env, timeoutMs: 15_000 }).catch(
    () => undefined,
  );
  return rm?.ok === true;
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
    if (prop?.ok && prop.stdout.trim() === "1") return;
    await sleep(1_000);
  }
  throw new Error(`Redroid container ${serial} did not finish booting within ${timeoutMs}ms`);
}

async function hasLiveSlotContainer(
  docker: string,
  slot: number,
  env: EnvLike,
): Promise<boolean> {
  const list = await runCommand(
    docker,
    ["ps", "-q", "--filter", "label=brontes.pool=1", "--filter", `label=brontes.slot=${slot}`],
    { env, timeoutMs: 10_000 },
  ).catch(() => undefined);
  if (!list?.ok) {
    throw new Error(`Unable to verify existing Docker containers for slot ${slot}`);
  }
  return list.stdout.trim().length > 0;
}

async function ensureImagePresent(docker: string, image: string, env: EnvLike): Promise<void> {
  const inspect = await runCommand(docker, ["image", "inspect", image], {
    env,
    timeoutMs: 10_000,
  }).catch(() => undefined);
  if (inspect?.ok) return;
  const pull = await runCommand(docker, ["pull", image], { env, timeoutMs: 300_000 });
  if (!pull.ok) {
    throw new Error(pull.stderr.trim() || pull.stdout.trim() || `docker pull ${image} failed`);
  }
}

async function runAndBootRedroid(params: {
  opts: RedroidSlotOptions & { bootTimeoutMs?: number };
  docker: string;
  dockerEnv: EnvLike;
  adb: string;
  env: EnvLike;
  instanceId: string;
  containerName: string;
  serial: string;
  gpuMode: "host" | "guest";
}): Promise<string> {
  const image = params.opts.image ?? resolveRedroidImage(params.env);
  if (await hasLiveSlotContainer(params.docker, params.opts.slot, params.dockerEnv)) {
    throw new Error(`Redroid slot ${params.opts.slot} already has a running container`);
  }
  await ensureImagePresent(params.docker, image, params.dockerEnv);
  const args = buildRedroidRunArgs({
    ...params.opts,
    instanceId: params.instanceId,
    image,
    gpuMode: params.gpuMode,
  });
  const started = await runCommand(params.docker, args, { env: params.dockerEnv, timeoutMs: 60_000 });
  if (!started.ok) {
    throw new Error(started.stderr.trim() || started.stdout.trim() || "docker run failed");
  }
  const containerId = started.stdout.trim().split(/\s+/)[0] || params.containerName;
  await waitForRedroidBoot(params.serial, params.adb, params.env, params.opts.bootTimeoutMs ?? 45_000);
  return containerId;
}

async function rollbackFailedRedroid(params: {
  slot: number;
  instanceId: string;
  docker: string;
  dockerEnv: EnvLike;
  dockerHost?: string;
  registryEnv: EnvLike;
  error: unknown;
}): Promise<never> {
  const cleaned = await removeContainersByInstance(params.docker, params.instanceId, params.dockerEnv);
  if (cleaned) releaseRedroidSlotLock(params.slot, params.registryEnv);
  const msg = params.error instanceof Error ? params.error.message : String(params.error);
  throw new RedroidStartError(
    `Failed to start Redroid slot ${params.slot}: ${msg}`,
    cleaned
      ? undefined
      : { slot: params.slot, instanceId: params.instanceId, dockerHost: params.dockerHost },
  );
}

export async function startRedroidSlot(
  opts: RedroidSlotOptions & {
    env?: EnvLike;
    registryEnv?: EnvLike;
    sdk?: string | null;
    bootTimeoutMs?: number;
  },
): Promise<RedroidSlotHandle> {
  const env = opts.env ?? process.env;
  const registryEnv = opts.registryEnv ?? env;
  const status = await probeRedroidEnvironment(env, {
    binderfsDir: opts.binderfsDir,
    renderNode: opts.renderNode,
  });
  if (!status.ready || status.docker === null) {
    throw new RedroidStartError(`Redroid unavailable: ${status.reason ?? "missing prerequisites"}`);
  }
  if (!tryReserveRedroidSlot(opts.slot, registryEnv)) {
    throw new RedroidStartError(`Redroid slot ${opts.slot} is already reserved by another process`);
  }

  const instanceId = opts.instanceId ?? randomUUID();
  const dockerEnv = pinnedDockerEnv(env, status.dockerHost);
  const adb = resolveAdb({ sdk: opts.sdk, env });
  const containerName = redroidContainerName(opts.slot, instanceId);
  const port = redroidPortForSlot(opts.slot);
  const serial = redroidSerialForSlot(opts.slot);
  const gpuMode = opts.gpuMode ?? (status.hasHostGpu ? "host" : "guest");

  try {
    const containerId = await runAndBootRedroid({
      opts,
      docker: status.docker,
      dockerEnv,
      adb,
      env,
      instanceId,
      containerName,
      serial,
      gpuMode,
    });
    return {
      slot: opts.slot,
      instanceId,
      containerId,
      containerName,
      serial,
      port,
      gpuMode,
      dockerBin: status.docker,
      ...(status.dockerHost === undefined ? {} : { dockerHost: status.dockerHost }),
    };
  } catch (error) {
    return rollbackFailedRedroid({
      slot: opts.slot,
      instanceId,
      docker: status.docker,
      dockerEnv,
      dockerHost: status.dockerHost,
      registryEnv,
      error,
    });
  }
}

export async function stopRedroidSlot(
  handle: Pick<RedroidSlotHandle, "slot" | "instanceId" | "containerId" | "serial" | "dockerBin" | "dockerHost">,
  opts: { env?: EnvLike; registryEnv?: EnvLike; sdk?: string | null } = {},
): Promise<boolean> {
  assertRedroidSlot(handle.slot);
  const env = opts.env ?? process.env;
  const registryEnv = opts.registryEnv ?? env;
  const dockerEnv = pinnedDockerEnv(env, handle.dockerHost);
  try {
    const adb = resolveAdb({ sdk: opts.sdk, env });
    await runCommand(adb, ["disconnect", handle.serial], { env, timeoutMs: 5_000 }).catch(() => undefined);
  } catch {
    // Best-effort disconnect.
  }
  const removed = await removeContainersByInstance(handle.dockerBin, handle.instanceId, dockerEnv);
  if (removed) releaseRedroidSlotLock(handle.slot, registryEnv);
  return removed;
}
