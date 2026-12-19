import { CommandError, runCommand, withAgentPermit, type EnvLike } from "@pickforge/lab-core";
import { parseDisplayNumber } from "./display.js";
import { performance } from "node:perf_hooks";
import { prepareText, typingEnvironment } from "./x11-prebind.js";
import { DesktopTextPreparationError, remaining } from "./x11-wire.js";
import {
  DesktopInputTargetError, DesktopPointerOutOfBoundsError, validateTypingTarget,
  verifyOwnedPointerTarget, type OwnedDisplayIdentity, type OwnedDisplayScreen,
} from "./x11-target.js";
import { captureX11RgbDigest, type CaptureRegion } from "./x11-capture.js";
import { stopOnTakeover } from "./stop-on-takeover.js";
import { pulseNativeViewer } from "./viewer-host.js";
import {
  callSessionX11Daemon,
  hasLiveSessionX11Daemon,
  type X11DaemonRequest,
} from "./x11-daemon.js";

const TYPE_DELAY_MS = 50;
const SCROLL_STEP_DELAY_MS = 25;
const DEFAULT_DOUBLE_CLICK_INTERVAL_MS = 100;
const DEFAULT_DRAG_DURATION_MS = 300;
const INPUT_TIMEOUT_MS = 10_000;
const TYPE_TIMEOUT_MS = 60_000;

export const MAX_SCROLL_STEPS = 100;
export const MAX_DRAG_DURATION_MS = 10_000;
export const MAX_DOUBLE_CLICK_INTERVAL_MS = 2_000;

const SCROLL_BUTTON_UP = 4;
const SCROLL_BUTTON_DOWN = 5;
const SCROLL_BUTTON_LEFT = 6;
const SCROLL_BUTTON_RIGHT = 7;

export interface ClickArgsOptions {
  x: number;
  y: number;
  button?: number;
}

interface ExpectedRegion {
  region: CaptureRegion;
  digest: string;
  identity: OwnedDisplayIdentity;
}

export interface ClickOptions extends ClickArgsOptions {
  display: string;
  sessionId: string;
  env?: EnvLike;
  signal?: AbortSignal;
}

export interface MoveArgsOptions {
  x: number;
  y: number;
}

export interface MoveOptions extends MoveArgsOptions {
  display: string;
  sessionId: string;
  env?: EnvLike;
  signal?: AbortSignal;
}

export interface ScrollArgsOptions {
  deltaX: number;
  deltaY: number;
  x?: number;
  y?: number;
}

export interface ScrollOptions extends ScrollArgsOptions {
  display: string;
  sessionId: string;
  env?: EnvLike;
}

export interface DragArgsOptions {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  button?: number;
  durationMs?: number;
}

export interface DragOptions extends DragArgsOptions {
  display: string;
  sessionId: string;
  env?: EnvLike;
  signal?: AbortSignal;
}

export interface DoubleClickArgsOptions {
  x: number;
  y: number;
  button?: number;
  intervalMs?: number;
}

export interface DoubleClickOptions extends DoubleClickArgsOptions {
  display: string;
  sessionId: string;
  env?: EnvLike;
}

export interface TypeTextOptions {
  display: string;
  text: string;
  sessionId: string;
  env?: EnvLike;
}

export interface PressKeyOptions {
  display: string;
  key: string;
  sessionId: string;
  env?: EnvLike;
}

function assertCoordinate(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(
      `Invalid ${label} coordinate ${value}: expected a non-negative integer`,
    );
  }
}

function assertButton(button: number): void {
  if (!Number.isInteger(button) || button < 1 || button > 9) {
    throw new Error(`Invalid button ${button}: expected an integer in 1-9`);
  }
}

