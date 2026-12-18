import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  readProcessIdentity,
  runtimeExecArgs,
  startDaemon,
  stopOwnedDaemonGroup,
  stopProcessGroupVerified,
  type EnvLike,
  type OwnedDaemonHandle,
  type ProcessIdentity,
  type ProxyEgressConfig,
  type SessionRecord,
} from "@pickforge/lab-core";
import { sleep } from "./util.js";

/**
 * Host side of proxy egress (#631): start the per-session egress bridge
 * (`egress-bridge-main.js`), wait for its preflight, and stop it on teardown.
 * Only the auth file path ever leaves this module; the bridge reads the
 * credentials itself.
 */

/** Session meta key holding the bridge's process identity (never a credential). */
export const EGRESS_BRIDGE_META_KEY = "browserEgressBridge";

const BRIDGE_READY_TIMEOUT_MS = 20_000;
const MAX_BRIDGE_ERROR_CHARS = 300;

export interface EgressBridgePaths {
  /** 0600 JSON file where the bridge publishes its port or its startup error. */
  readyFile: string;
  /** JSON `{pid, startTicks}` of the process whose exit stops the bridge. */
  ownerFile: string;
}

/**
 * Bridge startup failed and its process could not be confirmed stopped. The
 * caller must keep `bridge` where teardown or the reaper can stop it later.
 */
