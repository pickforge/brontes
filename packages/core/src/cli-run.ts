import crypto from "node:crypto";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import {
  DirHandle,
  RunStorageAccessError,
} from "./dir-handle.js";
import {
  CLAIM_TOTAL_DEADLINE_MS,
  EMPTY_CLAIM_GRACE_ATTEMPTS,
  MAX_CLAIM_ATTEMPTS,
  claimBackoff,
  unlinkIfMatchesIn,
} from "./journal-lock.js";
import type { EnvLike } from "./paths.js";
import { identityIsAlive, readProcessStartTicks } from "./proc.js";
import {
  openRunDirIn,
  withExistingRunsRootDir,
  withRunsRootDir,
} from "./run-root.js";
import {
  EVIDENCE_VERSION,
  RunHandle,
  adoptRunIn,
  createRun,
  type EvidenceDevice,
  type RunManifest,
  type RunStatus,
} from "./run.js";
import {
  detectSessionOwners,
  type ReadProcess,
  type SessionOwner,
} from "./session-owner.js";

/** Default inactivity window before a reused CLI run rotates to a fresh run. */
export const CLI_RUN_IDLE_TTL_MS = 15 * 60 * 1000;
/** Prefix for CLI active-run pointer files under the runs root. */
export const CLI_RUN_POINTER_PREFIX = ".active-cli-";

const MAX_FUTURE_CLOCK_SKEW_MS = 60_000;
const SAFE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;

export type CliRunTarget =
  | { kind: "session"; sessionId: string }
  | { kind: "android"; serial: string }
  | { kind: "desktop"; display: string };

export interface CliRunProcessOwner {
  pid: number;
  startTicks: number;
  pidNamespace: string;
}

export interface CliRunOwner {
  /** Stable, filesystem-safe digest identifying the CLI caller's owner. */
  key: string;
  /** Owning ancestor process, when known, for liveness checks. */
  process?: CliRunProcessOwner;
}

export interface CliRunPointer {
  version: 1;
  runId: string;
  targetKey: string;
  ownerKey: string;
  sessionId?: string;
  evidence: boolean;
  createdAt: string;
  lastUsedAt: string;
  idleTtlMs: number;
  ownerProcess?: CliRunProcessOwner;
  claimPid: number;
  claimStartTicks?: number;
}

interface CliRunClaim {
  version: 1;
  claim: true;
  targetKey: string;
  ownerKey: string;
  ownerPid: number;
  ownerStartTicks?: number;
  claimedAt: string;
}

export interface BeginCliRunOptions {
  target: CliRunTarget;
  slug?: string;
  now?: Date;
  idleTtlMs?: number;
  evidence?: boolean;
  meta?: Record<string, unknown>;
  device?: EvidenceDevice;
  /** @internal Test hook for parent PID override. */
  parentPid?: number;
  /** @internal Test hook for process table lookup. */
  readProcess?: ReadProcess;
}

export interface BeginCliRunResult {
  run: RunHandle;
  /** True when an existing open CLI run was adopted instead of creating a new one. */
  reused: boolean;
  /** True when no owner could be proven, so the run is single-use and must not be shared. */
  ephemeral: boolean;
  /** Any expired run finalized while rotating to a fresh run. */
  finalizedExpired: RunHandle[];
}

function sha256Prefix(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 16);
}

function isSafeName(value: string): boolean {
  return SAFE_NAME_PATTERN.test(value) && !value.includes("..");
}

function currentPidNamespace(): string | undefined {
  try {
    return fs.readlinkSync("/proc/self/ns/pid");
  } catch {
    return undefined;
  }
}

function canonicalTargetKey(target: CliRunTarget): string {
  if (target.kind === "session") {
    if (!isSafeName(target.sessionId)) {
      throw new Error(`Invalid session id "${target.sessionId}"`);
    }
    return `session:${target.sessionId}`;
  }
  if (target.kind === "android") {
    if (target.serial.trim() === "") {
      throw new Error("Android target serial must not be empty");
    }
    return `android:${target.serial}`;
  }
  if (target.display.trim() === "") {
    throw new Error("Desktop target display must not be empty");
  }
  return `desktop:${target.display}`;
}

