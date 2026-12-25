import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import {
  checkHumanLeaseBusy,
  DirHandle,
  getSession,
  processIdentityMatches,
  readPickforgeEnv,
  redactSecrets,
  runCommand,
  sessionDataDir,
  type EnvLike,
} from "@pickforge/lab-core";
import { assertSerial, back, home, pressKey, screenshot, swipe, tap, typeText } from "./adb.js";
import { probeAndroidDisplayMapping, type AndroidDisplayMapping } from "./display-mapping.js";

/**
 * Per-session Android daemon protocol and Unix socket client/server (#657).
 *
 * Serves newline-delimited JSON RPCs over a mode `0600` Unix socket inside the
 * session runtime dir (`android-daemon.sock`), mirroring `x11-daemon.ts`:
 * - Distinguishes pre-write `unavailable` from post-write `unknown` so
 *   non-idempotent taps/swipes/text are never replayed after a disconnect.
 * - Tracks monotonic `displayEpoch` with a daemon `instanceId` and fails closed
 *   when live display state cannot be verified.
 * - Serializes mutating operations, checks `HumanLease` before each sequence
 *   step, cancels pending work on disconnect, and keeps total sequence wait
 *   strictly below the RPC timeout.
 * - Publishes viewer-only `MobileGestureOverlay` state (never drawn on-device).
 * - Keeps lossy PiP/Hub preview frames strictly separate from lossless PNGs.
 */

export const ANDROID_DAEMON_SOCKET_NAME = "android-daemon.sock";
export const MAX_ANDROID_SEQUENCE_WAIT_MS = 10_000;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_REQUEST_BYTES = 2 * 1024 * 1024;

export interface AndroidDisplayEpoch {
  instanceId: string;
  epoch: number;
  /** Opaque instance-bound epoch token (`<instanceId>:<epoch>`) safe across restarts. */
  token: string;
  width: number;
  height: number;
  rotation: number;
  density: number | null;
  uniqueId?: string;
}

export type MobileGestureKind = "intent" | "tap" | "longPress" | "swipe" | "pinch" | "focus";

export interface MobileGestureBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Viewer-side Brontes mobile cursor event. Rendered only in the native PiP
 * viewer, Remote Hub, and evidence renderer — never painted on the device.
 */
export interface MobileGestureOverlay {
  seq: number;
  kind: MobileGestureKind;
  x: number;
  y: number;
  toX?: number;
  toY?: number;
  secondX?: number;
  secondY?: number;
  durationMs?: number;
  bounds?: MobileGestureBounds;
  /** Semantic target chip, e.g. `Salvar · lib/home/save_button.dart:42`. */
  sourceChip?: string;
  agent: boolean;
  timestampMs: number;
}

export interface AndroidDaemonResponse {
  ok: boolean;
  error?: string;
  code?: string;
  serial?: string;
  frameSeq?: number;
  unchanged?: boolean;
  width?: number;
  height?: number;
  pngBase64?: string;
  jpegBase64?: string;
  digest?: string;
  displayEpoch?: AndroidDisplayEpoch;
  gesture?: MobileGestureOverlay | null;
  stepsCompleted?: number;
}

export type AndroidDaemonCallResult =
  | { status: "ok"; response: AndroidDaemonResponse }
  | { status: "unavailable" }
  | { status: "unknown"; reason: string };

export type AndroidSequenceStep =
  | { kind: "tap"; x: number; y: number; bounds?: MobileGestureBounds; sourceChip?: string }
  | { kind: "longPress"; x: number; y: number; durationMs?: number; sourceChip?: string }
  | { kind: "swipe"; fromX: number; fromY: number; toX: number; toY: number; durationMs?: number }
  | { kind: "type"; text: string }
  | { kind: "key"; key: string }
  | { kind: "back" }
  | { kind: "home" }
  | { kind: "wait"; ms: number };

