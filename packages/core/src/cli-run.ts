import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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
  withJournalLock,
} from "./journal-lock.js";
import type { EnvLike } from "./paths.js";
import { identityIsAlive, parseProcStat, readProcessStartTicks } from "./proc.js";
import {
  openRunDirIn,
  withBoundRunDir,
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
import type { ProcessInfo, ReadProcess } from "./session-owner.js";

/** Default inactivity window before a reused CLI run rotates to a fresh run. */
export const CLI_RUN_IDLE_TTL_MS = 15 * 60 * 1000;
/** Prefix for CLI active-run pointer files under the runs root. */
export const CLI_RUN_POINTER_PREFIX = ".active-cli-";

const TRUNCATION_SENTINEL = ".evidence-truncated";
const MAX_FUTURE_CLOCK_SKEW_MS = 60_000;
const MAX_ANCESTORS = 64;
const SAFE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;
const SAFE_SERIAL_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SAFE_DISPLAY_PATTERN = /^:[0-9]+(?:\.[0-9]+)?$/;
const T3_THREAD_ID = /^[A-Za-z0-9][\w:.%-]{0,511}$/;
const T3_PROCESS = /^t3(?:$|[ -]?code)/i;

const SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash", "ksh", "nu"]);
const AGENTS = new Set([
  "claude", "codex", "opencode", "gemini", "agy", "cursor-agent", "copilot", "grok", "kimi",
  "amp", "goose", "droid", "crush", "aider", "pi",
]);
const SCRIPT_RUNTIMES = new Set(["node", "bun", "MainThread"]);
const HOSTS = new Set([
  "systemd", "init", "login", "sshd", "sshd-session", "tmux: server", "screen", "zellij",
  "alacritty", "foot", "kitty", "ghostty", "wezterm-gui", "konsole", "gnome-terminal-",
  "ptyxis-agent", "kgx", "xterm", "urxvt", "tilix", "xfce4-terminal",
]);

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
  targetHash: string;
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
  targetHash: string;
  ownerKey: string;
  sessionId?: string;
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
  /** Any expired runs finalized while rotating or sweeping stale pointers. */
  finalizedExpired: RunHandle[];
}

type Ancestor = ProcessInfo & { pid: number };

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

function readProcessInfo(pid: number): ProcessInfo | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const parsed = parseProcStat(stat);
    if (parsed === undefined) return undefined;
    const args = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1);
    const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
    const script = SCRIPT_RUNTIMES.has(comm)
      ? path.basename(args[1] ?? "").replace(/\.[cm]?js$/, "")
      : "";
    return { name: AGENTS.has(script) ? script : comm, args, ppid: parsed.ppid, startTicks: parsed.startTicks };
  } catch {
    return undefined;
  }
}

function isInteractiveShell(info: ProcessInfo): boolean {
  return (
    SHELLS.has(info.name) &&
    info.args.slice(1).every((arg) => arg.startsWith("--") || /^-[^c]*$/.test(arg))
  );
}

function ancestorsBelowHost(pid: number, read: ReadProcess): Ancestor[] | undefined {
  const chain: Ancestor[] = [];
  for (let current = pid; current > 1; ) {
    const info = read(current);
    if (info === undefined || chain.length === MAX_ANCESTORS) return undefined;
    if (HOSTS.has(info.name)) break;
    chain.push({ ...info, pid: current });
    current = info.ppid;
  }
  return chain;
}

/**
 * Pick the nearest owning process for CLI run isolation. Preferring the
 * innermost agent ensures two different agents (e.g. Codex and Claude) spawned
 * under the same parent runtime never collapse to the same owner key.
 */
function nearestCliOwnerProcess(chain: Ancestor[] | undefined): Ancestor | undefined {
  if (chain === undefined || chain.length === 0) return undefined;
  const nearestAgent = chain.find((info) => AGENTS.has(info.name));
  if (nearestAgent !== undefined) return nearestAgent;
  const nearestProgram = chain.find((info) => !SHELLS.has(info.name));
  if (nearestProgram !== undefined) return nearestProgram;
  return chain.find((info) => isInteractiveShell(info));
}