function ownerDescriptor(owner: SessionOwner): string | undefined {
  if (owner.kind === "unknown") return undefined;
  if (owner.kind === "t3-thread") {
    return `t3:${owner.id}:${owner.home ?? ""}`;
  }
  return `proc:${owner.pidNamespace}:${owner.pid}:${owner.startTicks}`;
}

/**
 * Derive a stable owner identity for the current CLI invocation. Returns
 * `undefined` when ownership cannot be proven so callers fail closed and never
 * share a run across unknown owners.
 */
export function resolveCliRunOwner(
  env: EnvLike = process.env,
  opts: { parentPid?: number; readProcess?: ReadProcess } = {},
): CliRunOwner | undefined {
  const owners = detectSessionOwners(env, opts.parentPid, opts.readProcess);
  if (owners.length === 0) return undefined;
  const parts: string[] = [];
  let proc: CliRunProcessOwner | undefined;
  for (const owner of owners) {
    const desc = ownerDescriptor(owner);
    if (desc === undefined) return undefined;
    parts.push(desc);
    if (owner.kind === "process" && proc === undefined) {
      proc = {
        pid: owner.pid,
        startTicks: owner.startTicks,
        pidNamespace: owner.pidNamespace,
      };
    }
  }
  parts.sort();
  return {
    key: sha256Prefix(parts.join("|")),
    ...(proc === undefined ? {} : { process: proc }),
  };
}

function cliPointerName(targetKey: string, ownerKey: string): string {
  return `${CLI_RUN_POINTER_PREFIX}${sha256Prefix(targetKey)}-${ownerKey}.json`;
}

function parseProcessOwner(value: unknown): CliRunProcessOwner | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const obj = value as Record<string, unknown>;
  if (typeof obj.pid !== "number" || !Number.isSafeInteger(obj.pid)) return undefined;
  if (obj.pid <= 0 || typeof obj.startTicks !== "number") return undefined;
  if (typeof obj.pidNamespace !== "string" || obj.pidNamespace === "") return undefined;
  return {
    pid: obj.pid,
    startTicks: obj.startTicks,
    pidNamespace: obj.pidNamespace,
  };
}

function hasValidPointerBase(c: Record<string, unknown>): boolean {
  if (c.version !== 1 || c.claim === true) return false;
  if (typeof c.runId !== "string" || !isSafeName(c.runId)) return false;
  if (typeof c.targetKey !== "string" || typeof c.ownerKey !== "string") return false;
  return typeof c.evidence === "boolean";
}

function hasValidPointerTiming(c: Record<string, unknown>): boolean {
  if (typeof c.createdAt !== "string" || typeof c.lastUsedAt !== "string") return false;
  if (typeof c.idleTtlMs !== "number" || !Number.isFinite(c.idleTtlMs)) return false;
  if (c.idleTtlMs <= 0 || typeof c.claimPid !== "number") return false;
  return c.sessionId === undefined || typeof c.sessionId === "string";
}

/** Parse a published CLI active-run pointer. Returns undefined for claims or invalid JSON. */
export function parseCliRunPointer(raw: string): CliRunPointer | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const c = parsed as Record<string, unknown>;
  if (!hasValidPointerBase(c) || !hasValidPointerTiming(c)) return undefined;
  const pointer: CliRunPointer = {
    version: 1,
    runId: c.runId as string,
    targetKey: c.targetKey as string,
    ownerKey: c.ownerKey as string,
    evidence: c.evidence as boolean,
    createdAt: c.createdAt as string,
    lastUsedAt: c.lastUsedAt as string,
    idleTtlMs: c.idleTtlMs as number,
    claimPid: c.claimPid as number,
  };
  if (typeof c.sessionId === "string") pointer.sessionId = c.sessionId;
  if (typeof c.claimStartTicks === "number") {
    pointer.claimStartTicks = c.claimStartTicks;
  }
  if (c.ownerProcess !== undefined) {
    const proc = parseProcessOwner(c.ownerProcess);
    if (proc === undefined) return undefined;
    pointer.ownerProcess = proc;
  }
  return pointer;
}

