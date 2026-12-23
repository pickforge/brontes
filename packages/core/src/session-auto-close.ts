import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadGlobalConfig } from "./config.js";
import type { EnvLike } from "./env-compat.js";
import { DirHandle, withDirHandle } from "./dir-handle.js";
import { identityIsAlive, readProcessIdentity, type ProcessIdentity } from "./proc.js";
import { sessionDataDir } from "./session.js";
import { detectSessionOwners, type SessionOwner } from "./session-owner.js";

/**
 * Append-only state of automatic closing. The `.log` name makes teardown keep it
 * and `session prune` delete it, in every version. Its mtime is the last use.
 * A session without this file is never closed automatically.
 */
export const AUTO_CLOSE_LOG = "auto-close.log";
export const DEFAULT_SESSION_IDLE_MINUTES = 60;
const NOTE_INTERVAL_MS = 15_000;
const HOLD_INTERVAL_MS = 20_000;
/** A watcher that is still booting on a busy host exits right after it starts. */
const WATCHER_EXIT_TIMEOUT_MS = 10_000;

export type AutoCloseMode = "auto" | "keep";

export interface AutoCloseState {
  mode: AutoCloseMode;
  idleMs: number;
  owners: SessionOwner[];
  watcher?: ProcessIdentity;
  lastUsedAt: number;
}

type AutoCloseEvent =
  | { event: "policy"; mode: AutoCloseMode; idleMs: number }
  | { event: "owner"; owner: SessionOwner }
  | { event: "watcher"; pid: number; startTicks: number }
  | { event: "closing" | "close-failed"; detail: string };

function logPath(id: string, env: EnvLike): string {
  return path.join(sessionDataDir(id, env), AUTO_CLOSE_LOG);
}

