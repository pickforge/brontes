import { performance } from "node:perf_hooks";
import {
  callSessionAndroidDaemon,
  pressKey as androidPressKey,
  swipe as androidSwipe,
  tap as androidTap,
  typeText as androidTypeText,
} from "@pickforge/lab-android";
import {
  acquireHumanLease,
  getSession,
  releaseHumanLease,
  type EnvLike,
} from "@pickforge/lab-core";
import {
  callSessionX11Daemon,
  endHumanTakeover,
  ensureSessionX11Daemon,
  MAX_DRAG_DURATION_MS,
  MAX_SCROLL_STEPS,
  releaseStuckInput,
  startHumanTakeover,
  type HumanTakeoverHandle,
  type X11DaemonPool,
  type X11DaemonRequest,
} from "@pickforge/lab-desktop-linux";
import { holdHumanLease, type SpawnWatchdogFn } from "../commands/takeover-hold.js";
import {
  CLIENT_HEARTBEAT_TIMEOUT_MS,
  LEASE_SAFETY_MARGIN_MS,
  validateRemoteText,
  type RemoteInputAction,
} from "./contract.js";

export type RemoteRevokeReason =
  | "returned"
  | "taken-over"
  | "disconnected"
  | "heartbeat-timeout"
  | "lease-lost"
  | "session-ended"
  | "stopping";

export interface RemoteControllerCallbacks {
  onRevoked(reason: RemoteRevokeReason): void;
  onStateChanged?(): void;
}

export interface RemoteControlSnapshot {
  hasControl: boolean;
  generation: number;
  controllerId: string | null;
  controllerDevice: string | null;
  leaseExpiresInMs: number;
}

export interface RemoteControlDeps {
  startTakeover?: typeof startHumanTakeover;
  endTakeover?: typeof endHumanTakeover;
  ensureDaemon?: typeof ensureSessionX11Daemon;
  callDaemon?: typeof callSessionX11Daemon;
  daemonPool?: X11DaemonPool;
  releaseStuck?: typeof releaseStuckInput;
  spawnWatchdog?: SpawnWatchdogFn;
  heartbeatTimeoutMs?: number;
  leaseSafetyMarginMs?: number;
  nowMs?: () => number;
}

interface ActiveSlot {
  sessionId: string;
  env: EnvLike;
  socketDir?: string;
  androidSerial?: string;
  legacyPointerDowns: Map<number, { x: number; y: number }>;
  abortController: AbortController;
  generation: number;
  controllerId: string;
  controllerDevice: string;
  callbacks: RemoteControllerCallbacks;
  handle: HumanTakeoverHandle;
  held: ReturnType<typeof holdHumanLease>;
  leaseExpiresAtMs: number;
  lastHeartbeatMs: number;
  lastSeq: number;
  idleTimer: NodeJS.Timeout;
  ending?: Promise<void>;
}

/**
 * Single-writer human control lease manager for the Brontes Remote Hub.
 *
 * Security invariants enforced:
 * - Always uses `transport: "viewer"`, keeping x11vnc strictly read-only.
 * - Exclusive per-session controller with monotonic generation and sequence checks.
 * - Client heartbeat strictly gates lease renewal (`holdHumanLease.shouldRenew`).
 * - Remote input stops strictly before `checkHumanLeaseBusy` expiry (`LEASE_SAFETY_MARGIN_MS`).
 * - Always releases stuck keys/buttons on release/revoke/disconnect.
 */
export class RemoteControlManager {
  private readonly slots = new Map<string, ActiveSlot>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly generations = new Map<string, number>();
  private drainUntilMs = Number.NEGATIVE_INFINITY;
  private readonly deps: Required<Pick<RemoteControlDeps, "heartbeatTimeoutMs" | "leaseSafetyMarginMs" | "nowMs">> &
    Omit<RemoteControlDeps, "heartbeatTimeoutMs" | "leaseSafetyMarginMs" | "nowMs">;

  constructor(deps: RemoteControlDeps = {}) {
    this.deps = {
      ...deps,
      heartbeatTimeoutMs: deps.heartbeatTimeoutMs ?? CLIENT_HEARTBEAT_TIMEOUT_MS,
      leaseSafetyMarginMs: deps.leaseSafetyMarginMs ?? LEASE_SAFETY_MARGIN_MS,
      nowMs: deps.nowMs ?? (() => performance.now()),
    };
  }