function canonicalTargetHash(target: CliRunTarget): string {
  if (target.kind === "session") {
    if (!isSafeName(target.sessionId)) {
      throw new Error(`Invalid session id "${target.sessionId}"`);
    }
    return sha256Prefix(`session:${target.sessionId}`);
  }
  if (target.kind === "android") {
    if (!SAFE_SERIAL_PATTERN.test(target.serial)) {
      throw new Error("Invalid Android target serial");
    }
    return sha256Prefix(`android:${target.serial}`);
  }
  if (!SAFE_DISPLAY_PATTERN.test(target.display)) {
    throw new Error("Invalid desktop target display");
  }
  return sha256Prefix(`desktop:${target.display}`);
}

function resolveT3CliOwner(
  threadId: string,
  env: EnvLike,
  chain: Ancestor[] | undefined,
  namespace: string | undefined,
  proc: CliRunProcessOwner | undefined,
): CliRunOwner | undefined {
  if (!T3_THREAD_ID.test(threadId)) return undefined;
  const home = env.T3CODE_HOME ? path.resolve(env.T3CODE_HOME) : "";
  const underT3 = chain?.some((info) => T3_PROCESS.test(info.name)) === true;
  const nearestAgent = chain?.find((info) => AGENTS.has(info.name));
  if (underT3 && nearestAgent === undefined) {
    return { key: sha256Prefix(`t3:${threadId}:${home}`) };
  }
  const agentProc: CliRunProcessOwner | undefined =
    nearestAgent !== undefined && namespace !== undefined
      ? { pid: nearestAgent.pid, startTicks: nearestAgent.startTicks, pidNamespace: namespace }
      : proc;
  if (agentProc === undefined) return undefined;
  const combined = `t3:${threadId}:${home}|proc:${agentProc.pidNamespace}:${agentProc.pid}:${agentProc.startTicks}`;
  return { key: sha256Prefix(combined), process: agentProc };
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
  const chain = ancestorsBelowHost(
    opts.parentPid ?? process.ppid,
    opts.readProcess ?? readProcessInfo,
  );
  const namespace = currentPidNamespace();
  const owning = nearestCliOwnerProcess(chain);
  const proc: CliRunProcessOwner | undefined =
    owning === undefined || namespace === undefined
      ? undefined
      : { pid: owning.pid, startTicks: owning.startTicks, pidNamespace: namespace };

  const threadId = env.T3CODE_THREAD_ID;
  if (threadId !== undefined && threadId !== "") {
    return resolveT3CliOwner(threadId, env, chain, namespace, proc);
  }
  if (proc === undefined) return undefined;
  return {
    key: sha256Prefix(`proc:${proc.pidNamespace}:${proc.pid}:${proc.startTicks}`),
    process: proc,
  };
}

function cliPointerName(targetHash: string, ownerKey: string): string {
  return `${CLI_RUN_POINTER_PREFIX}${targetHash}-${ownerKey}.json`;
}

/** Read a singleton regular file without following symlinks or blocking on FIFOs. */
async function readRegularFileIn(
  dir: DirHandle,
  name: string,
): Promise<string | undefined> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let handle: fs.promises.FileHandle;
    try {
      handle = await dir.openFile(
        name,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink > 1) {
        throw new RunStorageAccessError(`Unsafe file in ${dir.dir}: ${name}`);
      }
      // Atomic rename can leave an opened descriptor briefly unlinked (nlink === 0);
      // re-open to read the freshly published replacement instead of misclassifying.
      if (stat.nlink === 0 && attempt < 2) continue;
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  }
  return undefined;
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
  if (typeof c.targetHash !== "string" || typeof c.ownerKey !== "string") return false;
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
    targetHash: c.targetHash as string,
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
  if (typeof c.targetHash !== "string" || typeof c.ownerKey !== "string") return undefined;
  if (typeof c.ownerPid !== "number" || typeof c.claimedAt !== "string") return undefined;
  const claim: CliRunClaim = {
    version: 1,
    claim: true,
    targetHash: c.targetHash,
    ownerKey: c.ownerKey,
    ownerPid: c.ownerPid,
    claimedAt: c.claimedAt,
  };
  if (typeof c.sessionId === "string") claim.sessionId = c.sessionId;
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

