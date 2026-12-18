import fs from "node:fs";
import net from "node:net";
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
 * - Proxy egress never carries credentials in the URL. The optional auth file
 *   holds `user:password`, must be private (`0600`/`0400`), and only its path
 *   is stored or passed on; its contents never appear in errors.
 */

export type EgressConfig =
  | { mode: "direct" }
  | { mode: "offline" }
  | { mode: "wireguard"; configPath: string }
  | { mode: "tailscale"; exitNode: string; authKeyEnv?: string }
  | ProxyEgressConfig;

export type ProxyScheme = "http" | "https" | "socks5";

/** Upstream proxy egress. `authFile` names a private `user:password` file. */
export interface ProxyEgressConfig {
  mode: "proxy";
  scheme: ProxyScheme;
  host: string;
  port: number;
  authFile?: string;
}

export interface ParseEgressCliOptions {
  /** `--proxy-auth-file`; only valid with a `proxy:` egress. */
  proxyAuthFile?: string;
}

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
const PROXY_SCHEMES: ReadonlySet<string> = new Set(["http", "https", "socks5"]);
const HOSTNAME_PATTERN =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const PROXY_SPEC_HELP = "expected proxy:<http|https|socks5>://<host>:<port>";
const MAX_PROXY_CREDENTIAL_BYTES = 255;
const MAX_PRIVATE_FILE_BYTES = 64 * 1024;

function assertCleanAbsPath(value: string, label: string): string {
  if (!path.isAbsolute(value) || value.includes("\0")) {
    throw new Error(`Invalid ${label}: expected an absolute path without NUL bytes`);
  }
  return value;
}

function isValidProxyHost(host: string): boolean {
  if (net.isIP(host) !== 0) return true;
  // A dotted number that is not a valid IPv4 address is never a hostname here.
  if (/^[0-9.]+$/.test(host)) return false;
  return HOSTNAME_PATTERN.test(host);
}

function validateProxyEgress(egress: ProxyEgressConfig): void {
  if (!PROXY_SCHEMES.has(egress.scheme)) {
    throw new Error(`Invalid proxy scheme: ${PROXY_SPEC_HELP}`);
  }
  if (typeof egress.host !== "string" || !isValidProxyHost(egress.host)) {
    throw new Error("Invalid proxy host: expected a hostname, IPv4 address, or bracketed IPv6 address");
  }
  if (!Number.isInteger(egress.port) || egress.port < 1 || egress.port > 65535) {
    throw new Error("Invalid proxy port: expected an integer from 1 to 65535");
  }
  if (egress.authFile !== undefined) assertCleanAbsPath(egress.authFile, "proxy authFile");
}

