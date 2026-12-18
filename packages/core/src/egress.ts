import fs from "node:fs";
import path from "node:path";
import type { EnvLike } from "./paths.js";
import { findOnPath } from "./path-lookup.js";
import { runCommand } from "./proc.js";
import type { SandboxNetworkMode } from "./sandbox.js";

/**
 * Fail-closed per-session egress & Exit Node configuration (#631).
 *
 * Security invariants:
 * - Never calls host-wide `tailscale set --exit-node` or modifies host routes.
 * - Tailscale egress runs a per-session userspace `tailscaled` bound to a
 *   session-private state dir and socket with `--exit-node-allow-lan-access=false`.
 * - WireGuard config validation never exposes `PrivateKey` or `PresharedKey`
 *   in return values or errors, and enforces private file permissions (`0600`/`0400`).
 * - Tunnelled egress fails closed: if the tunnel stops, the sandbox has no
 *   direct host network fallback.
 */

export type EgressConfig =
  | { mode: "direct" }
  | { mode: "offline" }
  | { mode: "wireguard"; configPath: string }
  | { mode: "tailscale"; exitNode: string; authKeyEnv?: string };

export interface TailscaleExitNodeInfo {
  id: string;
  hostName: string;
  dnsName: string;
  online: boolean;
  ips: string[];
}

export interface WireGuardConfigSummary {
  endpoint: string;
  allowedIps: string[];
  hasPrivateKey: boolean;
  hasPublicKey: boolean;
}

export interface UserspaceTailscaledOptions {
  stateDir: string;
  socketPath: string;
  socksPort: number;
}

export interface TailscaleUpOptions {
  socketPath: string;
  exitNode: string;
  /** Path to a 0600 auth key file passed via `--auth-key=file:<path>` (never raw secret on argv). */
  authKeyFile?: string;
}

const EXIT_NODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertCleanAbsPath(value: string, label: string): string {
  if (!path.isAbsolute(value) || value.includes("\0")) {
    throw new Error(`Invalid ${label}: expected an absolute path without NUL bytes`);
  }
  return value;
}

/** Validate an `EgressConfig` object before storing or launching with it. */
export function validateEgressConfig(egress: EgressConfig): void {
  if (egress.mode === "direct" || egress.mode === "offline") return;
  if (egress.mode === "wireguard") {
    assertCleanAbsPath(egress.configPath, "WireGuard configPath");
    return;
  }
  if (egress.mode === "tailscale") {
    if (!EXIT_NODE_PATTERN.test(egress.exitNode)) {
      throw new Error(`Invalid Tailscale exit node "${egress.exitNode}"`);
    }
    if (egress.authKeyEnv !== undefined && !ENV_KEY_PATTERN.test(egress.authKeyEnv)) {
      throw new Error(`Invalid Tailscale authKeyEnv "${egress.authKeyEnv}"`);
    }
    return;
  }
  throw new Error(`Unsupported egress mode: ${String((egress as { mode?: unknown }).mode)}`);
}

/** Parse CLI `--egress` shorthand: `direct`, `offline`, `tailscale:<node>`, or `wireguard:<path>`. */
export function parseEgressCliSpec(raw: string): EgressConfig {
  const trimmed = raw.trim();
  if (trimmed === "direct") return { mode: "direct" };
  if (trimmed === "offline") return { mode: "offline" };
  if (trimmed.startsWith("tailscale:")) {
    const exitNode = trimmed.slice("tailscale:".length);
    const config: EgressConfig = { mode: "tailscale", exitNode };
    validateEgressConfig(config);
    return config;
  }
  if (trimmed.startsWith("wireguard:")) {
    const configPath = path.resolve(trimmed.slice("wireguard:".length));
    const config: EgressConfig = { mode: "wireguard", configPath };
    validateEgressConfig(config);
    return config;
  }
  throw new Error(
    `Invalid --egress "${raw}": expected direct, offline, tailscale:<exit-node>, or wireguard:<config-path>`,
  );
}

/**
 * Underlying sandbox network mode for an egress policy. Tunnelled modes keep
 * the sandbox netns air-gapped (`none`) so traffic cannot leak directly to the
 * host WAN or LAN if the tunnel drops.
 */
export function egressSandboxNetwork(egress: EgressConfig): SandboxNetworkMode {
  return egress.mode === "direct" ? "pasta" : "none";
}

interface WireGuardMutableState {
  hasPrivateKey: boolean;
  hasPublicKey: boolean;
  endpoint: string;
  allowedIps: string[];
}

function applyWireGuardField(
  section: string,
  key: string,
  value: string,
  state: WireGuardMutableState,
): void {
  if (value === "") return;
  if (section === "interface" && key === "privatekey") {
    state.hasPrivateKey = true;
    return;
  }
  if (section !== "peer") return;
  if (key === "publickey") state.hasPublicKey = true;
  else if (key === "endpoint") state.endpoint = value;
  else if (key === "allowedips") {
    state.allowedIps = value.split(",").map((v) => v.trim()).filter(Boolean);
  }
}

/**
 * Parse a WireGuard `.conf` text and validate required sections without ever
 * returning or echoing `PrivateKey` or `PresharedKey`.
 */