function assertScrollDelta(value: number, label: string): void {
  if (!Number.isInteger(value)) {
    throw new Error(`Invalid ${label} ${value}: expected an integer`);
  }
  if (Math.abs(value) > MAX_SCROLL_STEPS) {
    throw new Error(
      `Invalid ${label} ${value}: expected at most ${MAX_SCROLL_STEPS} wheel steps per call`,
    );
  }
}

function msToSeconds(ms: number): string {
  return String(ms / 1000);
}

// Avoid mousemove --sync: older xdotool waits forever for an already-reached
// position. Chained movement and button requests use one X connection, so the
// server still processes them in order without waiting for pointer motion.
export function buildClickArgs(opts: ClickArgsOptions): string[] {
  assertCoordinate(opts.x, "x");
  assertCoordinate(opts.y, "y");
  const button = opts.button ?? 1;
  assertButton(button);
  return [
    "mousemove",
    String(opts.x),
    String(opts.y),
    "click",
    "--delay", "0", // One click. Readiness belongs to the caller, not a fixed post-click sleep.
    String(button),
  ];
}

export function buildMoveArgs(opts: MoveArgsOptions): string[] {
  assertCoordinate(opts.x, "x");
  assertCoordinate(opts.y, "y");
  return ["mousemove", String(opts.x), String(opts.y)];
}

function scrollClickArgs(steps: number, button: number): string[] {
  const args = ["click"];
  if (steps > 1) {
    args.push("--repeat", String(steps), "--delay", String(SCROLL_STEP_DELAY_MS));
  }
  args.push(String(button));
  return args;
}

export function buildScrollArgs(opts: ScrollArgsOptions): string[] {
  assertScrollDelta(opts.deltaX, "deltaX");
  assertScrollDelta(opts.deltaY, "deltaY");
  if (opts.deltaX === 0 && opts.deltaY === 0) {
    throw new Error(
      "Invalid scroll deltas: expected a non-zero deltaX and/or deltaY",
    );
  }
  if ((opts.x === undefined) !== (opts.y === undefined)) {
    throw new Error(
      "Invalid scroll position: expected both x and y, or neither",
    );
  }
  const args: string[] = [];
  if (opts.x !== undefined && opts.y !== undefined) {
    assertCoordinate(opts.x, "x");
    assertCoordinate(opts.y, "y");
    args.push("mousemove", String(opts.x), String(opts.y));
  }
  if (opts.deltaX !== 0) {
    args.push(
      ...scrollClickArgs(
        Math.abs(opts.deltaX),
        opts.deltaX > 0 ? SCROLL_BUTTON_RIGHT : SCROLL_BUTTON_LEFT,
      ),
    );
  }
  if (opts.deltaY !== 0) {
    args.push(
      ...scrollClickArgs(
        Math.abs(opts.deltaY),
        opts.deltaY > 0 ? SCROLL_BUTTON_DOWN : SCROLL_BUTTON_UP,
      ),
    );
  }
  return args;
}

export function buildDragArgs(opts: DragArgsOptions): string[] {
  assertCoordinate(opts.fromX, "fromX");
  assertCoordinate(opts.fromY, "fromY");
  assertCoordinate(opts.toX, "toX");
  assertCoordinate(opts.toY, "toY");
  const button = opts.button ?? 1;
  assertButton(button);
  const durationMs = opts.durationMs ?? DEFAULT_DRAG_DURATION_MS;
  if (
    !Number.isInteger(durationMs) ||
    durationMs < 0 ||
    durationMs > MAX_DRAG_DURATION_MS
  ) {
    throw new Error(
      `Invalid durationMs ${durationMs}: expected an integer in 0-${MAX_DRAG_DURATION_MS}`,
    );
  }
  // One X connection and one process for the entire gesture. Sample by
  // time, not distance, and keep the last half-frame for the drop target.
  const args = ["mousemove", String(opts.fromX), String(opts.fromY), "mousedown", String(button)];
  const steps = Math.max(1, Math.ceil(durationMs * 60 / 1000));
  let elapsed = 0;
  for (let i = 1; i <= steps; i++) {
    const due = Math.round(durationMs * (i - 0.5) / steps);
    if (due > elapsed) args.push("sleep", msToSeconds(due - elapsed));
    elapsed = due;
    const t = i / steps;
    const x = Math.round(opts.fromX + t * (opts.toX - opts.fromX));
    const y = Math.round(opts.fromY + t * (opts.toY - opts.fromY));
    args.push("mousemove", String(x), String(y));
  }
  if (durationMs > elapsed) args.push("sleep", msToSeconds(durationMs - elapsed));
  args.push("mouseup", String(button));
  return args;
}

