import {
  acquireHumanLease,
  checkHumanLeaseBusy,
  HumanControlActiveError,
  listSessions,
  releaseHumanLease,
  withAgentPermit,
  type AcquireHumanLeaseOptions,
  type EnvLike,
  type HumanLease,
  type SessionRecord,
} from "@pickforge/lab-core";
import { sameAndroidDeviceSerial } from "./device-identity.js";

export interface AndroidPermitTarget {
  serial: string;
  sessionId?: string;
}

/**
 * Find any running owned session whose recorded Android serial resolves to the
 * same device as `serial` (including USB <-> wireless TLS aliasing).
 */
export async function findOwnedAndroidSessionForSerial(
  serial: string,
  env: EnvLike = process.env,
): Promise<SessionRecord | undefined> {
  const sessions = await listSessions(env).catch(() => []);
  for (const session of sessions) {
    if (session.status !== "running") continue;
    const ownedSerial = session.android?.serial;
    if (ownedSerial !== undefined && sameAndroidDeviceSerial(ownedSerial, serial)) {
      return session;
    }
  }
  return undefined;
}

/**
 * Gate any mutating Android action behind `HumanLease` / `withAgentPermit`.
 * - Session-scoped calls acquire the session's agent permit and fail closed if
 *   a human holds control through PiP or Remote Hub.
 * - Raw `serial` calls still check whether an owned running session holds that
 *   physical or virtual device (across USB/Wi-Fi aliases) and refuse when human
 *   takeover is active on that session.
 */
export async function withAndroidAgentPermit<T>(
  target: AndroidPermitTarget,
  env: EnvLike,
  fn: () => Promise<T>,
): Promise<T> {
  if (target.sessionId !== undefined) {
    return withAgentPermit(target.sessionId, env, fn);
  }
  const owned = await findOwnedAndroidSessionForSerial(target.serial, env);
  if (owned === undefined) {
    return fn();
  }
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
