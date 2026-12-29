import {
  MAX_BASELINE_BYTES, ObservationTimeoutError, withCapturePermit,
  observationBudget, readBaselineFile, redactSecrets, type EnvLike,
} from "@pickforge/lab-core";
import { listWindows, type WindowInfo } from "./apps.js";
import { parseDisplayNumber } from "./display.js";
import { pngPixelDigest, tryInProcessPngRgbDigest } from "./png.js";
import { screenshot } from "./screenshot.js";
import { sleep } from "./util.js";
import { stopOnTakeover } from "./stop-on-takeover.js";
import { WaitScratch } from "./wait-scratch.js";
import { captureX11RgbDigest } from "./x11-capture.js";
import { requestSessionX11Daemon } from "./x11-daemon.js";

export const DEFAULT_DESKTOP_WAIT_TIMEOUT_MS = 10_000;
export const MAX_DESKTOP_WAIT_TIMEOUT_MS = 300_000;
export const DEFAULT_STABLE_MS = 500;
export const MAX_STABLE_MS = 60_000;
/** The longest cleanup of a timed-out wait command. A compare gets 2s for SIGTERM-to-SIGKILL
 * escalation and 2s for forced settlement of retained pipes; captures and window queries get
 * CANCEL_KILL_GRACE_MS for each. Filesystem and scheduling delays are additional. */
export const WAIT_SUBPROCESS_KILL_GRACE_MS = 4_000;
const SAMPLE_GAP_MS = 100;
const WINDOW_QUERY_MS = 5_000;
// SIGTERM, SIGKILL and forced settlement of a cancelled capture together stay
// far below the human lease drain timeout.
const CANCEL_KILL_GRACE_MS = 500;

export type DesktopWaitReason = "changed" | "stable" | "window" | "timeout";

export type DesktopWaitMode =
  | { type: "changed"; baselinePath: string }
  | { type: "changed"; baseline: Buffer }
  | { type: "stable"; stableMs: number }
  | { type: "window"; name: string };

export interface DesktopWaitOptions {
  display: string;
  sessionId?: string;
  mode: DesktopWaitMode;
  timeoutMs?: number;
  env?: EnvLike;
  /** Recheck before every sample. Session samples also hold a short agent permit. */
  busyCheck?: () => Promise<void>;
  /** Invoked inside the observation deadline and evidence action, only when budget remains. */
  readBaseline?: (path: string, deadline: number) => Promise<Buffer>;
}

export interface DesktopWaitResult {
  reason: DesktopWaitReason;
  elapsedMs: number;
  samples: number;
  sampled: true;
  window?: WindowInfo;
}

export function boundDesktopWaitTimeoutMs(timeoutMs: number | undefined): number {
  const value = timeoutMs ?? DEFAULT_DESKTOP_WAIT_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 0 || value > MAX_DESKTOP_WAIT_TIMEOUT_MS) {
    throw new Error(
      `Invalid wait timeoutMs: expected an integer between 0 and ${MAX_DESKTOP_WAIT_TIMEOUT_MS}`,
    );
  }
  return value;
}

export function boundStableMs(stableMs: number | undefined): number {
  const value = stableMs ?? DEFAULT_STABLE_MS;
  if (!Number.isInteger(value) || value < 1 || value > MAX_STABLE_MS) {
    throw new Error(
      `Invalid stableMs: expected an integer between 1 and ${MAX_STABLE_MS}`,
    );
  }
  return value;
}

function remainingMs(deadline: number): number {
  return deadline - Date.now();
}

function timedOutError(error: unknown): boolean {
  return error instanceof ObservationTimeoutError;
}

async function digestFile(
  filePath: string,
  deadline: number,
  env: EnvLike | undefined,
): Promise<string> {
  const timeoutMs = remainingMs(deadline);
  observationBudget(deadline);
  return pngPixelDigest(filePath, { env, timeoutMs });
}

interface SampledDigest {
  digest: string;
  source: "x11" | "screenshot";
  waitedSamples?: number;
}

