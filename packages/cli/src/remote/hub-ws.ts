import { randomBytes } from "node:crypto";
import type http from "node:http";
import type { EnvLike, SessionRecord } from "@pickforge/lab-core";
import type { X11DaemonResponse } from "@pickforge/lab-desktop-linux";
import { WebSocket, type RawData } from "ws";
import {
  DEFAULT_JPEG_QUALITY,
  DEFAULT_STREAM_FPS,
  MAX_JPEG_QUALITY,
  MAX_STREAM_FPS,
  MIN_JPEG_QUALITY,
  MIN_STREAM_FPS,
  packBinaryJpegFrame,
  sanitizeDeviceName,
  type RemoteInputAction,
} from "./contract.js";
import type { RemoteControlManager } from "./control.js";

export interface AuthPrincipal {
  kind: "hub" | "web";
  scopedSessionId?: string;
  csrfToken?: string;
}

export interface WsHubContext {
  control: RemoteControlManager;
  sessionViewers: Map<string, Set<WebSocket>>;
  authenticateWsToken(req: http.IncomingMessage, token: string): AuthPrincipal | undefined;
  loadRunningSession(sessionId: string): Promise<{ record: SessionRecord; env: EnvLike } | undefined>;
  fetchJpeg(
    sessionId: string,
    env: EnvLike,
    params: { quality: number; maxWidth?: number; sinceDamageSeq?: number; chroma444?: boolean },
    sessionRecord?: SessionRecord,
  ): Promise<X11DaemonResponse | undefined>;
  broadcastState(sessionId: string): void;
  parseInputAction(raw: unknown): RemoteInputAction | undefined;
}

interface ClientStreamConfig {
  maxWidth: number;
  quality: number;
  minQuality: number;
  chroma444: boolean;
  fps: number;
  paused: boolean;
}