export type AndroidDaemonRequest =
  | { op: "ping" }
  | { op: "displayEpoch" }
  | { op: "gesture" }
  | { op: "setIntent"; x: number; y: number; bounds?: MobileGestureBounds; sourceChip?: string }
  | { op: "framePng"; sinceFrameSeq?: number }
  | { op: "frameJpeg"; quality?: number; maxWidth?: number; sinceFrameSeq?: number }
  | { op: "tap"; x: number; y: number; expectedDisplayEpoch?: string; agent?: boolean; bounds?: MobileGestureBounds; sourceChip?: string }
  | { op: "longPress"; x: number; y: number; durationMs?: number; expectedDisplayEpoch?: string; agent?: boolean; sourceChip?: string }
  | { op: "swipe"; fromX: number; fromY: number; toX: number; toY: number; durationMs?: number; expectedDisplayEpoch?: string; agent?: boolean }
  | { op: "typeText"; text: string; expectedDisplayEpoch?: string; agent?: boolean }
  | { op: "pressKey"; key: string; expectedDisplayEpoch?: string; agent?: boolean }
  | { op: "back"; expectedDisplayEpoch?: string; agent?: boolean }
  | { op: "home"; expectedDisplayEpoch?: string; agent?: boolean }
  | { op: "sequence"; steps: AndroidSequenceStep[]; expectedDisplayEpoch?: string; agent?: boolean }
  | { op: "shutdown" };

export interface AndroidDaemonRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export function isAndroidDaemonDisabled(env: EnvLike = process.env): boolean {
  return readPickforgeEnv(env, "DISABLE_ANDROID_DAEMON") === "1";
}

function isPrivateUserSocket(stat: fs.Stats | undefined): boolean {
  if (stat === undefined || !stat.isSocket()) return false;
  if ((stat.mode & 0o777) !== 0o600) return false;
  const uid = process.getuid?.();
  return uid === undefined || stat.uid === uid;
}

async function openVerifiedAndroidDaemonDir(socketDir: string): Promise<DirHandle | undefined> {
  let dir: DirHandle;
  try {
    dir = await DirHandle.open(socketDir, { followFinal: true });
  } catch {
    return undefined;
  }
  try {
    if (!isPrivateUserSocket(await dir.lstatChild(ANDROID_DAEMON_SOCKET_NAME))) {
      await dir.close();
      return undefined;
    }
    return dir;
  } catch {
    await dir.close();
    return undefined;
  }
}

export async function callAndroidDaemonSocket(
  socketDir: string,
  request: AndroidDaemonRequest,
  opts: AndroidDaemonRequestOptions = {},
): Promise<AndroidDaemonCallResult> {
  if (opts.signal?.aborted) return { status: "unavailable" };
  const dir = await openVerifiedAndroidDaemonDir(socketDir);
  if (dir === undefined) return { status: "unavailable" };
  const timeoutMs = opts.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  return new Promise((resolve) => {
    const socket = net.connect(dir.resolve(ANDROID_DAEMON_SOCKET_NAME));
    let settled = false;
    let wrote = false;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const finish = (result: AndroidDaemonCallResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      void dir.close().catch(() => {});
      resolve(result);
    };
    const fail = (reason: string): void => {
      finish(wrote ? { status: "unknown", reason } : { status: "unavailable" });
    };
    const onAbort = (): void => fail("cancelled");
    const timer = setTimeout(() => fail("timed out"), Math.max(1, timeoutMs));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => {
      void dir.close().catch(() => {});
      if (opts.signal?.aborted) {
        finish({ status: "unavailable" });
        return;
      }
      wrote = true;
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        fail("response too large");
        return;
      }
      chunks.push(chunk);
      if (chunk.indexOf(10) === -1) return;
      const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes);
      const lineEnd = buf.indexOf(10);
      try {
        const response = JSON.parse(buf.subarray(0, lineEnd).toString("utf8")) as AndroidDaemonResponse;
        finish({ status: "ok", response });
      } catch {
        fail("invalid reply");
      }
    });
    socket.once("error", () => fail("socket error"));
    socket.once("close", () => fail("socket closed"));
  });
}

export async function callSessionAndroidDaemon(
  sessionId: string,
  env: EnvLike,
  request: AndroidDaemonRequest,
  opts: AndroidDaemonRequestOptions = {},
): Promise<AndroidDaemonCallResult> {
  if (isAndroidDaemonDisabled(env)) return { status: "unavailable" };
  const record = await getSession(sessionId, env);
  if (record?.status !== "running" || record.android === undefined) {
    return { status: "unavailable" };
  }
  const socketDir = sessionDataDir(sessionId, env);
  return callAndroidDaemonSocket(socketDir, request, opts);
}

/** Request graceful shutdown of a session's Android daemon socket, if active. */
export async function stopSessionAndroidDaemon(
  sessionId: string,
  env: EnvLike,
): Promise<void> {
  const socketDir = sessionDataDir(sessionId, env);
  await callAndroidDaemonSocket(socketDir, { op: "shutdown" }, { timeoutMs: 2_000 }).catch(() => {});
}