function parseCliRunClaim(raw: string): CliRunClaim | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const c = parsed as Record<string, unknown>;
  if (c.version !== 1 || c.claim !== true) return undefined;
  if (typeof c.targetKey !== "string" || typeof c.ownerKey !== "string") return undefined;
  if (typeof c.ownerPid !== "number" || typeof c.claimedAt !== "string") return undefined;
  const claim: CliRunClaim = {
    version: 1,
    claim: true,
    targetKey: c.targetKey,
    ownerKey: c.ownerKey,
    ownerPid: c.ownerPid,
    claimedAt: c.claimedAt,
  };
  if (typeof c.ownerStartTicks === "number") {
    claim.ownerStartTicks = c.ownerStartTicks;
  }
  return claim;
}

export function isCliRunPointerAlive(
  pointer: CliRunPointer,
  nowMs: number = Date.now(),
): boolean {
  const lastUsedMs = Date.parse(pointer.lastUsedAt);
  if (!Number.isFinite(lastUsedMs)) return false;
  if (nowMs - lastUsedMs > pointer.idleTtlMs) return false;
  if (lastUsedMs - nowMs > MAX_FUTURE_CLOCK_SKEW_MS) return false;
  if (pointer.ownerProcess !== undefined) {
    const ns = currentPidNamespace();
    if (
      ns !== undefined &&
      pointer.ownerProcess.pidNamespace === ns &&
      !identityIsAlive(pointer.ownerProcess.pid, pointer.ownerProcess.startTicks)
    ) {
      return false;
    }
  }
  return true;
}

async function readManifestIn(
  root: DirHandle,
  runId: string,
): Promise<RunManifest | undefined> {
  let runDir: DirHandle;
  try {
    runDir = await openRunDirIn(root, runId);
  } catch (error) {
    if (error instanceof RunStorageAccessError) return undefined;
    throw error;
  }
  let raw: string | undefined;
  try {
    raw = await runDir.readFileIfPresent("manifest.json");
  } finally {
    await runDir.close();
  }
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    return parsed as RunManifest;
  } catch {
    return undefined;
  }
}

async function finalizeRunIn(
  root: DirHandle,
  runId: string,
  manifest: RunManifest,
  status: RunStatus,
): Promise<RunHandle | undefined> {
  if (manifest.status !== "running") return undefined;
  try {
    const run = await adoptRunIn(root, runId, manifest);
    await run.updateManifest((latest) => {
      if (latest.status !== "running") return;
      latest.status = status;
    });
    return run;
  } catch {
    return undefined;
  }
}

class CliClaimLostError extends Error {
  constructor() {
    super("CLI run claim lost before publication");
    this.name = "CliClaimLostError";
  }
}

interface CliClaimCtx {
  projectDir: string;
  env: EnvLike;
  root: DirHandle;
  pointerName: string;
  targetKey: string;
  owner: CliRunOwner;
  sessionId: string | undefined;
  wantEvidence: boolean;
  slug: string;
  now: Date;
  idleTtlMs: number;
  meta: Record<string, unknown> | undefined;
  device: EvidenceDevice | undefined;
  claimPid: number;
  claimStartTicks: number | undefined;
  deadline: number;
  finalizedExpired: RunHandle[];
}

