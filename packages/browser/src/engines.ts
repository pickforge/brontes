import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import {
  buildSandboxCommand,
  readPickforgeEnv,
  sandboxExecutableBinds,
  type EnvLike,
  type SandboxBinaries,
  type SandboxBind,
  type SandboxCommand,
  type SandboxNetworkMode,
  type SandboxResolvConf,
} from "@pickforge/lab-core";
import { SANDBOX_PROFILE_DIR } from "./sandbox.js";

/**
 * Protocol-neutral browser engine contract and lazy shared read-only Camoufox
 * integration (#631).
 *
 * - Default developer QA uses Chromium over CDP (`engine: "chromium"`), paying
 *   zero Camoufox download or memory cost.
 * - Stealth sessions opt into Camoufox (`engine: "camoufox"`), mounting one
 *   shared read-only bundle from `~/.cache/camoufox` (or `PICKFORGE_CAMOUFOX_BIN`)
 *   into `bwrap + pasta` and passing `CAMOU_CONFIG_*` env chunks directly from
 *   Node without Python in the hot path.
 */

export type BrowserEngine = "chromium" | "camoufox";
export type BrowserProtocolKind = "cdp" | "juggler";

export interface DetectedCamoufox {
  binaryPath: string;
  bundleDir: string;
  fontconfigFile?: string;
}

export interface BrowserEngineDriver {
  readonly engine: BrowserEngine;
  readonly protocol: BrowserProtocolKind;
  navigate(url: string): Promise<void>;
  title(): Promise<string>;
  evaluate<T = unknown>(expression: string): Promise<T>;
  close(): Promise<void>;
}

const CAMOU_CONFIG_CHUNK_CHARS = 2047;

function findCamoufoxExecutableInDir(bundleDir: string): string | null {
  for (const name of ["camoufox-bin", "camoufox"]) {
    const candidate = path.join(bundleDir, name);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Try next candidate name.
    }
  }
  return null;
}

function findCamoufoxFontconfig(cacheDir: string): string | undefined {
  const dir = path.join(cacheDir, "fontconfig");
  try {
    const entry = fs.readdirSync(dir).find((name) => name.endsWith(".conf"));
    return entry === undefined ? undefined : path.join(dir, entry);
  } catch {
    return undefined;
  }
}

/**
 * Detect a pre-installed shared read-only Camoufox binary without triggering any
 * network download. Checks `PICKFORGE_CAMOUFOX_BIN`, then `~/.cache/camoufox`.
 */
export function detectCamoufoxBinary(
  env: EnvLike = process.env,
  hostHome: string = os.homedir(),
): DetectedCamoufox | null {
  const override = readPickforgeEnv(env, "CAMOUFOX_BIN");
  if (override !== undefined && override !== "") {
    try {
      const resolved = fs.realpathSync(override);
      if (fs.statSync(resolved).isFile()) {
        fs.accessSync(resolved, fs.constants.X_OK);
        return { binaryPath: resolved, bundleDir: path.dirname(resolved) };
      }
    } catch {
      return null;
    }
    return null;
  }
  const cacheDir = path.join(hostHome, ".cache", "camoufox");
  const configPath = path.join(cacheDir, "config.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as { active_version?: unknown };
    if (typeof parsed.active_version !== "string" || parsed.active_version === "") return null;
    const bundleDir = path.resolve(cacheDir, parsed.active_version);
    if (!bundleDir.startsWith(`${cacheDir}${path.sep}`)) return null;
    const binaryPath = findCamoufoxExecutableInDir(bundleDir);
    if (binaryPath === null) return null;
    const fontconfigFile = findCamoufoxFontconfig(cacheDir);
    return {
      binaryPath,
      bundleDir,
      ...(fontconfigFile === undefined ? {} : { fontconfigFile }),
    };
  } catch {
    return null;
  }
}

/** Require a shared read-only Camoufox install with an actionable lazy-install hint. */
export function requireCamoufoxBinary(
  env: EnvLike = process.env,
  hostHome: string = os.homedir(),
): DetectedCamoufox {
  const found = detectCamoufoxBinary(env, hostHome);
  if (found !== null) return found;
  throw new Error(
    "Camoufox is not installed yet (it is downloaded lazily only when `--engine camoufox` is used). " +
      "Install it into ~/.cache/camoufox or set PICKFORGE_CAMOUFOX_BIN and retry.",
  );
}

/**
 * Encode a Camoufox config object into 2047-character `CAMOU_CONFIG_1..N`
 * environment variables read natively by `libxul.so` (zero Python required).
 */
export function chunkCamoufoxConfigEnv(
  config: Record<string, unknown>,
): Record<string, string> {
  const json = JSON.stringify(config);
  const env: Record<string, string> = {};
  for (let i = 0; i < json.length; i += CAMOU_CONFIG_CHUNK_CHARS) {
    const index = Math.floor(i / CAMOU_CONFIG_CHUNK_CHARS) + 1;
    env[`CAMOU_CONFIG_${index}`] = json.slice(i, i + CAMOU_CONFIG_CHUNK_CHARS);
  }
  return env;
}

export interface CamoufoxSandboxCommandOptions {
  binaries: SandboxBinaries;
  camoufox: DetectedCamoufox;
  sessionId: string;
  display: string;
  homeDir: string;
  profileDir: string;
  camouConfig: Record<string, unknown>;
  network?: SandboxNetworkMode;
  resolvConf?: SandboxResolvConf;
  sourceEnv?: EnvLike;
  extraArgs?: readonly string[];
  startUrl?: string;
  uid?: number;
  gid?: number;
  dieWithParent?: boolean;
}