/** Captures under the sample permit, preferring the resident X11 daemon, then direct X11 GetImage. */
async function sampleDigest(
  opts: DesktopWaitOptions,
  samplePath: string,
  deadline: number,
  useX11 = true,
  baseline?: string,
): Promise<SampledDigest> {
  if (useX11 && opts.sessionId !== undefined) {
    const fromDaemon = await withSamplePermit(opts, async (signal) => {
      const timeoutMs = remainingMs(deadline);
      observationBudget(deadline);
      // The daemon handles one request at a time. Yield at least as often
      // as the old polling loop while waking immediately on XDamage.
      const waitMs = Math.min(SAMPLE_GAP_MS, timeoutMs);
      // The RPC timer starts before the daemon clock. Allow the last sample
      // to reach the client, but never accept a change after the deadline.
      const rpcMs = baseline === undefined ? timeoutMs : Math.max(timeoutMs, waitMs + 100);
      const reply = await requestSessionX11Daemon(
        opts.sessionId!,
        opts.env ?? process.env,
        baseline === undefined ? { op: "digest" } : {
          op: "waitChanged", baselineDigest: baseline, timeoutMs: waitMs,
        },
        { timeoutMs: rpcMs, signal },
      );
      signal?.throwIfAborted();
      if (!reply?.ok || !reply.digest) return undefined;
      return { digest: reply.digest, waitedSamples: baseline === undefined ? undefined : reply.samples ?? 1 };
    });
    if (fromDaemon !== undefined) return { ...fromDaemon, source: "x11" };
  }
  if (useX11) {
    const direct = await withSamplePermit(opts, (signal) => {
      const timeoutMs = remainingMs(deadline);
      observationBudget(deadline);
      return captureX11RgbDigest(opts.display, { timeoutMs, signal });
    });
    if (direct !== undefined) return { digest: direct, source: "x11" };
  }
  return { digest: await sampleScreenshotDigest(opts, samplePath, deadline), source: "screenshot" };
}

/** Captures via the external screenshot tool, matching its cursor policy against a PNG baseline. */
async function sampleScreenshotDigest(opts: DesktopWaitOptions, samplePath: string, deadline: number): Promise<string> {
  await withSamplePermit(opts, (signal) => {
    const timeoutMs = remainingMs(deadline);
    observationBudget(deadline);
    return screenshot({
      display: opts.display, outPath: samplePath, env: opts.env, timeoutMs, countWindows: false,
      signal, killGraceMs: CANCEL_KILL_GRACE_MS,
    });
  });
  return digestFile(samplePath, deadline, opts.env);
}

function withSamplePermit<T>(opts: DesktopWaitOptions, sample: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  const { sessionId } = opts;
  if (sessionId === undefined) return sample();
  const env = opts.env ?? process.env;
  return withCapturePermit(sessionId, env, () => stopOnTakeover(sessionId, env, sample, "wait"));
}

async function waitGap(deadline: number): Promise<void> {
  const remaining = remainingMs(deadline);
  if (remaining <= 0) return;
  await sleep(Math.min(SAMPLE_GAP_MS, remaining));
}

async function timeoutResult(samples: number): Promise<DesktopWaitResult> {
  return { reason: "timeout", elapsedMs: 0, samples, sampled: true };
}

interface ChangeTracker {
  baseline: string;
  useX11: boolean;
}

/**
 * Check whether `sample` represents a real pixel change against `tracker`.
 * A `maim` baseline can include the X cursor whereas X11 GetImage omits it;
 * confirm an X11 mismatch through the screenshot tool. If confirmation still
 * matches the baseline, disable X11 for the rest of this wait instead of
 * caching the mismatched X11 frame (which could have been a transient frame).
 */
async function isChangedSample(
  sample: SampledDigest,
  tracker: ChangeTracker,
  opts: DesktopWaitOptions,
  samplePath: string,
  deadline: number,
  scratch: WaitScratch,
): Promise<"changed" | "same" | "timeout"> {
  if (sample.digest === tracker.baseline) return "same";
  if (sample.source !== "x11") return "changed";
  const confirmed = await sampleScreenshotDigest(opts, samplePath, deadline);
  await scratch.verify("sample.png");
  if (remainingMs(deadline) <= 0) return "timeout";
  if (confirmed !== tracker.baseline) return "changed";
  tracker.useX11 = false;
  return "same";
}

