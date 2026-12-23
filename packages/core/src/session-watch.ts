import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  appendAutoCloseEvent,
  readAutoCloseState,
  type AutoCloseState,
} from "./session-auto-close.js";
import { readProcessIdentity } from "./proc.js";
import type { EnvLike } from "./env-compat.js";
import { listLearnSessions } from "./learn-store.js";
import { getSession, sessionDataDir, type SessionRecord } from "./session.js";
import { sessionOwnerEnded, type SessionOwner } from "./session-owner.js";
import { AGENT_PERMITS_DIR, checkHumanLeaseBusy, closeUnusedSessionInput, hasLiveAgentPermit, isHumanLeaseStale, readHumanLeaseRaw } from "./takeover.js";

/** Used only when the record cannot be watched. */
const GONE_POLL_MS = 2_000;
/** How long the starter can take to record this process. */
const CLAIM_TIMEOUT_MS = 10_000;

export interface SessionWatchRuntime {
  /** Runs the normal `session destroy`. Rejects when it fails. */
  destroy(id: string): Promise<void>;
  /** Uses that core cannot see, such as a recording or an open viewer. */
  inUse(record: SessionRecord): Promise<boolean>;
  ownerEnded?(owner: SessionOwner): Promise<boolean>;
}

export type SessionWatchOutcome = "closed" | "gone" | "released";

/** Waits until the record is replaced or removed, or for `ms`. */
async function recordChange(id: string, env: EnvLike, ms: number): Promise<void> {
  const stop = new AbortController();
  let waitMs = Math.min(ms, GONE_POLL_MS);
  try {
    fs.watch(`${sessionDataDir(id, env)}.json`, { signal: stop.signal }, () => stop.abort()).on("error", () => stop.abort());
    waitMs = ms;
  } catch {
    // The record is gone or this host has no watches left.
  }
  try {
    // It can have gone just before the watch started.
    if (await getSession(id, env) !== undefined) {
      await delay(waitMs, undefined, { signal: stop.signal }).catch(() => {});
    }
  } finally {
    stop.abort();
  }
}