  snapshot(sessionId: string): RemoteControlSnapshot {
    const slot = this.slots.get(sessionId);
    const generation = this.generations.get(sessionId) ?? 0;
    if (slot === undefined) {
      return {
        hasControl: false,
        generation,
        controllerId: null,
        controllerDevice: null,
        leaseExpiresInMs: 0,
      };
    }
    const remaining = Math.max(0, Math.round(slot.leaseExpiresAtMs - this.deps.nowMs()));
    return {
      hasControl: true,
      generation: slot.generation,
      controllerId: slot.controllerId,
      controllerDevice: slot.controllerDevice,
      leaseExpiresInMs: remaining,
    };
  }

  /**
   * Refuse new grants for `ms` when no session holds or is changing control, so a
   * caller can stop the Hub without dropping a person. Otherwise return the busy sessions.
   */
  drainIfIdle(ms: number): string[] {
    const busy = [...new Set([...this.slots.keys(), ...this.pending.keys()])];
    if (busy.length === 0) this.drainUntilMs = this.deps.nowMs() + ms;
    return busy;
  }

  isController(sessionId: string, controllerId: string): boolean {
    return this.slots.get(sessionId)?.controllerId === controllerId;
  }

  private async enqueue<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.pending.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => gate);
    this.pending.set(sessionId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.pending.get(sessionId) === tail) {
        this.pending.delete(sessionId);
      }
    }
  }

  async acquire(params: {
    sessionId: string;
    env: EnvLike;
    controllerId: string;
    controllerDevice: string;
    callbacks: RemoteControllerCallbacks;
  }): Promise<{ ok: true; generation: number; leaseExpiresInMs: number } | { ok: false; error: string }> {
    return this.enqueue(params.sessionId, async () => {
      if (this.deps.nowMs() < this.drainUntilMs) {
        return { ok: false, error: "O Hub está reiniciando. Tente de novo em instantes." };
      }
      const existing = this.slots.get(params.sessionId);
      if (existing !== undefined) {
        if (existing.controllerId === params.controllerId) {
          existing.lastHeartbeatMs = this.deps.nowMs();
          return {
            ok: true,
            generation: existing.generation,
            leaseExpiresInMs: Math.max(0, Math.round(existing.leaseExpiresAtMs - this.deps.nowMs())),
          };
        }
        // Last explicit take wins: cleanly revoke previous controller first.
        await this.releaseSlotLocked(existing, "taken-over");
      }

      const session = await getSession(params.sessionId, params.env).catch(() => undefined);
      if (session?.type === "android" && session.android?.serial !== undefined) {
        return this.acquireAndroidSlot(params, session.android.serial, session.projectDir);
      }

      const startTakeover = this.deps.startTakeover ?? startHumanTakeover;
      const ensureDaemon = this.deps.ensureDaemon ?? ensureSessionX11Daemon;

      const daemonDir = await ensureDaemon(params.sessionId, params.env);
      if (daemonDir === undefined) {
        return { ok: false, error: "Daemon X11 indisponível para controle remoto desta sessão." };
      }

      let handle: HumanTakeoverHandle;
      try {
        handle = await startTakeover(params.sessionId, {
          transport: "viewer",
          registryEnv: params.env,
          env: params.env,
        });
      } catch {
        return {
          ok: false,
          error: "Não foi possível assumir o controle da sessão.",
        };
      }

      return this.activateSlot(params, handle, undefined, daemonDir);
    });
  }

  private async acquireAndroidSlot(
    params: {
      sessionId: string;
      env: EnvLike;
      controllerId: string;
      controllerDevice: string;
      callbacks: RemoteControllerCallbacks;
    },
    serial: string,
    projectDir: string,
  ): Promise<{ ok: true; generation: number; leaseExpiresInMs: number } | { ok: false; error: string }> {
    try {
      const lease = await acquireHumanLease(params.sessionId, params.env, {
        inputTransport: "viewer",
      });
      const { vncPid: _vp, vncStartTimeTicks: _vt, vncPort: _vpt, ...baseLease } = lease;
      const handle: HumanTakeoverHandle = {
        ...baseLease,
        transport: "viewer",
        display: "",
        projectDir,
      };
      return this.activateSlot(params, handle, serial);
    } catch {
      return {
        ok: false,
        error: "Não foi possível assumir o controle remoto da sessão Android.",
      };
    }
  }

  private activateSlot(
    params: {
      sessionId: string;
      env: EnvLike;
      controllerId: string;
      controllerDevice: string;
      callbacks: RemoteControllerCallbacks;
    },
    handle: HumanTakeoverHandle,
    androidSerial?: string,
    socketDir?: string,
  ): { ok: true; generation: number; leaseExpiresInMs: number } {
    const now = this.deps.nowMs();
    const generation = (this.generations.get(params.sessionId) ?? 0) + 1;
    this.generations.set(params.sessionId, generation);

    const ttlRemaining = Math.max(1_000, Date.parse(handle.expiresAt) - Date.now());
    let slot!: ActiveSlot;

    const held = holdHumanLease(handle, {
      registryEnv: params.env,
      spawnWatchdog: this.deps.spawnWatchdog,
      shouldRenew: () => this.deps.nowMs() - slot.lastHeartbeatMs <= this.deps.heartbeatTimeoutMs,
      onRenew: (expiresAt) => {
        const ms = expiresAt !== undefined ? Math.max(0, Date.parse(expiresAt) - Date.now()) : handle.ttlMs;
        slot.leaseExpiresAtMs = this.deps.nowMs() + ms;
        slot.callbacks.onStateChanged?.();
      },
      onLost: () => {
        void this.release({
          sessionId: params.sessionId,
          controllerId: params.controllerId,
          reason: "lease-lost",
        });
      },
    });

    const idleTimer = setInterval(() => {
      if (this.deps.nowMs() - slot.lastHeartbeatMs > this.deps.heartbeatTimeoutMs) {
        void this.release({
          sessionId: params.sessionId,
          controllerId: params.controllerId,
          reason: "heartbeat-timeout",
        });
      }
    }, Math.max(1_000, Math.min(5_000, Math.floor(this.deps.heartbeatTimeoutMs / 3))));
    idleTimer.unref();

    slot = {
      sessionId: params.sessionId,
      env: params.env,
      ...(socketDir === undefined ? {} : { socketDir }),
      ...(androidSerial === undefined ? {} : { androidSerial }),
      legacyPointerDowns: new Map(),
      abortController: new AbortController(),
      generation,
      controllerId: params.controllerId,
      controllerDevice: params.controllerDevice,
      callbacks: params.callbacks,
      handle,
      held,
      leaseExpiresAtMs: now + ttlRemaining,
      lastHeartbeatMs: now,
      lastSeq: 0,
      idleTimer,
    };
    this.slots.set(params.sessionId, slot);
    slot.callbacks.onStateChanged?.();
    return {
      ok: true,
      generation,
      leaseExpiresInMs: Math.round(ttlRemaining),
    };
  }

  heartbeat(sessionId: string, controllerId: string, generation: number): boolean {
    const slot = this.slots.get(sessionId);
    if (slot === undefined || slot.controllerId !== controllerId || slot.generation !== generation) {
      return false;
    }
    slot.lastHeartbeatMs = this.deps.nowMs();
    return true;
  }

  async dispatchInput(params: {
    sessionId: string;
    controllerId: string;
    generation: number;
    seq: number;
    action: RemoteInputAction;
    receivedAtMs?: number;
  }): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
    const rpc = buildDaemonInputRpc(params.action);
    if (rpc === undefined) {
      return { ok: false, code: "INVALID_INPUT", error: "Evento de entrada inválido." };
    }
    const receivedAtMs = params.receivedAtMs ?? this.deps.nowMs();
    return this.enqueue(params.sessionId, () => this.dispatchInputLocked({ ...params, receivedAtMs }, rpc));
  }

  private async dispatchInputLocked(
    params: { sessionId: string; controllerId: string; generation: number; seq: number; receivedAtMs: number },
    rpc: X11DaemonRequest,
  ): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
    const slot = this.slots.get(params.sessionId);
    if (slot === undefined || slot.controllerId !== params.controllerId) {
      return { ok: false, code: "NO_CONTROL", error: "Você não está no controle desta sessão." };
    }
    if (slot.generation !== params.generation) {
      return { ok: false, code: "STALE_GENERATION", error: "Geração de controle expirada." };
    }
    if (!Number.isSafeInteger(params.seq) || params.seq <= slot.lastSeq) {
      return { ok: false, code: "STALE_SEQ", error: "Evento fora de ordem ignorado." };
    }
    const now = this.deps.nowMs();
    if (now - slot.lastHeartbeatMs > this.deps.heartbeatTimeoutMs) {
      await this.releaseSlotLocked(slot, "heartbeat-timeout");
      return { ok: false, code: "HEARTBEAT_EXPIRED", error: "Controle encerrado por inatividade." };
    }
    // Never inject input close to or after lease expiry (before checkHumanLeaseBusy stops blocking agents).
    if (now >= slot.leaseExpiresAtMs - this.deps.leaseSafetyMarginMs) {
      await this.releaseSlotLocked(slot, "lease-lost");
      return { ok: false, code: "LEASE_EXPIRING", error: "Autorização de controle expirando." };
    }

    slot.lastSeq = params.seq;
    // Track receipt time (never execution time) so a burst of queued drags cannot extend the heartbeat window.
    if (params.receivedAtMs > slot.lastHeartbeatMs) {
      slot.lastHeartbeatMs = Math.min(params.receivedAtMs, now);
    }

    if (slot.androidSerial !== undefined) {
      const remainingMs = Math.max(0, slot.leaseExpiresAtMs - now);
      return dispatchAndroidRemoteInput({
        sessionId: slot.sessionId,
        serial: slot.androidSerial,
        env: slot.env,
        rpc,
        timeoutMs: Math.min(4_000, Math.max(500, remainingMs - 500)),
        signal: slot.abortController.signal,
      });
    }
    return this.dispatchDesktopRpc(slot, rpc, now);
  }

  private sendDesktopRpc(slot: ActiveSlot, req: X11DaemonRequest, timeoutMs: number) {
    const opts = { timeoutMs, signal: slot.abortController.signal };
    if (this.deps.callDaemon === undefined && this.deps.daemonPool !== undefined && slot.socketDir !== undefined) {
      return this.deps.daemonPool.call(slot.socketDir, req, opts);
    }
    return (this.deps.callDaemon ?? callSessionX11Daemon)(slot.sessionId, slot.env, req, opts);
  }

  private async tryLegacyPointerFallback(
    slot: ActiveSlot,
    rpc: X11DaemonRequest,
    errText: string,
    timeoutMs: number,
  ): Promise<boolean> {
    if (!/unknown variant `(mouseDown|mouseUp)`/i.test(errText)) return false;
    const button = rpc.op === "mouseDown" || rpc.op === "mouseUp" ? (rpc.button ?? 1) : 1;
    if (rpc.op === "mouseDown") {
      slot.legacyPointerDowns.set(button, { x: rpc.x, y: rpc.y });
      return true;
    }
    if (rpc.op !== "mouseUp") return false;
    const start = slot.legacyPointerDowns.get(button);
    slot.legacyPointerDowns.delete(button);
    if (start === undefined) return true;
    const moved = Math.hypot(rpc.x - start.x, rpc.y - start.y) > 4;
    const fallback: X11DaemonRequest = moved
      ? { op: "drag", fromX: start.x, fromY: start.y, toX: rpc.x, toY: rpc.y, button, durationMs: 120 }
      : { op: "click", x: rpc.x, y: rpc.y, button };
    const fbRes = await this.sendDesktopRpc(slot, fallback, timeoutMs);
    return fbRes.status === "ok" && fbRes.response.ok;
  }

  private async dispatchDesktopRpc(
    slot: ActiveSlot,
    rpc: X11DaemonRequest,
    now: number,
  ): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
    const budgetMs = Math.min(4_000, Math.floor(slot.leaseExpiresAtMs - this.deps.leaseSafetyMarginMs - now));
    if (budgetMs <= 0) {
      await this.releaseSlotLocked(slot, "lease-lost");
      return { ok: false, code: "LEASE_EXPIRING", error: "Autorização de controle expirando." };
    }
    const res = await this.sendDesktopRpc(slot, rpc, budgetMs);
    if (res.status === "ok" && res.response.ok) {
      if (rpc.op === "releaseAll") slot.legacyPointerDowns.clear();
      else if (rpc.op === "mouseUp") slot.legacyPointerDowns.delete(rpc.button ?? 1);
      return { ok: true };
    }
    const errText = res.status === "ok" ? (res.response.error ?? "") : "";
    const remaining = Math.min(4_000, Math.floor(slot.leaseExpiresAtMs - this.deps.leaseSafetyMarginMs - this.deps.nowMs()));
    if (remaining > 0 && (await this.tryLegacyPointerFallback(slot, rpc, errText, remaining))) {
      return { ok: true };
    }
    return { ok: false, code: "INPUT_FAILED", error: "Falha ao aplicar entrada." };
  }

  async release(params: {
    sessionId: string;
    controllerId?: string;
    reason: RemoteRevokeReason;
  }): Promise<void> {
    await this.enqueue(params.sessionId, async () => {
      const slot = this.slots.get(params.sessionId);
      if (slot === undefined) return;
      if (params.controllerId !== undefined && slot.controllerId !== params.controllerId) {
        return;
      }
      await this.releaseSlotLocked(slot, params.reason);
    });
  }

  async releaseAll(reason: RemoteRevokeReason = "stopping"): Promise<void> {
    const ids = [...this.slots.keys()];
    await Promise.all(ids.map((sessionId) => this.release({ sessionId, reason })));
  }

  private async releaseSlotLocked(slot: ActiveSlot, reason: RemoteRevokeReason): Promise<void> {
    if (slot.ending !== undefined) {
      await slot.ending;
      return;
    }
    const work = this.teardownSlot(slot, reason);
    slot.ending = work;
    await work;
  }

  private async releaseSlotInput(slot: ActiveSlot): Promise<boolean> {
    const callDaemon = this.deps.callDaemon ?? callSessionX11Daemon;
    const releaseStuck = this.deps.releaseStuck ?? releaseStuckInput;
    const daemonRelease = await callDaemon(slot.sessionId, slot.env, { op: "releaseAll" }, { timeoutMs: 2_000 }).catch(
      () => ({ status: "unavailable" as const }),
    );
    const daemonReleased = daemonRelease.status === "ok" && daemonRelease.response.ok;
    try {
      await releaseStuck(slot.handle.display, slot.env);
      return true;
    } catch {
      return daemonReleased;
    }
  }

  private async teardownSlot(slot: ActiveSlot, reason: RemoteRevokeReason): Promise<void> {
    clearInterval(slot.idleTimer);
    slot.abortController.abort();
    this.slots.delete(slot.sessionId);
    if (slot.androidSerial !== undefined) {
      await releaseHumanLease(slot.sessionId, slot.handle.leaseId, slot.env).catch(() => {});
      slot.held.stopRenewing();
      slot.held.stop();
      this.notifySlotRevoked(slot, reason);
      return;
    }
    const endTakeover = this.deps.endTakeover ?? endHumanTakeover;
    const inputReleased = await this.releaseSlotInput(slot);
    const endReason = reason === "returned" ? "return" : reason === "heartbeat-timeout" ? "timeout" : "cancelled";
    let released = false;
    if (inputReleased) {
      try {
        await endTakeover(slot.handle, {
          reason: endReason,
          registryEnv: slot.env,
          env: slot.env,
        });
        released = true;
      } catch {
        // Leave the watchdog running to retry cleanup after lease expiry.
      }
    }
    slot.held.stopRenewing();
    if (released) slot.held.stop();
    this.notifySlotRevoked(slot, reason);
  }

  private notifySlotRevoked(slot: ActiveSlot, reason: RemoteRevokeReason): void {
    try {
      slot.callbacks.onRevoked(reason);
    } catch {
      /* Callback failures must not disrupt teardown. */
    }
    try {
      slot.callbacks.onStateChanged?.();
    } catch {
      /* Callback failures must not disrupt teardown. */
    }
  }
}

function finiteInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : undefined;
}

function nonNegInt(v: unknown): number | undefined {
  const n = finiteInt(v);
  return n !== undefined && n >= 0 ? n : undefined;
}

function validButton(v: unknown): number | undefined {
  const n = v === undefined ? 1 : finiteInt(v);
  return n !== undefined && n >= 1 && n <= 5 ? n : undefined;
}

function buildPointerRpc(
  kind: "move" | "mouseDown" | "mouseUp" | "click" | "doubleClick",
  xRaw: unknown,
  yRaw: unknown,
  btnRaw?: unknown,
): X11DaemonRequest | undefined {
  const x = nonNegInt(xRaw);
  const y = nonNegInt(yRaw);
  if (x === undefined || y === undefined) return undefined;
  if (kind === "move") return { op: "move", x, y };
  const button = validButton(btnRaw);
  return button === undefined ? undefined : { op: kind, x, y, button };
}

function buildScrollRpc(action: Extract<RemoteInputAction, { kind: "scroll" }>): X11DaemonRequest | undefined {
  const dx = finiteInt(action.deltaX);
  const dy = finiteInt(action.deltaY);
  if (dx === undefined || dy === undefined || (dx === 0 && dy === 0)) return undefined;
  if (Math.abs(dx) > MAX_SCROLL_STEPS || Math.abs(dy) > MAX_SCROLL_STEPS) return undefined;
  if ((action.x === undefined) !== (action.y === undefined)) return undefined;
  if (action.x === undefined) return { op: "scroll", deltaX: dx, deltaY: dy };
  const x = nonNegInt(action.x);
  const y = nonNegInt(action.y);
  return x === undefined || y === undefined ? undefined : { op: "scroll", deltaX: dx, deltaY: dy, x, y };
}

