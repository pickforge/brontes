import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  appendAction,
  assertValidSessionId,
  beginEvidenceRun,
  captureRunArtifact,
  createRun,
  EVIDENCE_MAX_BYTES,
  EVIDENCE_MAX_LINE_BYTES,
  getSession,
  identityIsAlive,
  isEvidenceEnabled,
  loadConfig,
  measureRunEvidenceUsage,
  processIdentityMatches,
  readProcessIdentity,
  sanitizeErrorText,
  sessionDataDir,
  startDaemon,
  stopOwnedDaemonGroup,
  stopPid,
  stopProcessGroupVerified,
  withAgentPermit,
  writeEvidenceReport,
  writeFileAtomic,
  type EnvLike,
  type EvidenceAction,
  type EvidenceVideoEnd,
  type OwnedDaemonHandle,
} from "@pickforge/lab-core";
import { parseDisplayNumber } from "./display.js";
import { findOnPath, mayExist, sleep } from "./util.js";
import { detectRecorderBinary } from "./x11-daemon.js";
import { verifyOwnedDisplayTarget, type OwnedDisplayIdentity } from "./x11-target.js";

const MIB = 1024 * 1024;
export const DEFAULT_RECORDING_SECONDS = 60;
export const MAX_RECORDING_SECONDS = 600;
export const DEFAULT_RECORDING_MIB = 50;
/** Below the 100 MiB evidence run cap, so one video cannot fill a run alone. */
export const MAX_RECORDING_MIB = 90;
const RECORDING_FPS = 15;
/** The cursor glides, so its video needs more frames. */
const CURSOR_RECORDING_FPS = 30;
const STARTUP_CHECK_MS = 500;
const ENCODER_EXIT_MS = 3_000;
const STATE_FILE = "recording.json";
const VIDEO_FILE = "video.mp4";
const LOG_NAME = "ffmpeg";
const LOG_TAIL_BYTES = 2_000;

interface RecordingState {
  pid: number;
  startTicks: number;
  display: string;
  startedAt: string;
  maxSeconds: number;
  maxBytes: number;
  endedBy?: EvidenceVideoEnd;
}

export interface StartDesktopRecordingOptions {
  sessionId: string;
  env?: EnvLike;
  maxSeconds?: number;
  maxMiB?: number;
}

export interface DesktopRecordingStarted {
  sessionId: string;
  display: string;
  startedAt: string;
  maxSeconds: number;
  maxBytes: number;
}

export interface StopDesktopRecordingOptions {
  sessionId: string;
  projectDir: string;
  env?: EnvLike;
  /** Evidence `source`, such as "mcp" or "cli". */
  source: string;
}

export interface DesktopRecordingStopped {
  sessionId: string;
  path: string;
  runId: string;
  runDir: string;
  endedBy: EvidenceVideoEnd;
  bytes: number;
  durationMs: number;
  warnings: string[];
}

function recordingDir(sessionId: string, env: EnvLike): string {
  assertValidSessionId(sessionId);
  return path.join(sessionDataDir(sessionId, env), "recording");
}

function boundedInteger(value: number | undefined, fallback: number, max: number, label: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > max) {
    throw new Error(`Invalid ${label} ${resolved}: expected an integer from 1 to ${max}`);
  }
  return resolved;
}

function outputArgs(fps: number, outPath: string, maxSeconds: number, maxBytes: number): string[] {
  return [
    "-t", String(maxSeconds), "-fs", String(maxBytes),
    // H.264 needs even dimensions. Fragmented MP4 stays playable when ffmpeg is killed.
    "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
    // No lookahead and a one-second GOP keep muxer buffering small, so -fs holds
    // within about one fragment (measured 4-13% over on an animated display).
    "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-g", String(fps),
    "-pix_fmt", "yuv420p",
    "-movflags", "+frag_keyframe+empty_moov+default_base_moof",
    outPath,
  ];
}

/** ffmpeg argv for one capped x11grab recording of `display`. */
export function buildRecordingArgs(display: string, outPath: string, maxSeconds: number, maxBytes: number): string[] {
  parseDisplayNumber(display);
  return [
    "-hide_banner", "-nostdin", "-loglevel", "error",
    "-f", "x11grab", "-framerate", String(RECORDING_FPS), "-i", display,
    ...outputArgs(RECORDING_FPS, outPath, maxSeconds, maxBytes),
  ];
}