async function isRecordedWatcher(id: string, env: EnvLike): Promise<boolean> {
  const self = readProcessIdentity(process.pid);
  const state = await readAutoCloseState(id, env);
  return self !== undefined && state?.watcher?.pid === self.pid && state.watcher.startTicks === self.startTicks;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function modifiedAt(target: string): number {
  try {
    return fs.statSync(target).mtimeMs;
  } catch {
    return 0;
  }
}

/** Every permit changes the permits directory, including one from an older version. */
function lastUse(record: SessionRecord, state: AutoCloseState, env: EnvLike): number {
  const dir = sessionDataDir(record.id, env);
  return Math.max(state.lastUsedAt, modifiedAt(path.join(dir, AGENT_PERMITS_DIR)), modifiedAt(`${dir}.json`));
}

async function humanMayControl(id: string, env: EnvLike): Promise<boolean> {
  const snapshot = await readHumanLeaseRaw(id, env);
  if (snapshot === undefined) return false;
  return snapshot.lease === undefined || !isHumanLeaseStale(snapshot.lease) ||
    await checkHumanLeaseBusy(id, env) !== undefined;
}

async function isDemonstrating(id: string, env: EnvLike): Promise<boolean> {
  return (await listLearnSessions(env)).some((demo) =>
    demo.sourceSessionId === id && (demo.status === "recording" || demo.status === "paused"));
}

/** A failed check counts as use. */
async function isInUse(record: SessionRecord, runtime: SessionWatchRuntime, env: EnvLike): Promise<boolean> {
  const checks = [hasLiveAgentPermit, humanMayControl, () => runtime.inUse(record)];
  try {
    for (const check of checks) {
      if (await check(record.id, env)) return true;
    }
    return record.status === "starting";
  } catch {
    return true;
  }
}

async function allEnded(owners: SessionOwner[], runtime: SessionWatchRuntime, env: EnvLike): Promise<boolean> {
  const ended = runtime.ownerEnded ?? ((owner) => sessionOwnerEnded(owner, env));
  // A T3 Code query starts a process, so the owners that are free to check go first.
  const cheapFirst = [...owners].sort((a, b) => Number(a.kind === "t3-thread") - Number(b.kind === "t3-thread"));
  for (const owner of cheapFirst) {
    if (!await ended(owner)) return false;
  }
  return owners.length > 0;
}

function describeOwner(owner: SessionOwner): string {
  if (owner.kind === "t3-thread") return `T3 thread ${owner.id}`;
  return owner.kind === "process" ? `${owner.name} (pid ${owner.pid})` : "unknown";
}

/** The owner checks can take a while, so anything that started meanwhile wins. */
async function closeIfStillIdle(
  record: SessionRecord, state: AutoCloseState, usedAt: number, runtime: SessionWatchRuntime, env: EnvLike,
): Promise<boolean> {
  const { id } = record;
  const closed = await closeUnusedSessionInput(id, env, async () =>
    !await isInUse(record, runtime, env) && !await isDemonstrating(id, env) && lastUse(record, state, env) <= usedAt &&
    JSON.stringify(await readAutoCloseState(id, env)) === JSON.stringify(state));
  // An explicit destroy can have finished while this waited for the lock.
  if (!closed || await getSession(id, env) === undefined) return false;
  const idleMinutes = Math.round((Date.now() - usedAt) / 60_000);
  await appendAutoCloseEvent(id, {
    event: "closing", detail: `idle for ${idleMinutes} min; ended: ${state.owners.map(describeOwner).join(", ")}`,
  }, env);
  try {
    await runtime.destroy(id);
    return true;
  } catch (error) {
    // The event counts as use, so the next attempt waits for the idle time again.
    const detail = error instanceof Error ? error.message : String(error);
    await appendAutoCloseEvent(id, { event: "close-failed", detail }, env);
    return false;
  }
}

/**
 * Closes one session after all its owners have ended and nothing has used it for
 * the idle time. Two owner checks must agree, so a thread that is reopened or a
 * query that is wrong once does not close it. Runs in its own process for the
 * life of the session, because no other process is certain to outlive the agent.
 */
export async function watchSession(
  id: string, runtime: SessionWatchRuntime, env: EnvLike = process.env,
): Promise<SessionWatchOutcome> {
  const claimBy = Date.now() + CLAIM_TIMEOUT_MS;
  while (!await isRecordedWatcher(id, env)) {
    if (Date.now() >= claimBy || await getSession(id, env) === undefined) return "released";
    await delay(50);
  }
  let lastBusyAt = 0;
  let endedAt: number | undefined;
  let nextOwnerCheckAt = 0;
  let nextPollAt = 0;

  const evaluate = async (record: SessionRecord): Promise<SessionWatchOutcome | undefined> => {
    const state = await readAutoCloseState(id, env);
    if (state?.mode !== "auto" || !await isRecordedWatcher(id, env)) return "released";
    const { idleMs } = state;
    nextPollAt = Date.now() + clamp(idleMs / 60, 1_000, 30_000);
    if (await isInUse(record, runtime, env)) lastBusyAt = Date.now();
    const usedAt = Math.max(lastBusyAt, lastUse(record, state, env));
    if (Date.now() - usedAt < idleMs) {
      endedAt = undefined;
      nextOwnerCheckAt = 0;
      return undefined;
    }
    if (Date.now() < nextOwnerCheckAt) return undefined;
    if (!await allEnded(state.owners, runtime, env)) {
      endedAt = undefined;
      nextOwnerCheckAt = Date.now() + clamp(idleMs / 4, 1_000, 900_000);
      return undefined;
    }
    if (endedAt === undefined) {
      endedAt = Date.now();
      nextOwnerCheckAt = endedAt + clamp(idleMs / 6, 1_000, 600_000);
      return undefined;
    }
    if (await closeIfStillIdle(record, state, usedAt, runtime, env)) return "closed";
    // Something claimed the session, so the idle time starts again.
    lastBusyAt = Date.now();
    return undefined;
  };

  for (;;) {
    try {
      const record = await getSession(id, env);
      if (record === undefined) return "gone";
      const outcome = Date.now() < nextPollAt ? undefined : await evaluate(record);
      if (outcome !== undefined) return outcome;
    } catch {
      // Unreadable state is no reason to close. Check again later.
      nextPollAt = Date.now() + 30_000;
      endedAt = undefined;
    }
    await recordChange(id, env, Math.max(nextPollAt - Date.now(), 100)).catch(() => delay(GONE_POLL_MS));
  }
}
