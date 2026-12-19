import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  processIdentityMatches,
  readProcessIdentity,
  sessionDataDir,
  startDaemon,
  stopOwnedDaemonGroup,
  stopProcessGroupVerified,
  type EnvLike,
} from "@pickforge/lab-core";
import {
  ANDROID_DAEMON_SOCKET_NAME,
  callAndroidDaemonSocket,
  isAndroidDaemonDisabled,
} from "./daemon.js";
import { findOnPath } from "./util.js";

export const ANDROID_DAEMON_STATE_NAME = "android-daemon.json";
const DAEMON_START_TIMEOUT_MS = 4_000;
const DAEMON_POLL_INTERVAL_MS = 50;

export interface AndroidDaemonProcessHandle {
  pid: number;
  startTicks: number;
  socketPath: string;
}

export interface StartAndroidDaemonOptions {
  sessionId: string;
  serial: string;
  env?: EnvLike;
  registryEnv?: EnvLike;
  sdk?: string | null;
  ownerPid?: number;
  ownerStartTicks?: number;
  cliEntry?: string;
}

interface PersistedDaemonState {
  pid: number;
  startTicks: number;
  socketPath: string;
}

function isCliScriptPath(candidate: string | undefined): candidate is string {
  if (candidate === undefined || candidate.length === 0) return false;
  const base = path.basename(candidate);
  const looksLikeCli =
    base === "brontes-lab" ||
    base === "pickforge-lab" ||
    (base === "index.js" && candidate.includes(`${path.sep}cli${path.sep}dist${path.sep}`));
  return looksLikeCli && fs.existsSync(candidate);
}

function resolveAndroidDaemonCommand(
  opts: StartAndroidDaemonOptions,
  env: EnvLike,
): { binary: string; prefixArgs: string[] } | undefined {
  if (opts.cliEntry !== undefined && fs.existsSync(opts.cliEntry)) {
    return { binary: process.execPath, prefixArgs: [opts.cliEntry] };
  }
  const argvEntry = process.argv[1];
  if (isCliScriptPath(argvEntry)) {
    return { binary: process.execPath, prefixArgs: [argvEntry] };
  }
  const onPath = findOnPath("brontes-lab", env) ?? findOnPath("pickforge-lab", env);
  if (onPath !== null) {
    return { binary: onPath, prefixArgs: [] };
  }
  return undefined;
}

function daemonStatePath(socketDir: string): string {
  return path.join(socketDir, ANDROID_DAEMON_STATE_NAME);
}

function parsePersistedDaemonState(raw: string): PersistedDaemonState | undefined {
  const parsed = JSON.parse(raw) as Partial<PersistedDaemonState>;
  const validPid = typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0;
  const validTicks =
    typeof parsed.startTicks === "number" && Number.isInteger(parsed.startTicks) && parsed.startTicks >= 0;
  if (!validPid || !validTicks || typeof parsed.socketPath !== "string") return undefined;
  return { pid: parsed.pid!, startTicks: parsed.startTicks!, socketPath: parsed.socketPath };
}

async function readPersistedDaemonState(socketDir: string): Promise<PersistedDaemonState | undefined> {
  try {
    return parsePersistedDaemonState(await fs.promises.readFile(daemonStatePath(socketDir), "utf8"));
  } catch {
    return undefined;
  }
}

function buildAndroidDaemonArgs(prefixArgs: readonly string[], opts: StartAndroidDaemonOptions): string[] {
  const args = [
    ...prefixArgs,
    "internal",
    "android-daemon",
    "--session",
    opts.sessionId,
    "--serial",
    opts.serial,
  ];
  if (opts.ownerPid !== undefined && opts.ownerStartTicks !== undefined) {
    args.push("--owner-pid", String(opts.ownerPid), "--owner-start-ticks", String(opts.ownerStartTicks));
  }
  if (opts.sdk !== undefined && opts.sdk !== null && opts.sdk.length > 0) {
    args.push("--sdk", opts.sdk);
  }
  return args;
}

async function waitForAndroidDaemonReady(
  pid: number,
  socketDir: string,
  socketPath: string,
): Promise<PersistedDaemonState | undefined> {
  const identity = readProcessIdentity(pid);
  if (identity === undefined) return undefined;
  const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!processIdentityMatches(identity)) return undefined;
    const res = await callAndroidDaemonSocket(socketDir, { op: "ping" }, { timeoutMs: 250 });
    if (res.status === "ok" && res.response.ok) {
      const state: PersistedDaemonState = {
        pid: identity.pid,
        startTicks: identity.startTicks,
        socketPath,
      };
      await fs.promises.writeFile(daemonStatePath(socketDir), JSON.stringify(state), { mode: 0o600 });
      return state;
    }
    await delay(DAEMON_POLL_INTERVAL_MS);
  }
  return undefined;
}

/**
 * Spawn the detached per-session Android resident daemon (`internal android-daemon`)
 * and wait until its private Unix socket answers `ping`.
 */
export async function startSessionAndroidDaemon(
  opts: StartAndroidDaemonOptions,
): Promise<AndroidDaemonProcessHandle | undefined> {
  const env = opts.env ?? process.env;
  const registryEnv = opts.registryEnv ?? env;
  if (isAndroidDaemonDisabled(env) || isAndroidDaemonDisabled(registryEnv)) return undefined;
  const cmd = resolveAndroidDaemonCommand(opts, env);
  if (cmd === undefined) return undefined;

  const socketDir = sessionDataDir(opts.sessionId, registryEnv);
  await fs.promises.mkdir(socketDir, { recursive: true, mode: 0o700 });
  const socketPath = path.join(socketDir, ANDROID_DAEMON_SOCKET_NAME);
  const daemon = await startDaemon(cmd.binary, buildAndroidDaemonArgs(cmd.prefixArgs, opts), {
    logDir: socketDir,
    name: "android-daemon",
    env: { ...env, ...registryEnv },
    cleanEnv: false,
    owned: true,
  });
  let ready = false;
  try {
    const state = await waitForAndroidDaemonReady(daemon.pid, socketDir, socketPath);
    if (state === undefined) return undefined;
    ready = true;
    daemon.release();
    return state;
  } finally {
    if (!ready) {
      await stopOwnedDaemonGroup(daemon).catch(() => {});
    }
  }
}

/** Stop the session's Android daemon via graceful RPC, falling back to verified PID+startTicks termination. */
export async function stopSessionAndroidDaemonProcess(
  sessionId: string,
  env: EnvLike,
): Promise<void> {
  const socketDir = sessionDataDir(sessionId, env);
  const persisted = await readPersistedDaemonState(socketDir);
  await callAndroidDaemonSocket(socketDir, { op: "shutdown" }, { timeoutMs: 2_000 }).catch(() => {});
  if (persisted !== undefined && processIdentityMatches({ pid: persisted.pid, startTicks: persisted.startTicks })) {
    const stopRes = await stopProcessGroupVerified({ pid: persisted.pid, startTicks: persisted.startTicks }).catch(
      () => undefined,
    );
    const stillAlive =
      (stopRes !== undefined && stopRes.outcome !== "terminated" && stopRes.outcome !== "already-dead") ||
      processIdentityMatches({ pid: persisted.pid, startTicks: persisted.startTicks });
    if (stillAlive) {
      throw new Error(`Failed to stop Android daemon process ${persisted.pid} for session ${sessionId}`);
    }
  }
  await fs.promises.rm(daemonStatePath(socketDir), { force: true }).catch(() => {});
}