function makeClaimContent(ctx: CliClaimCtx): string {
  const claim: CliRunClaim = {
    version: 1,
    claim: true,
    targetKey: ctx.targetKey,
    ownerKey: ctx.owner.key,
    ownerPid: ctx.claimPid,
    claimedAt: ctx.now.toISOString(),
  };
  if (ctx.claimStartTicks !== undefined) {
    claim.ownerStartTicks = ctx.claimStartTicks;
  }
  return `${JSON.stringify(claim)}\n`;
}

function makePointerContent(
  ctx: CliClaimCtx,
  runId: string,
  createdAt: string,
): string {
  const pointer: CliRunPointer = {
    version: 1,
    runId,
    targetKey: ctx.targetKey,
    ownerKey: ctx.owner.key,
    evidence: ctx.wantEvidence,
    createdAt,
    lastUsedAt: ctx.now.toISOString(),
    idleTtlMs: ctx.idleTtlMs,
    claimPid: ctx.claimPid,
  };
  if (ctx.sessionId !== undefined) pointer.sessionId = ctx.sessionId;
  if (ctx.owner.process !== undefined) pointer.ownerProcess = ctx.owner.process;
  if (ctx.claimStartTicks !== undefined) {
    pointer.claimStartTicks = ctx.claimStartTicks;
  }
  return `${JSON.stringify(pointer)}\n`;
}

async function publishCliPointer(
  ctx: CliClaimCtx,
  runId: string,
  createdAt: string,
  claimContent: string,
): Promise<void> {
  const current = await ctx.root.readFileIfPresent(ctx.pointerName);
  if (current !== claimContent) throw new CliClaimLostError();
  const content = makePointerContent(ctx, runId, createdAt);
  await ctx.root.writeFileAtomic(ctx.pointerName, content);
  const after = await ctx.root.readFileIfPresent(ctx.pointerName);
  const parsed = after === undefined ? undefined : parseCliRunPointer(after);
  if (
    parsed === undefined ||
    parsed.runId !== runId ||
    parsed.claimPid !== ctx.claimPid ||
    parsed.claimStartTicks !== ctx.claimStartTicks
  ) {
    throw new CliClaimLostError();
  }
}

async function createAndPublishCliRun(
  ctx: CliClaimCtx,
  handle: fs.promises.FileHandle,
): Promise<BeginCliRunResult | undefined> {
  const claimContent = makeClaimContent(ctx);
  try {
    await handle.writeFile(claimContent, "utf8");
  } finally {
    await handle.close();
  }
  let run: RunHandle | undefined;
  try {
    run = await createRun(
      ctx.projectDir,
      ctx.slug,
      {
        now: ctx.now,
        sessionId: ctx.sessionId,
        meta: ctx.meta,
        device: ctx.device,
        evidence: ctx.wantEvidence,
      },
      ctx.env,
    );
    await publishCliPointer(ctx, run.runId, run.manifest.createdAt, claimContent);
    return {
      run,
      reused: false,
      ephemeral: false,
      finalizedExpired: ctx.finalizedExpired,
    };
  } catch (error) {
    if (run !== undefined) await run.finish("failed").catch(() => {});
    await unlinkIfMatchesIn(ctx.root, ctx.pointerName, claimContent).catch(
      () => {},
    );
    if (error instanceof CliClaimLostError) return undefined;
    throw error;
  }
}

function pointerMatchesRequest(
  pointer: CliRunPointer,
  manifest: RunManifest,
  ctx: CliClaimCtx,
): boolean {
  if (manifest.status !== "running") return false;
  if (pointer.targetKey !== ctx.targetKey || pointer.ownerKey !== ctx.owner.key) return false;
  if (pointer.sessionId !== ctx.sessionId || pointer.evidence !== ctx.wantEvidence) return false;
  const manifestEvidence = manifest.evidenceVersion === EVIDENCE_VERSION;
  if (manifestEvidence !== ctx.wantEvidence) return false;
  return isCliRunPointerAlive(pointer, ctx.now.getTime());
}

