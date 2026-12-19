import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  DirHandle,
  getSession,
  processIdentityMatches,
  readPickforgeEnv,
  readProcessIdentity,
  sessionDataDir,
  startDaemon,
  stopOwnedDaemonGroup,
  stopProcessGroupVerified,
  type DesktopSessionInfo,
  type EnvLike,
} from "@pickforge/lab-core";
import { desktopRuntimeLayout } from "./runtime.js";
import { findOnPath, sleep } from "./util.js";

/**
 * Client and lifecycle manager for the persistent per-session Rust X11 daemon
 * (`brontes-viewer --daemon`, #631). Keeps one MIT-SHM + XDamage + XTEST/XKB
 * connection open per session over a mode `0600` Unix socket so desktop input,
 * screenshots, window queries, and event-driven `waitStable` skip per-action
 * subprocess spawns.
 */

export const X11_DAEMON_SOCKET_NAME = "x11-daemon.sock";

const DAEMON_START_TIMEOUT_MS = 2_000;
const DAEMON_POLL_INTERVAL_MS = 25;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const PROBE_TIMEOUT_MS = 1_500;

const daemonCapabilityCache = new Map<string, boolean>();

export interface X11DaemonHandle {
  pid: number;
  startTimeTicks: number;
  socketPath: string;
}

export interface StartX11DaemonOptions {
  display: string;
  xvfbPid: number;
  xvfbStartTimeTicks: number;
  runtimeDir: string;
  logDir: string;
  env?: EnvLike;
}

export interface X11DaemonRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface X11DaemonWindow {
  id: string;
  name: string;
}

export interface X11DaemonResponse {
  ok: boolean;
  error?: string;
  code?: string;
  width?: number;
  height?: number;
  usesShm?: boolean;
  damageSeq?: number;
  dirtyTiles?: number;
  tileSize?: number;
  digest?: string;
  pngBase64?: string;
  jpegBase64?: string;
  frameWidth?: number;
  frameHeight?: number;
  unchanged?: boolean;
  windows?: X11DaemonWindow[];
  reason?: "stable" | "changed" | "timeout";
  elapsedMs?: number;
  samples?: number;
  damageEvents?: number;
  quietMs?: number;
}

/**
 * Distinguishes a pre-write unavailability (safe to fall back to xdotool/maim)
 * from a post-write timeout, disconnect, or abort where the daemon may already
 * have executed the input and callers must not replay it.
 */
export type X11DaemonCallResult =
  | { status: "ok"; response: X11DaemonResponse }
  | { status: "unavailable" }
  | { status: "unknown"; reason: string };

export type X11DaemonRequest =
  | { op: "ping" }
  | { op: "size" }
  | { op: "windows" }
  | { op: "digest" }
  | { op: "screenshot" }
  | { op: "frameJpeg"; quality?: number; maxWidth?: number; sinceDamageSeq?: number }
  | { op: "releaseAll" }
  | {
      op: "waitStable";
      stableMs: number;
      timeoutMs: number;
      priorQuietMs?: number;
      priorDamageSeq?: number;
    }
  | { op: "waitChanged"; baselineDigest: string; timeoutMs: number }
  | { op: "move"; x: number; y: number }
  | { op: "click"; x: number; y: number; button?: number }
  | { op: "doubleClick"; x: number; y: number; button?: number; intervalMs?: number }
  | { op: "scroll"; deltaX: number; deltaY: number; x?: number; y?: number }
  | {
      op: "drag";
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      button?: number;
      durationMs?: number;
    }
  | { op: "typeText"; text: string }
  | { op: "pressKey"; key: string }
  | { op: "shutdown" };

export function isX11DaemonDisabled(env: EnvLike = process.env): boolean {
  return readPickforgeEnv(env, "DISABLE_X11_DAEMON") === "1";
}