type RunStateResult =
  | { kind: "ok"; manifest: RunManifest; truncated: boolean }
  | { kind: "missing" }
  | { kind: "transient-error" };

async function readRunStateIn(
  root: DirHandle,
  runId: string,
): Promise<RunStateResult> {
  let runDir: DirHandle;
  try {
    runDir = await openRunDirIn(root, runId);
  } catch (error) {
    if (error instanceof RunStorageAccessError) return { kind: "missing" };
    return { kind: "transient-error" };
  }
  try {
    const raw = await readRegularFileIn(runDir, "manifest.json");
    if (raw === undefined) return { kind: "missing" };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return { kind: "missing" };
    const truncated = (await runDir.lstatChild(TRUNCATION_SENTINEL)) !== undefined;
    return { kind: "ok", manifest: parsed as RunManifest, truncated };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RunStorageAccessError) {
      return { kind: "missing" };
    }
    return { kind: "transient-error" };
  } finally {
    await runDir.close();
  }
}

function manifestMatchesCliPointer(
  manifest: RunManifest,
  pointer: CliRunPointer,
): boolean {
  if (manifest.runId !== pointer.runId) return false;
  if (manifest.sessionId !== pointer.sessionId) return false;
  if (manifest.meta?.cliOwnerKey !== pointer.ownerKey) return false;
  return manifest.meta?.cliTargetHash === pointer.targetHash;
}

type FinalizeOutcome =
  | { kind: "finalized"; run: RunHandle }
  | { kind: "not-needed" }
  | { kind: "keep-pointer" };

