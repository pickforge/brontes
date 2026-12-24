import { createHash, randomBytes, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  callSessionAndroidDaemon,
  destroyAndroidSession,
  encodePngFileToJpeg,
  screenshot as androidScreenshot,
} from "@pickforge/lab-android";
import { createBrowserSession, destroyBrowserSession } from "@pickforge/lab-browser";
import {
  getSession,
  listSessions,
  readProcessIdentity,
  touchSessionUse,
  type EnvLike,
  type SessionRecord,
} from "@pickforge/lab-core";
import {
  createDesktopSession,
  destroyDesktopSession,
  ensureSessionX11Daemon,
  X11DaemonPool,
  type X11DaemonResponse,
} from "@pickforge/lab-desktop-linux";
import { WebSocket, WebSocketServer } from "ws";
import {
  DEFAULT_JPEG_QUALITY,
  isAllowedHost,
  isAllowedOrigin,
  LAUNCH_CODE_TTL_MS,
  MAX_JPEG_QUALITY,
  MAX_JSON_BODY_BYTES,
  MAX_PENDING_LAUNCH_CODES,
  MAX_SESSION_GRANTS,
  MAX_WS_TEXT_BYTES,
  MIN_JPEG_QUALITY,
  REMOTE_COOKIE_NAME,
  REMOTE_HOST,
  remoteSecurityHeaders,
  remoteStatePath,
  sanitizeDeviceName,
  SESSION_GRANT_TTL_MS,
  SESSION_ID_RE,
  timingSafeTokenEqual,
  currentRemoteBuild,
  DRAIN_TTL_MS,
  resolveRemotePageDir,
  type RemoteInputAction,
  type RemoteSessionSummary,
} from "./contract.js";
import { RemoteControlManager, type RemoteControlDeps } from "./control.js";
import { attachSessionSocket, type AuthPrincipal, type WsHubContext } from "./hub-ws.js";

export interface RemoteHubOptions {
  port?: number;
  token: string;
  registryEnv?: EnvLike;
  pageDir?: string;
  controlDeps?: RemoteControlDeps;
  resolveSessionEnv?: (sessionId: string) => Promise<EnvLike | undefined> | EnvLike | undefined;
  fetchFrameJpeg?: (
    sessionId: string,
    env: EnvLike,
    params: { quality: number; maxWidth?: number; sinceDamageSeq?: number; chroma444?: boolean },
  ) => Promise<X11DaemonResponse | undefined>;
  listLabSessions?: () => Promise<SessionRecord[]>;
}

export interface RemoteHub {
  readonly port: number;
  readonly control: RemoteControlManager;
  mintLaunchCode(opts?: { sessionId?: string }): { code: string; expiresAt: number };
  close(): Promise<void>;
}

interface LaunchCodeEntry {
  code: string;
  sessionId?: string;
  expiresAt: number;
}

interface SessionGrant {
  cookieId: string;
  sessionToken: string;
  csrfToken: string;
  scopedSessionId?: string;
  expiresAt: number;
}

interface AssetEntry {
  data: Buffer;
  contentType: string;
}

async function loadPageAssets(pageDir: string): Promise<Map<string, AssetEntry>> {
  const realRoot = await fsp.realpath(pageDir);
  const assets = new Map<string, AssetEntry>();
  const files: Array<[string, string, string]> = [
    ["index.html", "index", "text/html; charset=utf-8"],
    ["remote.js", "/assets/remote.js", "text/javascript; charset=utf-8"],
    ["remote.css", "/assets/remote.css", "text/css; charset=utf-8"],
  ];
  for (const [fileName, key, contentType] of files) {
    const resolved = await fsp.realpath(path.join(realRoot, fileName));
    if (!resolved.startsWith(`${realRoot}${path.sep}`)) continue;
    assets.set(key, { data: await fsp.readFile(resolved), contentType });
  }
  return assets;
}

function headerSingle(req: http.IncomingMessage, lowerName: string): string | undefined {
  let found: string | undefined;
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i]?.toLowerCase() === lowerName) {
      if (found !== undefined) return undefined;
      found = req.rawHeaders[i + 1];
    }
  }
  return found;
}

function parseCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function bearerToken(req: http.IncomingMessage): string | undefined {
  const auth = headerSingle(req, "authorization");
  if (auth === undefined || !auth.startsWith("Bearer ")) return undefined;
  const tok = auth.slice(7).trim();
  return tok.length > 0 ? tok : undefined;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      cleanup();
      req.resume();
      reject(new Error("Body timeout"));
    }, 5_000);
    const cleanup = (): void => {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
    };
    const onError = (): void => {
      cleanup();
      reject(new Error("Body read failed"));
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > MAX_JSON_BODY_BYTES) {
        cleanup();
        req.resume();
        reject(new Error("Body too large"));
      } else {
        chunks.push(chunk);
      }
    };
    const onEnd = (): void => {
      cleanup();
      if (size === 0) {
        resolve({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : undefined);
      } catch {
        resolve(undefined);
      }
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, { ...remoteSecurityHeaders("application/json; charset=utf-8"), ...extraHeaders });
  res.end(JSON.stringify(payload));
}

const REMOTE_CAPABLE_TYPES = new Set<SessionRecord["type"]>(["browser", "desktop", "desktop+android", "android"]);

function isRemoteCapableSession(session: SessionRecord): boolean {
  if (session.status !== "running") return false;
  if (!REMOTE_CAPABLE_TYPES.has(session.type)) return false;
  if (session.type === "android") {
    return session.android?.serial !== undefined;
  }
  return session.desktop !== undefined && session.desktop.display !== undefined && session.desktop.xvfbPid !== undefined;
}

function summarizeSession(session: SessionRecord, control: RemoteControlManager): RemoteSessionSummary {
  const snap = control.snapshot(session.id);
  const isAndroidOnly = session.type === "android";
  return {
    id: session.id,
    type: session.type,
    surfaceKind: isAndroidOnly ? "android" : "desktop",
    status: session.status,
    title: session.title ?? null,
    projectName: path.basename(session.projectDir || "") || session.id,
    width: session.desktop?.width ?? (isAndroidOnly ? 1080 : 1280),
    height: session.desktop?.height ?? (isAndroidOnly ? 2400 : 800),
    hasControl: snap.hasControl,
    controllerDevice: snap.controllerDevice,
    attention: null,
    createdAt: session.createdAt,
  };
}

function parseHttpControllerId(value: unknown): string {
  if (typeof value !== "string") return "http-controller";
  return value.length >= 8 && value.length <= 64 ? value : "http-controller";
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

const optNum = (v: unknown): number | undefined => (v === undefined ? undefined : Number(v));

function parsePointerAction(
  kind: "move" | "mouseDown" | "mouseUp" | "click" | "doubleClick",
  obj: Record<string, unknown>,
): RemoteInputAction {
  return kind === "move"
    ? { kind, x: Number(obj.x), y: Number(obj.y) }
    : { kind, x: Number(obj.x), y: Number(obj.y), button: optNum(obj.button) };
}

const ACTION_PARSERS: Record<string, (obj: Record<string, unknown>) => RemoteInputAction> = {
  move: (obj) => parsePointerAction("move", obj),
  mouseDown: (obj) => parsePointerAction("mouseDown", obj),
  mouseUp: (obj) => parsePointerAction("mouseUp", obj),
  click: (obj) => parsePointerAction("click", obj),
  doubleClick: (obj) => parsePointerAction("doubleClick", obj),
  scroll: (obj) => ({ kind: "scroll", deltaX: Number(obj.deltaX ?? 0), deltaY: Number(obj.deltaY ?? 0), x: optNum(obj.x), y: optNum(obj.y) }),
  drag: (obj) => ({
    kind: "drag",
    fromX: Number(obj.fromX),
    fromY: Number(obj.fromY),
    toX: Number(obj.toX),
    toY: Number(obj.toY),
    button: optNum(obj.button),
    durationMs: optNum(obj.durationMs),
  }),
  typeText: (obj) => ({ kind: "typeText", text: typeof obj.text === "string" ? obj.text : "" }),
  paste: (obj) => ({
    kind: "paste",
    text: typeof obj.text === "string" ? obj.text : "",
    ...(obj.preserveTrailingNewline === true ? { preserveTrailingNewline: true } : {}),
  }),
  pressKey: (obj) => ({ kind: "pressKey", key: typeof obj.key === "string" ? obj.key : "" }),
};

function parseInputAction(raw: unknown): RemoteInputAction | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const parser = typeof obj.kind === "string" ? ACTION_PARSERS[obj.kind] : undefined;
  return parser?.(obj);
}

class RemoteHubRuntime implements WsHubContext {
  readonly control: RemoteControlManager;
  readonly sessionViewers = new Map<string, Set<WebSocket>>();
  readonly daemonPool = new X11DaemonPool();
  readonly inputDaemonPool = new X11DaemonPool();
  private readonly launchCodes = new Map<string, LaunchCodeEntry>();
  private readonly sessionGrants = new Map<string, SessionGrant>();
  private readonly daemonDirs = new Map<string, { socketDir: string; checkedAt: number }>();
  private readonly androidFrames = new Map<
    string,
    { seq: number; source: "daemon" | "fallback"; daemonSeq?: number; digest?: string }
  >();
  private readonly baseEnv: EnvLike;
  boundPort = 0;