export function parseWireGuardConfigSummary(content: string): WireGuardConfigSummary {
  let section = "";
  const state: WireGuardMutableState = {
    hasPrivateKey: false,
    hasPublicKey: false,
    endpoint: "",
    allowedIps: [],
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (line === "") continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      section = line.slice(1, -1).trim().toLowerCase();
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    applyWireGuardField(
      section,
      line.slice(0, eq).trim().toLowerCase(),
      line.slice(eq + 1).trim(),
      state,
    );
  }
  const complete =
    state.hasPrivateKey && state.hasPublicKey && state.endpoint !== "" && state.allowedIps.length > 0;
  if (!complete) {
    throw new Error(
      "Invalid WireGuard config: requires [Interface] PrivateKey and [Peer] PublicKey, Endpoint, and AllowedIPs",
    );
  }
  return state;
}

/**
 * Validate a WireGuard config file on disk using one `O_NOFOLLOW` descriptor
 * so the file cannot be swapped between permission check and read (no TOCTOU).
 */
export function readVerifiedWireGuardConfigSummary(configPath: string): WireGuardConfigSummary {
  assertCleanAbsPath(configPath, "WireGuard configPath");
  let fd: number;
  try {
    fd = fs.openSync(configPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new Error(`Refusing WireGuard config ${configPath}: must be a regular file`);
    }
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Refusing WireGuard config ${configPath}: must be a regular file`);
    }
    const uid = process.getuid?.();
    if ((uid !== undefined && stat.uid !== uid) || (stat.mode & 0o077) !== 0) {
      throw new Error(
        `Refusing unsafe WireGuard config ${configPath}: must be owned by current user with mode 0600 or 0400`,
      );
    }
    return parseWireGuardConfigSummary(fs.readFileSync(fd, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

/** Build argv for an isolated, per-session userspace `tailscaled` daemon. */
export function buildUserspaceTailscaledArgs(opts: UserspaceTailscaledOptions): string[] {
  const stateDir = assertCleanAbsPath(opts.stateDir, "tailscaled stateDir");
  const socketPath = assertCleanAbsPath(opts.socketPath, "tailscaled socketPath");
  if (!Number.isInteger(opts.socksPort) || opts.socksPort < 1024 || opts.socksPort > 65535) {
    throw new Error(`Invalid tailscaled socksPort: ${opts.socksPort}`);
  }
  return [
    "--tun=userspace-networking",
    `--statedir=${stateDir}`,
    `--socket=${socketPath}`,
    `--socks5-server=127.0.0.1:${opts.socksPort}`,
    "--no-logs-no-support",
  ];
}

/** Build argv for `tailscale up` against the session's private `tailscaled` socket only. */
export function buildTailscaleUpArgs(opts: TailscaleUpOptions): string[] {
  const socketPath = assertCleanAbsPath(opts.socketPath, "tailscale socketPath");
  if (!EXIT_NODE_PATTERN.test(opts.exitNode)) {
    throw new Error(`Invalid Tailscale exit node "${opts.exitNode}"`);
  }
  const authArg =
    opts.authKeyFile === undefined
      ? []
      : [`--auth-key=file:${assertCleanAbsPath(opts.authKeyFile, "tailscale authKeyFile")}`];
  return [
    `--socket=${socketPath}`,
    "up",
    `--exit-node=${opts.exitNode}`,
    "--exit-node-allow-lan-access=false",
    "--accept-dns=false",
    "--accept-routes=false",
    ...authArg,
  ];
}

interface RawTailscalePeer {
  ID?: unknown;
  HostName?: unknown;
  DNSName?: unknown;
  Online?: unknown;
  ExitNodeOption?: unknown;
  TailscaleIPs?: unknown;
}

function peerToExitNode(peer: RawTailscalePeer): TailscaleExitNodeInfo | undefined {
  if (peer.ExitNodeOption !== true) return undefined;
  return {
    id: typeof peer.ID === "string" ? peer.ID : "",
    hostName: typeof peer.HostName === "string" ? peer.HostName : "",
    dnsName: typeof peer.DNSName === "string" ? peer.DNSName.replace(/\.$/, "") : "",
    online: peer.Online === true,
    ips: Array.isArray(peer.TailscaleIPs)
      ? peer.TailscaleIPs.filter((ip): ip is string => typeof ip === "string")
      : [],
  };
}

/** Read-only discovery of available exit nodes from the host's `tailscale status --json`. */
export async function listTailscaleExitNodes(
  env: EnvLike = process.env,
): Promise<TailscaleExitNodeInfo[]> {
  const bin = findOnPath("tailscale", env);
  if (bin === null) {
    throw new Error("Tailscale CLI (`tailscale`) was not found on PATH");
  }
  const res = await runCommand(bin, ["status", "--json"], { env, timeoutMs: 5_000 });
  if (!res.ok) {
    const detail = res.stderr.trim() || `exit code ${res.code ?? "unknown"}`;
    throw new Error(`Failed to query Tailscale exit nodes: ${detail}`);
  }
  let parsed: { Peer?: Record<string, RawTailscalePeer> };
  try {
    parsed = JSON.parse(res.stdout) as { Peer?: Record<string, RawTailscalePeer> };
  } catch {
    throw new Error("Failed to parse `tailscale status --json` output");
  }
  const nodes: TailscaleExitNodeInfo[] = [];
  for (const peer of Object.values(parsed.Peer ?? {})) {
    const node = peerToExitNode(peer);
    if (node !== undefined) nodes.push(node);
  }
  return nodes.sort((a, b) => a.hostName.localeCompare(b.hostName));
}