export interface InProcessAndroidDaemonOptions {
  serial: string;
  socketDir: string;
  sessionId?: string;
  env?: EnvLike;
  sdk?: string | null;
  ownerPid?: number;
  ownerStartTicks?: number;
}

export interface AndroidDaemonServerHandle {
  socketPath: string;
  closed: Promise<void>;
  close(): Promise<void>;
}

function mappingMatchesEpoch(
  prev: AndroidDisplayEpoch | undefined,
  next: AndroidDisplayMapping,
): boolean {
  if (prev === undefined) return false;
  if (prev.width !== next.width || prev.height !== next.height) return false;
  return prev.rotation === (next.rotation ?? 0) && prev.uniqueId === next.uniqueId;
}

function advanceEpoch(
  instanceId: string,
  prev: AndroidDisplayEpoch | undefined,
  mapping: AndroidDisplayMapping,
): AndroidDisplayEpoch {
  if (prev !== undefined && mappingMatchesEpoch(prev, mapping)) {
    return prev;
  }
  const epoch = (prev?.epoch ?? 0) + 1;
  return {
    instanceId,
    epoch,
    token: `${instanceId}:${epoch}`,
    width: mapping.width,
    height: mapping.height,
    rotation: mapping.rotation ?? 0,
    density: null,
    ...(mapping.uniqueId === undefined ? {} : { uniqueId: mapping.uniqueId }),
  };
}

function sanitizeStepError(stepKind: string, error: unknown): string {
  if (stepKind === "type" || stepKind === "typeText") {
    return "Android text input failed";
  }
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecrets(raw).slice(0, 200);
}

function totalSequenceWaitMs(steps: readonly AndroidSequenceStep[]): number {
  let sum = 0;
  for (const step of steps) {
    if (step.kind === "wait") sum += Math.max(0, Math.round(step.ms));
  }
  return sum;
}

/** Convert a PNG file into a lossy JPEG buffer for Hub/PiP streaming only. */
export async function encodePngFileToJpeg(
  pngPath: string,
  opts: { quality?: number; maxWidth?: number; env?: EnvLike; signal?: AbortSignal } = {},
): Promise<Buffer | undefined> {
  const quality = Math.max(20, Math.min(95, Math.round(opts.quality ?? 70)));
  const args = [pngPath];
  if (opts.maxWidth !== undefined && opts.maxWidth >= 160 && opts.maxWidth <= 3840) {
    args.push("-resize", `${Math.round(opts.maxWidth)}x>`);
  }
  args.push("-quality", String(quality), "jpeg:-");
  const res = await runCommand("convert", args, {
    env: opts.env,
    binary: true,
    timeoutMs: 3_000,
    signal: opts.signal,
  }).catch(() => undefined);
  if (!res?.ok || res.stdoutBuffer.length < 4) return undefined;
  return res.stdoutBuffer;
}

class AndroidDaemonState {
  private readonly instanceId = randomUUID();
  private epoch: AndroidDisplayEpoch | undefined;
  private gestureSeq = 0;
  private lastGesture: MobileGestureOverlay | null = null;
  private frameSeq = 0;
  private lastDigest = "";
  private lastPngBuf: Buffer | undefined;
  private lastWidth = 0;
  private lastHeight = 0;
  private mutationTail: Promise<void> = Promise.resolve();

  constructor(private readonly opts: InProcessAndroidDaemonOptions) {}

  private isOwnerAlive(): boolean {
    if (this.opts.ownerPid === undefined || this.opts.ownerStartTicks === undefined) return true;
    return processIdentityMatches({ pid: this.opts.ownerPid, startTicks: this.opts.ownerStartTicks });
  }