  constructor(
    private readonly options: RemoteHubOptions,
    private readonly assets: Map<string, AssetEntry>,
  ) {
    this.baseEnv = options.registryEnv ?? process.env;
    this.control = new RemoteControlManager({
      ...options.controlDeps,
      daemonPool: options.controlDeps?.daemonPool ?? this.inputDaemonPool,
    });
  }

  parseInputAction = parseInputAction;

  private pruneExpired(): void {
    const now = Date.now();
    for (const [code, entry] of this.launchCodes) {
      if (entry.expiresAt <= now) this.launchCodes.delete(code);
    }
    for (const [cookieId, grant] of this.sessionGrants) {
      if (grant.expiresAt <= now) this.sessionGrants.delete(cookieId);
    }
  }

  mintLaunchCode(opts?: { sessionId?: string }): { code: string; expiresAt: number } {
    this.pruneExpired();
    if (opts?.sessionId !== undefined && !SESSION_ID_RE.test(opts.sessionId)) {
      throw new Error("Invalid sessionId");
    }
    while (this.launchCodes.size >= MAX_PENDING_LAUNCH_CODES) {
      const oldest = this.launchCodes.keys().next().value;
      if (oldest === undefined) break;
      this.launchCodes.delete(oldest);
    }
    const code = randomBytes(32).toString("base64url");
    const expiresAt = Date.now() + LAUNCH_CODE_TTL_MS;
    this.launchCodes.set(code, { code, sessionId: opts?.sessionId, expiresAt });
    return { code, expiresAt };
  }

  async loadRunningSession(sessionId: string): Promise<{ record: SessionRecord; env: EnvLike } | undefined> {
    if (!SESSION_ID_RE.test(sessionId)) return undefined;
    const custom = this.options.resolveSessionEnv !== undefined ? await this.options.resolveSessionEnv(sessionId) : undefined;
    const env = custom ?? this.baseEnv;
    const record = await getSession(sessionId, env).catch(() => undefined);
    return record !== undefined && isRemoteCapableSession(record) ? { record, env } : undefined;
  }

  private async fetchAndroidJpegFromDaemon(
    sessionId: string,
    env: EnvLike,
    params: { quality: number; maxWidth?: number; sinceDamageSeq?: number },
    prev: { seq: number; source: "daemon" | "fallback"; daemonSeq?: number; digest?: string } | undefined,
  ): Promise<X11DaemonResponse | undefined> {
    const daemonSince =
      prev?.source === "daemon" && prev.seq === params.sinceDamageSeq ? prev.daemonSeq : undefined;
    const daemonRes = await callSessionAndroidDaemon(
      sessionId,
      env,
      {
        op: "frameJpeg",
        quality: params.quality,
        ...(params.maxWidth === undefined ? {} : { maxWidth: params.maxWidth }),
        ...(daemonSince === undefined ? {} : { sinceFrameSeq: daemonSince }),
      },
      { timeoutMs: 4_000 },
    );
    if (daemonRes.status !== "ok" || !daemonRes.response.ok) return undefined;
    if (daemonRes.response.unchanged && prev?.source === "daemon") {
      return {
        ok: true,
        width: daemonRes.response.width,
        height: daemonRes.response.height,
        damageSeq: prev.seq,
        unchanged: true,
      };
    }
    const nextSeq = (this.androidFrames.get(sessionId)?.seq ?? 0) + 1;
    this.androidFrames.set(sessionId, {
      seq: nextSeq,
      source: "daemon",
      daemonSeq: daemonRes.response.frameSeq,
    });
    return {
      ok: true,
      width: daemonRes.response.width,
      height: daemonRes.response.height,
      damageSeq: nextSeq,
      unchanged: false,
      jpegBase64: daemonRes.response.jpegBase64,
    };
  }

