import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pickforgeHome, type EnvLike } from "@pickforge/lab-core";

/** Loopback-only bind address for the Brontes Remote Hub. Never 0.0.0.0 or localhost. */
export const REMOTE_HOST = "127.0.0.1";
export const DEFAULT_REMOTE_PORT = 47821;
export const REMOTE_STATE_FILE = "remote.json";
export const REMOTE_COOKIE_NAME = "brontes_remote_sid";

/** Binary WebSocket frame magic header: "BRJF" (16 bytes header + JPEG payload). */
export const FRAME_MAGIC = Buffer.from([0x42, 0x52, 0x4a, 0x46]);
export const FRAME_HEADER_BYTES = 16;

export const LAUNCH_CODE_TTL_MS = 60_000;
/** How long `POST /api/drain` refuses new control grants while a caller stops the Hub. */
export const DRAIN_TTL_MS = 15_000;
export const MAX_PENDING_LAUNCH_CODES = 128;
export const SESSION_GRANT_TTL_MS = 12 * 60 * 60 * 1000;
export const MAX_SESSION_GRANTS = 64;
export const MAX_PASTE_CHARS = 4096;
export const MAX_DEVICE_NAME_CHARS = 64;
export const MAX_JSON_BODY_BYTES = 16 * 1024;
export const MAX_WS_TEXT_BYTES = 16 * 1024;
export const CLIENT_HEARTBEAT_TIMEOUT_MS = 30_000;
export const LEASE_SAFETY_MARGIN_MS = 5_000;
export const DEFAULT_JPEG_QUALITY = 86;
export const MIN_JPEG_QUALITY = 30;
export const MAX_JPEG_QUALITY = 95;
export const DEFAULT_STREAM_FPS = 12;
export const MIN_STREAM_FPS = 1;
export const MAX_STREAM_FPS = 30;

export const REMOTE_EMBED_MODES = ["auto", "t3", "direct"] as const;
export type RemoteEmbedMode = (typeof REMOTE_EMBED_MODES)[number];

/** Detect when the CLI runs inside a T3 Code agent environment. */
export function detectT3Environment(env: EnvLike = process.env): boolean {
  return Boolean(env.T3_ACP_MCP_ENDPOINT || env.T3_BOOT_SERVICE_UNIT || env.T3_ACP_MCP_NODE);
}

export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

/** Build that runs a hub. Hubs from before #672 have none and count as another build. */
export interface RemoteHubBuild {
  version: string;
  /** Hash of the resolved CLI entry path, the Remote Hub code and its page assets. */
  id: string;
}

export interface RemoteHubStateRecord {
  pid: number;
  startTicks: number;
  port: number;
  /** Capability token stored only inside mode 0600 state file. Never printed. */
  token: string;
  build?: RemoteHubBuild;
}

const require = createRequire(import.meta.url);
const cliVersion = (() => {
  try { return (require("../package.json") as { version: string }).version; }
  catch { return (require("../../package.json") as { version: string }).version; }
})();

export const REMOTE_PAGE_FILES = ["index.html", "remote.js", "remote.css"] as const;

export function resolveRemotePageDir(moduleUrl: string = import.meta.url): string {
  const here = path.dirname(fileURLToPath(moduleUrl));
  const bundled = path.join(here, "remote", "page");
  if (fs.existsSync(path.join(bundled, "index.html"))) return bundled;
  const sibling = path.join(here, "page");
  if (fs.existsSync(path.join(sibling, "index.html"))) return sibling;
  return path.resolve(here, "..", "remote", "page");
}

function remoteSourceFiles(): string[] {
  const moduleFile = fileURLToPath(import.meta.url);
  // A bundle chunk names the chunks it imports by content hash; from source, read every remote module.
  if (!moduleFile.endsWith(".ts")) return [moduleFile];
  const dir = path.dirname(moduleFile);
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".ts")).sort().map((f) => path.join(dir, f));
  } catch {
    return [moduleFile];
  }
}

export function currentRemoteBuild(entry: string | undefined = process.argv[1]): RemoteHubBuild {
  const hash = createHash("sha256");
  try { hash.update(fs.realpathSync(entry ?? "")); } catch { hash.update(entry ?? ""); }
  const pageDir = resolveRemotePageDir();
  for (const file of [...remoteSourceFiles(), ...REMOTE_PAGE_FILES.map((f) => path.join(pageDir, f))]) {
    hash.update("\0").update(file).update("\0");
    try { hash.update(fs.readFileSync(file)); } catch { /* a missing file counts by path */ }
  }
  return { version: cliVersion, id: hash.digest("hex").slice(0, 12) };
}

export function isSameRemoteBuild(a: RemoteHubBuild | undefined, b: RemoteHubBuild): boolean {
  return a !== undefined && a.version === b.version && a.id === b.id;
}