export function buildDoubleClickArgs(opts: DoubleClickArgsOptions): string[] {
  assertCoordinate(opts.x, "x");
  assertCoordinate(opts.y, "y");
  const button = opts.button ?? 1;
  assertButton(button);
  const intervalMs = opts.intervalMs ?? DEFAULT_DOUBLE_CLICK_INTERVAL_MS;
  if (
    !Number.isInteger(intervalMs) ||
    intervalMs < 0 ||
    intervalMs > MAX_DOUBLE_CLICK_INTERVAL_MS
  ) {
    throw new Error(
      `Invalid intervalMs ${intervalMs}: expected an integer in ` +
        `0-${MAX_DOUBLE_CLICK_INTERVAL_MS}`,
    );
  }
  return [
    "mousemove",
    String(opts.x),
    String(opts.y),
    "click",
    "--repeat",
    "2",
    "--delay",
    String(intervalMs),
    String(button),
  ];
}

export function buildTypeArgs(text: string): string[] {
  if (text === "") {
    throw new Error("Invalid text: expected a non-empty string");
  }
  return ["type", "--delay", String(TYPE_DELAY_MS), "--", text];
}

export function buildKeyArgs(key: string): string[] {
  if (key === "" || key.includes("\0")) {
    throw new Error("Invalid key: expected a non-empty string without NUL characters");
  }
  return ["key", "--", key];
}

/** A pointer coordinate pair, named as the caller passed it. */
interface PointerPoint {
  x: number;
  y: number;
  xLabel: string;
  yLabel: string;
}

const point = (x: number, y: number, xLabel = "x", yLabel = "y"): PointerPoint => ({ x, y, xLabel, yLabel });

/**
 * Refuses a point outside the screen. X moves a point past an edge to that
 * edge and wraps a value above 32767, so the input would land elsewhere.
 * Without the current screen size, no point is proven on screen.
 */
function assertOnScreen(points: PointerPoint[], screen: OwnedDisplayScreen | undefined): void {
  if (points.length === 0) return;
  if (screen === undefined) {
    throw new DesktopPointerOutOfBoundsError(
      "Desktop pointer input refused: the screen size could not be read; no input was sent",
    );
  }
  const range = `x 0-${screen.width - 1}, y 0-${screen.height - 1}`;
  for (const { x, y, xLabel, yLabel } of points) {
    for (const [label, value, limit] of [[xLabel, x, screen.width], [yLabel, y, screen.height]] as const) {
      if (value >= limit) {
        throw new DesktopPointerOutOfBoundsError(
          `Desktop pointer input refused: ${label} ${value} is outside the ` +
            `${screen.width}x${screen.height} screen (${range}); no input was sent`,
        );
      }
    }
  }
}

// Re-read inside the input permit, after checking ownership and before dispatch.
async function verifyRegion(identity: OwnedDisplayIdentity, expected: ExpectedRegion, signal?: AbortSignal) {
  if (identity.pid !== expected.identity.pid || identity.startTicks !== expected.identity.startTicks ||
      identity.display !== expected.identity.display) throw new DesktopInputTargetError();
  const actual = await captureX11RgbDigest(identity.display, {
    region: expected.region, timeoutMs: 1000, signal,
  }).catch(() => undefined);
  if (actual === undefined || actual !== expected.digest) {
    throw new DesktopInputTargetError("Target changed or unavailable. No input sent for this step.");
  }
}

