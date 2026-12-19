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
 * - Resolves and pins the local `unix://` Docker endpoint (rejecting remote
 *   `DOCKER_HOST` and remote `docker context` endpoints) and executes every
 *   Docker call with `cleanEnv: true` so context switches cannot redirect teardown.
 * - Reserves slots cross-process via owner-tagged `wx` lockfiles, assigns an
 *   immutable `brontes.instance=<uuid>` label, verifies no live container holds
 *   the slot, and removes containers strictly by instance label.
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

export interface RedroidPartialOwnership {
  slot: number;
  instanceId: string;
  containerId?: string;
  containerName: string;
  serial: string;
  port: number;
  dockerBin: string;
  dockerHost?: string;
}

export class RedroidStartError extends Error {
  readonly partialOwnership?: RedroidPartialOwnership;

  constructor(message: string, partialOwnership?: RedroidPartialOwnership) {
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

/** Resolve and validate a local `unix://` Docker endpoint; refuse remote daemons. */
export function resolveLocalDockerHost(env: EnvLike = process.env): string | undefined {
  const host = env.DOCKER_HOST?.trim();
  if (host === undefined || host === "") return undefined;
  if (!host.startsWith("unix://")) {
    throw new Error(`Refusing remote DOCKER_HOST "${host}": Redroid requires a local Docker daemon`);
  }
  return host;
}

function baseDockerProbeEnv(env: EnvLike): EnvLike {
  return {
    ...(env.PATH === undefined ? {} : { PATH: env.PATH }),
    ...(env.HOME === undefined ? {} : { HOME: env.HOME }),
    ...(env.XDG_RUNTIME_DIR === undefined ? {} : { XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR }),
    ...(env.DOCKER_CONFIG === undefined ? {} : { DOCKER_CONFIG: env.DOCKER_CONFIG }),
    ...(env.DOCKER_CONTEXT === undefined ? {} : { DOCKER_CONTEXT: env.DOCKER_CONTEXT }),
  };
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

export async function resolveContextLocalEndpoint(
  docker: string,
  env: EnvLike,
): Promise<{ host?: string; error?: string }> {
  const res = await runCommand(
    docker,
    ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
    { env: baseDockerProbeEnv(env), cleanEnv: true, timeoutMs: 3_000 },
  ).catch(() => undefined);
  if (!res?.ok) {
    return { error: "Unable to resolve local Docker endpoint from docker context" };
  }
  const host = res.stdout.trim();
  if (host === "") {
    return { error: "Docker context returned an empty daemon endpoint" };
  }
  if (!host.startsWith("unix://")) {
    return { error: `Refusing remote Docker context endpoint "${host}": Redroid requires a local unix:// daemon` };
  }
  return { host };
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

/** Verify host prerequisites, pin a local `unix://` endpoint, and verify daemon reachability. */
export async function probeRedroidEnvironment(
  env: EnvLike = process.env,
  opts: { binderfsDir?: string; renderNode?: string } = {},
): Promise<RedroidEnvironment> {
  const base = detectRedroidEnvironment(env, opts);
  if (!base.ready || base.docker === null) return base;
  let pinnedHost = base.dockerHost;
  if (pinnedHost === undefined) {
    const inspected = await resolveContextLocalEndpoint(base.docker, env);
    if (inspected.error !== undefined) {
      return { ...base, daemonReachable: false, ready: false, reason: inspected.error };
    }
    pinnedHost = inspected.host;
  }
  const res = await runCommand(base.docker, ["info", "--format", "{{.ServerVersion}}"], {
    env: pinnedDockerEnv(env, pinnedHost),
    cleanEnv: true,
    timeoutMs: 3_000,
  }).catch(() => undefined);
  if (!res?.ok) {
    return {
      ...base,
      ...(pinnedHost === undefined ? {} : { dockerHost: pinnedHost }),
      daemonReachable: false,
      ready: false,
      reason: "local Docker daemon is not reachable",
    };
  }
  return {
    ...base,
    ...(pinnedHost === undefined ? {} : { dockerHost: pinnedHost }),
    daemonReachable: true,
    ready: true,
  };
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

function readSlotLock(lockPath: string): { pid: number; instanceId?: string } | null {
  try {
    const raw = fs.readFileSync(lockPath, "utf8").trim();
    const [pidStr, instanceId] = raw.split(":");
    const pid = Number(pidStr);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return { pid, ...(instanceId ? { instanceId } : {}) };
  } catch {
    return null;
  }
}

export function tryReserveRedroidSlot(
  slot: number,
  env: EnvLike = process.env,
  ownerPid: number = process.pid,
  instanceId?: string,
): boolean {
  assertRedroidSlot(slot);
  const lockPath = slotLockPath(slot, env);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const payload = instanceId ? `${ownerPid}:${instanceId}\n` : `${ownerPid}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, payload, { flag: "wx" });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const existing = readSlotLock(lockPath);
      if (existing !== null && isPidAlive(existing.pid)) return false;
      fs.rmSync(lockPath, { force: true });
    }
  }
  return false;
}

export function releaseRedroidSlotLock(
  slot: number,
  env: EnvLike = process.env,
  expectedInstanceId?: string,
): void {
  const lockPath = slotLockPath(slot, env);
  try {
    if (expectedInstanceId !== undefined) {
      const existing = readSlotLock(lockPath);
      if (existing?.instanceId !== undefined && existing.instanceId !== expectedInstanceId) {
        return;
      }
    }
    fs.rmSync(lockPath, { force: true });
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
    { env, cleanEnv: true, timeoutMs: 10_000 },
  ).catch(() => undefined);
  if (!list?.ok) return false;
  const ids = list.stdout.split(/\s+/).filter(Boolean);
  if (ids.length === 0) return true;
  const rm = await runCommand(docker, ["rm", "-f", ...ids], {
    env,
    cleanEnv: true,
    timeoutMs: 15_000,
  }).catch(() => undefined);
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
    { env, cleanEnv: true, timeoutMs: 10_000 },
  ).catch(() => undefined);
  if (!list?.ok) {
    throw new Error(`Unable to verify existing Docker containers for slot ${slot}`);
  }
  return list.stdout.trim().length > 0;
}

async function ensureImagePresent(docker: string, image: string, env: EnvLike): Promise<void> {
  const inspect = await runCommand(docker, ["image", "inspect", image], {
    env,
    cleanEnv: true,
    timeoutMs: 10_000,
  }).catch(() => undefined);
  if (inspect?.ok) return;
  const pull = await runCommand(docker, ["pull", image], {
    env,
    cleanEnv: true,
    timeoutMs: 300_000,
  });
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
  onContainerCreated: (id: string) => void;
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
  const started = await runCommand(params.docker, args, {
    env: params.dockerEnv,
    cleanEnv: true,
    timeoutMs: 60_000,
  });
  if (!started.ok) {
    throw new Error(started.stderr.trim() || started.stdout.trim() || "docker run failed");
  }
  const containerId = started.stdout.trim().split(/\s+/)[0] || params.containerName;
  params.onContainerCreated(containerId);
  await waitForRedroidBoot(params.serial, params.adb, params.env, params.opts.bootTimeoutMs ?? 45_000);
  return containerId;
}

async function rollbackFailedRedroid(params: {
  slot: number;
  instanceId: string;
  containerId?: string;
  containerName: string;
  serial: string;
  port: number;
  docker: string;
  dockerEnv: EnvLike;
  dockerHost?: string;
  registryEnv: EnvLike;
  error: unknown;
}): Promise<never> {
  const cleaned = await removeContainersByInstance(params.docker, params.instanceId, params.dockerEnv);
  if (cleaned) releaseRedroidSlotLock(params.slot, params.registryEnv, params.instanceId);
  const msg = params.error instanceof Error ? params.error.message : String(params.error);
  throw new RedroidStartError(
    `Failed to start Redroid slot ${params.slot}: ${msg}`,
    cleaned
      ? undefined
      : {
          slot: params.slot,
          instanceId: params.instanceId,
          ...(params.containerId === undefined ? {} : { containerId: params.containerId }),
          containerName: params.containerName,
          serial: params.serial,
          port: params.port,
          dockerBin: params.docker,
          ...(params.dockerHost === undefined ? {} : { dockerHost: params.dockerHost }),
        },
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
  const adb = resolveAdb({ sdk: opts.sdk, env });
  const instanceId = opts.instanceId ?? randomUUID();
  if (!tryReserveRedroidSlot(opts.slot, registryEnv, process.pid, instanceId)) {
    throw new RedroidStartError(`Redroid slot ${opts.slot} is already reserved by another process`);
  }

  const dockerEnv = pinnedDockerEnv(env, status.dockerHost);
  const containerName = redroidContainerName(opts.slot, instanceId);
  const port = redroidPortForSlot(opts.slot);
  const serial = redroidSerialForSlot(opts.slot);
  const gpuMode = opts.gpuMode ?? (status.hasHostGpu ? "host" : "guest");
  let createdContainerId: string | undefined;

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
      onContainerCreated: (id) => {
        createdContainerId = id;
      },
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
      containerId: createdContainerId,
      containerName,
      serial,
      port,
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
  if (removed) releaseRedroidSlotLock(handle.slot, registryEnv, handle.instanceId);
  return removed;
}
