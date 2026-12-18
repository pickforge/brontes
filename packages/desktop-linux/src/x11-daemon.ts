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
  windows?: X11DaemonWindow[];
  reason?: "stable" | "changed" | "timeout";
  elapsedMs?: number;
  samples?: number;
  damageEvents?: number;
}

export type X11DaemonRequest =
  | { op: "ping" }
  | { op: "size" }
  | { op: "windows" }
  | { op: "digest" }
  | { op: "screenshot" }
  | { op: "waitStable"; stableMs: number; timeoutMs: number }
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

/** Locate the Rust viewer binary that serves `--daemon` mode. */
export function detectX11DaemonBinary(env: EnvLike = process.env): string | null {
  const override = readPickforgeEnv(env, "X11_DAEMON_BIN");
  if (override !== undefined && override !== "" && fs.existsSync(override)) {
    return override;
  }
  return findOnPath("brontes-viewer", env) ?? findOnPath("pickforge-viewer", env);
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

/** Send one NDJSON request to an X11 daemon socket inside `socketDir`. */
export async function requestX11DaemonSocket(
  socketDir: string,
  request: X11DaemonRequest,
  opts: X11DaemonRequestOptions = {},
): Promise<X11DaemonResponse | undefined> {
  if (opts.signal?.aborted) return undefined;
  const dir = await openVerifiedDaemonDir(socketDir);
  if (dir === undefined) return undefined;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  return new Promise((resolve) => {
    const socket = net.connect(dir.resolve(X11_DAEMON_SOCKET_NAME));
    let settled = false;
    let chunks: Buffer[] = [];
    let totalBytes = 0;
    const finish = (value: X11DaemonResponse | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      void dir.close().catch(() => {});
      resolve(value);
    };
    const onAbort = (): void => finish(undefined);
    const timer = setTimeout(() => finish(undefined), Math.max(1, timeoutMs));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => {
      void dir.close().catch(() => {});
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        finish(undefined);
        return;
      }
      chunks.push(chunk);
      const newline = chunk.indexOf(10);
      if (newline === -1) return;
      const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
      const lineEnd = buf.indexOf(10);
      chunks = [];
      try {
        finish(JSON.parse(buf.subarray(0, lineEnd).toString("utf8")) as X11DaemonResponse);
      } catch {
        finish(undefined);
      }
    });
    socket.once("error", () => finish(undefined));
    socket.once("close", () => finish(undefined));
  });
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
    },
  );
  const identity = readProcessIdentity(daemon.pid);
  if (identity === undefined) return undefined;
  const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!processIdentityMatches(identity)) return undefined;
    const ping = await requestX11DaemonSocket(opts.runtimeDir, { op: "ping" }, { timeoutMs: 300 });
    if (ping?.ok === true) {
      return { pid: identity.pid, startTimeTicks: identity.startTicks, socketPath };
    }
    await sleep(DAEMON_POLL_INTERVAL_MS);
  }
  await stopProcessGroupVerified(identity).catch(() => {});
  return undefined;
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

/** Send one RPC to the session's resident Rust X11 daemon when live and enabled. */
export async function requestSessionX11Daemon(
  sessionId: string,
  env: EnvLike,
  request: X11DaemonRequest,
  opts: X11DaemonRequestOptions = {},
): Promise<X11DaemonResponse | undefined> {
  if (isX11DaemonDisabled(env)) return undefined;
  const record = await getSession(sessionId, env).catch(() => undefined);
  const desktop = record?.desktop;
  if (desktop?.daemonPid === undefined || desktop.daemonStartTimeTicks === undefined) {
    return undefined;
  }
  if (!processIdentityMatches({ pid: desktop.daemonPid, startTicks: desktop.daemonStartTimeTicks })) {
    return undefined;
  }
  const socketDir =
    desktop.runtimeDir ?? desktopRuntimeLayout(sessionDataDir(sessionId, env)).runtimeDir;
  return requestX11DaemonSocket(socketDir, request, opts);
}