function supportsDaemonFlag(binary: string): boolean {
  let key = binary;
  try {
    const stat = fs.statSync(binary);
    key = `${binary}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return false;
  }
  const cached = daemonCapabilityCache.get(key);
  if (cached !== undefined) return cached;
  const probe = spawnSync(binary, ["--help"], {
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
  });
  const supported = probe.status === 0 && probe.stdout.includes("--daemon");
  daemonCapabilityCache.set(key, supported);
  return supported;
}

/** Locate a `--daemon`-capable Rust viewer binary. */
export function detectX11DaemonBinary(env: EnvLike = process.env): string | null {
  const override = readPickforgeEnv(env, "X11_DAEMON_BIN");
  if (override !== undefined && override !== "" && supportsDaemonFlag(override)) {
    return override;
  }
  for (const name of ["brontes-viewer", "pickforge-viewer"] as const) {
    const found = findOnPath(name, env);
    if (found !== null && supportsDaemonFlag(found)) return found;
  }
  return null;
}

function isPrivateUserSocket(stat: fs.Stats | undefined): boolean {
  if (stat === undefined || !stat.isSocket()) return false;
  if ((stat.mode & 0o777) !== 0o600) return false;
  const uid = process.getuid?.();
  return uid === undefined || stat.uid === uid;
}

async function openVerifiedDaemonDir(socketDir: string): Promise<DirHandle | undefined> {
  let dir: DirHandle;
  try {
    dir = await DirHandle.open(socketDir, { followFinal: true });
  } catch {
    return undefined;
  }
  try {
    if (!isPrivateUserSocket(await dir.lstatChild(X11_DAEMON_SOCKET_NAME))) {
      await dir.close();
      return undefined;
    }
    return dir;
  } catch {
    await dir.close();
    return undefined;
  }
}

/** Send one NDJSON RPC and distinguish pre-write unavailability from unknown post-write outcomes. */
export async function callX11DaemonSocket(
  socketDir: string,
  request: X11DaemonRequest,
  opts: X11DaemonRequestOptions = {},
): Promise<X11DaemonCallResult> {
  if (opts.signal?.aborted) return { status: "unavailable" };
  const dir = await openVerifiedDaemonDir(socketDir);
  if (dir === undefined) return { status: "unavailable" };
  const timeoutMs = opts.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  return new Promise((resolve) => {
    const socket = net.connect(dir.resolve(X11_DAEMON_SOCKET_NAME));
    let settled = false;
    let wrote = false;
    let chunks: Buffer[] = [];
    let totalBytes = 0;
    const finish = (result: X11DaemonCallResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      void dir.close().catch(() => {});
      resolve(result);
    };
    const failAfterOrBefore = (reason: string): void => {
      finish(wrote ? { status: "unknown", reason } : { status: "unavailable" });
    };
    const onAbort = (): void => failAfterOrBefore("cancelled");
    const timer = setTimeout(() => failAfterOrBefore("timed out"), Math.max(1, timeoutMs));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => {
      void dir.close().catch(() => {});
      if (opts.signal?.aborted) {
        finish({ status: "unavailable" });
        return;
      }
      wrote = true;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        failAfterOrBefore("response too large");
        return;
      }
      chunks.push(chunk);
      if (chunk.indexOf(10) === -1) return;
      const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
      const lineEnd = buf.indexOf(10);
      chunks = [];
      try {
        const response = JSON.parse(buf.subarray(0, lineEnd).toString("utf8")) as X11DaemonResponse;
        finish({ status: "ok", response });
      } catch {
        failAfterOrBefore("invalid reply");
      }
    });
    socket.once("error", () => failAfterOrBefore("socket error"));
    socket.once("close", () => failAfterOrBefore("socket closed"));
  });
}

/** Convenience wrapper for idempotent read-only RPCs (`ping`, `screenshot`, `digest`, `windows`). */
export async function requestX11DaemonSocket(
  socketDir: string,
  request: X11DaemonRequest,
  opts: X11DaemonRequestOptions = {},
): Promise<X11DaemonResponse | undefined> {
  const result = await callX11DaemonSocket(socketDir, request, opts);
  return result.status === "ok" ? result.response : undefined;
}

/** Start the persistent Rust X11 daemon for one session, or return undefined when unavailable. */
export async function startSessionX11Daemon(
  opts: StartX11DaemonOptions,
): Promise<X11DaemonHandle | undefined> {
  const env = opts.env ?? process.env;
  if (isX11DaemonDisabled(env)) return undefined;
  const binary = detectX11DaemonBinary(env);
  if (binary === null) return undefined;
  const socketPath = path.join(opts.runtimeDir, X11_DAEMON_SOCKET_NAME);
  const daemon = await startDaemon(
    binary,
    [
      "--daemon",
      "--display",
      opts.display,
      "--xvfb-pid",
      String(opts.xvfbPid),
      "--xvfb-start-ticks",
      String(opts.xvfbStartTimeTicks),
      "--socket",
      socketPath,
    ],
    {
      logDir: opts.logDir,
      name: "x11-daemon",
      env,
      cleanEnv: false,
      owned: true,
    },
  );
  let ready = false;
  try {
    const identity = readProcessIdentity(daemon.pid);
    if (identity === undefined) return undefined;
    const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (!processIdentityMatches(identity)) return undefined;
      const ping = await requestX11DaemonSocket(opts.runtimeDir, { op: "ping" }, { timeoutMs: 300 });
      if (ping?.ok === true) {
        ready = true;
        daemon.release();
        return { pid: identity.pid, startTimeTicks: identity.startTicks, socketPath };
      }
      await sleep(DAEMON_POLL_INTERVAL_MS);
    }
    return undefined;
  } finally {
    if (!ready) {
      await stopOwnedDaemonGroup(daemon).catch(() => {});
    }
  }
}

/** Stop the session's Rust X11 daemon if recorded and alive. */
export async function stopSessionX11Daemon(
  desktop: Partial<DesktopSessionInfo> | undefined,
): Promise<boolean> {
  if (desktop?.daemonPid === undefined || desktop.daemonStartTimeTicks === undefined) {
    return true;
  }
  const result = await stopProcessGroupVerified({
    pid: desktop.daemonPid,
    startTicks: desktop.daemonStartTimeTicks,
  }).catch(() => undefined);
  return result === undefined || result.outcome === "terminated" || result.outcome === "already-dead";
}

/** Resolve the session's live daemon socket directory, or undefined when disabled/absent/dead. */
async function liveSessionDaemonDir(sessionId: string, env: EnvLike): Promise<string | undefined> {
  if (isX11DaemonDisabled(env)) return undefined;
  const record = await getSession(sessionId, env).catch(() => undefined);
  const desktop = record?.desktop;
  if (desktop?.daemonPid === undefined || desktop.daemonStartTimeTicks === undefined) {
    return undefined;
  }
  if (!processIdentityMatches({ pid: desktop.daemonPid, startTicks: desktop.daemonStartTimeTicks })) {
    return undefined;
  }
  return desktop.runtimeDir ?? desktopRuntimeLayout(sessionDataDir(sessionId, env)).runtimeDir;
}

/** True when `sessionId` has a live, enabled Rust X11 daemon recorded. */
export async function hasLiveSessionX11Daemon(sessionId: string, env: EnvLike): Promise<boolean> {
  return (await liveSessionDaemonDir(sessionId, env)) !== undefined;
}

/** Send one RPC to the session's resident Rust X11 daemon, distinguishing pre-write vs post-write failures. */
export async function callSessionX11Daemon(
  sessionId: string,
  env: EnvLike,
  request: X11DaemonRequest,
  opts: X11DaemonRequestOptions = {},
): Promise<X11DaemonCallResult> {
  const socketDir = await liveSessionDaemonDir(sessionId, env);
  if (socketDir === undefined) return { status: "unavailable" };
  return callX11DaemonSocket(socketDir, request, opts);
}

/** Convenience wrapper for idempotent read-only session RPCs. */
export async function requestSessionX11Daemon(
  sessionId: string,
  env: EnvLike,
  request: X11DaemonRequest,
  opts: X11DaemonRequestOptions = {},
): Promise<X11DaemonResponse | undefined> {
  const result = await callSessionX11Daemon(sessionId, env, request, opts);
  return result.status === "ok" ? result.response : undefined;
}

const pendingDaemonStarts = new Map<string, Promise<string | undefined>>();

/**
 * Ensure a running desktop/browser session has a live Rust X11 daemon and
 * return its socket directory, or undefined when unavailable.
 */
export async function ensureSessionX11Daemon(
  sessionId: string,
  env: EnvLike = process.env,
): Promise<string | undefined> {
  const existing = await liveSessionDaemonDir(sessionId, env);
  if (existing !== undefined) return existing;
  if (isX11DaemonDisabled(env)) return undefined;
  const inflight = pendingDaemonStarts.get(sessionId);
  if (inflight !== undefined) return inflight;
  const startPromise = startAndPersistSessionX11Daemon(sessionId, env).finally(() => {
    pendingDaemonStarts.delete(sessionId);
  });
  pendingDaemonStarts.set(sessionId, startPromise);
  return startPromise;
}

async function startAndPersistSessionX11Daemon(
  sessionId: string,
  env: EnvLike,
): Promise<string | undefined> {
  const record = await getSession(sessionId, env).catch(() => undefined);
  const desktop = record?.desktop;
  if (
    desktop?.display === undefined ||
    desktop.xvfbPid === undefined ||
    desktop.xvfbStartTimeTicks === undefined
  ) {
    return undefined;
  }
  const dataDir = sessionDataDir(sessionId, env);
  const runtimeDir = desktop.runtimeDir ?? desktopRuntimeLayout(dataDir).runtimeDir;
  const logDir = path.join(dataDir, "logs");
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const handle = await startSessionX11Daemon({
    display: desktop.display,
    xvfbPid: desktop.xvfbPid,
    xvfbStartTimeTicks: desktop.xvfbStartTimeTicks,
    runtimeDir,
    logDir,
    env,
  });
  if (handle === undefined) return undefined;
  const { updateSession } = await import("@pickforge/lab-core");
  await updateSession(
    sessionId,
    {
      desktop: {
        ...desktop,
        daemonPid: handle.pid,
        daemonStartTimeTicks: handle.startTimeTicks,
      },
    },
    env,
  ).catch(() => {});
  return runtimeDir;
}