/** Viewer argv for the same recording with the living cursor. It runs ffmpeg itself. */
export function buildCursorRecordingArgs(
  target: OwnedDisplayIdentity, outPath: string, maxSeconds: number, maxBytes: number,
): string[] {
  parseDisplayNumber(target.display);
  return [
    "--record", "--display", target.display,
    "--xvfb-pid", String(target.pid), "--xvfb-start-ticks", String(target.startTicks),
    "--fps", String(CURSOR_RECORDING_FPS), "--",
    ...outputArgs(CURSOR_RECORDING_FPS, outPath, maxSeconds, maxBytes),
  ];
}

async function logTail(dir: string): Promise<string> {
  try {
    const text = await fs.promises.readFile(path.join(dir, `${LOG_NAME}.log`), "utf8");
    const tail = sanitizeErrorText(text.slice(-LOG_TAIL_BYTES).trim());
    return tail === "" ? "" : `: ${tail}`;
  } catch {
    return "";
  }
}

async function readState(dir: string): Promise<RecordingState | undefined> {
  try {
    const state = JSON.parse(await fs.promises.readFile(path.join(dir, STATE_FILE), "utf8")) as RecordingState;
    return Number.isSafeInteger(state.pid) && Number.isSafeInteger(state.startTicks) ? state : undefined;
  } catch {
    return undefined;
  }
}

/** Only a missing state file or a dead recorder proves that nothing records. */
export async function isDesktopRecordingActive(sessionId: string, env: EnvLike = process.env): Promise<boolean> {
  const dir = recordingDir(sessionId, env);
  if (!mayExist(path.join(dir, STATE_FILE))) return false;
  const state = await readState(dir);
  return state === undefined || identityIsAlive(state.pid, state.startTicks);
}

/** Stops the recorder when it still runs. True when this call stopped it. */
async function stopRecorder(state: RecordingState): Promise<boolean> {
  const identity = { pid: state.pid, startTicks: state.startTicks };
  const running = processIdentityMatches(identity);
  // The recorder finishes the file on SIGTERM; stopPid escalates to SIGKILL after 5 s.
  if (running && !(await stopPid(state.pid))) {
    throw new Error(`The recorder (pid ${state.pid}) did not exit; the recording is kept`);
  }
  // A killed recorder leaves its ffmpeg to finish the file, so wait for that too.
  const deadline = Date.now() + ENCODER_EXIT_MS;
  while (!["already-dead", "terminated"].includes((await stopProcessGroupVerified(identity)).outcome)) {
    if (Date.now() >= deadline) throw new Error(`ffmpeg of recorder ${state.pid} still writes; the recording is kept`);
    await sleep(100);
  }
  return running;
}

function writeState(dir: string, state: RecordingState): Promise<void> {
  return writeFileAtomic(path.join(dir, STATE_FILE), `${JSON.stringify(state)}\n`);
}

/**
 * Starts recording the session's own Xvfb display, only after the display is
 * verified as that session's server. Video cannot be redacted.
 */
