import { setTimeout as delay } from "node:timers/promises";
import {
  acquireAgentPermit,
  checkHumanLeaseBusy,
  getSession,
  isSessionInputClosed,
  releaseAgentPermit,
  type AgentPermit,
  type EnvLike,
} from "@pickforge/lab-core";
import { createDeferred } from "./deferred.js";
import {
  SESSION_CHECK_FAILED_ERROR_CODE,
  SESSION_ENDED_ERROR_CODE,
  TAKEOVER_BUSY_ERROR_CODE,
  jsonRpcRequestId,
  relayErrorResponse,
  type RelayErrorCode,
} from "./devtools-errors.js";
import type { JsonRpcIntercept, JsonRpcMessage } from "./ndjson.js";

/** How often the gate rechecks the session while a forwarded call is unanswered. */
export const DEVTOOLS_PERMIT_WATCH_MS = 100;

type RequestId = string | number;

interface ForwardedCall {
  permit: AgentPermit | undefined;
}

/**
 * Agent permits for DevTools relay calls (pickforge/pickforge#454). Each
 * forwarded `tools/call` holds a permit until the child answers it, so
 * session teardown waits for relay calls before it stops Chrome.
 *
 * DevTools calls can outlast the 5 s drains of takeover and the reaper, so
 * the gate watches the session while a call is unanswered. When teardown
 * closes input, `inputClosed` resolves and the relay stops its child. When a
 * human lease appears, the gate releases its permits at once so takeover can
 * drain. That call can still finish during human control, as before.
 *
 * A call the client cancels gets no response, but the child may still run it,
 * so it keeps its permit until the relay ends, input closes or a lease appears.
 */
/**
 * Takeover quiescence phase observed by the DevTools permit gate (#631).
 * Tracks transitions during call admission and active permit drain; call
 * `syncState()` for an on-demand lease check when the gate is idle.
 */
export type TakeoverQuiescenceState = "AGENT" | "DRAINING" | "HUMAN" | "RELEASING";

export interface DevtoolsPermitGateOptions {
  watchMs?: number;
  onStateChange?: (next: TakeoverQuiescenceState, prev: TakeoverQuiescenceState) => void;
}

export interface DevtoolsPermitGate {
  /** Last admission/drain-observed takeover quiescence state. */
  readonly state: TakeoverQuiescenceState;
  /** Refresh `state` against the live human lease (useful while idle). */
  syncState(): Promise<TakeoverQuiescenceState>;
  /** Run last, after every other intercept: a pass forwards the call. */
  intercept: JsonRpcIntercept;
  /** Release the permit of the call that a child response answers. */
  release(message: JsonRpcMessage): Promise<void>;
  /** Resolves when session input closes while a forwarded call is unanswered. */
  readonly inputClosed: Promise<void>;
  /** Session-ended errors for every unanswered call. Call after the child's output settled. */
  takeUnanswered(): JsonRpcMessage[];
  /** Release every held permit and stop watching. Idempotent; resolves once every release finished. */
  close(): Promise<void>;
}

async function sessionHasEnded(sessionId: string, env: EnvLike): Promise<boolean> {
  if (await isSessionInputClosed(sessionId, env)) return true;
  return (await getSession(sessionId, env))?.status !== "running";
}