  private async fetchAndroidJpegFallback(
    sessionId: string,
    serial: string,
    env: EnvLike,
    params: { quality: number; maxWidth?: number; sinceDamageSeq?: number },
    prev: { seq: number; source: "daemon" | "fallback"; daemonSeq?: number; digest?: string } | undefined,
  ): Promise<X11DaemonResponse | undefined> {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "brontes-hub-android-"));
    const pngPath = path.join(tmpDir, `${randomUUID()}.png`);
    try {
      await androidScreenshot({ serial, outPath: pngPath, env, timeoutMs: 4_000 });
      const pngBuf = await fsp.readFile(pngPath);
      const width = pngBuf.length >= 24 ? pngBuf.readUInt32BE(16) : 1080;
      const height = pngBuf.length >= 24 ? pngBuf.readUInt32BE(20) : 2400;
      const digest = createHash("sha256").update(pngBuf).digest("hex");
      if (prev?.source === "fallback" && prev.digest === digest && params.sinceDamageSeq === prev.seq) {
        return { ok: true, width, height, damageSeq: prev.seq, unchanged: true };
      }
      const jpeg = await encodePngFileToJpeg(pngPath, {
        quality: params.quality,
        maxWidth: params.maxWidth,
        env,
      });
      if (jpeg === undefined) return undefined;
      const nextSeq = (this.androidFrames.get(sessionId)?.seq ?? 0) + 1;
      this.androidFrames.set(sessionId, { seq: nextSeq, source: "fallback", digest });
      return {
        ok: true,
        width,
        height,
        damageSeq: nextSeq,
        unchanged: false,
        jpegBase64: jpeg.toString("base64"),
      };
    } catch {
      return undefined;
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async fetchAndroidJpeg(
    sessionId: string,
    serial: string,
    env: EnvLike,
    params: { quality: number; maxWidth?: number; sinceDamageSeq?: number },
  ): Promise<X11DaemonResponse | undefined> {
    const prev = this.androidFrames.get(sessionId);
    const fromDaemon = await this.fetchAndroidJpegFromDaemon(sessionId, env, params, prev);
    if (fromDaemon !== undefined) return fromDaemon;
    return this.fetchAndroidJpegFallback(sessionId, serial, env, params, prev);
  }

  async fetchJpeg(
    sessionId: string,
    env: EnvLike,
    params: { quality: number; maxWidth?: number; sinceDamageSeq?: number; chroma444?: boolean },
    sessionRecord?: SessionRecord,
  ): Promise<X11DaemonResponse | undefined> {
    // Someone is watching remotely.
    void touchSessionUse(sessionId, env).catch(() => {});
    if (this.options.fetchFrameJpeg !== undefined) {
      return this.options.fetchFrameJpeg(sessionId, env, params);
    }
    const record = sessionRecord ?? (await getSession(sessionId, env).catch(() => undefined));
    if (record?.type === "android" && record.android?.serial !== undefined) {
      return this.fetchAndroidJpeg(sessionId, record.android.serial, env, params);
    }
    const now = Date.now();
    let cachedDir = this.daemonDirs.get(sessionId);
    let socketDir = cachedDir !== undefined && now - cachedDir.checkedAt < 2_000 ? cachedDir.socketDir : undefined;
    if (socketDir === undefined) {
      socketDir = await ensureSessionX11Daemon(sessionId, env);
      if (socketDir === undefined) {
        this.daemonDirs.delete(sessionId);
        return undefined;
      }
      this.daemonDirs.set(sessionId, { socketDir, checkedAt: now });
    }
    const res = await this.daemonPool.call(
      socketDir,
      {
        op: "frameJpeg",
        quality: params.quality,
        ...(params.maxWidth === undefined ? {} : { maxWidth: params.maxWidth }),
        ...(params.sinceDamageSeq === undefined ? {} : { sinceDamageSeq: params.sinceDamageSeq }),
        ...(params.chroma444 === undefined ? {} : { chroma444: params.chroma444 }),
      },
      { timeoutMs: 3_000 },
    );
    if (res.status !== "ok") {
      this.daemonDirs.delete(sessionId);
      this.daemonPool.drop(socketDir);
      return undefined;
    }
    return res.response;
  }

  authenticateHttp(req: http.IncomingMessage, requireCsrf: boolean): AuthPrincipal | undefined {
    this.pruneExpired();
    const bearer = bearerToken(req);
    if (bearer !== undefined && timingSafeTokenEqual(bearer, this.options.token)) {
      return { kind: "hub" };
    }
    const cookieId = parseCookie(headerSingle(req, "cookie"), REMOTE_COOKIE_NAME);
    const headerToken = headerSingle(req, "x-brontes-remote-token");
    if (cookieId === undefined || headerToken === undefined) return undefined;
    const grant = this.sessionGrants.get(cookieId);
    if (grant === undefined || grant.expiresAt <= Date.now()) return undefined;
    if (!timingSafeTokenEqual(headerToken, grant.sessionToken)) return undefined;
    if (requireCsrf) {
      const csrf = headerSingle(req, "x-brontes-csrf");
      if (!timingSafeTokenEqual(csrf, grant.csrfToken)) return undefined;
      if (!isAllowedOrigin(headerSingle(req, "origin"), headerSingle(req, "host"), this.boundPort)) return undefined;
    }
    return { kind: "web", scopedSessionId: grant.scopedSessionId, csrfToken: grant.csrfToken };
  }

  authenticateWsToken(req: http.IncomingMessage, token: string): AuthPrincipal | undefined {
    this.pruneExpired();
    if (timingSafeTokenEqual(token, this.options.token)) return { kind: "hub" };
    const cookieId = parseCookie(headerSingle(req, "cookie"), REMOTE_COOKIE_NAME);
    if (cookieId !== undefined) {
      const grant = this.sessionGrants.get(cookieId);
      if (grant !== undefined && grant.expiresAt > Date.now() && timingSafeTokenEqual(token, grant.sessionToken)) {
        return { kind: "web", scopedSessionId: grant.scopedSessionId, csrfToken: grant.csrfToken };
      }
    }
    for (const grant of this.sessionGrants.values()) {
      if (grant.expiresAt > Date.now() && timingSafeTokenEqual(token, grant.sessionToken)) {
        return { kind: "web", scopedSessionId: grant.scopedSessionId, csrfToken: grant.csrfToken };
      }
    }
    return undefined;
  }

  broadcastState(sessionId: string): void {
    const viewers = this.sessionViewers.get(sessionId);
    if (!viewers || viewers.size === 0) return;
    const snap = this.control.snapshot(sessionId);
    const msg = JSON.stringify({
      type: "state",
      hasControl: snap.hasControl,
      generation: snap.generation,
      controllerDevice: snap.controllerDevice,
      leaseExpiresInMs: snap.leaseExpiresInMs,
    });
    for (const ws of viewers) {
      if (ws.readyState === WebSocket.OPEN) ws.send(msg);
    }
  }

  async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const host = headerSingle(req, "host");
    if (!isAllowedHost(host, this.boundPort)) {
      sendJson(res, 403, { ok: false, error: "Host não permitido." });
      return;
    }
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${host}`);
    if ((method === "GET" || method === "HEAD") && this.serveStatic(method, url.pathname, res)) return;
    await this.dispatchApi(req, res, method, url, host!);
  }

  private async dispatchApi(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    url: URL,
    host: string,
  ): Promise<void> {
    const key = `${method} ${url.pathname}`;
    if (key === "POST /api/launch") return this.handleMintLaunch(req, res);
    if (key === "POST /api/launch/exchange") return this.handleExchange(req, res, host);
    if (key === "GET /api/health") return this.handleHealth(req, res);
    if (key === "POST /api/drain") return this.handleDrain(req, res);
    if (key === "GET /api/sessions") return this.handleListSessions(req, res);
    if (key === "POST /api/sessions") return this.handleCreateSession(req, res);
    const match = /^\/api\/sessions\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})(?:\/(frame\.jpg|control))?$/.exec(url.pathname);
    if (match !== null) return this.handleSessionRoute(req, res, method, url, match[1]!, match[2]);
    sendJson(res, 404, { ok: false, error: "Rota não encontrada." });
  }

  private serveStatic(method: string, pathname: string, res: http.ServerResponse): boolean {
    const key = pathname === "/" || /^\/s\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(pathname)
      ? "index"
      : pathname === "/assets/remote.js" || pathname === "/assets/remote.css"
        ? pathname
        : undefined;
    if (key === undefined) return false;
    const asset = this.assets.get(key);
    if (!asset) {
      sendJson(res, 404, { ok: false, error: "Recurso não encontrado." });
      return true;
    }
    res.writeHead(200, remoteSecurityHeaders(asset.contentType));
    res.end(method === "HEAD" ? undefined : asset.data);
    return true;
  }

  private async handleMintLaunch(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.authenticateHttp(req, false)?.kind !== "hub") {
      sendJson(res, 401, { ok: false, error: "Não autorizado." });
      return;
    }
    const body = await readJsonBody(req);
    if (body === undefined) {
      sendJson(res, 400, { ok: false, error: "JSON inválido." });
      return;
    }
    const sid = typeof body.sessionId === "string" && body.sessionId.length > 0 ? body.sessionId : undefined;
    if (sid !== undefined && !SESSION_ID_RE.test(sid)) {
      sendJson(res, 400, { ok: false, error: "sessionId inválido." });
      return;
    }
    const minted = this.mintLaunchCode(sid === undefined ? undefined : { sessionId: sid });
    sendJson(res, 200, { ok: true, code: minted.code, expiresAt: minted.expiresAt, sessionId: sid ?? null });
  }

  private async handleExchange(req: http.IncomingMessage, res: http.ServerResponse, host: string): Promise<void> {
    const origin = headerSingle(req, "origin");
    if (origin !== undefined && !isAllowedOrigin(origin, host, this.boundPort)) {
      sendJson(res, 403, { ok: false, error: "Origin não permitida." });
      return;
    }
    const body = await readJsonBody(req);
    if (body === undefined || typeof body.code !== "string" || body.code.length < 16) {
      sendJson(res, 400, { ok: false, error: "Código de acesso inválido." });
      return;
    }
    this.pruneExpired();
    const entry = this.launchCodes.get(body.code);
    if (entry === undefined || entry.expiresAt <= Date.now()) {
      sendJson(res, 401, { ok: false, error: "Código expirado ou já utilizado." });
      return;
    }
    this.launchCodes.delete(body.code);
    while (this.sessionGrants.size >= MAX_SESSION_GRANTS) {
      const oldest = this.sessionGrants.keys().next().value;
      if (oldest === undefined) break;
      this.sessionGrants.delete(oldest);
    }
    const cookieId = randomBytes(24).toString("base64url");
    const sessionToken = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + SESSION_GRANT_TTL_MS;
    this.sessionGrants.set(cookieId, { cookieId, sessionToken, csrfToken, scopedSessionId: entry.sessionId, expiresAt });
    const cookie = `${REMOTE_COOKIE_NAME}=${cookieId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_GRANT_TTL_MS / 1000)}`;
    sendJson(res, 200, { ok: true, sessionToken, csrfToken, expiresAt, scopedSessionId: entry.sessionId ?? null }, { "Set-Cookie": cookie });
  }

  private handleHealth(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (this.authenticateHttp(req, false) === undefined) {
      sendJson(res, 401, { ok: false, error: "Não autorizado." });
      return;
    }
    sendJson(res, 200, { ok: true, port: this.boundPort, pid: process.pid });
  }

  private handleDrain(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (this.authenticateHttp(req, false)?.kind !== "hub") {
      sendJson(res, 401, { ok: false, error: "Não autorizado." });
      return;
    }
    const busy = this.control.drainIfIdle(DRAIN_TTL_MS);
    if (busy.length > 0) {
      sendJson(res, 409, { ok: false, error: "Controle humano ativo.", sessions: busy });
      return;
    }
    sendJson(res, 200, { ok: true });
  }

  private async handleListSessions(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const principal = this.authenticateHttp(req, false);
    if (principal === undefined) {
      sendJson(res, 401, { ok: false, error: "Não autorizado." });
      return;
    }
    const all = this.options.listLabSessions !== undefined
      ? await this.options.listLabSessions()
      : await listSessions(this.baseEnv).catch(() => []);
    const filtered = all
      .filter(isRemoteCapableSession)
      .filter((s) => principal.scopedSessionId === undefined || s.id === principal.scopedSessionId)
      .map((s) => summarizeSession(s, this.control));
    sendJson(res, 200, { ok: true, sessions: filtered, scopedSessionId: principal.scopedSessionId ?? null });
  }

  private async createRequestedSession(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const type = body.type === "desktop" ? "desktop" : "browser";
    const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
    const startUrl = /^https?:\/\/\S+$/.test(rawUrl) ? rawUrl : undefined;
    const title = typeof body.title === "string" ? body.title.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80) : "";
    const created = type === "desktop"
      ? await createDesktopSession({ projectDir: process.cwd(), env: this.baseEnv, ...(title ? { title } : {}) })
      : await createBrowserSession({
          projectDir: process.cwd(),
          env: this.baseEnv,
          ...(startUrl ? { startUrl } : {}),
          ...(title ? { title } : {}),
        });
    const record = await getSession(created.id, this.baseEnv);
    return record ? (summarizeSession(record, this.control) as unknown as Record<string, unknown>) : { id: created.id, type };
  }

  private async handleCreateSession(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const principal = this.authenticateHttp(req, true);
    if (principal === undefined) return sendJson(res, 401, { ok: false, error: "Não autorizado." });
    if (principal.scopedSessionId !== undefined) return sendJson(res, 403, { ok: false, error: "Acesso restrito a uma sessão específica." });
    const body = await readJsonBody(req);
    if (body === undefined) return sendJson(res, 400, { ok: false, error: "JSON inválido." });
    if (body.isolation === "container") {
      return sendJson(res, 400, { ok: false, error: "Sessões em container ainda não suportam visualização remota." });
    }
    try {
      sendJson(res, 201, { ok: true, session: await this.createRequestedSession(body) });
    } catch {
      sendJson(res, 500, { ok: false, error: "Falha ao criar sessão no Lab." });
    }
  }

  private async handleSessionRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    url: URL,
    sessionId: string,
    sub: string | undefined,
  ): Promise<void> {
    const principal = this.authenticateHttp(req, method !== "GET");
    if (principal === undefined) {
      sendJson(res, 401, { ok: false, error: "Não autorizado." });
      return;
    }
    if (principal.scopedSessionId !== undefined && principal.scopedSessionId !== sessionId) {
      sendJson(res, 403, { ok: false, error: "Sessão fora do escopo autorizado." });
      return;
    }
    if (method === "DELETE" && sub === undefined) return this.handleDeleteSession(principal, sessionId, res);
    if (method === "GET" && sub === "frame.jpg") return this.handleGetFrame(sessionId, url, res);
    if (method === "POST" && sub === "control") return this.handleHttpControl(req, sessionId, res);
    sendJson(res, 404, { ok: false, error: "Rota não encontrada." });
  }

  private async handleDeleteSession(principal: AuthPrincipal, sessionId: string, res: http.ServerResponse): Promise<void> {
    if (principal.scopedSessionId !== undefined) {
      sendJson(res, 403, { ok: false, error: "Acesso restrito não pode destruir sessões." });
      return;
    }
    const loaded = await this.loadRunningSession(sessionId);
    if (loaded === undefined) {
      sendJson(res, 404, { ok: false, error: "Sessão não encontrada." });
      return;
    }
    await this.control.release({ sessionId, reason: "session-ended" });
    const prevDir = this.daemonDirs.get(sessionId)?.socketDir;
    this.daemonDirs.delete(sessionId);
    if (prevDir !== undefined) {
      this.daemonPool.drop(prevDir);
      this.inputDaemonPool.drop(prevDir);
    }
    if (loaded.record.type === "browser") await destroyBrowserSession(sessionId, loaded.env);
    else if (loaded.record.type === "android") await destroyAndroidSession(sessionId, loaded.env);
    else await destroyDesktopSession(sessionId, loaded.env);
    sendJson(res, 200, { ok: true, id: sessionId });
  }

  private async handleGetFrame(sessionId: string, url: URL, res: http.ServerResponse): Promise<void> {
    const loaded = await this.loadRunningSession(sessionId);
    if (loaded === undefined) return sendJson(res, 404, { ok: false, error: "Sessão encerrada ou inexistente." });
    const quality = clampInt(Number(url.searchParams.get("quality")), MIN_JPEG_QUALITY, MAX_JPEG_QUALITY, DEFAULT_JPEG_QUALITY);
    const mwParam = url.searchParams.get("maxWidth");
    const maxWidth = mwParam !== null ? clampInt(Number(mwParam), 160, 3840, 960) : undefined;
    const frame = await this.fetchJpeg(sessionId, loaded.env, { quality, maxWidth });
    if (!frame?.ok || !frame.jpegBase64) return sendJson(res, 503, { ok: false, error: "Quadro indisponível." });
    const sw = frame.width ?? loaded.record.desktop?.width ?? 1280;
    const sh = frame.height ?? loaded.record.desktop?.height ?? 800;
    res.writeHead(200, {
      ...remoteSecurityHeaders("image/jpeg"),
      "X-Brontes-Width": String(sw),
      "X-Brontes-Height": String(sh),
      "X-Brontes-Frame-Width": String(frame.frameWidth ?? sw),
      "X-Brontes-Frame-Height": String(frame.frameHeight ?? sh),
      "X-Brontes-Damage-Seq": String(frame.damageSeq ?? 0),
    });
    res.end(Buffer.from(frame.jpegBase64, "base64"));
  }

  private async handleHttpControl(req: http.IncomingMessage, sessionId: string, res: http.ServerResponse): Promise<void> {
    const loaded = await this.loadRunningSession(sessionId);
    if (loaded === undefined) {
      sendJson(res, 404, { ok: false, error: "Sessão encerrada ou inexistente." });
      return;
    }
    const body = await readJsonBody(req);
    if (body === undefined || typeof body.op !== "string") {
      sendJson(res, 400, { ok: false, error: "Operação inválida." });
      return;
    }
    const controllerId = parseHttpControllerId(body.controllerId);
    await this.dispatchHttpControlOp(sessionId, loaded.env, controllerId, body, res);
  }

  private async dispatchHttpControlOp(
    sessionId: string,
    sessionEnv: EnvLike,
    controllerId: string,
    body: Record<string, unknown>,
    res: http.ServerResponse,
  ): Promise<void> {
    switch (body.op) {
      case "take": {
        const result = await this.control.acquire({
          sessionId,
          env: sessionEnv,
          controllerId,
          controllerDevice: sanitizeDeviceName(body.deviceName),
          callbacks: { onRevoked: () => this.broadcastState(sessionId), onStateChanged: () => this.broadcastState(sessionId) },
        });
        sendJson(res, result.ok ? 200 : 409, result);
        return;
      }
      case "release":
        await this.control.release({ sessionId, controllerId, reason: "returned" });
        sendJson(res, 200, { ok: true });
        return;
      case "heartbeat": {
        const ok = this.control.heartbeat(sessionId, controllerId, Number(body.generation));
        sendJson(res, ok ? 200 : 409, { ok });
        return;
      }
      case "input": {
        const action = parseInputAction(body.action);
        if (action === undefined) {
          sendJson(res, 400, { ok: false, error: "Ação de entrada inválida." });
          return;
        }
        const result = await this.control.dispatchInput({
          sessionId,
          controllerId,
          generation: Number(body.generation),
          seq: Number(body.seq),
          action,
        });
        sendJson(res, result.ok ? 200 : 409, result);
        return;
      }
      default:
        sendJson(res, 400, { ok: false, error: "Operação desconhecida." });
    }
  }

  handleUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer, wss: WebSocketServer): void {
    const reject = (status: number, reason: string): void => {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    const host = headerSingle(req, "host");
    if (!isAllowedHost(host, this.boundPort)) return reject(403, "Forbidden");
    const parsed = new URL(req.url ?? "/", `http://${host}`);
    if (parsed.searchParams.has("token") || parsed.searchParams.has("code")) return reject(400, "Token in query string forbidden");
    const match = /^\/ws\/sessions\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/.exec(parsed.pathname);
    if (match === null) return reject(404, "Not Found");
    const bearer = bearerToken(req);
    const preAuth: AuthPrincipal | undefined =
      bearer !== undefined && timingSafeTokenEqual(bearer, this.options.token) ? { kind: "hub" } : undefined;
    if (preAuth === undefined && !isAllowedOrigin(headerSingle(req, "origin"), host, this.boundPort)) {
      return reject(403, "Invalid Origin");
    }
    wss.handleUpgrade(req, socket, head, (ws) => attachSessionSocket(this, ws, req, match[1]!, preAuth));
  }
}