const REMOTE_MAX_DRAG_DURATION_MS = Math.min(MAX_DRAG_DURATION_MS, 3_000);

function buildDragRpc(action: Extract<RemoteInputAction, { kind: "drag" }>): X11DaemonRequest | undefined {
  const fromX = nonNegInt(action.fromX);
  const fromY = nonNegInt(action.fromY);
  const toX = nonNegInt(action.toX);
  const toY = nonNegInt(action.toY);
  const button = validButton(action.button);
  const durationMs = action.durationMs === undefined ? 250 : nonNegInt(action.durationMs);
  if (fromX === undefined || fromY === undefined || toX === undefined || toY === undefined) return undefined;
  if (button === undefined || durationMs === undefined || durationMs > REMOTE_MAX_DRAG_DURATION_MS) return undefined;
  return { op: "drag", fromX, fromY, toX, toY, button, durationMs };
}

const X11_KEY_TO_ANDROID: Record<string, string> = {
  Return: "KEYCODE_ENTER",
  KP_Enter: "KEYCODE_ENTER",
  Escape: "KEYCODE_BACK",
  BackSpace: "KEYCODE_DEL",
  Delete: "KEYCODE_FORWARD_DEL",
  Tab: "KEYCODE_TAB",
  space: "KEYCODE_SPACE",
  Up: "KEYCODE_DPAD_UP",
  Down: "KEYCODE_DPAD_DOWN",
  Left: "KEYCODE_DPAD_LEFT",
  Right: "KEYCODE_DPAD_RIGHT",
  Home: "KEYCODE_MOVE_HOME",
  End: "KEYCODE_MOVE_END",
  Page_Up: "KEYCODE_PAGE_UP",
  Page_Down: "KEYCODE_PAGE_DOWN",
};