async function refreshPointerLastUsed(
  ctx: CliClaimCtx,
  pointer: CliRunPointer,
  raw: string,
): Promise<void> {
  const current = await ctx.root.readFileIfPresent(ctx.pointerName);
  if (current !== raw) return;
  const updated: CliRunPointer = {
    ...pointer,
    lastUsedAt: ctx.now.toISOString(),
    idleTtlMs: ctx.idleTtlMs,
  };
  await ctx.root
    .writeFileAtomic(ctx.pointerName, `${JSON.stringify(updated)}\n`)
    .catch(() => {});
}

async function handleExistingCliPointer(
  ctx: CliClaimCtx,
  attempt: number,
): Promise<
  | { kind: "adopted"; result: BeginCliRunResult }
  | { kind: "retry" }
  | { kind: "wait" }
> {
  const raw = await ctx.root.readFileIfPresent(ctx.pointerName);
  if (raw === undefined) return { kind: "retry" };
  if (raw.trim() === "") {
    if (attempt >= EMPTY_CLAIM_GRACE_ATTEMPTS) {
      await unlinkIfMatchesIn(ctx.root, ctx.pointerName, raw);
    }
    return { kind: "wait" };
  }
  const claim = parseCliRunClaim(raw);
  if (claim !== undefined) {
    if (identityIsAlive(claim.ownerPid, claim.ownerStartTicks)) {
      return { kind: "wait" };
    }
    await unlinkIfMatchesIn(ctx.root, ctx.pointerName, raw);
    return { kind: "retry" };
  }
  const pointer = parseCliRunPointer(raw);
  if (pointer === undefined) {
    await unlinkIfMatchesIn(ctx.root, ctx.pointerName, raw);
    return { kind: "retry" };
  }
  const manifest = await readManifestIn(ctx.root, pointer.runId);
  if (manifest !== undefined && pointerMatchesRequest(pointer, manifest, ctx)) {
    const run = await adoptRunIn(ctx.root, pointer.runId, manifest);
    await refreshPointerLastUsed(ctx, pointer, raw);
    return {
      kind: "adopted",
      result: {
        run,
        reused: true,
        ephemeral: false,
        finalizedExpired: ctx.finalizedExpired,
      },
    };
  }
  if (
    manifest !== undefined &&
    manifest.status === "running" &&
    pointer.targetKey === ctx.targetKey &&
    pointer.ownerKey === ctx.owner.key
  ) {
    const finalized = await finalizeRunIn(
      ctx.root,
      pointer.runId,
      manifest,
      "completed",
    );
    if (finalized !== undefined) ctx.finalizedExpired.push(finalized);
  }
  await unlinkIfMatchesIn(ctx.root, ctx.pointerName, raw);
  return { kind: "retry" };
}

async function tryAcquireCliRunIn(
  ctx: CliClaimCtx,
  attempt: number,
): Promise<BeginCliRunResult | "retry" | "wait"> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await ctx.root.openFile(ctx.pointerName, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const step = await handleExistingCliPointer(ctx, attempt);
    return step.kind === "adopted" ? step.result : step.kind;
  }
  const created = await createAndPublishCliRun(ctx, handle);
  return created ?? "retry";
}

async function acquireCliRunIn(ctx: CliClaimCtx): Promise<BeginCliRunResult> {
  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
    const step = await tryAcquireCliRunIn(ctx, attempt);
    if (typeof step !== "string") return step;
    if (Date.now() >= ctx.deadline) break;
    if (step === "wait") await delay(claimBackoff(attempt));
  }
  throw new Error(
    `Failed to acquire a CLI run for ${ctx.targetKey} within ${CLAIM_TOTAL_DEADLINE_MS}ms`,
  );
}

/**
 * Reuse or create a CLI run scoped to `(target, owner)` while it stays within
 * `idleTtlMs` (default 15 minutes). Different owners or different targets never
 * share a run; unknown owners fail closed and get a single-use run.
 */