/** Undefined when the session has no log. */
async function withLog<T>(
  id: string, env: EnvLike, flags: number, action: (file: fs.promises.FileHandle) => Promise<T>,
): Promise<T | undefined> {
  const dir = sessionDataDir(id, env);
  if (!fs.existsSync(dir)) return undefined;
  return withDirHandle(DirHandle.open(dir), async (handle) => {
    if ((flags & fs.constants.O_CREAT) === 0 && await handle.lstatChild(AUTO_CLOSE_LOG) === undefined) return undefined;
    const file = await handle.openFile(AUTO_CLOSE_LOG, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    try {
      if (!(await file.stat()).isFile()) throw new Error(`${logPath(id, env)} is not a regular file`);
      return await action(file);
    } finally {
      await file.close();
    }
  });
}

export async function appendAutoCloseEvent(id: string, event: AutoCloseEvent, env: EnvLike): Promise<void> {
  const { O_WRONLY, O_APPEND, O_CREAT } = fs.constants;
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;
  await withLog(id, env, O_WRONLY | O_APPEND | (event.event === "policy" ? O_CREAT : 0), (file) => file.appendFile(line));
}

const isPositive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

/** False for anything this version does not understand. */
function applyEvent(state: AutoCloseState, event: AutoCloseEvent): boolean {
  if (event.event === "policy") {
    if ((event.mode !== "auto" && event.mode !== "keep") || !isPositive(event.idleMs)) return false;
    state.mode = event.mode;
    state.idleMs = event.idleMs;
  } else if (event.event === "owner") {
    if (typeof event.owner?.kind !== "string") return false;
    state.owners.push(event.owner);
  } else if (event.event === "watcher") {
    state.watcher = { pid: event.pid, startTicks: event.startTicks };
    return isPositive(event.pid) && isPositive(event.startTicks);
  }
  return true;
}

function appliedLine(state: AutoCloseState, line: string): boolean {
  try {
    return applyEvent(state, JSON.parse(line) as AutoCloseEvent);
  } catch {
    return false;
  }
}

/** A detached command of a thread that already proved itself adds no doubt. */
function withoutConfirmed(owners: SessionOwner[]): SessionOwner[] {
  const confirmed = new Set(owners.flatMap((owner) => owner.kind === "t3-thread" && !owner.unverified ? [owner.id] : []));
  return owners.filter((owner) => owner.kind !== "t3-thread" || !owner.unverified || !confirmed.has(owner.id));
}

/** Undefined when the session does not take part. An unreadable line keeps the session open. */
export async function readAutoCloseState(id: string, env: EnvLike = process.env): Promise<AutoCloseState | undefined> {
  return withLog(id, env, fs.constants.O_RDONLY, async (file) => {
    const { mtimeMs } = await file.stat();
    const state: AutoCloseState = { mode: "keep", idleMs: 0, owners: [], lastUsedAt: mtimeMs };
    for (const line of (await file.readFile("utf8")).split("\n").filter(Boolean)) {
      if (!appliedLine(state, line)) state.owners.push({ kind: "unknown" });
    }
    state.owners = withoutConfirmed(state.owners);
    return state;
  });
}

const lastNoted = new Map<string, number>();

/** Records use without claiming ownership, for viewers and daemons. */
export async function touchSessionUse(id: string, env: EnvLike = process.env): Promise<void> {
  const file = logPath(id, env);
  if (Date.now() - (lastNoted.get(file) ?? 0) < NOTE_INTERVAL_MS) return;
  await withLog(id, env, fs.constants.O_WRONLY, async (log) => {
    const now = new Date();
    await log.utimes(now, now);
  });
  lastNoted.set(file, Date.now());
}

/**
 * Records that this process uses the session, and that its owner must end
 * before the session closes. Rejects when it cannot, because the session could
 * then close while that owner still works.
 */
export async function noteSessionUse(id: string, env: EnvLike = process.env): Promise<void> {
  if (Date.now() - (lastNoted.get(logPath(id, env)) ?? 0) < NOTE_INTERVAL_MS) return;
  // The touch below also remembers that a session has no log.
  const state = await readAutoCloseState(id, env);
  if (state?.mode === "auto") await addOwners(id, state, env);
  await touchSessionUse(id, env);
}

/** Notes use for as long as this process runs. Only for one-shot commands. */
export async function holdSessionUse(id: string, env: EnvLike = process.env): Promise<void> {
  await noteSessionUse(id, env);
  setInterval(() => void touchSessionUse(id, env).catch(() => {}), HOLD_INTERVAL_MS).unref();
}

async function addOwners(id: string, state: AutoCloseState | undefined, env: EnvLike): Promise<void> {
  const known = new Set(state?.owners.map((owner) => JSON.stringify(owner)));
  for (const owner of detectSessionOwners(env)) {
    if (!known.has(JSON.stringify(owner))) await appendAutoCloseEvent(id, { event: "owner", owner }, env);
  }
}

/** Only the user-owned global config decides, never a repository's. Rejects an invalid one. */
export async function loadAutoClosePolicy(env: EnvLike): Promise<{ enabled: boolean; idleMs: number }> {
  const { autoClose, idleMinutes = DEFAULT_SESSION_IDLE_MINUTES } = (await loadGlobalConfig(env)).session ?? {};
  if (autoClose !== undefined && typeof autoClose !== "boolean") {
    throw new Error("Invalid session.autoClose: expected true or false");
  }
  if (!Number.isSafeInteger(idleMinutes) || idleMinutes < 1) {
    throw new Error("Invalid session.idleMinutes: expected a positive integer");
  }
  return { enabled: autoClose !== false, idleMs: idleMinutes * 60_000 };
}

/** Sets the mode and, for "auto", claims ownership for the caller. Returns the mode in effect. */
export async function setAutoCloseMode(
  id: string, mode: AutoCloseMode, env: EnvLike = process.env,
): Promise<AutoCloseMode | "off"> {
  const { enabled, idleMs } = await loadAutoClosePolicy(env);
  if (mode === "auto" && !enabled) return "off";
  lastNoted.delete(logPath(id, env));
  await fs.promises.mkdir(sessionDataDir(id, env), { recursive: true, mode: 0o700 });
  const state = await readAutoCloseState(id, env);
  // The owner goes first, so a watcher never sees an open session without one.
  await appendAutoCloseEvent(id, { event: "policy", mode: "keep", idleMs }, env);
  if (mode === "keep") return mode;
  await addOwners(id, state, env);
  await appendAutoCloseEvent(id, { event: "policy", mode, idleMs }, env);
  return mode;
}

/**
 * The starter records the watcher, so a destroy or another create that runs
 * before the watcher has booted already knows it. The last recorded one watches.
 */
export async function recordAutoCloseWatcher(id: string, pid: number, env: EnvLike): Promise<void> {
  const watcher = readProcessIdentity(pid);
  if (watcher !== undefined) await appendAutoCloseEvent(id, { event: "watcher", ...watcher }, env);
}

export function autoCloseWatcherAlive(state: AutoCloseState): boolean {
  return state.watcher !== undefined && identityIsAlive(state.watcher.pid, state.watcher.startTicks);
}

/**
 * Waits for the watcher of a destroyed session to see that the record is gone.
 * Nothing signals it, so a reused pid is never at risk.
 */
export async function awaitAutoCloseWatcherExit(id: string, env: EnvLike): Promise<void> {
  const state = await readAutoCloseState(id, env);
  // The watcher waits for the destroy that it started itself.
  if (state === undefined || state.watcher?.pid === process.ppid || state.watcher?.pid === process.pid) return;
  const deadline = Date.now() + WATCHER_EXIT_TIMEOUT_MS;
  while (autoCloseWatcherAlive(state) && Date.now() < deadline) await delay(20);
}

/** What `session status` reports. A session without state is "off". */
export async function autoCloseStatus(id: string, env: EnvLike = process.env): Promise<Record<string, unknown>> {
  const state = await readAutoCloseState(id, env).catch(() => undefined);
  if (state === undefined) return { mode: "off" };
  if (state.mode === "keep") return { mode: "keep" };
  return {
    mode: state.mode,
    idleMinutes: state.idleMs / 60_000,
    lastUsedAt: new Date(state.lastUsedAt).toISOString(),
    watching: autoCloseWatcherAlive(state),
    owners: state.owners,
  };
}