/** Validate an `EgressConfig` object before storing or launching with it. */
export function validateEgressConfig(egress: EgressConfig): void {
  if (egress.mode === "direct" || egress.mode === "offline") return;
  if (egress.mode === "proxy") {
    validateProxyEgress(egress);
    return;
  }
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

/**
 * Parse `<scheme>://<host>:<port>` for proxy egress. Errors never echo the
 * input, so a mistyped URL with credentials cannot leak them into logs.
 */
function parseProxyEgressSpec(spec: string, authFile: string | undefined): ProxyEgressConfig {
  const match = /^([a-z0-9]+):\/\/(.*)$/i.exec(spec);
  if (match === null) throw new Error(`Invalid --egress proxy: ${PROXY_SPEC_HELP}`);
  const scheme = match[1]!.toLowerCase();
  const rest = match[2]!;
  if (rest.includes("@")) {
    throw new Error(
      "Refusing --egress proxy URL with embedded credentials; put user:password in a private file and pass --proxy-auth-file",
    );
  }
  if (!PROXY_SCHEMES.has(scheme)) throw new Error(`Invalid --egress proxy scheme: ${PROXY_SPEC_HELP}`);
  const hostPort = /^(?:\[([^\]]+)\]|([^:/?#[\]]+)):([0-9]{1,5})\/?$/.exec(rest);
  if (hostPort === null) throw new Error(`Invalid --egress proxy address: ${PROXY_SPEC_HELP}`);
  const bracketed = hostPort[1];
  if (bracketed !== undefined && !net.isIPv6(bracketed)) {
    throw new Error("Invalid proxy host: brackets must hold an IPv6 address");
  }
  const config: ProxyEgressConfig = {
    mode: "proxy",
    scheme: scheme as ProxyScheme,
    host: bracketed ?? hostPort[2]!,
    port: Number(hostPort[3]),
    ...(authFile === undefined ? {} : { authFile: path.resolve(authFile) }),
  };
  validateEgressConfig(config);
  return config;
}

/**
 * Parse CLI `--egress` shorthand: `direct`, `offline`, `tailscale:<node>`,
 * `wireguard:<path>`, or `proxy:<scheme>://<host>:<port>`.
 */
export function parseEgressCliSpec(raw: string, options: ParseEgressCliOptions = {}): EgressConfig {
  const trimmed = raw.trim();
  if (trimmed.startsWith("proxy:")) {
    return parseProxyEgressSpec(trimmed.slice("proxy:".length), options.proxyAuthFile);
  }
  if (options.proxyAuthFile !== undefined) {
    throw new Error("--proxy-auth-file requires --egress proxy:<scheme>://<host>:<port>");
  }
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
  // A URL with userinfo typed without the `proxy:` prefix must not be echoed.
  const shown = trimmed.includes("@") ? "value" : `"${raw}"`;
  throw new Error(
    `Invalid --egress ${shown}: expected direct, offline, tailscale:<exit-node>, wireguard:<config-path>, or proxy:<scheme>://<host>:<port>`,
  );
}

/** Format a proxy egress as its CLI spec, without the auth file contents. */
export function formatProxyEgressSpec(egress: ProxyEgressConfig): string {
  const host = net.isIPv6(egress.host) ? `[${egress.host}]` : egress.host;
  return `proxy:${egress.scheme}://${host}:${egress.port}`;
}

/**
 * Underlying sandbox network mode for an egress policy. Tunnelled modes keep
 * the sandbox netns air-gapped (`none`) so traffic cannot leak directly to the
 * host WAN or LAN if the tunnel drops. Proxy egress gets a loopback-only netns
 * (`forward`) whose one forwarded port reaches the session's egress bridge.
 */
export function egressSandboxNetwork(egress: EgressConfig): SandboxNetworkMode {
  if (egress.mode === "direct") return "pasta";
  return egress.mode === "proxy" ? "forward" : "none";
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
 * Read a private file through one `O_NOFOLLOW` descriptor so it cannot be
 * swapped between the permission check and the read (no TOCTOU). The file
 * must be a regular file owned by the current user with mode `0600` or `0400`.
 * Errors name the path and `label` but never the contents.
 */
export function readVerifiedPrivateFile(filePath: string, label: string): string {
  assertCleanAbsPath(filePath, label);
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") {
      throw new Error(`Refusing ${label} ${filePath}: must be a regular file`);
    }
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Refusing ${label} ${filePath}: must be a regular file`);
    }
    const uid = process.getuid?.();
    if ((uid !== undefined && stat.uid !== uid) || (stat.mode & 0o077) !== 0) {
      throw new Error(
        `Refusing unsafe ${label} ${filePath}: must be owned by current user with mode 0600 or 0400`,
      );
    }
    if (stat.size > MAX_PRIVATE_FILE_BYTES) {
      throw new Error(`Refusing ${label} ${filePath}: larger than ${MAX_PRIVATE_FILE_BYTES} bytes`);
    }
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** Validate a WireGuard config file on disk; see `readVerifiedPrivateFile`. */
export function readVerifiedWireGuardConfigSummary(configPath: string): WireGuardConfigSummary {
  return parseWireGuardConfigSummary(readVerifiedPrivateFile(configPath, "WireGuard config"));
}

/**
 * Check that proxy auth file text is one `user:password` line. Returns only
 * whether it is valid, never the values, so callers cannot leak them.
 */
export function isValidProxyCredentialText(content: string): boolean {
  const line = content.replace(/\r?\n$/, "");
  if (/[\r\n\0]/.test(line)) return false;
  const colon = line.indexOf(":");
  if (colon <= 0 || colon === line.length - 1) return false;
  return (
    Buffer.byteLength(line.slice(0, colon)) <= MAX_PROXY_CREDENTIAL_BYTES &&
    Buffer.byteLength(line.slice(colon + 1)) <= MAX_PROXY_CREDENTIAL_BYTES
  );
}

/**
 * Verify a proxy auth file's permissions and format without returning its
 * contents. The egress bridge reads the credentials itself at session start.
 */
export function verifyProxyAuthFile(authFile: string): void {
  const content = readVerifiedPrivateFile(authFile, "proxy auth file");
  if (!isValidProxyCredentialText(content)) {
    throw new Error(
      `Invalid proxy auth file ${authFile}: expected one line user:password (each 1-255 bytes)`,
    );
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