export async function beginCliRun(
  projectDir: string,
  opts: BeginCliRunOptions,
  env: EnvLike = process.env,
): Promise<BeginCliRunResult> {
  const targetKey = canonicalTargetKey(opts.target);
  const sessionId =
    opts.target.kind === "session" ? opts.target.sessionId : undefined;
  const wantEvidence = opts.evidence !== false;
  const slug = opts.slug ?? (opts.target.kind === "android" ? "android" : "desktop");
  const now = opts.now ?? new Date();
  const idleTtlMs = opts.idleTtlMs ?? CLI_RUN_IDLE_TTL_MS;
  if (!Number.isFinite(idleTtlMs) || idleTtlMs <= 0) {
    throw new Error(`Invalid CLI run idleTtlMs: ${idleTtlMs}`);
  }

  const owner = resolveCliRunOwner(env, {
    parentPid: opts.parentPid,
    readProcess: opts.readProcess,
  });
  if (owner === undefined) {
    const run = await createRun(
      projectDir,
      slug,
      {
        now,
        sessionId,
        meta: opts.meta,
        device: opts.device,
        evidence: wantEvidence,
      },
      env,
    );
    return { run, reused: false, ephemeral: true, finalizedExpired: [] };
  }

  return withRunsRootDir(projectDir, env, (root) => {
    const claimPid = process.pid;
    return acquireCliRunIn({
      projectDir,
      env,
      root,
      pointerName: cliPointerName(targetKey, owner.key),
      targetKey,
      owner,
      sessionId,
      wantEvidence,
      slug,
      now,
      idleTtlMs,
      meta: opts.meta,
      device: opts.device,
      claimPid,
      claimStartTicks: readProcessStartTicks(claimPid),
      deadline: Date.now() + CLAIM_TOTAL_DEADLINE_MS,
      finalizedExpired: [],
    });
  });
}

async function listCliPointerNames(root: DirHandle): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root.dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.startsWith(CLI_RUN_POINTER_PREFIX) &&
        entry.name.endsWith(".json"),
    )
    .map((entry) => entry.name);
}

/** @internal Check whether any live CLI pointer still references this session. */
export async function hasActiveCliRunForSessionIn(
  root: DirHandle,
  sessionId: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const names = await listCliPointerNames(root);
  for (const name of names) {
    const raw = await root.readFileIfPresent(name).catch(() => undefined);
    if (raw === undefined) continue;
    const pointer = parseCliRunPointer(raw);
    if (pointer === undefined || pointer.sessionId !== sessionId) continue;
    if (isCliRunPointerAlive(pointer, nowMs)) return true;
  }
  return false;
}

/**
 * Finalize all open CLI runs associated with `sessionId` and clear their
 * pointers. Returns the finalized `RunHandle`s so callers can render reports.
 */
export async function finalizeCliRunsForSession(
  projectDir: string,
  sessionId: string,
  status: RunStatus = "completed",
  env: EnvLike = process.env,
): Promise<RunHandle[]> {
  if (!isSafeName(sessionId)) {
    throw new Error(`Invalid session id "${sessionId}"`);
  }
  return withExistingRunsRootDir(projectDir, env, async (root) => {
    if (root === undefined) return [];
    const names = await listCliPointerNames(root);
    const finalized: RunHandle[] = [];
    for (const name of names) {
      const raw = await root.readFileIfPresent(name).catch(() => undefined);
      if (raw === undefined) continue;
      const pointer = parseCliRunPointer(raw);
      if (pointer === undefined || pointer.sessionId !== sessionId) continue;
      const manifest = await readManifestIn(root, pointer.runId);
      if (manifest !== undefined && manifest.status === "running") {
        const run = await finalizeRunIn(root, pointer.runId, manifest, status);
        if (run !== undefined) finalized.push(run);
      }
      await unlinkIfMatchesIn(root, name, raw).catch(() => {});
    }
    return finalized;
  });
}