interface PointerDispatch {
  points: PointerPoint[];
  signal?: AbortSignal;
  drag?: DragArgsOptions;
  expected?: ExpectedRegion;
  daemonRequest?: X11DaemonRequest;
}

/**
 * Dispatch a pointer or key action through the resident daemon.
 * Returns `true` when executed, `false` ONLY when nothing was sent so fallback
 * to `xdotool` is safe, and throws on any post-write unknown outcome so the
 * input is never replayed.
 */
async function tryDaemonPointerAction(
  sessionId: string,
  env: EnvLike,
  timeoutMs: number,
  pointer: PointerDispatch,
): Promise<boolean> {
  if (pointer.daemonRequest === undefined) return false;
  const result = await callSessionX11Daemon(sessionId, env, pointer.daemonRequest, {
    timeoutMs,
    signal: pointer.signal,
  });
  if (result.status === "unavailable") return false;
  if (result.status === "unknown") {
    throw new Error(
      `Desktop input dispatch outcome is unknown (${result.reason}); check the result before retrying`,
    );
  }
  if (result.response.ok) return true;
  if (result.response.code === "OUT_OF_BOUNDS") {
    throw new DesktopPointerOutOfBoundsError(
      result.response.error ?? "Desktop pointer input refused: point outside screen; no input was sent",
    );
  }
  if (result.response.code === "UNSUPPORTED_KEY") return false;
  throw new Error(result.response.error ?? "Desktop input dispatch failed");
}

// Keep the permit during cleanup. Avoid dropping onto an intermediate target
// when the original point is still on the same screen. A release can still
// change the app, so an interrupted drag always requires inspection.
async function releaseDrag(sessionId: string, original: OwnedDisplayIdentity, env: EnvLike, drag: DragArgsOptions) {
  const display = original.display;
  const current = await verifyOwnedPointerTarget(sessionId, display, env).catch(() => undefined);
  if (current?.identity.pid !== original.pid || current.identity.startTicks !== original.startTicks) {
    throw new Error("Desktop drag interrupted. Could not verify the display for button release");
  }
  const { fromX, fromY } = drag;
  const screen = current.screen;
  const args = screen && fromX < screen.width && fromY < screen.height
    ? buildMoveArgs({ x: fromX, y: fromY }) : [];
  args.push("mouseup", String(drag.button ?? 1));
  try {
    await runCommand("xdotool", args, { env: { DISPLAY: display }, check: true, timeoutMs: 1_000, killGraceMs: 100 });
  } catch {
    throw new Error("Desktop drag interrupted. Button release could not be confirmed");
  }
}

async function dispatchDragCommand(opts: {
  sessionId: string;
  display: string;
  env: EnvLike;
  args: string[];
  timeoutMs: number;
  target: OwnedDisplayIdentity;
  pointer: PointerDispatch;
}): Promise<void> {
  const { sessionId, display, env, args, timeoutMs, target, pointer } = opts;
  const { signal, drag } = pointer;
  const command = { env: { DISPLAY: display }, timeoutMs, check: true };
  try {
    if (await tryDaemonPointerAction(sessionId, env, timeoutMs, pointer)) return;
    if (signal?.aborted) throw new Error("cancelled");
    await runCommand("xdotool", args, { ...command, signal, killGraceMs: 250 });
  } catch (error) {
    await releaseDrag(sessionId, target, env, drag!);
    const reason = error instanceof CommandError ? commandFailure(error) : "cancelled or failed";
    throw new Error(`Desktop drag ${reason}. Check the result before retrying`);
  }
}

/**
 * Runs xdotool only when the display verifies as the session's owned Xvfb,
 * with the check typing uses (pickforge/pickforge#219), and every pointer
 * point is on that server's current screen. xdotool connects by display
 * number, so a server that replaces the owned Xvfb between the check and that
 * connection, a few milliseconds, can still receive the input. A RandR resize
 * in that window can likewise move a point that was on screen to the new edge.
 */