async function prepareBaseline(
  opts: DesktopWaitOptions & { mode: Extract<DesktopWaitMode, { type: "changed" }> },
  deadline: number,
  scratch: WaitScratch,
): Promise<{ baseline: string; samplePath: string }> {
  observationBudget(deadline);
  const bytes = "baseline" in opts.mode ? opts.mode.baseline :
    await (opts.readBaseline ?? readBaselineFile)(opts.mode.baselinePath, deadline);
  if (bytes.length > MAX_BASELINE_BYTES) throw new Error("Baseline exceeds byte limit");
  observationBudget(deadline);
  const samplePath = await scratch.file("sample.png");
  const fast = tryInProcessPngRgbDigest(bytes);
  if (fast !== undefined) return { baseline: fast, samplePath };
  const baselinePath = await scratch.write("baseline.png", bytes);
  const baseline = await digestFile(baselinePath, deadline, opts.env);
  await scratch.verify("baseline.png");
  return { baseline, samplePath };
}

async function waitForChange(
  opts: DesktopWaitOptions & { mode: Extract<DesktopWaitMode, { type: "changed" }> },
  deadline: number,
  scratch: WaitScratch,
): Promise<DesktopWaitResult> {
  let samples = 0;
  try {
    const { baseline, samplePath } = await prepareBaseline(opts, deadline, scratch);
    const tracker: ChangeTracker = { baseline, useX11: true };
    while (remainingMs(deadline) > 0) {
      await scratch.verify("sample.png");
      await opts.busyCheck?.();
      const sample = await sampleDigest(opts, samplePath, deadline, tracker.useX11, tracker.baseline);
      await scratch.verify("sample.png");
      samples += sample.waitedSamples ?? 1;
      if (remainingMs(deadline) <= 0) return timeoutResult(samples);
      const outcome = await isChangedSample(sample, tracker, opts, samplePath, deadline, scratch);
      if (outcome === "timeout") return timeoutResult(samples);
      if (outcome === "changed") return { reason: "changed", elapsedMs: 0, samples, sampled: true };
      if (sample.waitedSamples === undefined || !tracker.useX11) await waitGap(deadline);
    }
  } catch (error) {
    if (!timedOutError(error)) throw error;
  }
  return timeoutResult(samples);
}

const DAEMON_STABLE_CHUNK_MS = 1_000;

async function tryDaemonWaitStable(
  opts: DesktopWaitOptions,
  stableMs: number,
  deadline: number,
): Promise<DesktopWaitResult | undefined> {
  if (opts.sessionId === undefined) return undefined;
  let priorQuietMs = 0;
  let priorDamageSeq: number | undefined;
  let totalSamples = 0;
  for (;;) {
    const remaining = remainingMs(deadline);
    if (remaining <= 0) return timeoutResult(totalSamples);
    await opts.busyCheck?.();
    const chunkMs = Math.min(remaining, DAEMON_STABLE_CHUNK_MS);
    const reply = await withSamplePermit(opts, (signal) =>
      requestSessionX11Daemon(
        opts.sessionId!,
        opts.env ?? process.env,
        {
          op: "waitStable",
          stableMs,
          timeoutMs: chunkMs,
          priorQuietMs,
          ...(priorDamageSeq === undefined ? {} : { priorDamageSeq }),
        },
        { timeoutMs: chunkMs + 2_000, signal },
      ),
    );
    if (reply?.ok !== true || (reply.reason !== "stable" && reply.reason !== "timeout")) {
      return undefined;
    }
    totalSamples += reply.samples ?? 1;
    if (reply.reason === "stable") {
      return { reason: "stable", elapsedMs: 0, samples: totalSamples, sampled: true };
    }
    priorQuietMs = reply.quietMs ?? 0;
    priorDamageSeq = reply.damageSeq;
  }
}