async function finalizeRunIn(
  root: DirHandle,
  pointerName: string,
  expectedRaw: string,
  pointer: CliRunPointer,
  manifest: RunManifest,
  status: RunStatus,
): Promise<FinalizeOutcome> {
  if (manifest.status !== "running") return { kind: "not-needed" };
  if (!manifestMatchesCliPointer(manifest, pointer)) return { kind: "not-needed" };
  try {
    const run = await adoptRunIn(root, pointer.runId, manifest);
    const truncated = await withBoundRunDir(
      run.binding,
      async (runDir) => (await runDir.lstatChild(TRUNCATION_SENTINEL)) !== undefined,
    );
    let outcome: FinalizeOutcome = { kind: "not-needed" };
    await run.updateManifest(async (latest) => {
      if (latest.status !== "running") return;
      // Re-verify the pointer under the run's journal lock so we never finalize
      // a run whose pointer was concurrently refreshed by another CLI action.
      const current = await readRegularFileIn(root, pointerName).catch(() => undefined);
      if (current !== expectedRaw) {
        outcome = { kind: "keep-pointer" };
        return;
      }
      if (truncated) latest.evidenceTruncated = true;
      latest.status = status;
      outcome = { kind: "finalized", run };
    });
    return outcome;
  } catch {
    return { kind: "keep-pointer" };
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
  targetHash: string;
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
    targetHash: ctx.targetHash,
    ownerKey: ctx.owner.key,
    ownerPid: ctx.claimPid,
    claimedAt: ctx.now.toISOString(),
  };
  if (ctx.sessionId !== undefined) claim.sessionId = ctx.sessionId;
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
    targetHash: ctx.targetHash,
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
  const current = await readRegularFileIn(ctx.root, ctx.pointerName);
  if (current !== claimContent) throw new CliClaimLostError();
  const content = makePointerContent(ctx, runId, createdAt);
  await ctx.root.writeFileAtomic(ctx.pointerName, content);
  const after = await readRegularFileIn(ctx.root, ctx.pointerName);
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
    const meta: Record<string, unknown> = {
      ...ctx.meta,
      cliOwnerKey: ctx.owner.key,
      cliTargetHash: ctx.targetHash,
    };
    run = await createRun(
      ctx.projectDir,
      ctx.slug,
      {
        now: ctx.now,
        sessionId: ctx.sessionId,
        meta,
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
  truncated: boolean,
  ctx: CliClaimCtx,
): boolean {
  if (manifest.status !== "running" || truncated) return false;
  if (!manifestMatchesCliPointer(manifest, pointer)) return false;
  if (pointer.targetHash !== ctx.targetHash || pointer.ownerKey !== ctx.owner.key) return false;
  if (pointer.sessionId !== ctx.sessionId || pointer.evidence !== ctx.wantEvidence) return false;
  const manifestEvidence = manifest.evidenceVersion === EVIDENCE_VERSION;
  if (manifestEvidence !== ctx.wantEvidence) return false;
  return isCliRunPointerAlive(pointer, ctx.now.getTime());
}

/**
 * Refresh `lastUsedAt` under the run's journal lock after confirming the
 * manifest is still `running`, so a delayed refresh can never overwrite a
 * concurrent rotation that already finalized this run.
 */
async function refreshPointerLastUsed(
  ctx: CliClaimCtx,
  run: RunHandle,
  pointer: CliRunPointer,
  raw: string,
): Promise<boolean> {
  return withBoundRunDir(run.binding, (runDir) =>
    withJournalLock(runDir, async () => {
      const manifestRaw = await readRegularFileIn(runDir, "manifest.json").catch(
        () => undefined,
      );
      if (manifestRaw === undefined) return false;
      const latest = JSON.parse(manifestRaw) as RunManifest;
      if (latest.status !== "running") return false;
      const current = await readRegularFileIn(ctx.root, ctx.pointerName).catch(
        () => undefined,
      );
      if (current !== raw) return false;
      const updated: CliRunPointer = {
        ...pointer,
        lastUsedAt: ctx.now.toISOString(),
        idleTtlMs: ctx.idleTtlMs,
      };
      await ctx.root.writeFileAtomic(
        ctx.pointerName,
        `${JSON.stringify(updated)}\n`,
      );
      return true;
    }),
  ).catch(() => false);
}

async function stepPublishedCliPointer(
  ctx: CliClaimCtx,
  pointer: CliRunPointer,
  raw: string,
): Promise<
  | { kind: "adopted"; result: BeginCliRunResult }
  | { kind: "retry" }
  | { kind: "wait" }
> {
  const state = await readRunStateIn(ctx.root, pointer.runId);
  if (state.kind === "transient-error") return { kind: "wait" };
  if (state.kind === "ok" && pointerMatchesRequest(pointer, state.manifest, state.truncated, ctx)) {
    const run = await adoptRunIn(ctx.root, pointer.runId, state.manifest);
    const refreshed = await refreshPointerLastUsed(ctx, run, pointer, raw);
    if (!refreshed) return { kind: "retry" };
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
    state.kind === "ok" &&
    pointer.targetHash === ctx.targetHash &&
    pointer.ownerKey === ctx.owner.key
  ) {
    const outcome = await finalizeRunIn(
      ctx.root,
      ctx.pointerName,
      raw,
      pointer,
      state.manifest,
      "completed",
    );
    if (outcome.kind === "keep-pointer") return { kind: "wait" };
    if (outcome.kind === "finalized") ctx.finalizedExpired.push(outcome.run);
  }
  await unlinkIfMatchesIn(ctx.root, ctx.pointerName, raw);
  return { kind: "retry" };
}

async function handleExistingCliPointer(
  ctx: CliClaimCtx,
  attempt: number,
): Promise<
  | { kind: "adopted"; result: BeginCliRunResult }
  | { kind: "retry" }
  | { kind: "wait" }
> {
  const raw = await readRegularFileIn(ctx.root, ctx.pointerName);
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
  return stepPublishedCliPointer(ctx, pointer, raw);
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
    `Failed to acquire a CLI run within ${CLAIM_TOTAL_DEADLINE_MS}ms`,
  );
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
        entry.name.startsWith(CLI_RUN_POINTER_PREFIX) &&
        entry.name.endsWith(".json"),
    )
    .map((entry) => entry.name);
}