async function runDaemonFastPath(
  sessionId: string,
  display: string,
  env: EnvLike,
  args: string[],
  timeoutMs: number,
  pointer: PointerDispatch,
): Promise<OwnedDisplayIdentity> {
  const target = await verifyOwnedPointerTarget(sessionId, display, env, false);
  if (target === undefined) throw new DesktopInputTargetError();
  if (pointer.signal?.aborted) {
    throw new DesktopInputTargetError("Desktop input cancelled before dispatch");
  }
  if (await tryDaemonPointerAction(sessionId, env, timeoutMs, pointer)) {
    return target.identity;
  }
  const fallbackTarget = await verifyOwnedPointerTarget(
    sessionId,
    display,
    env,
    pointer.points.length > 0,
  );
  if (fallbackTarget === undefined) throw new DesktopInputTargetError();
  assertOnScreen(pointer.points, fallbackTarget.screen);
  await runCommand("xdotool", args, { env: { DISPLAY: display }, timeoutMs, check: true });
  return fallbackTarget.identity;
}

async function runXdotool(
  sessionId: string,
  display: string,
  env: EnvLike,
  args: string[],
  timeoutMs: number,
  pointer: PointerDispatch = { points: [] },
): Promise<OwnedDisplayIdentity> {
  const { points, signal, drag, expected, daemonRequest } = pointer;
  parseDisplayNumber(display);
  if (
    daemonRequest !== undefined &&
    expected === undefined &&
    drag === undefined &&
    (await hasLiveSessionX11Daemon(sessionId, env))
  ) {
    return runDaemonFastPath(sessionId, display, env, args, timeoutMs, pointer);
  }
  const target = await verifyOwnedPointerTarget(sessionId, display, env, points.length > 0);
  if (target === undefined) {
    throw new DesktopInputTargetError();
  }
  assertOnScreen(points, target.screen);
  if (expected) await verifyRegion(target.identity, expected, signal);
  if (signal?.aborted) throw new DesktopInputTargetError("Desktop input cancelled before dispatch");
  if (drag) {
    await dispatchDragCommand({
      sessionId,
      display,
      env,
      args,
      timeoutMs,
      target: target.identity,
      pointer,
    });
    return target.identity;
  }
  if (await tryDaemonPointerAction(sessionId, env, timeoutMs, pointer)) {
    return target.identity;
  }
  await runCommand("xdotool", args, { env: { DISPLAY: display }, timeoutMs, check: true });
  return target.identity;
}

/**
 * Every desktop input call below is gated by `withAgentPermit`: it acquires
 * a short-lived agent permit, rechecks for a live human lease, delivers the
 * input only if none is found, and releases the permit in `finally` —
 * fail-closed, per pickforge/pickforge#21. No permit fitness (or a lease
 * appearing before the recheck) means no input delivery. Inside the permit,
 * the display must still verify as the session's owned Xvfb.
 *
 * A completed click or double click then asks the session's native viewer for
 * a pulse at the point, on the Xvfb that verified. That happens after the
 * permit is released and never changes the result. A drag gets none: its
 * release is not a click, and the viewer already shows the cursor move.
 */

export async function click(opts: ClickOptions): Promise<void> {
  await dispatchClick(opts);
}

export async function guardedPointerInput(
  opts: ClickOptions | DragOptions, expected: ExpectedRegion,
): Promise<void> {
  if ("fromX" in opts) await dispatchDrag(opts, expected);
  else await dispatchClick(opts, expected);
}