async function waitForStable(
  opts: DesktopWaitOptions & { mode: Extract<DesktopWaitMode, { type: "stable" }> },
  deadline: number,
  scratch: WaitScratch,
): Promise<DesktopWaitResult> {
  const stableMs = boundStableMs(opts.mode.stableMs);
  const fromDaemon = await tryDaemonWaitStable(opts, stableMs, deadline);
  if (fromDaemon !== undefined) return fromDaemon;
  const samplePath = await scratch.file("sample.png");
  let samples = 0;
  let lastDigest: string | undefined;
  let unchangedSince: number | undefined;
  for (;;) {
    if (remainingMs(deadline) <= 0) return timeoutResult(samples);
    try {
      await scratch.verify("sample.png");
      await opts.busyCheck?.();
      const { digest } = await sampleDigest(opts, samplePath, deadline);
      await scratch.verify("sample.png");
      const now = Date.now();
      samples += 1;
      if (remainingMs(deadline) <= 0) return timeoutResult(samples);
      if (digest === lastDigest) {
        if (unchangedSince !== undefined && now - unchangedSince >= stableMs) {
          return { reason: "stable", elapsedMs: 0, samples, sampled: true };
        }
      } else {
        lastDigest = digest;
        unchangedSince = now;
      }
    } catch (error) {
      if (timedOutError(error)) return timeoutResult(samples);
      throw error;
    }
    if (remainingMs(deadline) <= 0) return timeoutResult(samples);
    await waitGap(deadline);
  }
}

async function queryVisibleWindows(
  opts: DesktopWaitOptions,
  remaining: number,
  signal: AbortSignal | undefined,
): Promise<WindowInfo[]> {
  if (opts.sessionId !== undefined) {
    const reply = await requestSessionX11Daemon(
      opts.sessionId,
      opts.env ?? process.env,
      { op: "windows" },
      { timeoutMs: Math.min(WINDOW_QUERY_MS, remaining), signal },
    );
    if (reply?.ok === true && Array.isArray(reply.windows)) return reply.windows;
  }
  return listWindows(
    opts.display,
    opts.env,
    Math.min(WINDOW_QUERY_MS, remaining),
    { signal, killGraceMs: CANCEL_KILL_GRACE_MS },
  );
}

async function waitForNamedWindow(
  opts: DesktopWaitOptions & { mode: Extract<DesktopWaitMode, { type: "window" }> },
  deadline: number,
): Promise<DesktopWaitResult> {
  const name = opts.mode.name;
  let samples = 0;
  for (;;) {
    const remaining = remainingMs(deadline);
    if (remaining <= 0) return timeoutResult(samples);
    let lastSeen: WindowInfo[];
    try {
      await opts.busyCheck?.();
      lastSeen = await withSamplePermit(opts, (signal) =>
        queryVisibleWindows(opts, remaining, signal),
      );
    } catch (error) {
      if (timedOutError(error)) {
        if (remainingMs(deadline) <= 0) return timeoutResult(samples);
        await waitGap(deadline);
        continue;
      }
      throw error;
    }
    samples += 1;
    if (remainingMs(deadline) <= 0) return timeoutResult(samples);
    const match = lastSeen.find((window) => window.name.includes(name));
    if (match !== undefined) {
      return {
        reason: "window",
        elapsedMs: 0,
        samples,
        sampled: true,
        window: { id: match.id, name: redactSecrets(match.name) },
      };
    }
    if (remainingMs(deadline) <= 0) return timeoutResult(samples);
    await waitGap(deadline);
  }
}

export async function desktopWait(opts: DesktopWaitOptions): Promise<DesktopWaitResult> {
  parseDisplayNumber(opts.display);
  const timeoutMs = boundDesktopWaitTimeoutMs(opts.timeoutMs);
  await opts.busyCheck?.();
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  if (timeoutMs === 0) return { ...await timeoutResult(0), elapsedMs: Date.now() - startedAt };
  if (opts.mode.type === "window") {
    const result = await waitForNamedWindow({ ...opts, mode: opts.mode }, deadline);
    return { ...result, elapsedMs: Date.now() - startedAt };
  }
  const scratch = await WaitScratch.create();
  let result: DesktopWaitResult;
  try {
    if (opts.mode.type === "changed") {
      result = await waitForChange({ ...opts, mode: opts.mode }, deadline, scratch);
    } else {
      result = await waitForStable({ ...opts, mode: opts.mode }, deadline, scratch);
    }
  } finally {
    await scratch.close();
  }
  return { ...result, elapsedMs: Date.now() - startedAt };
}