export async function startRemoteHub(options: RemoteHubOptions): Promise<RemoteHub> {
  if (options.token.length < 32) {
    throw new Error("Remote Hub token must be at least 32 characters");
  }
  const assets = await loadPageAssets(options.pageDir ?? resolveRemotePageDir());
  const runtime = new RemoteHubRuntime(options, assets);
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_WS_TEXT_BYTES });

  const server = http.createServer({ requireHostHeader: false }, (req, res) => {
    void runtime.handleHttp(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: "Erro interno no Hub remoto." });
      else res.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.on("upgrade", (req, socket, head) => runtime.handleUpgrade(req, socket as net.Socket, head, wss));

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, REMOTE_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  runtime.boundPort = (server.address() as net.AddressInfo).port;

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> =>
    (closing ??= (async () => {
      await runtime.control.releaseAll("stopping");
      runtime.daemonPool.closeAll();
      runtime.inputDaemonPool.closeAll();
      for (const client of wss.clients) client.close(4004, "Hub stopping");
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())));
    })());

  return {
    get port(): number {
      return runtime.boundPort;
    },
    control: runtime.control,
    mintLaunchCode: (opts) => runtime.mintLaunchCode(opts),
    close,
  };
}

export async function writeRemoteStateFile(port: number, token: string, env: EnvLike = process.env): Promise<void> {
  const identity = readProcessIdentity(process.pid);
  if (identity === undefined) throw new Error("Could not verify Remote Hub process identity");
  const filePath = remoteStatePath(env);
  await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify({ pid: identity.pid, startTicks: identity.startTicks, port, token, build: currentRemoteBuild() }), { mode: 0o600 });
  await fsp.chmod(tmp, 0o600);
  await fsp.rename(tmp, filePath);
}

export async function removeRemoteStateFile(env: EnvLike = process.env): Promise<void> {
  await fsp.rm(remoteStatePath(env), { force: true }).catch(() => {});
}