async function dispatchClick(opts: ClickOptions, expected?: ExpectedRegion): Promise<void> {
  const env = opts.env ?? process.env;
  const target = await withAgentPermit(opts.sessionId, env, () =>
    runXdotool(
      opts.sessionId,
      opts.display,
      env,
      buildClickArgs({ x: opts.x, y: opts.y, button: opts.button }),
      INPUT_TIMEOUT_MS,
      {
        points: [point(opts.x, opts.y)],
        signal: opts.signal,
        expected,
        daemonRequest: {
          op: "click",
          x: opts.x,
          y: opts.y,
          ...(opts.button === undefined ? {} : { button: opts.button }),
        },
      },
    ),
  );
  await pulseNativeViewer(opts.sessionId, target, opts, env);
}

export async function move(opts: MoveOptions): Promise<void> {
  await withAgentPermit(opts.sessionId, opts.env ?? process.env, () =>
    runXdotool(
      opts.sessionId,
      opts.display,
      opts.env ?? process.env,
      buildMoveArgs({ x: opts.x, y: opts.y }),
      INPUT_TIMEOUT_MS,
      {
        points: [point(opts.x, opts.y)],
        signal: opts.signal,
        daemonRequest: { op: "move", x: opts.x, y: opts.y },
      },
    ),
  );
}

export async function scroll(opts: ScrollOptions): Promise<void> {
  await withAgentPermit(opts.sessionId, opts.env ?? process.env, () =>
    runXdotool(
      opts.sessionId,
      opts.display,
      opts.env ?? process.env,
      buildScrollArgs({
        deltaX: opts.deltaX,
        deltaY: opts.deltaY,
        x: opts.x,
        y: opts.y,
      }),
      INPUT_TIMEOUT_MS,
      {
        points: opts.x === undefined || opts.y === undefined ? [] : [point(opts.x, opts.y)],
        daemonRequest: {
          op: "scroll",
          deltaX: opts.deltaX,
          deltaY: opts.deltaY,
          ...(opts.x === undefined ? {} : { x: opts.x }),
          ...(opts.y === undefined ? {} : { y: opts.y }),
        },
      },
    ),
  );
}

export async function drag(opts: DragOptions): Promise<void> {
  await dispatchDrag(opts);
}

async function dispatchDrag(opts: DragOptions, expected?: ExpectedRegion): Promise<void> {
  const { sessionId, display, env = process.env, signal } = opts;
  await withAgentPermit(sessionId, env, () =>
    stopOnTakeover(sessionId, env, (takeover) => runXdotool(
      sessionId, display, env, buildDragArgs(opts),
      INPUT_TIMEOUT_MS + MAX_DRAG_DURATION_MS,
      {
        points: [point(opts.fromX, opts.fromY, "fromX", "fromY"), point(opts.toX, opts.toY, "toX", "toY")],
        signal: signal === undefined ? takeover : AbortSignal.any([signal, takeover]),
        drag: opts,
        expected,
        daemonRequest: {
          op: "drag",
          fromX: opts.fromX,
          fromY: opts.fromY,
          toX: opts.toX,
          toY: opts.toY,
          ...(opts.button === undefined ? {} : { button: opts.button }),
          ...(opts.durationMs === undefined ? {} : { durationMs: opts.durationMs }),
        },
      },
    ), "drag"),
  );
}

export async function doubleClick(opts: DoubleClickOptions): Promise<void> {
  const env = opts.env ?? process.env;
  const target = await withAgentPermit(opts.sessionId, env, () =>
    runXdotool(
      opts.sessionId,
      opts.display,
      env,
      buildDoubleClickArgs({
        x: opts.x,
        y: opts.y,
        button: opts.button,
        intervalMs: opts.intervalMs,
      }),
      INPUT_TIMEOUT_MS + MAX_DOUBLE_CLICK_INTERVAL_MS,
      {
        points: [point(opts.x, opts.y)],
        daemonRequest: {
          op: "doubleClick",
          x: opts.x,
          y: opts.y,
          ...(opts.button === undefined ? {} : { button: opts.button }),
          ...(opts.intervalMs === undefined ? {} : { intervalMs: opts.intervalMs }),
        },
      },
    ),
  );
  await pulseNativeViewer(opts.sessionId, target, opts, env);
}