function translateRemoteKeyToAndroid(key: string): string | undefined {
  if (/^(KEYCODE_[A-Z0-9_]+|\d+)$/.test(key)) return key;
  return X11_KEY_TO_ANDROID[key];
}

async function dispatchAndroidRemoteInput(params: {
  sessionId: string;
  serial: string;
  env: EnvLike;
  rpc: X11DaemonRequest;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
  const { sessionId, serial, env, rpc, timeoutMs, signal } = params;
  const live = await getSession(sessionId, env).catch(() => undefined);
  if (live?.status !== "running" || live.android?.serial !== serial) {
    return { ok: false, code: "SESSION_GONE", error: "Sessão Android não está mais ativa." };
  }
  const daemonReq = mapX11RpcToAndroidDaemon(rpc);
  if (daemonReq === undefined) {
    return { ok: false, code: "UNSUPPORTED", error: "Ação não suportada na sessão Android." };
  }
  const res = await callSessionAndroidDaemon(sessionId, env, daemonReq, { timeoutMs, signal });
  if (res.status === "ok" && res.response.ok) return { ok: true };
  if (res.status === "unknown") {
    return { ok: false, code: "INPUT_UNKNOWN", error: "Estado do gesto desconhecido; verifique a tela." };
  }
  if (res.status === "ok" && !res.response.ok) {
    const safeError = rpc.op === "typeText" ? "Falha ao digitar no Android." : (res.response.error ?? "Falha ao aplicar entrada.");
    return { ok: false, code: res.response.code ?? "INPUT_FAILED", error: safeError };
  }
  return runAndroidFallbackRpc(serial, env, rpc, timeoutMs, signal);
}

function mapX11RpcToAndroidDaemon(
  rpc: X11DaemonRequest,
): Parameters<typeof callSessionAndroidDaemon>[2] | undefined {
  if (rpc.op === "click") {
    return { op: "tap", x: rpc.x, y: rpc.y, agent: false };
  }
  if (rpc.op === "doubleClick") {
    return {
      op: "sequence",
      steps: [
        { kind: "tap", x: rpc.x, y: rpc.y },
        { kind: "wait", ms: 60 },
        { kind: "tap", x: rpc.x, y: rpc.y },
      ],
      agent: false,
    };
  }
  if (rpc.op === "drag") {
    return { op: "swipe", fromX: rpc.fromX, fromY: rpc.fromY, toX: rpc.toX, toY: rpc.toY, durationMs: rpc.durationMs, agent: false };
  }
  if (rpc.op === "typeText") return { op: "typeText", text: rpc.text, agent: false };
  if (rpc.op === "pressKey") {
    const mapped = translateRemoteKeyToAndroid(rpc.key);
    return mapped === undefined ? undefined : { op: "pressKey", key: mapped, agent: false };
  }
  return undefined;
}

async function runAndroidFallbackRpc(
  serial: string,
  env: EnvLike,
  rpc: X11DaemonRequest,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
  try {
    const deadline = Date.now() + timeoutMs;
    const remainingBudget = (): number => Math.max(1, deadline - Date.now());
    if (rpc.op === "click") {
      await androidTap({ serial, x: rpc.x, y: rpc.y, env, timeoutMs, signal });
    } else if (rpc.op === "doubleClick") {
      await androidTap({ serial, x: rpc.x, y: rpc.y, env, timeoutMs: remainingBudget(), signal });
      if (signal.aborted || deadline - Date.now() <= 0) {
        return { ok: false, code: "INPUT_FAILED", error: "Tempo limite esgotado no duplo toque." };
      }
      await androidTap({ serial, x: rpc.x, y: rpc.y, env, timeoutMs: remainingBudget(), signal });
    } else if (rpc.op === "drag") {
      await androidSwipe({ serial, fromX: rpc.fromX, fromY: rpc.fromY, toX: rpc.toX, toY: rpc.toY, durationMs: rpc.durationMs, env, timeoutMs, signal });
    } else if (rpc.op === "typeText") {
      await androidTypeText({ serial, text: rpc.text, env, timeoutMs, signal });
    } else if (rpc.op === "pressKey") {
      const mapped = translateRemoteKeyToAndroid(rpc.key);
      if (mapped === undefined) {
        return { ok: false, code: "UNSUPPORTED", error: "Tecla não suportada no Android." };
      }
      await androidPressKey({ serial, key: mapped, env, timeoutMs, signal });
    } else {
      return { ok: false, code: "UNSUPPORTED", error: "Ação não suportada na sessão Android." };
    }
    return { ok: true };
  } catch {
    return { ok: false, code: "INPUT_FAILED", error: "Falha ao aplicar entrada no Android." };
  }
}

function buildTextRpc(raw: string, preserveTrailingNewline = false): X11DaemonRequest | undefined {
  const text = validateRemoteText(raw, preserveTrailingNewline);
  return text === undefined ? undefined : { op: "typeText", text };
}

function buildKeyRpc(key: unknown): X11DaemonRequest | undefined {
  if (typeof key !== "string" || key.length === 0 || key.length > 64 || key.includes("\0")) return undefined;
  return { op: "pressKey", key };
}

export function buildDaemonInputRpc(action: RemoteInputAction): X11DaemonRequest | undefined {
  switch (action.kind) {
    case "move":
    case "mouseDown":
    case "mouseUp":
    case "click":
    case "doubleClick":
      return buildPointerRpc(action.kind, action.x, action.y, "button" in action ? action.button : undefined);
    case "scroll":
      return buildScrollRpc(action);
    case "drag":
      return buildDragRpc(action);
    case "typeText":
      return buildTextRpc(action.text);
    case "paste":
      return buildTextRpc(action.text, action.preserveTrailingNewline === true);
    case "pressKey":
      return buildKeyRpc(action.key);
    default:
      return undefined;
  }
}