class PermitGate implements DevtoolsPermitGate {
  private readonly calls = new Map<RequestId, ForwardedCall[]>();
  private readonly closedInput = createDeferred<void>();
  readonly inputClosed = this.closedInput.promise;
  private _state: TakeoverQuiescenceState = "AGENT";
  private releasingPromise: Promise<RelayErrorCode | undefined> | undefined;
  private ended = false;
  private inputWasClosed = false;
  private closed = false;
  private watching = false;
  /** Every release of held permits started so far. */
  private releases: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly sessionId: string,
    private readonly env: EnvLike,
    private readonly watchMs: number,
    private readonly onStateChange?: (next: TakeoverQuiescenceState, prev: TakeoverQuiescenceState) => void,
  ) {}

  get state(): TakeoverQuiescenceState {
    return this._state;
  }

  private currentState(): TakeoverQuiescenceState {
    return this._state;
  }

  async syncState(): Promise<TakeoverQuiescenceState> {
    if (this.closed || this.currentState() === "DRAINING" || this.currentState() === "RELEASING") {
      return this.currentState();
    }
    let lease: Awaited<ReturnType<typeof checkHumanLeaseBusy>>;
    try {
      lease = await checkHumanLeaseBusy(this.sessionId, this.env);
    } catch {
      return this.currentState();
    }
    const current = this.currentState();
    if (!this.closed && current !== "DRAINING" && current !== "RELEASING") {
      this.setState(lease === undefined ? "AGENT" : "HUMAN");
    }
    return this.currentState();
  }

  private setState(next: TakeoverQuiescenceState): void {
    if (this._state === next) return;
    const prev = this._state;
    this._state = next;
    this.onStateChange?.(next, prev);
  }

  readonly intercept: JsonRpcIntercept = async (message) => {
    if (message.method !== "tools/call") return undefined;
    const id = jsonRpcRequestId(message);
    if (id === undefined) return undefined;
    const refusal = await this.admit(id);
    return refusal === undefined ? undefined : relayErrorResponse(id, refusal);
  };

  async release(message: JsonRpcMessage): Promise<void> {
    if ("method" in message) return;
    const id = jsonRpcRequestId(message);
    const queue = id === undefined ? undefined : this.calls.get(id);
    if (id === undefined || queue === undefined) return;
    // A reused id answers its calls in order, one permit per response.
    const call = queue.shift();
    if (queue.length === 0) this.calls.delete(id);
    const permit = call?.permit;
    if (call !== undefined) call.permit = undefined;
    if (permit !== undefined) await releaseAgentPermit(permit).catch(() => {});
  }

  takeUnanswered(): JsonRpcMessage[] {
    const unanswered: JsonRpcMessage[] = [];
    for (const [id, queue] of this.calls) {
      unanswered.push(...queue.map(() => relayErrorResponse(id, SESSION_ENDED_ERROR_CODE)));
    }
    this.calls.clear();
    return unanswered;
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.releaseHeld();
    // An earlier close or a lease may still be releasing; wait for them too.
    await this.releases;
  }

  private async runHumanReturn(): Promise<RelayErrorCode | undefined> {
    const precheck = await this.leaseRefusal();
    if (precheck !== undefined) return precheck;
    if (this.closed) return SESSION_ENDED_ERROR_CODE;
    if (this._state !== "HUMAN") return undefined;
    this.setState("RELEASING");
    const confirm = await this.leaseRefusal();
    if (confirm !== undefined || this.closed) {
      if (!this.closed) this.setState("HUMAN");
      return confirm ?? SESSION_ENDED_ERROR_CODE;
    }
    this.setState("AGENT");
    return undefined;
  }

  private async ensureReleasedFromHuman(): Promise<RelayErrorCode | undefined> {
    if (this.releasingPromise !== undefined) return this.releasingPromise;
    if (this._state !== "HUMAN") return undefined;
    const task = this.runHumanReturn().finally(() => {
      if (this.releasingPromise === task) this.releasingPromise = undefined;
    });
    this.releasingPromise = task;
    return task;
  }

  private async verifyAdmittedPermit(permit: AgentPermit): Promise<RelayErrorCode | undefined> {
    const leaseRefusal = await this.leaseRefusal();
    const currentState = this.state;
    const refusal =
      leaseRefusal ??
      (this.closed ? SESSION_ENDED_ERROR_CODE : undefined) ??
      (currentState === "DRAINING" ? TAKEOVER_BUSY_ERROR_CODE : undefined);
    if (refusal === undefined) return undefined;
    await releaseAgentPermit(permit).catch(() => {});
    if (!this.closed && refusal === TAKEOVER_BUSY_ERROR_CODE && currentState !== "DRAINING") {
      this.setState("HUMAN");
    }
    return refusal;
  }

  private async admit(id: RequestId): Promise<RelayErrorCode | undefined> {
    if (this.ended || this.closed) return SESSION_ENDED_ERROR_CODE;
    if (this.currentState() === "DRAINING") return TAKEOVER_BUSY_ERROR_CODE;
    if (this.currentState() === "HUMAN" || this.releasingPromise !== undefined) {
      const blocked = await this.ensureReleasedFromHuman();
      if (blocked !== undefined) return blocked;
    }
    if (this.ended || this.closed) return SESSION_ENDED_ERROR_CODE;
    if (this.currentState() === "DRAINING") return TAKEOVER_BUSY_ERROR_CODE;
    let permit: AgentPermit;
    try {
      permit = await acquireAgentPermit(this.sessionId, this.env);
    } catch {
      return this.refusalAfterPermitFailure();
    }
    const refusal = await this.verifyAdmittedPermit(permit);
    if (refusal !== undefined) return refusal;
    this.setState("AGENT");
    const queue = this.calls.get(id) ?? [];
    queue.push({ permit });
    this.calls.set(id, queue);
    this.startWatching();
    return undefined;
  }

  private async leaseRefusal(): Promise<RelayErrorCode | undefined> {
    try {
      const lease = await checkHumanLeaseBusy(this.sessionId, this.env);
      return lease === undefined ? undefined : TAKEOVER_BUSY_ERROR_CODE;
    } catch {
      return SESSION_CHECK_FAILED_ERROR_CODE;
    }
  }

  private async refusalAfterPermitFailure(): Promise<RelayErrorCode> {
    try {
      if (await sessionHasEnded(this.sessionId, this.env)) {
        this.ended = true;
        return SESSION_ENDED_ERROR_CODE;
      }
    } catch {
      // A read error refuses only this call; it does not prove the end.
    }
    return SESSION_CHECK_FAILED_ERROR_CODE;
  }

  private startWatching(): void {
    if (this.watching) return;
    this.watching = true;
    void this.watch();
  }

  private async watch(): Promise<void> {
    // Watch while any call is unanswered, even after takeover released its
    // permit, so teardown still stops the child of a call that outlived it.
    while (!this.closed && !this.inputWasClosed && this.calls.size > 0) {
      await delay(this.watchMs, undefined, { ref: false });
      await this.checkSession().catch(() => {});
    }
    this.watching = false;
  }

  private async checkSession(): Promise<void> {
    if (this.closed) return;
    if (await isSessionInputClosed(this.sessionId, this.env)) {
      // With no call unanswered, the relay stays and the session-ended check
      // answers later calls. The last check can run after the last answer.
      if (this.calls.size === 0) return;
      this.ended = true;
      this.inputWasClosed = true;
      this.closedInput.resolve();
      return;
    }
    // A lease read covers only the calls admitted before it. A later call
    // read the lease itself, so a stale read must not release its permit.
    const held = this.heldCalls();
    if (held.length === 0) return;
    if ((await checkHumanLeaseBusy(this.sessionId, this.env)) !== undefined) {
      this.setState("DRAINING");
      await this.releaseCalls(held);
      if (!this.closed) this.setState("HUMAN");
    }
  }

  private heldCalls(): ForwardedCall[] {
    return [...this.calls.values()].flat().filter((call) => call.permit !== undefined);
  }

  private async releaseHeld(): Promise<void> {
    await this.releaseCalls(this.heldCalls());
  }

  private async releaseCalls(calls: ForwardedCall[]): Promise<void> {
    const held: AgentPermit[] = [];
    for (const call of calls) {
      if (call.permit !== undefined) held.push(call.permit);
      call.permit = undefined;
    }
    const done = Promise.all(held.map((permit) => releaseAgentPermit(permit).catch(() => {})));
    this.releases = Promise.all([this.releases, done]);
    await done;
  }
}

export function createDevtoolsPermitGate(
  sessionId: string,
  env: EnvLike = process.env,
  watchOrOpts: number | DevtoolsPermitGateOptions = DEVTOOLS_PERMIT_WATCH_MS,
): DevtoolsPermitGate {
  const opts = typeof watchOrOpts === "number" ? { watchMs: watchOrOpts } : watchOrOpts;
  return new PermitGate(sessionId, env, opts.watchMs ?? DEVTOOLS_PERMIT_WATCH_MS, opts.onStateChange);
}