function clampInt(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

class SessionSocketHandler {
  private readonly controllerId = randomBytes(12).toString("base64url");
  private principal?: AuthPrincipal;
  private deviceName = "Dispositivo remoto";
  private closed = false;
  private streamTimer?: NodeJS.Timeout;
  private authDeadline?: NodeJS.Timeout;
  private settleTimer?: NodeJS.Timeout;
  private inputPumpFast?: NodeJS.Timeout;
  private inFlightFrame = false;
  private inputQueue: Promise<void> = Promise.resolve();
  private pendingInputs = 0;
  private daemonIncompatibleNotified = false;
  private lastDamageSeq?: number;
  private streamEpoch = 0;
  private frameSeq = 0;
  private lastAckedFrameSeq = 0;
  private slowStreak = 0;
  private lastSentQuality = DEFAULT_JPEG_QUALITY;
  private adaptiveQuality = DEFAULT_JPEG_QUALITY;
  private cachedSession?: { record: SessionRecord; env: EnvLike; checkedAt: number };
  private config: ClientStreamConfig = {
    maxWidth: 1280,
    quality: DEFAULT_JPEG_QUALITY,
    minQuality: 58,
    chroma444: true,
    fps: DEFAULT_STREAM_FPS,
    paused: false,
  };

  constructor(
    private readonly ctx: WsHubContext,
    private readonly ws: WebSocket,
    private readonly req: http.IncomingMessage,
    private readonly sessionId: string,
    preAuth?: AuthPrincipal,
  ) {
    this.principal = preAuth;
  }

  start(): void {
    if (this.principal !== undefined) {
      void this.startStreaming();
    } else {
      this.authDeadline = setTimeout(() => {
        if (this.principal === undefined && !this.closed) {
          this.ws.close(4401, "Auth timeout");
        }
      }, 5_000);
      this.authDeadline.unref();
    }
    this.ws.on("message", (raw, isBinary) => this.onMessage(raw, isBinary));
    this.ws.on("close", () => this.cleanup());
    this.ws.on("error", () => this.cleanup());
  }

  private sendEvent(payload: unknown): void {
    if (!this.closed && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  private cleanup(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.streamTimer !== undefined) clearInterval(this.streamTimer);
    if (this.authDeadline !== undefined) clearTimeout(this.authDeadline);
    if (this.settleTimer !== undefined) clearTimeout(this.settleTimer);
    if (this.inputPumpFast !== undefined) clearTimeout(this.inputPumpFast);
    this.ctx.sessionViewers.get(this.sessionId)?.delete(this.ws);
    if (this.ctx.control.isController(this.sessionId, this.controllerId)) {
      void this.ctx.control.release({
        sessionId: this.sessionId,
        controllerId: this.controllerId,
        reason: "disconnected",
      });
    }
  }

  private reschedule(): void {
    if (this.streamTimer !== undefined) clearInterval(this.streamTimer);
    const intervalMs = Math.max(33, Math.round(1000 / this.config.fps));
    this.streamTimer = setInterval(() => {
      void this.pumpFrame();
    }, intervalMs);
    this.streamTimer.unref();
  }

  private async resolveRunningSession(force = false): Promise<{ record: SessionRecord; env: EnvLike } | undefined> {
    const now = Date.now();
    if (!force && this.cachedSession !== undefined && now - this.cachedSession.checkedAt < 500) {
      return this.cachedSession;
    }
    const loaded = await this.ctx.loadRunningSession(this.sessionId);
    if (loaded === undefined) {
      this.cachedSession = undefined;
      return undefined;
    }
    this.cachedSession = { ...loaded, checkedAt: now };
    return this.cachedSession;
  }

  private async startStreaming(): Promise<void> {
    let set = this.ctx.sessionViewers.get(this.sessionId);
    if (!set) {
      set = new Set();
      this.ctx.sessionViewers.set(this.sessionId, set);
    }
    set.add(this.ws);
    const loaded = await this.resolveRunningSession(true);
    if (loaded === undefined) {
      this.sendEvent({ type: "sessionEnded", reason: "gone" });
      this.ws.close(4003, "Session not found");
      return;
    }
    const snap = this.ctx.control.snapshot(this.sessionId);
    const isAndroid = loaded.record.type === "android";
    this.sendEvent({
      type: "hello",
      sessionId: this.sessionId,
      surfaceKind: isAndroid ? "android" : "desktop",
      title: loaded.record.title ?? null,
      width: loaded.record.desktop?.width ?? (isAndroid ? 1080 : 1280),
      height: loaded.record.desktop?.height ?? (isAndroid ? 2400 : 800),
      hasControl: snap.hasControl,
      generation: snap.generation,
      controllerDevice: snap.controllerDevice,
      leaseExpiresInMs: snap.leaseExpiresInMs,
    });
    void this.pumpFrame();
    this.reschedule();
  }

  private scheduleCrispSettle(): void {
    if (this.settleTimer !== undefined) clearTimeout(this.settleTimer);
    if (this.lastSentQuality >= this.config.quality) return;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined;
      if (this.closed || this.config.paused) return;
      this.adaptiveQuality = this.config.quality;
      this.streamEpoch += 1;
      this.lastDamageSeq = undefined;
      void this.pumpFrame();
    }, 240);
    this.settleTimer.unref();
  }

  private schedulePostInputPump(): void {
    if (this.inputPumpFast !== undefined || this.inFlightFrame) return;
    this.inputPumpFast = setTimeout(() => {
      this.inputPumpFast = undefined;
      void this.pumpFrame();
    }, 18);
    this.inputPumpFast.unref();
  }

  private async pumpFrame(): Promise<void> {
    if (this.closed || this.principal === undefined || this.config.paused || this.inFlightFrame) return;
    if (this.ws.readyState !== WebSocket.OPEN) return;
    if (this.ws.bufferedAmount > 512 * 1024 || this.frameSeq - this.lastAckedFrameSeq > 4) {
      this.slowStreak += 1;
      if (this.slowStreak >= 2) {
        this.adaptiveQuality = Math.max(this.config.minQuality, this.adaptiveQuality - 6);
      }
      return;
    }
    this.inFlightFrame = true;
    const startedAt = Date.now();
    let retryEpoch = false;
    try {
      retryEpoch = await this.captureAndSend(startedAt);
    } finally {
      this.inFlightFrame = false;
    }
    if (retryEpoch && !this.closed) {
      queueMicrotask(() => {
        void this.pumpFrame();
      });
    }
  }

  private adjustQuality(elapsed: number): void {
    if (elapsed > 140) {
      this.slowStreak += 1;
      if (this.slowStreak >= 2) {
        this.adaptiveQuality = Math.max(this.config.minQuality, this.adaptiveQuality - 6);
      }
    } else {
      this.slowStreak = 0;
      if (elapsed < 70 && this.adaptiveQuality < this.config.quality) {
        this.adaptiveQuality = Math.min(this.config.quality, this.adaptiveQuality + 4);
      }
    }
  }

  private sendJpegPacket(resp: X11DaemonResponse, desktop: SessionRecord["desktop"]): void {
    this.frameSeq += 1;
    const sw = resp.width ?? desktop?.width ?? 1280;
    const sh = resp.height ?? desktop?.height ?? 800;
    this.ws.send(
      packBinaryJpegFrame({
        sessionWidth: sw,
        sessionHeight: sh,
        frameWidth: resp.frameWidth ?? sw,
        frameHeight: resp.frameHeight ?? sh,
        seq: this.frameSeq,
        jpeg: Buffer.from(resp.jpegBase64!, "base64"),
      }),
      { binary: true },
    );
  }

  private async captureAndSend(startedAt: number): Promise<boolean> {
    const loaded = await this.resolveRunningSession(false);
    if (loaded === undefined) {
      this.sendEvent({ type: "sessionEnded", reason: "gone" });
      await this.ctx.control.release({ sessionId: this.sessionId, reason: "session-ended" });
      this.ws.close(4003, "Session ended");
      return false;
    }
    const epoch = this.streamEpoch;
    const targetQuality = Math.min(this.config.quality, this.adaptiveQuality);
    const resp = await this.ctx.fetchJpeg(
      this.sessionId,
      loaded.env,
      {
        quality: targetQuality,
        maxWidth: this.config.maxWidth,
        sinceDamageSeq: this.lastDamageSeq,
        chroma444: this.config.chroma444,
      },
      loaded.record,
    );
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return false;
    if (!resp?.ok) {
      // Immediately drop cached session metadata so a vanished session closes on the next tick.
      this.cachedSession = undefined;
      if (resp?.error && /unknown.*op|frameJpeg/i.test(resp.error) && !this.daemonIncompatibleNotified) {
        this.daemonIncompatibleNotified = true;
        this.sendEvent({
          type: "error",
          code: "DAEMON_INCOMPATIBLE",
          error: "Sessão usa daemon antigo sem captura JPEG. Reinicie a sessão no Lab.",
        });
      }
      return false;
    }
    if (epoch !== this.streamEpoch) {
      // Config/keyframe changed mid-flight; do not advance lastDamageSeq with stale settings.
      return true;
    }
    if (resp.damageSeq !== undefined) this.lastDamageSeq = resp.damageSeq;
    if (resp.unchanged === true || !resp.jpegBase64) return false;
    this.lastSentQuality = targetQuality;
    this.sendJpegPacket(resp, loaded.record.desktop);
    this.adjustQuality(Date.now() - startedAt);
    this.scheduleCrispSettle();
    return false;
  }

  private onMessage(raw: RawData, isBinary: boolean): void {
    if (isBinary) {
      this.ws.close(1003, "Binary client frames unsupported");
      return;
    }
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw.toString("utf8"));
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    if (this.principal === undefined) {
      this.handleAuthMessage(msg);
      return;
    }
    this.handleAuthedMessage(msg);
  }

  private handleAuthMessage(msg: Record<string, unknown>): void {
    if (msg.type !== "auth" || typeof msg.token !== "string") {
      this.ws.close(4401, "Authentication required");
      return;
    }
    const authed = this.ctx.authenticateWsToken(this.req, msg.token);
    if (authed === undefined || (authed.scopedSessionId !== undefined && authed.scopedSessionId !== this.sessionId)) {
      this.ws.close(4401, "Unauthorized");
      return;
    }
    this.principal = authed;
    this.deviceName = sanitizeDeviceName(msg.deviceName);
    if (this.authDeadline !== undefined) clearTimeout(this.authDeadline);
    void this.startStreaming();
  }

  private handleAuthedMessage(msg: Record<string, unknown>): void {
    switch (msg.type) {
      case "ping":
        this.sendEvent({ type: "pong", ts: Date.now() });
        return;
      case "frameAck": {
        const seq = Number(msg.seq);
        if (Number.isSafeInteger(seq) && seq > this.lastAckedFrameSeq) {
          this.lastAckedFrameSeq = Math.min(seq, this.frameSeq);
        }
        return;
      }
      case "config":
        this.applyConfig(msg);
        return;
      case "take":
        void this.handleTake(msg);
        return;
      case "release":
        void this.ctx.control.release({
          sessionId: this.sessionId,
          controllerId: this.controllerId,
          reason: "returned",
        });
        return;
      case "heartbeat":
        if (
          !this.ctx.control.heartbeat(this.sessionId, this.controllerId, Number(msg.generation)) &&
          this.ctx.control.isController(this.sessionId, this.controllerId)
        ) {
          this.sendEvent({ type: "revoked", reason: "lease-lost" });
        }
        return;
      case "input":
        this.handleInput(msg);
        return;
      default:
        return;
    }
  }

  private applyConfig(msg: Record<string, unknown>): void {
    const prev = this.config;
    const nextQuality = clampInt(msg.quality, MIN_JPEG_QUALITY, MAX_JPEG_QUALITY, prev.quality);
    const nextMaxWidth = clampInt(msg.maxWidth, 160, 3840, prev.maxWidth);
    const nextChroma444 = typeof msg.chroma444 === "boolean" ? msg.chroma444 : prev.chroma444;
    const nextMinQuality = clampInt(
      msg.minQuality,
      MIN_JPEG_QUALITY,
      nextQuality,
      Math.min(nextQuality, prev.minQuality),
    );
    const nextPaused = typeof msg.paused === "boolean" ? msg.paused : prev.paused;
    this.config = {
      maxWidth: nextMaxWidth,
      quality: nextQuality,
      minQuality: nextMinQuality,
      chroma444: nextChroma444,
      fps: clampInt(msg.fps, MIN_STREAM_FPS, MAX_STREAM_FPS, prev.fps),
      paused: nextPaused,
    };
    const qualityUpgraded =
      nextQuality > prev.quality ||
      nextMaxWidth > prev.maxWidth ||
      (nextChroma444 && !prev.chroma444);
    this.adaptiveQuality = qualityUpgraded
      ? nextQuality
      : Math.max(nextMinQuality, Math.min(this.adaptiveQuality, nextQuality));
    if (msg.forceKeyframe === true || qualityUpgraded || (prev.paused && !nextPaused)) {
      this.streamEpoch += 1;
      this.lastDamageSeq = undefined;
      this.lastAckedFrameSeq = this.frameSeq;
    }
    this.reschedule();
    if (!this.config.paused) void this.pumpFrame();
  }

  private async handleTake(msg: Record<string, unknown>): Promise<void> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return;
    if (typeof msg.deviceName === "string") this.deviceName = sanitizeDeviceName(msg.deviceName);
    const loaded = await this.ctx.loadRunningSession(this.sessionId);
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return;
    if (loaded === undefined) {
      this.sendEvent({ type: "sessionEnded", reason: "gone" });
      return;
    }
    const result = await this.ctx.control.acquire({
      sessionId: this.sessionId,
      env: loaded.env,
      controllerId: this.controllerId,
      controllerDevice: this.deviceName,
      callbacks: {
        onRevoked: (reason) => {
          this.sendEvent({ type: "revoked", reason });
          this.ctx.broadcastState(this.sessionId);
        },
        onStateChanged: () => this.ctx.broadcastState(this.sessionId),
      },
    });
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      if (result.ok) {
        void this.ctx.control.release({
          sessionId: this.sessionId,
          controllerId: this.controllerId,
          reason: "disconnected",
        });
      }
      return;
    }
    if (result.ok) {
      this.sendEvent({
        type: "controlGranted",
        generation: result.generation,
        leaseExpiresInMs: result.leaseExpiresInMs,
      });
      this.streamEpoch += 1;
      this.lastDamageSeq = undefined;
      this.lastAckedFrameSeq = this.frameSeq;
      void this.pumpFrame();
    } else {
      this.sendEvent({ type: "controlDenied", error: result.error });
    }
  }

  private handleInput(msg: Record<string, unknown>): void {
    const action = this.ctx.parseInputAction(msg.action);
    const seq = Number(msg.seq);
    const generation = Number(msg.generation);
    if (action === undefined) {
      this.sendEvent({ type: "ack", seq, ok: false, code: "INVALID_INPUT", error: "Ação inválida." });
      return;
    }
    const queueLimit = action.kind === "mouseUp" ? 40 : 32;
    if (this.pendingInputs >= queueLimit) {
      this.sendEvent({ type: "ack", seq, ok: false, code: "INPUT_OVERFLOW", error: "Fila de entrada cheia." });
      return;
    }
    const receivedAtMs = performance.now();
    this.pendingInputs += 1;
    this.inputQueue = this.inputQueue
      .then(async () => {
        if (this.closed || this.ws.readyState !== WebSocket.OPEN) return;
        const res = await this.ctx.control.dispatchInput({
          sessionId: this.sessionId,
          controllerId: this.controllerId,
          generation,
          seq,
          action,
          receivedAtMs,
        });
        this.sendEvent({ type: "ack", seq, ...res });
        if (res.ok) {
          this.schedulePostInputPump();
        }
      })
      .catch(() => {})
      .finally(() => {
        this.pendingInputs = Math.max(0, this.pendingInputs - 1);
      });
  }
}

export function attachSessionSocket(
  ctx: WsHubContext,
  ws: WebSocket,
  req: http.IncomingMessage,
  sessionId: string,
  preAuth?: AuthPrincipal,
): void {
  new SessionSocketHandler(ctx, ws, req, sessionId, preAuth).start();
}