export async function startDesktopRecording(opts: StartDesktopRecordingOptions): Promise<DesktopRecordingStarted> {
  const env = opts.env ?? process.env;
  const { sessionId } = opts;
  const maxSeconds = boundedInteger(opts.maxSeconds, DEFAULT_RECORDING_SECONDS, MAX_RECORDING_SECONDS, "maxSeconds");
  const maxBytes = boundedInteger(opts.maxMiB, DEFAULT_RECORDING_MIB, MAX_RECORDING_MIB, "maxMiB") * MIB;
  assertValidSessionId(sessionId);
  const record = await getSession(sessionId, env);
  const display = record?.desktop?.display;
  if (record?.status !== "running" || display === undefined) {
    throw new Error(`Desktop session ${sessionId} is not running`);
  }
  if (record.type === "browser") {
    throw new Error("Browser sessions do not support desktop video recording. Use browser screenshots.");
  }
  if (record.desktop?.vncControl === true) {
    throw new Error(`Session ${sessionId} has writable VNC (--vnc-control), so a person can type without a takeover; recording is refused`);
  }
  if (findOnPath("ffmpeg", env) === null) {
    throw new Error("ffmpeg is missing from PATH; install ffmpeg to record the desktop");
  }
  return withAgentPermit(sessionId, env, async () => {
    const target = await verifyOwnedDisplayTarget(sessionId, display, env);
    if (target === undefined) {
      throw new Error(`Refusing to record ${display}: it is not the verified Xvfb display of session ${sessionId}`);
    }
    const dir = recordingDir(sessionId, env);
    await fs.promises.mkdir(path.dirname(dir), { recursive: true });
    try {
      await fs.promises.mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error(`Session ${sessionId} already has a recording; stop it before you start another`);
    }
    let daemon: OwnedDaemonHandle | undefined;
    try {
      // Taken before the spawn, so the duration cap is measured from ffmpeg's start.
      const startedAt = new Date().toISOString();
      const video = path.join(dir, VIDEO_FILE);
      const recorder = detectRecorderBinary(env);
      // The recorder refuses its own DISPLAY, so it gets none.
      daemon = recorder === null
        ? await startDaemon("ffmpeg", buildRecordingArgs(display, video, maxSeconds, maxBytes), {
          logDir: dir, name: LOG_NAME, env: { ...env, DISPLAY: display }, owned: true,
        })
        : await startDaemon(recorder, buildCursorRecordingArgs(target, video, maxSeconds, maxBytes), {
          logDir: dir, name: LOG_NAME, env: { ...env, DISPLAY: undefined }, owned: true,
        });
      const identity = readProcessIdentity(daemon.pid);
      if (identity === undefined) throw new Error(`ffmpeg exited before recording started${await logTail(dir)}`);
      // Saved before the startup wait, so a cancelled start still leaves a recorder that stop and takeover find.
      await writeState(dir, { ...identity, display, startedAt, maxSeconds, maxBytes });
      await sleep(STARTUP_CHECK_MS);
      if (daemon.child.exitCode !== null || daemon.child.signalCode !== null) {
        throw new Error(`ffmpeg exited before recording started${await logTail(dir)}`);
      }
      daemon.release();
      return { sessionId, display, startedAt, maxSeconds, maxBytes };
    } catch (error) {
      if (daemon !== undefined) await stopOwnedDaemonGroup(daemon);
      await fs.promises.rm(dir, { recursive: true, force: true });
      throw error;
    }
  });
}

/**
 * Stops a running recording without storing it, and marks why. The video
 * stays staged until an explicit stop stores it, and a new recording needs an
 * explicit start. Used before human control and at session teardown.
 */
export async function interruptDesktopRecording(
  sessionId: string,
  env: EnvLike,
  endedBy: "takeover" | "session-ended",
): Promise<boolean> {
  const dir = recordingDir(sessionId, env);
  const state = await readState(dir);
  if (state === undefined || state.endedBy !== undefined || !(await stopRecorder(state))) return false;
  await writeState(dir, { ...state, endedBy });
  return true;
}

async function inferredEnd(sessionId: string, env: EnvLike, state: RecordingState, bytes: number, endedAt: number): Promise<EvidenceVideoEnd> {
  // ffmpeg can stop a little past -fs, or just before it at a packet boundary.
  if (bytes >= state.maxBytes * 0.95) return "size-cap";
  if (endedAt - Date.parse(state.startedAt) >= state.maxSeconds * 1000 - 1_000) return "duration-cap";
  const record = await getSession(sessionId, env).catch(() => undefined);
  return record?.status === "running" ? "exited" : "session-ended";
}

interface VideoOutcome {
  endedBy: EvidenceVideoEnd;
  bytes: number;
  durationMs: number;
  warnings: string[];
}