/** Marks every failure before the xdotool dispatch as a preparation failure: no text was sent. */
async function beforeDispatch<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (error instanceof DesktopTextPreparationError) throw error;
    throw new DesktopTextPreparationError(error instanceof Error ? error.message : "Desktop text preparation failed; no text was sent");
  }
}

async function tryDaemonTypeText(
  opts: TypeTextOptions,
  env: EnvLike,
  deadline: number,
): Promise<boolean> {
  if (opts.text === "" || !(await hasLiveSessionX11Daemon(opts.sessionId, env))) return false;
  const target = await verifyOwnedPointerTarget(opts.sessionId, opts.display, env, false);
  if (target === undefined) return false;
  const result = await stopOnTakeover(
    opts.sessionId,
    env,
    (takeover) =>
      callSessionX11Daemon(
        opts.sessionId,
        env,
        { op: "typeText", text: opts.text },
        { timeoutMs: Math.max(1, remaining(deadline)), signal: takeover },
      ),
    "type",
  );
  if (result.status === "unavailable") return false;
  if (result.status === "ok" && result.response.ok) return true;
  if (result.status === "ok" && result.response.code === "PREPARE_FAILED") return false;
  // Once written to the daemon socket, never replay text through xdotool.
  throw new Error("Desktop text dispatch failed; text may have been partially sent");
}

export async function typeText(opts: TypeTextOptions): Promise<void> {
  const env = opts.env ?? process.env;
  const deadline = performance.now() + TYPE_TIMEOUT_MS;
  await withAgentPermit(opts.sessionId, env, async () => {
    if (await tryDaemonTypeText(opts, env, deadline)) return;
    const anchor = await beforeDispatch(() => prepareText(opts.sessionId, opts.display, opts.text, env, deadline));
    try {
      const { args, commandOptions } = await beforeDispatch(async () => {
        await validateTypingTarget(opts.sessionId, opts.display, env, anchor.preparationDeadline);
        const args = buildTypeArgs(opts.text);
        const commandOptions = {
          cleanEnv: true, env: typingEnvironment(opts.display), signal: anchor.signal,
          timeoutMs: remaining(deadline), killGraceMs: 0, check: true,
        };
        anchor.check();
        remaining(anchor.preparationDeadline);
        return { args, commandOptions };
      });
      try {
        const result = await runCommand("xdotool", args, commandOptions);
        anchor.check();
        if (!result.ok) throw new Error("dispatch failed");
      } catch {
        // Cancellation is best effort, not atomic input. Never expose argv,
        // abort reasons, output or parser data, and never replay a dispatch.
        throw new Error("Desktop text dispatch failed; text may have been partially sent");
      }
    } finally {
      anchor.close();
    }
  });
}

export async function pressKey(opts: PressKeyOptions): Promise<void> {
  const args = buildKeyArgs(opts.key);
  await withAgentPermit(opts.sessionId, opts.env ?? process.env, async () => {
    try {
      await runXdotool(opts.sessionId, opts.display, opts.env ?? process.env, args, INPUT_TIMEOUT_MS, {
        points: [],
        daemonRequest: { op: "pressKey", key: opts.key },
      });
    } catch (error) {
      if (error instanceof DesktopInputTargetError) throw error;
      // Evidence keeps a key only as its length, so the error never echoes the argv.
      throw new Error(`Desktop key dispatch failed${error instanceof CommandError ? ` (${commandFailure(error)})` : ""}`);
    }
  });
}

function commandFailure({ result: { code, signal, timedOut } }: CommandError): string {
  const reason = code !== null ? `exited with code ${code}` : `killed with signal ${signal ?? "unknown"}`;
  return reason + (timedOut ? ", timed out" : "");
}