export class EgressBridgeStartError extends Error {
  constructor(
    message: string,
    readonly bridge: ProcessIdentity | undefined,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface StartedEgressBridge {
  daemon: OwnedDaemonHandle;
  identity: ProcessIdentity;
  port: number;
}

export interface StartEgressBridgeOptions {
  proxy: ProxyEgressConfig;
  paths: EgressBridgePaths;
  logDir: string;
  sourceEnv: EnvLike;
  signal?: AbortSignal;
  scriptPath?: string;
}

export function egressBridgePaths(runtimeDir: string): EgressBridgePaths {
  return {
    readyFile: path.join(runtimeDir, "egress-bridge.json"),
    ownerFile: path.join(runtimeDir, "egress-bridge-owner.json"),
  };
}

/** Locate the bridge script next to the bundled module or in `src`. */
export function resolveEgressBridgeScript(moduleUrl: string = import.meta.url): string {
  const script = path.join(path.dirname(fileURLToPath(moduleUrl)), "egress-bridge-main.js");
  if (!fs.existsSync(script)) {
    throw new Error(`Egress bridge script is missing: ${script}`);
  }
  return script;
}

/**
 * Wrap a sandbox command so its whole process group dies with the bridge (see
 * guard mode in `egress-bridge-main.js`). Camoufox has no supervisor of its
 * own, so the guard leads its group; Chromium's supervisor watches the bridge.
 */
export function buildEgressGuardCommand(
  bridge: ProcessIdentity,
  command: string,
  args: readonly string[],
  scriptPath: string = resolveEgressBridgeScript(),
): { command: string; args: string[] } {
  return {
    command: process.execPath,
    args: [
      ...runtimeExecArgs(),
      scriptPath,
      "guard",
      String(bridge.pid),
      String(bridge.startTicks),
      "--",
      command,
      ...args,
    ],
  };
}

/** Bridge argv. It names the auth file path only, never its contents. */
export function buildEgressBridgeArgs(
  proxy: ProxyEgressConfig,
  paths: EgressBridgePaths,
  scriptPath: string,
): string[] {
  return [
    ...runtimeExecArgs(),
    scriptPath,
    paths.readyFile,
    paths.ownerFile,
    proxy.scheme,
    proxy.host,
    String(proxy.port),
    ...(proxy.authFile === undefined ? [] : [proxy.authFile]),
  ];
}

/** Record which process keeps the bridge alive. The bridge exits once it is gone. */
export async function writeEgressBridgeOwner(file: string, owner: ProcessIdentity): Promise<void> {
  const temp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(temp, `${JSON.stringify({ pid: owner.pid, startTicks: owner.startTicks })}\n`, {
    mode: 0o600,
  });
  await fs.promises.rename(temp, file);
}

type BridgeReady = { ok: true; port: number } | { ok: false; error: string };

function readBridgeReady(file: string): BridgeReady | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const value = raw as { ok?: unknown; port?: unknown; error?: unknown };
  if (value.ok === true && Number.isInteger(value.port) && Number(value.port) > 0 && Number(value.port) < 65536) {
    return { ok: true, port: Number(value.port) };
  }
  if (value.ok === false) {
    const error = typeof value.error === "string" ? value.error : "unknown error";
    return { ok: false, error: error.slice(0, MAX_BRIDGE_ERROR_CHARS) };
  }
  return undefined;
}

function bridgeEnv(sourceEnv: EnvLike): Record<string, string> {
  const env: Record<string, string> = { PATH: sourceEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin" };
  // Let a private CA for an HTTPS proxy reach Node's verifier.
  const extraCa = sourceEnv.NODE_EXTRA_CA_CERTS;
  if (extraCa !== undefined && extraCa !== "") env.NODE_EXTRA_CA_CERTS = extraCa;
  return env;
}

async function waitForBridgeReady(daemon: OwnedDaemonHandle, file: string, signal?: AbortSignal): Promise<number> {
  const deadline = Date.now() + BRIDGE_READY_TIMEOUT_MS;
  for (;;) {
    signal?.throwIfAborted();
    const ready = readBridgeReady(file);
    if (ready?.ok === true) return ready.port;
    if (ready?.ok === false) throw new Error(`Proxy egress preflight failed: ${ready.error}`);
    if (daemon.child.exitCode !== null || daemon.child.signalCode !== null) {
      throw new Error(`Proxy egress bridge exited during startup; check the log at ${daemon.logPath}`);
    }
    if (Date.now() >= deadline) {
      throw new Error(`Proxy egress bridge was not ready within ${BRIDGE_READY_TIMEOUT_MS}ms; check the log at ${daemon.logPath}`);
    }
    await sleep(25, signal);
  }
}

async function waitForDaemonIdentity(daemon: OwnedDaemonHandle): Promise<ProcessIdentity | undefined> {
  const deadline = Date.now() + 1_000;
  for (;;) {
    const identity = readProcessIdentity(daemon.pid);
    if (identity !== undefined) return identity;
    if (daemon.child.exitCode !== null || daemon.child.signalCode !== null || Date.now() >= deadline) return undefined;
    await sleep(10);
  }
}

/**
 * Start the bridge for one session and wait until its upstream preflight
 * passes. The calling process is the first owner; the caller hands ownership
 * to the browser with `writeEgressBridgeOwner` once the browser runs. On any
 * failure the bridge is stopped before the error is rethrown.
 */
export async function startEgressBridge(opts: StartEgressBridgeOptions): Promise<StartedEgressBridge> {
  const creator = readProcessIdentity(process.pid);
  if (creator === undefined) throw new Error("Cannot read this process's identity for the egress bridge owner");
  await fs.promises.rm(opts.paths.readyFile, { force: true });
  await writeEgressBridgeOwner(opts.paths.ownerFile, creator);
  const scriptPath = opts.scriptPath ?? resolveEgressBridgeScript();
  const daemon = await startDaemon(process.execPath, buildEgressBridgeArgs(opts.proxy, opts.paths, scriptPath), {
    logDir: opts.logDir,
    name: "egress-bridge",
    env: bridgeEnv(opts.sourceEnv),
    cleanEnv: true,
    owned: true,
  });
  const identity = await waitForDaemonIdentity(daemon);
  try {
    const port = await waitForBridgeReady(daemon, opts.paths.readyFile, opts.signal);
    if (identity === undefined || readProcessIdentity(daemon.pid)?.startTicks !== identity.startTicks) {
      throw new Error("Proxy egress bridge exited right after startup");
    }
    return { daemon, identity, port };
  } catch (error) {
    if (await stopOwnedDaemonGroup(daemon)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new EgressBridgeStartError(
      `${message}; egress bridge process group (pid ${daemon.pid}) could not be confirmed stopped`,
      identity,
      { cause: error },
    );
  }
}

/** The bridge identity recorded in a session's meta, if any. */
export function recordedEgressBridge(record: SessionRecord): ProcessIdentity | undefined {
  const value = record.meta?.[EGRESS_BRIDGE_META_KEY] as { pid?: unknown; startTicks?: unknown } | undefined;
  if (value === undefined || !Number.isInteger(value.pid) || !Number.isInteger(value.startTicks)) return undefined;
  return { pid: Number(value.pid), startTicks: Number(value.startTicks) };
}

/** Stop a bridge by its verified identity. A reused PID is never signalled. */
export async function stopEgressBridge(identity: ProcessIdentity | undefined): Promise<Error | undefined> {
  if (identity === undefined) return undefined;
  try {
    const { outcome } = await stopProcessGroupVerified(identity);
    // `reused`: the bridge is gone and its PID now names another process.
    if (outcome === "terminated" || outcome === "already-dead" || outcome === "reused") return undefined;
    return new Error(`Egress bridge process group (pid ${identity.pid}) could not be verified as gone`);
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}