async function storeVideo(
  opts: StopDesktopRecordingOptions, env: EnvLike, state: RecordingState, video: string, outcome: VideoOutcome,
): Promise<{ path: string; runId: string; runDir: string }> {
  const { sessionId } = opts;
  const { endedBy, warnings } = outcome;
  const record = await getSession(sessionId, env).catch(() => undefined);
  // The session's own project holds its evidence run, whatever directory stop runs from.
  const projectDir = record?.projectDir ?? opts.projectDir;
  // An ended session's evidence run is already finalized; a new one would never be.
  const running = record?.status === "running";
  const evidence = running && isEvidenceEnabled(await loadConfig(projectDir, env));
  let active = evidence ? (await beginEvidenceRun(projectDir, sessionId, { slug: "computer-use" }, env)).run : undefined;
  // The journal refuses an artifact action once a run reaches its cap, so a video that would cross it goes elsewhere.
  if (active !== undefined && (await measureRunEvidenceUsage(active)) + outcome.bytes + EVIDENCE_MAX_LINE_BYTES >= EVIDENCE_MAX_BYTES) {
    warnings.push(`The video does not fit the remaining ${EVIDENCE_MAX_BYTES / MIB} MiB evidence budget of run ${active.runId}, so it is stored in a one-shot run`);
    active = undefined;
  }
  const run = active ?? await createRun(projectDir, "desktop-video", { sessionId, evidence: true }, env);
  const name = `desktop-${state.startedAt.replace(/[^0-9TZ]/g, "")}.mp4`;
  const outPath = await captureRunArtifact(run, "videos", name, (out) => fs.promises.copyFile(video, out));
  const relative = path.relative(run.dir, outPath);
  const action: EvidenceAction = {
    actionId: crypto.randomUUID(), source: opts.source, tool: "desktop_record_stop", sessionId,
    startedAt: state.startedAt, durationMs: outcome.durationMs, status: endedBy === "exited" ? "error" : "ok",
    artifacts: [relative],
    video: { path: relative, endedBy, maxSeconds: state.maxSeconds, maxBytes: state.maxBytes, bytes: outcome.bytes },
  };
  if (endedBy === "exited") action.error = warnings[0];
  if ((await appendAction(run, action)).outcome === "capped") {
    warnings.push("The evidence run cap is reached; the video is in the run but not in its report");
  }
  if (active === undefined) {
    // A one-shot run is complete now, so its report can show the link and the reason.
    await run.addArtifact("other", name, outPath);
    await run.finish("completed");
    await writeEvidenceReport(run);
  }
  return { path: outPath, runId: run.runId, runDir: run.dir };
}

/**
 * Stops the session's recording when it still runs, and stores the video in
 * the active evidence run, or in a one-shot run when evidence is off or the
 * session has ended.
 */
export async function stopDesktopRecording(opts: StopDesktopRecordingOptions): Promise<DesktopRecordingStopped> {
  const env = opts.env ?? process.env;
  const { sessionId } = opts;
  const dir = recordingDir(sessionId, env);
  // Stop ffmpeg before the claim, so a takeover never sees no recording while it runs.
  const running = await readState(dir);
  const stoppedHere = running !== undefined && running.endedBy === undefined && (await stopRecorder(running));
  // Claiming the directory by rename makes a second stop report no recording.
  const claimed = `${dir}-${crypto.randomUUID()}`;
  try {
    await fs.promises.rename(dir, claimed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new Error(`Session ${sessionId} has no recording to stop`);
  }
  let keep = false;
  try {
    const state = await readState(claimed);
    if (state === undefined) throw new Error(`Recording state for session ${sessionId} is unreadable; the recording was discarded`);
    const video = path.join(claimed, VIDEO_FILE);
    const stat = await fs.promises.stat(video).catch(() => undefined);
    if (stat === undefined || stat.size === 0) throw new Error(`ffmpeg wrote no video${await logTail(claimed)}`);
    const endedBy = state.endedBy ?? (stoppedHere ? "request" : await inferredEnd(sessionId, env, state, stat.size, stat.mtimeMs));
    const durationMs = Math.max(0, Math.round(stat.mtimeMs - Date.parse(state.startedAt)));
    const warnings = endedBy === "exited" ? [`ffmpeg exited early${await logTail(claimed)}`] : [];
    keep = true;
    let stored: Awaited<ReturnType<typeof storeVideo>>;
    try {
      stored = await storeVideo(opts, env, state, video, { endedBy, bytes: stat.size, durationMs, warnings });
    } catch (error) {
      // Keep the only copy under the original name, so a later stop can retry.
      await writeState(claimed, { ...state, endedBy });
      await fs.promises.rename(claimed, dir);
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not store the recording (${detail}); it is kept, so stop again to retry`);
    }
    keep = false;
    return { sessionId, ...stored, endedBy, bytes: stat.size, durationMs, warnings };
  } finally {
    if (!keep) await fs.promises.rm(claimed, { recursive: true, force: true });
  }
}
