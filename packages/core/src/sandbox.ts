import os from "node:os";
import path from "node:path";
import type { EnvLike } from "./paths.js";
import { findOnPath } from "./path-lookup.js";

/**
 * Unified Linux namespace sandbox (`bwrap` + `pasta`) shared by Browser Use
 * and Computer Use (#631).
 *
 * Security invariants:
 * - Pure argv arrays (never a shell string).
 * - Non-root UID/GID inside an unprivileged user namespace (`--unshare-user`),
 *   so Chromium keeps its own sandbox enabled without `--no-sandbox`.
 * - `--cap-drop ALL`, `--unshare-ipc`, `--unshare-pid`, `--unshare-uts`, and
 *   `--die-with-parent` (kernel reaps the PID namespace if the supervisor dies).
 * - Read-only root mount (`--ro-bind / /`) with private tmpfs masking `/tmp`,
 *   `/run` (hiding host Wayland, D-Bus, ssh-agent, keyring, and Docker socket),
 *   `/home`, `/root`, `/var/tmp`, and `/dev/shm`.
 * - Mounts only the single session X11 socket `/tmp/.X11-unix/X<N>` as `:0`
 *   and sets `WAYLAND_DISPLAY=pickforge-unavailable`.
 * - Network isolation via `pasta` (`--no-map-gw --map-host-loopback none`)
 *   blocking access to host loopback services, or air-gapped `--unshare-net`
 *   when `network: "none"`.
 */

export type SandboxNetworkMode = "pasta" | "none";

export interface SandboxBind {
  source: string;
  target: string;
  mode: "ro" | "rw";
}

export interface SandboxBinaries {
  bwrap: string;
  pasta?: string;
}

export interface BuildSandboxCommandOptions {
  binaries: SandboxBinaries;
  sessionId: string;
  display: string;
  homeDir: string;
  network?: SandboxNetworkMode;
  binds?: readonly SandboxBind[];
  env?: Record<string, string>;
  hostname?: string;
  uid?: number;
  gid?: number;
  command: string;
  args?: readonly string[];
}

export interface SandboxCommand {
  command: string;
  args: string[];
}

export const SANDBOX_HOME_DIR = "/home/lab";
export const SANDBOX_RUNTIME_DIR = "/tmp/runtime";
export const SANDBOX_DISPLAY = ":0";
export const SANDBOX_WAYLAND_UNAVAILABLE = "pickforge-unavailable";

const RESERVED_BIND_TARGETS = new Set(["/", "/proc", "/dev", "/dev/shm", "/tmp/.X11-unix"]);
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** Detect `bwrap` and `pasta` executables on PATH. */
export function detectSandboxBinaries(env: EnvLike = process.env): {
  bwrap: string | null;
  pasta: string | null;
} {
  return {
    bwrap: findOnPath("bwrap", env),
    pasta: findOnPath("pasta", env),
  };
}

/** Require `bwrap` (and `pasta` when networked) on PATH. */
export function requireSandboxBinaries(
  env: EnvLike = process.env,
  network: SandboxNetworkMode = "pasta",
): SandboxBinaries {
  const found = detectSandboxBinaries(env);
  if (found.bwrap === null) {
    throw new Error(
      "Sandbox isolation needs bubblewrap (`bwrap`) on PATH. Install `bubblewrap` and retry.",
    );
  }
  if (network === "none") return { bwrap: found.bwrap };
  if (found.pasta === null) {
    throw new Error(
      "Networked sandbox isolation needs `pasta` (passt) on PATH. Install `passt` or use offline mode (`network: none`).",
    );
  }
  return { bwrap: found.bwrap, pasta: found.pasta };
}

/** Host Unix socket path for a local X display such as `:200`. */
export function sandboxXDisplaySocket(display: string): string {
  const match = /^:(\d+)$/.exec(display);
  if (match === null) {
    throw new Error(`Sandbox isolation needs a local display like :200, got ${display}`);
  }
  return `/tmp/.X11-unix/X${match[1]}`;
}

function assertCleanPath(value: string, label: string): string {
  if (!path.isAbsolute(value) || value.includes("\0")) {
    throw new Error(`Sandbox ${label} must be an absolute path without NUL bytes`);
  }
  return value;
}

