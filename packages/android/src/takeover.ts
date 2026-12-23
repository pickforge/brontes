import {
  acquireHumanLease,
  checkHumanLeaseBusy,
  holdSessionUse,
  HumanControlActiveError,
  listSessions,
  releaseHumanLease,
  withAgentPermit,
  type AcquireHumanLeaseOptions,
  type EnvLike,
  type HumanLease,
  type SessionRecord,
} from "@pickforge/lab-core";
import {
  isTcpSerial,
  resolveCanonicalDeviceId,
  sameAndroidDeviceSerial,
} from "./device-identity.js";

export interface AndroidPermitTarget {
  serial: string;
  sessionId?: string;
}

/** Receives each session whose device could be the one behind a serial that cannot be verified. */
export type OnPossibleSession = (session: SessionRecord) => Promise<void>;

/**
 * A possible session is only a guess, so one that is already closing must not
 * fail a command that may target another device.
 */
export async function holdPossibleSession(id: string, env: EnvLike): Promise<() => void> {
  return holdSessionUse(id, env).catch(() => () => {});
}

async function checkPossibleSessions(
  sessions: readonly SessionRecord[],
  env: EnvLike,
  onPossible: OnPossibleSession | undefined,
): Promise<void> {
  for (const session of sessions) await onPossible?.(session);
  for (const session of sessions) {
    const busy = await checkHumanLeaseBusy(session.id, env);
    if (busy !== undefined) {
      throw new HumanControlActiveError(busy);
    }
  }
}

async function matchSerialByHardwareId(
  serial: string,
  runningAndroid: readonly SessionRecord[],
  env: EnvLike,
  onPossible: OnPossibleSession | undefined,
): Promise<SessionRecord | undefined> {
  const candidateId = await resolveCanonicalDeviceId({ serial, env, probeHardware: true });
  if (!candidateId.startsWith("hw:")) {
    // Fail closed when a TCP alias (incoming or owned) cannot be verified while a lease is active.
    await checkPossibleSessions(runningAndroid, env, onPossible);
    return undefined;
  }
  const unverifiedOwned: SessionRecord[] = [];
  for (const session of runningAndroid) {
    const ownedSerial = session.android?.serial;
    if (ownedSerial === undefined) continue;
    const ownedId = await resolveCanonicalDeviceId({
      serial: ownedSerial,
      env,
      probeHardware: true,
    });
    if (ownedId === candidateId) return session;
    if (!ownedId.startsWith("hw:")) {
      unverifiedOwned.push(session);
    }
  }
  await checkPossibleSessions(unverifiedOwned, env, onPossible);
  return undefined;
}

/**
 * Find any running owned session whose recorded Android serial resolves to the
 * same physical/virtual device as `serial` (including USB <-> wireless TLS and
 * TCP `ip:port` aliasing in either direction). Propagates registry lookup
 * errors to fail closed.
 */
export async function findOwnedAndroidSessionForSerial(
  serial: string,
  env: EnvLike = process.env,
  onPossible?: OnPossibleSession,
): Promise<SessionRecord | undefined> {
  const sessions = await listSessions(env);
  const runningAndroid: SessionRecord[] = [];
  for (const session of sessions) {
    if (session.status !== "running") continue;
    const ownedSerial = session.android?.serial;
    if (ownedSerial === undefined) continue;
    if (sameAndroidDeviceSerial(ownedSerial, serial)) {
      return session;
    }
    runningAndroid.push(session);
  }
  const hasTcpAliasCandidate =
    isTcpSerial(serial) ||
    runningAndroid.some((s) => s.android?.serial !== undefined && isTcpSerial(s.android.serial));
  if (runningAndroid.length > 0 && hasTcpAliasCandidate) {
    return matchSerialByHardwareId(serial, runningAndroid, env, onPossible);
  }
  return undefined;
}

/**
 * Check if any running Android session currently holds an active HumanLease.
 * Used for targetless raw ADB commands (`android_run_adb` with no serial/session).
 */
export async function assertNoRunningAndroidHumanLease(env: EnvLike = process.env): Promise<void> {
  const sessions = await listSessions(env);
  for (const session of sessions) {
    if (session.status !== "running" || session.android === undefined) continue;
    const busy = await checkHumanLeaseBusy(session.id, env);
    if (busy !== undefined) {
      throw new HumanControlActiveError(busy);
    }
  }
}

/**
 * Gate any Android operation behind `HumanLease` / `withAgentPermit`.
 * - Session-scoped calls acquire the session's agent permit and fail closed if
 *   a human holds control through PiP or Remote Hub.
 * - Raw `serial` calls resolve canonical ownership across USB, wireless TLS,
 *   and TCP aliases and fail closed whenever an owned session is under human control.
 */
export async function withAndroidAgentPermit<T>(
  target: AndroidPermitTarget,
  env: EnvLike,
  fn: () => Promise<T>,
): Promise<T> {
  if (target.sessionId !== undefined) {
    return withAgentPermit(target.sessionId, env, fn);
  }
  const releases: Array<() => void> = [];
  try {
    const owned = await findOwnedAndroidSessionForSerial(target.serial, env, async ({ id }) => {
      releases.push(await holdPossibleSession(id, env));
    });
    return await (owned === undefined ? fn() : withOwnedSession(owned, env, fn));
  } finally {
    for (const release of releases) release();
  }
}

async function withOwnedSession<T>(owned: SessionRecord, env: EnvLike, fn: () => Promise<T>): Promise<T> {
  const busy = await checkHumanLeaseBusy(owned.id, env);
  if (busy !== undefined) {
    throw new HumanControlActiveError(busy);
  }
  return withAgentPermit(owned.id, env, fn);
}

export interface AndroidHumanTakeoverHandle {
  sessionId: string;
  lease: HumanLease;
}

/** Acquire exclusive human control over an Android session (viewer or Remote Hub). */
export async function startAndroidHumanTakeover(
  sessionId: string,
  env: EnvLike = process.env,
  opts: AcquireHumanLeaseOptions = {},
): Promise<AndroidHumanTakeoverHandle> {
  const lease = await acquireHumanLease(sessionId, env, {
    inputTransport: opts.inputTransport ?? "viewer",
    ...(opts.ttlMs === undefined ? {} : { ttlMs: opts.ttlMs }),
    ...(opts.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: opts.drainTimeoutMs }),
  });
  return { sessionId, lease };
}

/** Release exclusive human control over an Android session. */
export async function endAndroidHumanTakeover(
  handle: AndroidHumanTakeoverHandle,
  env: EnvLike = process.env,
): Promise<void> {
  await releaseHumanLease(handle.sessionId, handle.lease.leaseId, env);
}