/**
 * Build a `bwrap + pasta` sandbox command that runs Camoufox directly from the
 * shared read-only bundle directory with a private writable `/home/lab-profile`.
 */
export function buildCamoufoxSandboxCommand(opts: CamoufoxSandboxCommandOptions): SandboxCommand {
  const binds: SandboxBind[] = [
    { source: opts.profileDir, target: SANDBOX_PROFILE_DIR, mode: "rw" },
    ...sandboxExecutableBinds(opts.camoufox.binaryPath),
  ];
  const env: Record<string, string> = {
    ...chunkCamoufoxConfigEnv(opts.camouConfig),
    GDK_BACKEND: "x11",
    MOZ_ENABLE_WAYLAND: "0",
  };
  if (opts.camoufox.fontconfigFile !== undefined) {
    binds.push({
      source: opts.camoufox.fontconfigFile,
      target: "/tmp/camoufox-fonts.conf",
      mode: "ro",
    });
    env.FONTCONFIG_FILE = "/tmp/camoufox-fonts.conf";
  }
  const args = [
    "--profile",
    SANDBOX_PROFILE_DIR,
    "--no-remote",
    ...(opts.extraArgs ?? []),
    ...(opts.startUrl === undefined ? [] : [opts.startUrl]),
  ];
  return buildSandboxCommand({
    binaries: opts.binaries,
    sessionId: opts.sessionId,
    display: opts.display,
    homeDir: opts.homeDir,
    ...(opts.network === undefined ? {} : { network: opts.network }),
    ...(opts.resolvConf === undefined ? {} : { resolvConf: opts.resolvConf }),
    ...(opts.sourceEnv === undefined ? {} : { sourceEnv: opts.sourceEnv }),
    ...(opts.uid === undefined ? {} : { uid: opts.uid }),
    ...(opts.gid === undefined ? {} : { gid: opts.gid }),
    ...(opts.dieWithParent === undefined ? {} : { dieWithParent: opts.dieWithParent }),
    binds,
    env,
    command: opts.camoufox.binaryPath,
    args,
  });
}

interface CdpMessage {
  id?: number;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

const DEFAULT_CDP_DRIVER_TIMEOUT_MS = 15_000;

function openCdpWebSocket(socketPath: string, browserPath: string, timeoutMs: number): Promise<WebSocket> {
  const ws = new WebSocket(`ws+unix://${socketPath}:${browserPath}`);
  return new Promise<WebSocket>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`CDP socket open timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    ws.once("open", () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function createCdpSender(ws: WebSocket, timeoutMs: number) {
  let seq = 1;
  return (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const id = seq++;
      const cleanup = () => {
        clearTimeout(timer);
        ws.off("message", onMsg);
        ws.off("error", onErr);
        ws.off("close", onClose);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const onErr = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error(`CDP socket closed during ${method}`));
      };
      const onMsg = (raw: Buffer | string) => {
        let msg: CdpMessage;
        try {
          msg = JSON.parse(String(raw)) as CdpMessage;
        } catch {
          return;
        }
        if (msg.id !== id) return;
        cleanup();
        if (msg.error !== undefined) {
          reject(new Error(msg.error.message ?? `CDP ${method} failed`));
        } else {
          resolve(msg.result ?? {});
        }
      };
      ws.on("message", onMsg);
      ws.once("error", onErr);
      ws.once("close", onClose);
      const payload = sessionId === undefined ? { id, method, params } : { id, method, params, sessionId };
      ws.send(JSON.stringify(payload));
    });
}

/**
 * Protocol-neutral browser driver backed by a Chromium session's Unix-socket
 * CDP bridge. Keeps one attached page target for fast sequential actions.
 */
export async function createChromiumCdpDriver(
  socketPath: string,
  browserPath: string,
  timeoutMs: number = DEFAULT_CDP_DRIVER_TIMEOUT_MS,
): Promise<BrowserEngineDriver> {
  const ws = await openCdpWebSocket(socketPath, browserPath, timeoutMs);
  const send = createCdpSender(ws, timeoutMs);

  let pageSession: string;
  try {
    const targets = await send("Target.getTargets");
    const infos = (targets.targetInfos as Array<{ type?: string; targetId?: string }>) ?? [];
    const page = infos.find((t) => t.type === "page");
    if (page?.targetId === undefined) {
      throw new Error("No page target available in Chromium session");
    }
    const attached = await send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
    if (typeof attached.sessionId !== "string" || attached.sessionId === "") {
      throw new Error("Chromium Target.attachToTarget returned no sessionId");
    }
    pageSession = attached.sessionId;
  } catch (error) {
    ws.close();
    throw error;
  }

  const evaluate = async <T = unknown>(expression: string): Promise<T> => {
    const res = await send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      pageSession,
    );
    const inner = res.result as { value?: T } | undefined;
    return inner?.value as T;
  };

  return {
    engine: "chromium",
    protocol: "cdp",
    async navigate(url: string): Promise<void> {
      await send("Page.navigate", { url }, pageSession);
    },
    async title(): Promise<string> {
      const val = await evaluate<string>("document.title");
      return String(val ?? "");
    },
    evaluate,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) return resolve();
        ws.once("close", () => resolve());
        ws.close();
      });
    },
  };
}