async function reapOneCliPointerIn(
  root: DirHandle,
  name: string,
  nowMs: number,
): Promise<RunHandle | undefined> {
  const raw = await readRegularFileIn(root, name).catch(() => undefined);
  if (raw === undefined) return undefined;
  const pointer = parseCliRunPointer(raw);
  if (pointer === undefined || isCliRunPointerAlive(pointer, nowMs)) return undefined;
  const state = await readRunStateIn(root, pointer.runId);
  if (state.kind === "transient-error") return undefined;
  let finalized: RunHandle | undefined;
  if (state.kind === "ok") {
    const outcome = await finalizeRunIn(root, name, raw, pointer, state.manifest, "completed");
    if (outcome.kind === "keep-pointer") return undefined;
    if (outcome.kind === "finalized") finalized = outcome.run;
  }
  await unlinkIfMatchesIn(root, name, raw).catch(() => {});
  return finalized;
}

/**
 * Opportunistically finalize any expired or dead-owner CLI pointers in `root`
 * so session-less runs from finished agents do not remain `running` forever.
 */
async function reapExpiredCliRunsIn(
  root: DirHandle,
  nowMs: number,
  skipPointerName?: string,
): Promise<RunHandle[]> {
  const names = await listCliPointerNames(root);
  const finalized: RunHandle[] = [];
  for (const name of names) {
    if (name === skipPointerName) continue;
    const run = await reapOneCliPointerIn(root, name, nowMs);
    if (run !== undefined) finalized.push(run);
  }
  return finalized;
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
  const targetHash = canonicalTargetHash(opts.target);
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

  return withRunsRootDir(projectDir, env, async (root) => {
    const pointerName = cliPointerName(targetHash, owner.key);
    const reaped = await reapExpiredCliRunsIn(root, now.getTime(), pointerName);
    const claimPid = process.pid;
    return acquireCliRunIn({
      projectDir,
      env,
      root,
      pointerName,
      targetHash,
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
      finalizedExpired: reaped,
    });
  });
}

function cliEntryActiveForSession(
  raw: string,
  sessionId: string,
  nowMs: number,
): boolean {
  if (raw.trim() === "") return true;
  const claim = parseCliRunClaim(raw);
  if (claim !== undefined) {
    return claim.sessionId === sessionId && identityIsAlive(claim.ownerPid, claim.ownerStartTicks);
  }
  const pointer = parseCliRunPointer(raw);
  if (pointer === undefined) return true;
  return pointer.sessionId === sessionId && isCliRunPointerAlive(pointer, nowMs);
}

/** @internal Check whether any live CLI pointer or claim still references this session. */
export async function hasActiveCliRunForSessionIn(
  root: DirHandle,
  sessionId: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const names = await listCliPointerNames(root);
  for (const name of names) {
    let raw: string | undefined;
    try {
      raw = await readRegularFileIn(root, name);
    } catch {
      return true;
    }
    if (raw !== undefined && cliEntryActiveForSession(raw, sessionId, nowMs)) {
      return true;
    }
  }
  return false;
}

async function finalizeOneSessionCliPointerIn(
  root: DirHandle,
  name: string,
  sessionId: string,
  status: RunStatus,
): Promise<RunHandle | undefined> {
  const raw = await readRegularFileIn(root, name).catch(() => undefined);
  if (raw === undefined) return undefined;
  const pointer = parseCliRunPointer(raw);
  if (pointer === undefined || pointer.sessionId !== sessionId) return undefined;
  const state = await readRunStateIn(root, pointer.runId);
  if (state.kind === "transient-error") return undefined;
  let finalized: RunHandle | undefined;
  if (state.kind === "ok") {
    const outcome = await finalizeRunIn(root, name, raw, pointer, state.manifest, status);
    if (outcome.kind === "keep-pointer") return undefined;
    if (outcome.kind === "finalized") finalized = outcome.run;
  }
  await unlinkIfMatchesIn(root, name, raw).catch(() => {});
  return finalized;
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
      const run = await finalizeOneSessionCliPointerIn(root, name, sessionId, status);
      if (run !== undefined) finalized.push(run);
    }
    return finalized;
  });
}