function sandboxHostname(sessionId: string, override?: string): string {
  const raw = override ?? `pickforge-${sessionId}`;
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  if (cleaned === "" || cleaned.length > 63) {
    throw new Error(`Invalid sandbox hostname derived from ${JSON.stringify(raw)}`);
  }
  return cleaned;
}

function buildBindArgs(binds: readonly SandboxBind[] | undefined): string[] {
  if (binds === undefined || binds.length === 0) return [];
  const args: string[] = [];
  for (const bind of binds) {
    const source = assertCleanPath(bind.source, "bind source");
    const target = assertCleanPath(bind.target, "bind target");
    if (RESERVED_BIND_TARGETS.has(path.posix.normalize(target))) {
      throw new Error(`Sandbox bind target is reserved: ${target}`);
    }
    const flag = bind.mode === "ro" ? "--ro-bind" : "--bind";
    args.push(flag, source, target);
  }
  return args;
}

function buildExtraEnvArgs(env: Record<string, string> | undefined): string[] {
  if (env === undefined) return [];
  const args: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!ENV_KEY_PATTERN.test(key) || value.includes("\0")) {
      throw new Error(`Invalid sandbox environment variable: ${key}`);
    }
    args.push("--setenv", key, value);
  }
  return args;
}

function assertCleanCommand(command: string, args: readonly string[]): void {
  if (command === "" || command.includes("\0")) {
    throw new Error("Sandbox command must be a non-empty string without NUL bytes");
  }
  for (const arg of args) {
    if (arg.includes("\0")) throw new Error("Sandbox arguments must not contain NUL bytes");
  }
}

/**
 * Build a hardened `bwrap` (optionally wrapped in `pasta`) argv for one
 * browser or desktop app launch.
 */
export function buildSandboxCommand(opts: BuildSandboxCommandOptions): SandboxCommand {
  if (!SESSION_ID_PATTERN.test(opts.sessionId)) {
    throw new Error(`Invalid session id for sandbox: ${opts.sessionId}`);
  }
  const network = opts.network ?? "pasta";
  const xSocket = sandboxXDisplaySocket(opts.display);
  const homeDir = assertCleanPath(opts.homeDir, "homeDir");
  const childArgs = opts.args ?? [];
  assertCleanCommand(opts.command, childArgs);
  const hostname = sandboxHostname(opts.sessionId, opts.hostname);
  const userInfo = os.userInfo();
  const uid = opts.uid ?? userInfo.uid;
  const gid = opts.gid ?? userInfo.gid;
  const bwrapArgs: string[] = [
    "--unshare-user", "--uid", String(uid), "--gid", String(gid),
    "--unshare-ipc",
    "--unshare-pid",
    "--unshare-uts", "--hostname", hostname,
    ...(network === "none" ? ["--unshare-net"] : []),
    "--cap-drop", "ALL",
    "--die-with-parent",
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--tmpfs", "/dev/shm",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    "--tmpfs", "/run",
    "--tmpfs", "/home",
    "--tmpfs", "/root",
    "--tmpfs", "/var/tmp",
    "--dir", "/tmp/.X11-unix",
    "--ro-bind", xSocket, "/tmp/.X11-unix/X0",
    "--perms", "0700", "--dir", SANDBOX_RUNTIME_DIR,
    "--bind", homeDir, SANDBOX_HOME_DIR,
    ...buildBindArgs(opts.binds),
    ...buildExtraEnvArgs(opts.env),
    "--setenv", "HOME", SANDBOX_HOME_DIR,
    "--setenv", "DISPLAY", SANDBOX_DISPLAY,
    "--setenv", "WAYLAND_DISPLAY", SANDBOX_WAYLAND_UNAVAILABLE,
    "--setenv", "XDG_RUNTIME_DIR", SANDBOX_RUNTIME_DIR,
    "--setenv", "TMPDIR", "/tmp",
    "--chdir", SANDBOX_HOME_DIR,
    "--",
    opts.command,
    ...childArgs,
  ];
  if (network === "none") {
    return { command: opts.binaries.bwrap, args: bwrapArgs };
  }
  if (opts.binaries.pasta === undefined || opts.binaries.pasta === "") {
    throw new Error("Networked sandbox requires pasta binary path");
  }
  return {
    command: opts.binaries.pasta,
    args: [
      "--config-net",
      "--quiet",
      "--no-map-gw",
      "--map-host-loopback",
      "none",
      "--",
      opts.binaries.bwrap,
      ...bwrapArgs,
    ],
  };
}
