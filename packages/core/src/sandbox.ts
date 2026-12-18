import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONTAINMENT_TOKEN_ENV } from "./containment.js";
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
 * - `--clearenv` with a strict allowlist (PATH, locale, TZ, X11 hints, and the
 *   session containment token) so host secrets never leak into sandboxed apps.
 * - Read-only root mount (`--ro-bind / /`) with private tmpfs masking `/tmp`,
 *   `/run` (hiding host Wayland, D-Bus, ssh-agent, keyring, and Docker socket),
 *   `/home`, `/root`, `/var/tmp`, and `/dev/shm`.
 * - Mounts only the single session X11 socket `/tmp/.X11-unix/X<N>` as `:0`
 *   and sets `WAYLAND_DISPLAY=pickforge-unavailable`.
 * - Network isolation via `pasta` (`--no-map-gw --map-host-loopback none
 *   --dns-forward 169.254.1.1`) blocking host loopback and gateway mapping
 *   while forwarding DNS cleanly even on systemd-resolved hosts. Host LAN and
 *   tailnet egress filtering arrives with per-session exit nodes; use
 *   `network: "none"` (`--unshare-net`) for full air-gapping today.
 * - `network: "forward"` gives the sandbox a loopback-only netns
 *   (`pasta --splice-only`): no tap device, no route, no DNS forwarder and no
 *   resolv.conf. Its one TCP port, `127.0.0.1:1080`, splices to a host
 *   loopback port (the session's egress bridge). UDP is never forwarded.
 */

export type SandboxNetworkMode = "pasta" | "none" | "forward";

export interface SandboxBind {
  source: string;
  target: string;
  mode: "ro" | "rw";
}

export interface SandboxBinaries {
  bwrap: string;
  pasta?: string;
}

export interface SandboxResolvConf {
  /** Host file containing `nameserver <dnsForwardAddr>` mounted read-only. */
  hostPath: string;
  /** Target path inside the sandbox; defaults to the resolved host `/etc/resolv.conf`. */
  targetPath?: string;
  /** Namespace address forwarded by `pasta --dns-forward`. Defaults to `169.254.1.1`. */
  dnsForwardAddr?: string;
}

export interface BuildSandboxCommandOptions {
  binaries: SandboxBinaries;
  sessionId: string;
  display: string;
  homeDir: string;
  network?: SandboxNetworkMode;
  /** Required when `network` is `"pasta"` so DNS works under `--tmpfs /run`. */
  resolvConf?: SandboxResolvConf;
  /** Required when `network` is `"forward"`: host loopback port behind sandbox port 1080. */
  forwardPort?: number;
  binds?: readonly SandboxBind[];
  /**
   * Host files the sandbox must never read, such as a proxy credentials file.
   * Each is covered by `/dev/null` after all other binds, at its host path,
   * its real path, and its path under any read-only bind. A file inside the
   * session home or a writable bind is refused, because the sandbox could
   * reach or replace it there.
   */
  maskFiles?: readonly string[];
  /** Host environment from which only allowlisted variables are copied. */
  sourceEnv?: EnvLike;
  /** Explicit extra variables set inside the sandbox after allowlisted ones. */
  env?: Record<string, string>;
  /** Working directory inside the sandbox. Defaults to `SANDBOX_HOME_DIR`. */
  chdir?: string;
  hostname?: string;
  uid?: number;
  gid?: number;
  /** Pass `--die-with-parent` to bwrap (default `true`; set `false` for detached `none`-net daemons). */
  dieWithParent?: boolean;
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
export const SANDBOX_DNS_FORWARD_ADDR = "169.254.1.1";
/** Sandbox loopback port that `network: "forward"` splices to the host. */
export const SANDBOX_PROXY_PORT = 1080;

const DEFAULT_SANDBOX_PATH = "/usr/local/bin:/usr/bin:/bin";
const RESERVED_BIND_TARGETS = new Set(["/", "/proc", "/dev", "/dev/shm", "/tmp/.X11-unix"]);
const MASKED_SANDBOX_PREFIXES = ["/home/", "/root/", "/tmp/", "/var/tmp/", "/run/"];
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const DNS_ADDR_PATTERN = /^[0-9a-fA-F:.]+$/;

const SANDBOX_ENV_ALLOWLIST = new Set([
  "PATH",
  "LANG",
  "TZ",
  "TERM",
  "ELECTRON_OZONE_PLATFORM_HINT",
  "GDK_BACKEND",
  "GLFW_PLATFORM",
  "QT_QPA_PLATFORM",
  "SDL_VIDEODRIVER",
  "WINIT_UNIX_BACKEND",
  "XDG_SESSION_TYPE",
  "NO_AT_BRIDGE",
  "GTK_A11Y",
  CONTAINMENT_TOKEN_ENV,
]);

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

/**
 * Resolve the host target of `/etc/resolv.conf` so `bwrap --ro-bind` mounts
 * over the resolved file instead of failing on a symlink destination (for
 * example `../run/systemd/resolve/stub-resolv.conf` on systemd-resolved hosts).
 */
export function resolveSandboxResolvConfTarget(etcResolvConf = "/etc/resolv.conf"): string {
  let current = etcResolvConf;
  for (let hop = 0; hop < 8; hop += 1) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return current;
    }
    if (!stat.isSymbolicLink()) return current;
    const link = fs.readlinkSync(current);
    current = path.posix.resolve(path.posix.dirname(current), link);
  }
  return current;
}

