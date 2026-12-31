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

const helpCache = new Map<string, string>();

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
  keepAlive?: boolean;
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
  | {
      op: "frameJpeg";
      quality?: number;
      maxWidth?: number;
      sinceDamageSeq?: number;
      chroma444?: boolean;
    }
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
  | { op: "mouseDown"; x: number; y: number; button?: number }
  | { op: "mouseUp"; x: number; y: number; button?: number }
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

function supportsFlag(binary: string, flag: string): boolean {
  let key = binary;
  try {
    const stat = fs.statSync(binary);
    key = `${binary}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return false;
  }
  let help = helpCache.get(key);
  if (help === undefined) {
    const probe = spawnSync(binary, ["--help"], {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
    });
    help = probe.status === 0 ? probe.stdout : "";
    helpCache.set(key, help);
  }
  return help.includes(flag);
}

/** Locate a Rust viewer binary that has the mode `flag`. */
function detectViewerBinary(flag: string, env: EnvLike): string | null {
  const override = readPickforgeEnv(env, "X11_DAEMON_BIN");
  if (override !== undefined && override !== "" && supportsFlag(override, flag)) {
    return override;
  }
  for (const name of ["brontes-viewer", "pickforge-viewer"] as const) {
    const found = findOnPath(name, env);
    if (found !== null && supportsFlag(found, flag)) return found;
  }
  return null;
}

export function detectX11DaemonBinary(env: EnvLike = process.env): string | null {
  return detectViewerBinary("--daemon", env);
}

/** The recorder that draws the living cursor into the video. */
export function detectRecorderBinary(env: EnvLike = process.env): string | null {
  return detectViewerBinary("--record", env);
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

async function callX11DaemonSocketByDeadline(
  socketDir: string,
  request: X11DaemonRequest,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<X11DaemonCallResult> {
  if (signal?.aborted || Date.now() >= deadlineMs) return { status: "unavailable" };
  const dir = await openVerifiedDaemonDir(socketDir);
  if (dir === undefined) return { status: "unavailable" };
  const remaining = deadlineMs - Date.now();
  if (signal?.aborted || remaining <= 0) {
    await dir.close().catch(() => {});
    return { status: "unavailable" };
  }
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
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      void dir.close().catch(() => {});
      resolve(result);
    };
    const failAfterOrBefore = (reason: string): void => {
      finish(wrote ? { status: "unknown", reason } : { status: "unavailable" });
    };
    const onAbort = (): void => failAfterOrBefore("cancelled");
    const timer = setTimeout(() => failAfterOrBefore("timed out"), Math.max(1, remaining));
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => {
      void dir.close().catch(() => {});
      if (signal?.aborted || Date.now() >= deadlineMs) {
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

/** Send one NDJSON RPC and distinguish pre-write unavailability from unknown post-write outcomes. */
export function callX11DaemonSocket(
  socketDir: string,
  request: X11DaemonRequest,
  opts: X11DaemonRequestOptions = {},
): Promise<X11DaemonCallResult> {
  const deadlineMs = Date.now() + (opts.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
  return callX11DaemonSocketByDeadline(socketDir, request, deadlineMs, opts.signal);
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

const IDEMPOTENT_READ_OPS = new Set<X11DaemonRequest["op"]>(["frameJpeg", "ping", "size", "digest"]);

const POOL_IDLE_MS = 15_000;

class PersistentX11Connection {
  private socket?: net.Socket;
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private tail: Promise<void> = Promise.resolve();
  private idleTimer?: NodeJS.Timeout;
  private closed = false;
  private confirmedKeepAlive = false;
  private singleShotMode = false;

  constructor(private readonly socketDir: string) {}

  close(): void {
    this.closed = true;
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    this.dropSocket();
  }

  private dropSocket(): void {
    const sock = this.socket;
    this.socket = undefined;
    this.chunks = [];
    this.totalBytes = 0;
    if (sock !== undefined && !sock.destroyed) sock.destroy();
  }

  private armIdle(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.dropSocket();
    }, POOL_IDLE_MS);
    this.idleTimer.unref();
  }

  call(request: X11DaemonRequest, opts: X11DaemonRequestOptions = {}): Promise<X11DaemonCallResult> {
    const deadlineMs = Date.now() + (opts.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS);
    const run = this.tail.then(() => this.callSerialized(request, deadlineMs, opts.signal));
    this.tail = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private isReusableSocket(sock: net.Socket | undefined): sock is net.Socket {
    if (this.singleShotMode || sock === undefined || sock.destroyed) return false;
    return sock.writable && sock.readable && !sock.readableEnded && !sock.writableEnded;
  }

  private async ensureSocket(deadlineMs: number, signal?: AbortSignal): Promise<net.Socket | undefined> {
    if (this.closed || signal?.aborted || Date.now() >= deadlineMs) return undefined;
    if (this.isReusableSocket(this.socket)) return this.socket;
    this.dropSocket();
    const dir = await openVerifiedDaemonDir(this.socketDir);
    if (dir === undefined) return undefined;
    const remaining = deadlineMs - Date.now();
    if (this.closed || signal?.aborted || remaining <= 0) {
      await dir.close().catch(() => {});
      return undefined;
    }
    return this.connectSocket(dir, remaining, signal);
  }

  private connectSocket(
    dir: DirHandle,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<net.Socket | undefined> {
    return new Promise((resolve) => {
      const sock = net.connect(dir.resolve(X11_DAEMON_SOCKET_NAME));
      let settled = false;
      const done = (val: net.Socket | undefined): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        void dir.close().catch(() => {});
        if (val === undefined) sock.destroy();
        resolve(val);
      };
      const onAbort = (): void => done(undefined);
      const timer = setTimeout(() => done(undefined), Math.max(1, timeoutMs));
      signal?.addEventListener("abort", onAbort, { once: true });
      sock.once("connect", () => {
        if (this.closed || signal?.aborted) {
          done(undefined);
          return;
        }
        this.bindSocketLifecycle(sock);
        done(sock);
      });
      sock.once("error", () => done(undefined));
    });
  }

  private bindSocketLifecycle(sock: net.Socket): void {
    this.socket = sock;
    this.chunks = [];
    this.totalBytes = 0;
    const onPeerEnd = (): void => {
      if (this.socket === sock) this.dropSocket();
    };
    sock.once("end", onPeerEnd);
    sock.once("close", onPeerEnd);
    sock.on("error", () => {
      if (this.socket === sock) this.dropSocket();
    });
  }

  private async retryFreshRead(
    request: X11DaemonRequest,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<X11DaemonCallResult> {
    this.dropSocket();
    const fresh = await this.ensureSocket(deadlineMs, signal);
    if (fresh === undefined) return { status: "unavailable" };
    return this.exchangeOnSocket(fresh, request, deadlineMs, signal);
  }

  private async callSerialized(
    request: X11DaemonRequest,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<X11DaemonCallResult> {
    if (this.closed || signal?.aborted || Date.now() >= deadlineMs) return { status: "unavailable" };
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.singleShotMode) {
      return callX11DaemonSocketByDeadline(this.socketDir, request, deadlineMs, signal);
    }
    const reused = this.isReusableSocket(this.socket);
    const sock = await this.ensureSocket(deadlineMs, signal);
    if (sock === undefined) return { status: "unavailable" };

    let result = await this.exchangeOnSocket(sock, request, deadlineMs, signal);
    if (reused && result.status !== "ok" && IDEMPOTENT_READ_OPS.has(request.op)) {
      result = await this.retryFreshRead(request, deadlineMs, signal);
    }
    if (result.status === "ok" && this.socket !== undefined) this.armIdle();
    return result;
  }

  private consumeLineFromChunks(chunk: Buffer): { line?: string; overflow: boolean } {
    this.totalBytes += chunk.length;
    if (this.totalBytes > MAX_RESPONSE_BYTES) return { overflow: true };
    const nlInChunk = chunk.indexOf(10);
    this.chunks.push(chunk);
    if (nlInChunk === -1) return { overflow: false };
    const merged = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.totalBytes);
    const lineEnd = this.totalBytes - chunk.length + nlInChunk;
    const line = merged.subarray(0, lineEnd).toString("utf8");
    const rest = lineEnd + 1 < merged.length ? merged.subarray(lineEnd + 1) : undefined;
    this.chunks = rest === undefined ? [] : [rest];
    this.totalBytes = rest?.length ?? 0;
    return { line, overflow: false };
  }

  private exchangeOnSocket(
    sock: net.Socket,
    request: X11DaemonRequest,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<X11DaemonCallResult> {
    const remaining = deadlineMs - Date.now();
    if (signal?.aborted || remaining <= 0 || sock.destroyed) {
      return Promise.resolve({ status: "unavailable" });
    }
    return new Promise((resolve) => {
      let settled = false;
      let wrote = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        sock.off("data", onData);
        sock.off("error", onErr);
        sock.off("close", onClose);
      };
      const finish = (result: X11DaemonCallResult, keepAlive: boolean): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (!keepAlive) this.dropSocket();
        resolve(result);
      };
      const fail = (reason: string): void => {
        finish(wrote ? { status: "unknown", reason } : { status: "unavailable" }, false);
      };
      const onAbort = (): void => fail("cancelled");
      const onErr = (): void => fail("socket error");
      const onClose = (): void => fail("socket closed");
      const onData = (chunk: Buffer): void => {
        const parsed = this.consumeLineFromChunks(chunk);
        if (parsed.overflow) {
          fail("response too large");
          return;
        }
        if (parsed.line === undefined) return;
        try {
          const response = JSON.parse(parsed.line) as X11DaemonResponse;
          if (response.keepAlive === true) {
            this.confirmedKeepAlive = true;
          } else if (!this.confirmedKeepAlive) {
            this.singleShotMode = true;
          }
          finish({ status: "ok", response }, response.keepAlive === true && !this.singleShotMode);
        } catch {
          fail("invalid reply");
        }
      };
      const timer = setTimeout(() => fail("timed out"), Math.max(1, remaining));
      signal?.addEventListener("abort", onAbort, { once: true });
      sock.on("data", onData);
      sock.once("error", onErr);
      sock.once("close", onClose);
      if (signal?.aborted || Date.now() >= deadlineMs) {
        finish({ status: "unavailable" }, false);
        return;
      }
      wrote = true;
      sock.write(`${JSON.stringify(request)}\n`);
    });
  }
}

/**
 * Pool of keep-alive Unix socket connections to per-session Rust X11 daemons.
 * Eliminates per-frame/per-input `connect()`/`accept()` churn on the Remote Hub hot path.
 */
export class X11DaemonPool {
  private readonly conns = new Map<string, PersistentX11Connection>();

  call(
    socketDir: string,
    request: X11DaemonRequest,
    opts: X11DaemonRequestOptions = {},
  ): Promise<X11DaemonCallResult> {
    let conn = this.conns.get(socketDir);
    if (conn === undefined) {
      conn = new PersistentX11Connection(socketDir);
      this.conns.set(socketDir, conn);
    }
    return conn.call(request, opts);
  }

  drop(socketDir: string): void {
    const conn = this.conns.get(socketDir);
    if (conn !== undefined) {
      conn.close();
      this.conns.delete(socketDir);
    }
  }

  closeAll(): void {
    for (const conn of this.conns.values()) conn.close();
    this.conns.clear();
  }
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