  private enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationTail.then(fn, fn);
    this.mutationTail = run.then(() => undefined, () => undefined);
    return run;
  }

  private recordGesture(
    kind: MobileGestureKind,
    fields: Omit<MobileGestureOverlay, "seq" | "kind" | "timestampMs">,
  ): MobileGestureOverlay {
    this.gestureSeq += 1;
    this.lastGesture = {
      seq: this.gestureSeq,
      kind,
      ...fields,
      timestampMs: Date.now(),
    };
    return this.lastGesture;
  }

  async refreshEpoch(): Promise<AndroidDisplayEpoch | undefined> {
    const mapping = await probeAndroidDisplayMapping({
      serial: this.opts.serial,
      sdk: this.opts.sdk,
      env: this.opts.env,
      timeoutMs: 3_000,
    }).catch(() => undefined);
    if (mapping === undefined) return undefined;
    this.epoch = advanceEpoch(this.instanceId, this.epoch, mapping);
    return this.epoch;
  }

  private async checkExpectedEpoch(expected: string | undefined): Promise<AndroidDaemonResponse | undefined> {
    if (expected === undefined) return undefined;
    const live = await this.refreshEpoch();
    if (live === undefined) {
      return {
        ok: false,
        code: "DISPLAY_UNVERIFIABLE",
        error: "Unable to verify live Android display state; re-observe before acting",
      };
    }
    if (live.token !== expected) {
      return {
        ok: false,
        code: "DISPLAY_EPOCH_MISMATCH",
        error: `Display changed (expected epoch token ${expected}, live ${live.token}); re-observe before acting`,
        displayEpoch: live,
      };
    }
    return undefined;
  }

  private async captureFrame(
    sinceFrameSeq: number | undefined,
    jpegOpts?: { quality?: number; maxWidth?: number },
    signal?: AbortSignal,
  ): Promise<AndroidDaemonResponse> {
    const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "brontes-android-frame-"));
    const tmpPath = path.join(tmpDir, `frame-${randomUUID()}.png`);
    let buf: Buffer;
    let encodedJpeg: Buffer | undefined;
    try {
      await screenshot({
        serial: this.opts.serial,
        outPath: tmpPath,
        sdk: this.opts.sdk,
        env: this.opts.env,
        timeoutMs: 10_000,
        signal,
      });
      buf = await fs.promises.readFile(tmpPath);
      if (jpegOpts !== undefined) {
        encodedJpeg = await encodePngFileToJpeg(tmpPath, {
          ...jpegOpts,
          env: this.opts.env,
          signal,
        });
      }
    } finally {
      await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
    const digest = createHash("sha256").update(buf).digest("hex");
    if (digest !== this.lastDigest) {
      this.frameSeq += 1;
      this.lastDigest = digest;
      this.lastPngBuf = buf;
      if (buf.length >= 24) {
        this.lastWidth = buf.readUInt32BE(16);
        this.lastHeight = buf.readUInt32BE(20);
      }
    }
    const unchanged = sinceFrameSeq !== undefined && sinceFrameSeq === this.frameSeq;
    const base: AndroidDaemonResponse = {
      ok: true,
      serial: this.opts.serial,
      frameSeq: this.frameSeq,
      unchanged,
      width: this.lastWidth,
      height: this.lastHeight,
      digest: this.lastDigest,
      ...(this.epoch === undefined ? {} : { displayEpoch: this.epoch }),
      gesture: this.lastGesture,
    };
    if (unchanged) return base;
    if (jpegOpts !== undefined) {
      if (encodedJpeg === undefined) {
        return { ok: false, code: "JPEG_ENCODE_FAILED", error: "Unable to encode Android preview JPEG" };
      }
      return { ...base, jpegBase64: encodedJpeg.toString("base64") };
    }
    return { ...base, pngBase64: (this.lastPngBuf ?? buf).toString("base64") };
  }

  private async checkLeaseBeforeStep(agent: boolean): Promise<boolean> {
    if (!agent || this.opts.sessionId === undefined) return false;
    const busy = await checkHumanLeaseBusy(this.opts.sessionId, this.opts.env ?? process.env);
    return busy !== undefined;
  }

  private async executeStep(
    step: AndroidSequenceStep,
    agent: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const base = { serial: this.opts.serial, sdk: this.opts.sdk, env: this.opts.env, signal };
    if (step.kind === "wait") {
      const ms = Math.max(0, Math.min(MAX_ANDROID_SEQUENCE_WAIT_MS, Math.round(step.ms)));
      await delay(ms, undefined, { signal });
      return;
    }
    if (step.kind === "tap") {
      this.recordGesture("tap", { x: step.x, y: step.y, bounds: step.bounds, sourceChip: step.sourceChip, agent });
      await tap({ ...base, x: step.x, y: step.y });
      return;
    }
    if (step.kind === "longPress") {
      const durationMs = Math.max(400, Math.min(5_000, step.durationMs ?? 700));
      this.recordGesture("longPress", { x: step.x, y: step.y, durationMs, sourceChip: step.sourceChip, agent });
      await swipe({ ...base, fromX: step.x, fromY: step.y, toX: step.x, toY: step.y, durationMs });
      return;
    }
    if (step.kind === "swipe") {
      this.recordGesture("swipe", { x: step.fromX, y: step.fromY, toX: step.toX, toY: step.toY, durationMs: step.durationMs, agent });
      await swipe({ ...base, fromX: step.fromX, fromY: step.fromY, toX: step.toX, toY: step.toY, durationMs: step.durationMs });
      return;
    }
    if (step.kind === "type") {
      await typeText({ ...base, text: step.text });
      return;
    }
    if (step.kind === "key") {
      await pressKey({ ...base, key: step.key });
      return;
    }
    if (step.kind === "back") {
      await back(base);
      return;
    }
    await home(base);
  }

  private async runSequence(
    steps: readonly AndroidSequenceStep[],
    agent: boolean,
    signal: AbortSignal,
  ): Promise<AndroidDaemonResponse> {
    if (totalSequenceWaitMs(steps) > MAX_ANDROID_SEQUENCE_WAIT_MS) {
      return {
        ok: false,
        code: "WAIT_BUDGET_EXCEEDED",
        error: `Sequence total wait exceeds ${MAX_ANDROID_SEQUENCE_WAIT_MS}ms budget`,
        stepsCompleted: 0,
      };
    }
    let completed = 0;
    for (const step of steps) {
      if (signal.aborted) {
        return { ok: false, code: "CANCELLED", error: "Client disconnected", stepsCompleted: completed };
      }
      if (await this.checkLeaseBeforeStep(agent)) {
        return { ok: false, code: "HUMAN_CONTROL_ACTIVE", error: "Human control is active", stepsCompleted: completed };
      }
      try {
        await this.executeStep(step, agent, signal);
        completed += 1;
      } catch (error) {
        return {
          ok: false,
          code: "PARTIAL",
          error: sanitizeStepError(step.kind, error),
          stepsCompleted: completed,
          ...(this.epoch === undefined ? {} : { displayEpoch: this.epoch }),
          gesture: this.lastGesture,
        };
      }
    }
    return {
      ok: true,
      serial: this.opts.serial,
      stepsCompleted: completed,
      ...(this.epoch === undefined ? {} : { displayEpoch: this.epoch }),
      gesture: this.lastGesture,
    };
  }

  async handle(
    req: AndroidDaemonRequest,
    signal: AbortSignal,
  ): Promise<{ response: AndroidDaemonResponse; shutdown?: boolean }> {
    if (!this.isOwnerAlive()) {
      return { response: { ok: false, code: "OWNER_GONE", error: "Session owner exited" }, shutdown: true };
    }
    if (req.op === "ping") {
      return { response: { ok: true, serial: this.opts.serial, ...(this.epoch === undefined ? {} : { displayEpoch: this.epoch }), gesture: this.lastGesture } };
    }
    if (req.op === "shutdown") {
      return { response: { ok: true }, shutdown: true };
    }
    if (req.op === "displayEpoch") {
      const live = await this.refreshEpoch();
      if (live === undefined) {
        return { response: { ok: false, code: "DISPLAY_UNVERIFIABLE", error: "Unable to probe Android display state" } };
      }
      return { response: { ok: true, serial: this.opts.serial, displayEpoch: live } };
    }
    if (req.op === "gesture") {
      return { response: { ok: true, serial: this.opts.serial, gesture: this.lastGesture } };
    }
    if (req.op === "setIntent") {
      const gesture = this.recordGesture("intent", {
        x: req.x,
        y: req.y,
        bounds: req.bounds,
        sourceChip: req.sourceChip,
        agent: true,
      });
      return { response: { ok: true, serial: this.opts.serial, gesture } };
    }
    if (req.op === "framePng") {
      return { response: await this.captureFrame(req.sinceFrameSeq, undefined, signal) };
    }
    if (req.op === "frameJpeg") {
      return {
        response: await this.captureFrame(
          req.sinceFrameSeq,
          { quality: req.quality, maxWidth: req.maxWidth },
          signal,
        ),
      };
    }
    return { response: await this.enqueueMutation(() => this.handleMutation(req, signal)) };
  }

  private async handleMutation(
    req: Exclude<AndroidDaemonRequest, { op: "ping" | "shutdown" | "displayEpoch" | "gesture" | "setIntent" | "framePng" | "frameJpeg" }>,
    signal: AbortSignal,
  ): Promise<AndroidDaemonResponse> {
    if (signal.aborted) {
      return { ok: false, code: "CANCELLED", error: "Client disconnected" };
    }
    const mismatch = await this.checkExpectedEpoch(req.expectedDisplayEpoch);
    if (mismatch !== undefined) return mismatch;
    const agent = req.agent !== false;
    if (await this.checkLeaseBeforeStep(agent)) {
      return { ok: false, code: "HUMAN_CONTROL_ACTIVE", error: "Human control is active" };
    }
    if (req.op === "sequence") {
      return this.runSequence(req.steps, agent, signal);
    }
    try {
      await this.dispatchSingleOp(req, agent, signal);
    } catch (error) {
      return { ok: false, code: "INPUT_FAILED", error: sanitizeStepError(req.op, error) };
    }
    return {
      ok: true,
      serial: this.opts.serial,
      ...(this.epoch === undefined ? {} : { displayEpoch: this.epoch }),
      gesture: this.lastGesture,
    };
  }

  private async dispatchSingleOp(
    req: Exclude<AndroidDaemonRequest, { op: "ping" | "shutdown" | "displayEpoch" | "gesture" | "setIntent" | "framePng" | "frameJpeg" | "sequence" }>,
    agent: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    if (req.op === "tap") {
      await this.executeStep({ kind: "tap", x: req.x, y: req.y, bounds: req.bounds, sourceChip: req.sourceChip }, agent, signal);
    } else if (req.op === "longPress") {
      await this.executeStep({ kind: "longPress", x: req.x, y: req.y, durationMs: req.durationMs, sourceChip: req.sourceChip }, agent, signal);
    } else if (req.op === "swipe") {
      await this.executeStep({ kind: "swipe", fromX: req.fromX, fromY: req.fromY, toX: req.toX, toY: req.toY, durationMs: req.durationMs }, agent, signal);
    } else if (req.op === "typeText") {
      await this.executeStep({ kind: "type", text: req.text }, agent, signal);
    } else if (req.op === "pressKey") {
      await this.executeStep({ kind: "key", key: req.key }, agent, signal);
    } else if (req.op === "back") {
      await this.executeStep({ kind: "back" }, agent, signal);
    } else {
      await this.executeStep({ kind: "home" }, agent, signal);
    }
  }
}