export interface RemoteSessionSummary {
  id: string;
  type: string;
  surfaceKind?: "desktop" | "android";
  status: string;
  title: string | null;
  projectName: string;
  width: number;
  height: number;
  hasControl: boolean;
  controllerDevice: string | null;
  attention: string | null;
  createdAt: string;
}

export type RemoteInputAction =
  | { kind: "move"; x: number; y: number }
  | { kind: "mouseDown"; x: number; y: number; button?: number }
  | { kind: "mouseUp"; x: number; y: number; button?: number }
  | { kind: "click"; x: number; y: number; button?: number }
  | { kind: "doubleClick"; x: number; y: number; button?: number }
  | { kind: "scroll"; deltaX: number; deltaY: number; x?: number; y?: number }
  | { kind: "drag"; fromX: number; fromY: number; toX: number; toY: number; button?: number; durationMs?: number }
  | { kind: "typeText"; text: string }
  | { kind: "paste"; text: string; preserveTrailingNewline?: boolean }
  | { kind: "pressKey"; key: string };

export function remoteStatePath(env: EnvLike = process.env): string {
  return path.join(pickforgeHome(env), REMOTE_STATE_FILE);
}

export function timingSafeTokenEqual(candidate: string | undefined, expected: string): boolean {
  if (candidate === undefined || candidate.length === 0 || expected.length === 0) {
    return false;
  }
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Hosts allowed to reach the loopback Hub:
 * - `127.0.0.1:<port>` (CLI, local browsers, companion app backend proxy)
 * - `localhost:<port>` (T3 environment-port preview)
 * - `t3lo.test:<port>` (T3 Mobile iOS preview tunnel rewrite host)
 */
export function allowedRemoteHosts(port: number): ReadonlySet<string> {
  return new Set([`${REMOTE_HOST}:${port}`, `localhost:${port}`, `t3lo.test:${port}`]);
}

export function isAllowedHost(host: string | undefined, port: number): boolean {
  return host !== undefined && allowedRemoteHosts(port).has(host);
}

export function isAllowedOrigin(origin: string | undefined, host: string | undefined, port: number): boolean {
  if (origin === undefined || host === undefined || !isAllowedHost(host, port)) {
    return false;
  }
  return origin === `http://${host}` || origin === `https://${host}`;
}

export function remoteSecurityHeaders(contentType = "application/json; charset=utf-8"): Record<string, string> {
  return {
    "Content-Security-Policy":
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; " +
      "connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; " +
      "frame-ancestors 'none'; form-action 'none'; worker-src 'none'",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Type": contentType,
  };
}

export function packBinaryJpegFrame(params: {
  sessionWidth: number;
  sessionHeight: number;
  frameWidth: number;
  frameHeight: number;
  seq: number;
  jpeg: Buffer;
}): Buffer {
  const out = Buffer.allocUnsafe(FRAME_HEADER_BYTES + params.jpeg.length);
  FRAME_MAGIC.copy(out, 0);
  out.writeUInt16BE(Math.max(1, Math.min(0xffff, Math.round(params.sessionWidth))), 4);
  out.writeUInt16BE(Math.max(1, Math.min(0xffff, Math.round(params.sessionHeight))), 6);
  out.writeUInt16BE(Math.max(1, Math.min(0xffff, Math.round(params.frameWidth))), 8);
  out.writeUInt16BE(Math.max(1, Math.min(0xffff, Math.round(params.frameHeight))), 10);
  out.writeUInt32BE(params.seq >>> 0, 12);
  params.jpeg.copy(out, FRAME_HEADER_BYTES);
  return out;
}

export function unpackBinaryJpegFrame(buf: Buffer): {
  sessionWidth: number;
  sessionHeight: number;
  frameWidth: number;
  frameHeight: number;
  seq: number;
  jpeg: Buffer;
} | undefined {
  if (buf.length <= FRAME_HEADER_BYTES || !buf.subarray(0, 4).equals(FRAME_MAGIC)) {
    return undefined;
  }
  return {
    sessionWidth: buf.readUInt16BE(4),
    sessionHeight: buf.readUInt16BE(6),
    frameWidth: buf.readUInt16BE(8),
    frameHeight: buf.readUInt16BE(10),
    seq: buf.readUInt32BE(12),
    jpeg: buf.subarray(FRAME_HEADER_BYTES),
  };
}

/** Validate and normalize remote text/paste payload. Rejects NUL, disallowed control chars, and oversize text. */
export function validateRemoteText(raw: unknown, preserveTrailingNewline = false): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmed = !preserveTrailingNewline && normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (trimmed.length === 0 || [...trimmed].length > MAX_PASTE_CHARS) return undefined;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a) || code === 0x7f) {
      return undefined;
    }
  }
  return trimmed;
}

export function sanitizeDeviceName(raw: unknown): string {
  if (typeof raw !== "string") return "Dispositivo remoto";
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (cleaned.length === 0) return "Dispositivo remoto";
  return [...cleaned].slice(0, MAX_DEVICE_NAME_CHARS).join("");
}