/** Write a private `resolv.conf` pointing at `pasta`'s DNS forwarder. */
export function prepareSandboxResolvConf(
  filePath: string,
  dnsForwardAddr: string = SANDBOX_DNS_FORWARD_ADDR,
): string {
  assertCleanPath(filePath, "resolvConf");
  if (!DNS_ADDR_PATTERN.test(dnsForwardAddr)) {
    throw new Error(`Invalid sandbox DNS forward address: ${dnsForwardAddr}`);
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, `nameserver ${dnsForwardAddr}\n`, { mode: 0o600 });
  return filePath;
}

function isUnderMaskedPrefix(target: string): boolean {
  const normalized = path.posix.normalize(target);
  return MASKED_SANDBOX_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

const BROAD_SANDBOX_DIRS = new Set(["/", "/home", "/root", "/tmp", "/var/tmp", "/run"]);

function isBroadSandboxDir(dir: string, hostHome: string): boolean {
  const normalized = path.posix.normalize(dir);
  return BROAD_SANDBOX_DIRS.has(normalized) || normalized === path.posix.normalize(hostHome);
}

/**
 * Return read-only binds needed so an executable living under a masked host
 * prefix (such as `~/.local/bin` or `~/Projects/.../bundle`) is reachable
 * inside the sandbox without exposing the caller's entire home directory.
 */
export function sandboxExecutableBinds(
  executablePath: string,
  hostHome: string = os.homedir(),
): SandboxBind[] {
  const resolved = assertCleanPath(path.resolve(executablePath), "executable");
  const candidates = [resolved];
  try {
    const real = fs.realpathSync(resolved);
    if (real !== resolved) candidates.push(real);
  } catch {
    // Keep the literal path when the binary is probed before creation or mocked.
  }
  const seen = new Set<string>();
  const binds: SandboxBind[] = [];
  for (const candidate of candidates) {
    if (!isUnderMaskedPrefix(candidate)) continue;
    const parent = path.posix.dirname(candidate);
    const mountPath = isBroadSandboxDir(parent, hostHome) ? candidate : parent;
    if (seen.has(mountPath)) continue;
    seen.add(mountPath);
    binds.push({ source: mountPath, target: mountPath, mode: "ro" });
  }
  return binds;
}

/**
 * Validate a host `--cwd` for a sandboxed app and return the read-only bind
 * needed when it lives under a masked prefix. Refuses broad directories like
 * `/` or `$HOME`.
 */
export function sandboxCwdBind(
  cwd: string,
  hostHome: string = os.homedir(),
): { chdir: string; bind?: SandboxBind } {
  const resolved = assertCleanPath(path.resolve(cwd), "cwd");
  if (isBroadSandboxDir(resolved, hostHome)) {
    throw new Error(
      `Refusing to mount broad directory ${resolved} as sandbox --cwd; choose a project subdirectory`,
    );
  }
  if (!isUnderMaskedPrefix(resolved)) return { chdir: resolved };
  return { chdir: resolved, bind: { source: resolved, target: resolved, mode: "ro" } };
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

function realpathOrSelf(value: string): string {
  try {
    return fs.realpathSync(value);
  } catch {
    return value;
  }
}

function relativeInside(child: string, parent: string): string | undefined {
  const c = path.resolve(child);
  const p = path.resolve(parent);
  if (c === p) return "";
  return c.startsWith(`${p}/`) ? c.slice(p.length + 1) : undefined;
}

/** Sandbox paths where `file` appears through `bind`, or a refusal for writable dirs. */
function maskedBindTargets(file: string, bind: SandboxBind, label: string): string[] {
  const targets: string[] = [];
  for (const source of new Set([bind.source, realpathOrSelf(bind.source)])) {
    const rest = relativeInside(file, source);
    if (rest === undefined) continue;
    if (bind.mode === "rw") {
      throw new Error(`Refusing ${label} ${file}: it is inside a directory the sandbox can write`);
    }
    targets.push(rest === "" ? bind.target : path.posix.join(bind.target, rest));
  }
  return targets;
}

/**
 * `--ro-bind /dev/null` over each place a masked file shows in the sandbox. A
 * host path under a tmpfs-masked prefix (such as `/home`) is already hidden,
 * so it gets no bind there: that would create the host path, and the user
 * name in it, inside the sandbox. Binds that re-expose the file are masked at
 * their sandbox path.
 */
function buildMaskArgs(
  maskFiles: readonly string[] | undefined,
  binds: readonly SandboxBind[],
): string[] {
  const targets = new Set<string>();
  for (const raw of maskFiles ?? []) {
    const original = path.resolve(assertCleanPath(raw, "mask file"));
    for (const file of new Set([original, realpathOrSelf(original)])) {
      if (!isUnderMaskedPrefix(file)) targets.add(file);
      for (const bind of binds) {
        for (const target of maskedBindTargets(file, bind, "sandbox mask file")) targets.add(target);
      }
    }
  }
  return [...targets].flatMap((target) => ["--ro-bind", "/dev/null", target]);
}

function isAllowedSandboxEnvKey(key: string): boolean {
  return SANDBOX_ENV_ALLOWLIST.has(key) || key.startsWith("LC_");
}

function buildAllowlistedEnvArgs(sourceEnv: EnvLike | undefined): string[] {
  const merged: Record<string, string> = { PATH: DEFAULT_SANDBOX_PATH };
  if (sourceEnv !== undefined) {
    for (const [key, value] of Object.entries(sourceEnv)) {
      if (value === undefined || !isAllowedSandboxEnvKey(key)) continue;
      if (!ENV_KEY_PATTERN.test(key) || value.includes("\0")) continue;
      merged[key] = value;
    }
  }
  const args: string[] = [];
  for (const [key, value] of Object.entries(merged)) {
    args.push("--setenv", key, value);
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

function resolveResolvMount(
  network: SandboxNetworkMode,
  resolvConf: SandboxResolvConf | undefined,
): { bindArgs: string[]; dnsForwardAddr?: string } {
  // Only full pasta networking has a DNS forwarder; other modes get no resolver.
  if (network !== "pasta") return { bindArgs: [] };
  if (resolvConf === undefined) {
    throw new Error("Networked sandbox requires resolvConf.hostPath for pasta DNS forwarding");
  }
  const hostPath = assertCleanPath(resolvConf.hostPath, "resolvConf");
  const targetPath = assertCleanPath(
    resolvConf.targetPath ?? resolveSandboxResolvConfTarget(),
    "resolvConf target",
  );
  const dnsForwardAddr = resolvConf.dnsForwardAddr ?? SANDBOX_DNS_FORWARD_ADDR;
  if (!DNS_ADDR_PATTERN.test(dnsForwardAddr)) {
    throw new Error(`Invalid sandbox DNS forward address: ${dnsForwardAddr}`);
  }
  return {
    bindArgs: ["--ro-bind", hostPath, targetPath],
    dnsForwardAddr,
  };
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
  const chdir = opts.chdir === undefined ? SANDBOX_HOME_DIR : assertCleanPath(opts.chdir, "chdir");
  const childArgs = opts.args ?? [];
  assertCleanCommand(opts.command, childArgs);
  const resolv = resolveResolvMount(network, opts.resolvConf);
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
    ...(opts.dieWithParent === false ? [] : ["--die-with-parent"]),
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--tmpfs", "/dev/shm",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    "--tmpfs", "/run",
    "--tmpfs", "/home",
    "--tmpfs", "/root",
    "--tmpfs", "/var/tmp",
    ...resolv.bindArgs,
    "--dir", "/tmp/.X11-unix",
    "--ro-bind", xSocket, "/tmp/.X11-unix/X0",
    "--perms", "0700", "--dir", SANDBOX_RUNTIME_DIR,
    "--bind", homeDir, SANDBOX_HOME_DIR,
    ...buildBindArgs(opts.binds),
    // Last, so no earlier bind can expose a masked file again.
    ...buildMaskArgs(opts.maskFiles, [
      { source: homeDir, target: SANDBOX_HOME_DIR, mode: "rw" },
      ...(opts.binds ?? []),
    ]),
    "--clearenv",
    ...buildAllowlistedEnvArgs(opts.sourceEnv),
    ...buildExtraEnvArgs(opts.env),
    "--setenv", "HOME", SANDBOX_HOME_DIR,
    "--setenv", "DISPLAY", SANDBOX_DISPLAY,
    "--setenv", "WAYLAND_DISPLAY", SANDBOX_WAYLAND_UNAVAILABLE,
    "--setenv", "XDG_RUNTIME_DIR", SANDBOX_RUNTIME_DIR,
    "--setenv", "TMPDIR", "/tmp",
    "--chdir", chdir,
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
  const netArgs =
    network === "forward"
      ? forwardPastaArgs(opts.forwardPort)
      : ["--config-net", "--quiet", "--no-map-gw", "--map-host-loopback", "none", "--dns-forward", resolv.dnsForwardAddr!];
  return {
    command: opts.binaries.pasta,
    args: [...netArgs, "--", opts.binaries.bwrap, ...bwrapArgs],
  };
}

/**
 * `pasta` options for a loopback-only netns. `--splice-only` creates no tap
 * device, so the namespace has no route anywhere. `-T` splices sandbox
 * `127.0.0.1:1080` to the host port; every other forward is off, and no UDP
 * (so no DNS) ever leaves the namespace.
 */
function forwardPastaArgs(forwardPort: number | undefined): string[] {
  if (forwardPort === undefined || !Number.isInteger(forwardPort) || forwardPort < 1 || forwardPort > 65535) {
    throw new Error("Forward-mode sandbox requires a host forwardPort from 1 to 65535");
  }
  return [
    "--splice-only",
    "--quiet",
    "--no-map-gw",
    "--map-host-loopback",
    "none",
    "-t",
    "none",
    "-u",
    "none",
    "-U",
    "none",
    "-T",
    `${SANDBOX_PROXY_PORT}:${forwardPort}`,
  ];
}