/**
 * Start a mode-`0600` Unix socket Android daemon server. Used both by detached
 * session workers and directly in tests.
 */
export async function startAndroidDaemonServer(
  opts: InProcessAndroidDaemonOptions,
): Promise<AndroidDaemonServerHandle> {
  assertSerial(opts.serial);
  await fs.promises.mkdir(opts.socketDir, { recursive: true, mode: 0o700 });
  const socketPath = path.join(opts.socketDir, ANDROID_DAEMON_SOCKET_NAME);
  await fs.promises.rm(socketPath, { force: true }).catch(() => {});
  const state = new AndroidDaemonState(opts);
  const server = net.createServer((socket) => {
    const decoder = new StringDecoder("utf8");
    let raw = "";
    let receivedBytes = 0;
    let handled = false;
    const controller = new AbortController();
    socket.once("close", () => controller.abort());
    socket.on("data", (chunk: Buffer) => {
      if (handled) return;
      receivedBytes += chunk.length;
      if (receivedBytes > MAX_REQUEST_BYTES) {
        handled = true;
        socket.pause();
        socket.end(`${JSON.stringify({ ok: false, error: "Request too large" })}\n`);
        return;
      }
      raw += decoder.write(chunk);
      const newline = raw.indexOf("\n");
      if (newline === -1) return;
      handled = true;
      socket.pause();
      const line = raw.slice(0, newline);
      raw = "";
      void (async () => {
        try {
          const req = JSON.parse(line) as AndroidDaemonRequest;
          const result = await state.handle(req, controller.signal);
          if (!socket.destroyed) socket.end(`${JSON.stringify(result.response)}\n`);
          if (result.shutdown) void closeServer();
        } catch (error) {
          const msg = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 200);
          if (!socket.destroyed) socket.end(`${JSON.stringify({ ok: false, error: msg })}\n`);
        }
      })();
    });
  });
  let closed = false;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const closeServer = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.promises.rm(socketPath, { force: true }).catch(() => {});
    resolveClosed();
  };
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  await fs.promises.chmod(socketPath, 0o600);
  return { socketPath, closed: closedPromise, close: closeServer };
}
