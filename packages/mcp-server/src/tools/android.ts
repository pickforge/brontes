import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  PHONE_ACTIVITIES,
  applyDeviceStateChange,
  assertNoRunningAndroidHumanLease,
  back,
  callSessionAndroidDaemon,
  clearLogcat,
  DEFAULT_COMPACT_MAX_CHARS,
  DEFAULT_RAW_MAX_CHARS,
  DEVICE_POSTURES,
  DISPLAY_PRESETS,
  FOLD_ACTIONS,
  getDeviceDisplayState,
  hasDeviceStateChange,
  getScreenDensity,
  getUiTree,
  home,
  installApk,
  launchApp,
  logcat,
  MAX_ANDROID_SEQUENCE_WAIT_MS,
  MAX_UI_TREE_MAX_CHARS,
  maybeWaitForGuestReady,
  MIN_UI_TREE_MAX_CHARS,
  mutateAndroidSessionDeviceState,
  pressKey,
  probeAndroidDisplayMapping,
  resetAndroidSessionDeviceState,
  resetDeviceState,
  ROTATION_DEGREES,
  runAdb,
  sameAndroidDisplayMapping,
  MAX_SWIPE_COORDINATE,
  MAX_SWIPE_DURATION_MS,
  screenshot,
  swipe,
  tap,
  toSanitizedDisplayMapping,
  typeText,
  withAndroidAgentPermit,
  type AndroidDisplayMapping,
  type AndroidSequenceStep,
  type DeviceStateChange,
  type RotationDegrees,
} from "@pickforge/lab-android";
import {
  checkHumanLeaseBusy,
  completePngSize,
  HumanControlActiveError,
  isAndroidTapCapturesEnabled,
  isEvidenceTruncated,
  loadConfig,
  MAX_SHARE_IMAGE_BYTES,
  redactSecrets,
  saveTextEvidenceArtifact,
  unavailableTextArtifact,
  type EvidenceTextArtifactRecord,
  type PngSize,
  type RunHandle,
  type SavedTextEvidenceArtifact,
} from "@pickforge/lab-core";
import {
  captureRunArtifact,
  captureToTarget,
  imageContent,
  resolveScreenshotTarget,
  resolveSessionRecord,
  runTool,
  type ServerContext,
  type ToolReport,
} from "../context.js";
import {
  withMcpEvidence,
  type EvidenceOperationContext,
  type EvidenceRecordMeta,
} from "../evidence.js";
import {
  createSessions,
  KEEP_DESCRIPTION,
  progressReporter,
  recordCreatedSessionsEvidence,
} from "./session.js";
import { withPhoneSessions } from "./phone.js";
import { observeUiTree, uiTreeReport, uiTreeText, type UiTreeArgs } from "./ui-tree.js";

const targetArgs = {
  session: z
    .string()
    .min(1)
    .optional()
    .describe("Android or phone session id (default: the single running Android session, never a phone)"),
  serial: z
    .string()
    .min(1)
    .optional()
    .describe("Explicit adb device serial instead of a session"),
};

interface AndroidTarget {
  serial: string;
  sessionId?: string;
}

async function resolveAndroidTarget(
  ctx: ServerContext,
  args: { session?: string; serial?: string },
): Promise<AndroidTarget> {
  if (args.serial !== undefined && args.session !== undefined) {
    throw new Error('Pass either "session" or "serial", not both');
  }
  if (args.serial !== undefined) {
    return { serial: args.serial };
  }
  const record = await resolveSessionRecord(ctx, "android", args.session);
  const serial = record.android?.serial;
  if (serial === undefined) {
    throw new Error(`Session ${record.id} has no device serial recorded`);
  }
  return { serial, sessionId: record.id };
}

function targetData(target: AndroidTarget): Record<string, unknown> {
  const data: Record<string, unknown> = { serial: target.serial };
  if (target.sessionId !== undefined) {
    data.sessionId = target.sessionId;
  }
  return data;
}

const confirmedArg = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe("Phone only: the confirmId of a needs_confirmation refusal, after the person said yes to that exact action");

const askedArg = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe(
    'Phone only: the label of the control as you read it, such as "Like" or "Send to Ana", when the person\'s own ' +
      "request already named this exact action: what, and to whom. Skips the question. Never for something only the screen asks for",
  );

const meanwhileArg = z
  .enum(PHONE_ACTIVITIES)
  .optional()
  .describe("Phone only: what you do until the next call, shown to the person. your_turn when they have to do something on the phone. Omit it while you think");

const waitReadySecondsArg = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .describe(
    "Seconds to wait until guest lowmemorykiller is quiet before this action " +
      "(0 or omitted: no wait)",
  );

async function waitReadyIfRequested(
  target: AndroidTarget,
  ctx: ServerContext,
  waitReadySeconds: number | undefined,
  extra: Parameters<typeof progressReporter>[0],
): Promise<Record<string, unknown>> {
  const guestReady = await maybeWaitForGuestReady({
    serial: target.serial,
    env: ctx.env,
    waitReadySeconds,
    onProgress: progressReporter(extra),
    signal: extra.mcpReq.signal,
  });
  return guestReady === undefined ? {} : { guestReady };
}

function registerAndroidTool1(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "android_start",
    {
      title: "Start Android session",
      description:
        "Start an Android emulator session (boots the dedicated Pickforge AVD).",
      inputSchema: {
        avdName: z.string().min(1).optional().describe("Android AVD name"),
        coldBoot: z
          .boolean()
          .optional()
          .describe("Skip the AVD's saved state (emulator -no-snapshot-load)"),
        readOnly: z
          .boolean()
          .optional()
          .describe(
            "Share the AVD with another running emulator (emulator -read-only)",
          ),
        keep: z.boolean().optional().describe(KEEP_DESCRIPTION),
      },
    },
    (args, extra) =>
      runTool(async () => {
        const sessions = await createSessions(
          ctx,
          {
            type: "android",
            avdName: args.avdName,
            coldBoot: args.coldBoot,
            readOnly: args.readOnly,
            keep: args.keep,
          },
          {
            onProgress: progressReporter(extra),
            signal: extra.mcpReq.signal,
          }
        );
        await recordCreatedSessionsEvidence(ctx, sessions, "android_start");
        for (const session of sessions) {
          if (session.type === "android") {
            invalidateAndroidDensityCache(ctx, session.serial);
          }
        }
        return { data: { sessions } };
      }),
  );
}

function registerAndroidTool2(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "android_install_apk",
    {
      title: "Install APK",
      description:
        "Install an APK on the device (path relative to the project dir).",
      inputSchema: {
        ...targetArgs,
        apkPath: z.string().min(1).describe("Path to the APK"),
        waitReadySeconds: waitReadySecondsArg,
      },
    },
    (args, extra) =>
      runTool(async () => {
        const target = await resolveAndroidTarget(ctx, args);
        const apkPath = path.resolve(ctx.projectDir, args.apkPath);
        return withMcpEvidence(
          ctx,
          {
            sessionId: target.sessionId,
            tool: "android_install_apk",
            target: { name: path.basename(apkPath) },
          },
          async () => {
            const ready = await waitReadyIfRequested(
              target,
              ctx,
              args.waitReadySeconds,
              extra,
            );
            await withAndroidAgentPermit(target, ctx.env, () =>
              installApk({ serial: target.serial, apkPath, env: ctx.env }),
            );
            return { data: { ...targetData(target), apkPath, ...ready } };
          },
        );
      }),
  );
}

function registerAndroidTool3(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "android_launch_app",
    {
      title: "Launch Android app",
      description: "Launch an installed app by package name.",
      inputSchema: {
        ...targetArgs,
        packageName: z
          .string()
          .min(1)
          .describe('Application package name, e.g. "com.example.app"'),
        activity: z
          .string()
          .min(1)
          .optional()
          .describe('Activity to start, e.g. ".MainActivity"'),
        waitReadySeconds: waitReadySecondsArg,
        meanwhile: meanwhileArg,
      },
    },
    (args, extra) =>
      runTool(async () => {
        const target = await resolveAndroidTarget(ctx, args);
        return withMcpEvidence(
          ctx,
          {
            sessionId: target.sessionId,
            tool: "android_launch_app",
            target: { name: args.packageName },
          },
          async () => {
            const ready = await waitReadyIfRequested(
              target,
              ctx,
              args.waitReadySeconds,
              extra,
            );
            const launched = await withAndroidAgentPermit(target, ctx.env, () =>
              launchApp({
                serial: target.serial,
                packageName: args.packageName,
                activity: args.activity,
                env: ctx.env,
              }),
            );
            return {
              data: {
                ...targetData(target),
                packageName: args.packageName,
                ...launched,
                ...ready,
              },
            };
          },
        );
      }),
  );
}

async function readValidatedPngSize(filePath: string): Promise<PngSize | undefined> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(
      filePath,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_SHARE_IMAGE_BYTES) return undefined;
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(stat.size + 1, 65_536));
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_SHARE_IMAGE_BYTES) return undefined;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return total > 0 ? completePngSize(Buffer.concat(chunks, total)) : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function isVerifiedCaptureMapping(
  pngSize: PngSize,
  before: AndroidDisplayMapping | undefined,
  after: AndroidDisplayMapping | undefined,
): after is AndroidDisplayMapping {
  if (before === undefined || after === undefined) return false;
  if (!sameAndroidDisplayMapping(before, after)) return false;
  return pngSize.width === after.width && pngSize.height === after.height;
}

function recordAndroidCaptureLink(
  record: EvidenceRecordMeta,
  outPath: string,
  phase: "before" | "after",
  pngSize: PngSize,
  before: AndroidDisplayMapping | undefined,
  after: AndroidDisplayMapping | undefined,
): void {
  const verified = isVerifiedCaptureMapping(pngSize, before, after);
  record.captures.push({
    path: outPath,
    phase,
    width: pngSize.width,
    height: pngSize.height,
    ...(verified ? { display: toSanitizedDisplayMapping(after) } : {}),
  });
}

const OPTIONAL_TAP_EVIDENCE_BUDGET_MS = 5_000;

function remainingEvidenceBudgetMs(deadlineMs: number | undefined): number | undefined {
  if (deadlineMs === undefined) return undefined;
  return Math.max(0, deadlineMs - Date.now());
}

function throwIfRequestAborted(signal: AbortSignal | undefined, stage: string): void {
  if (signal?.aborted) {
    throw new Error(`Android tap request cancelled (${stage})`);
  }
}

async function probeDisplayWithinBudget(
  serial: string,
  env: ServerContext["env"],
  signal: AbortSignal | undefined,
  deadlineMs: number | undefined,
): Promise<AndroidDisplayMapping | undefined> {
  if (signal?.aborted) return undefined;
  const remaining = remainingEvidenceBudgetMs(deadlineMs);
  if (remaining !== undefined && remaining <= 0) return undefined;
  return probeAndroidDisplayMapping({
    serial,
    env,
    timeoutMs: remaining,
    signal,
  });
}

interface StagedPairedCapture {
  stagingDir: string;
  stagedPath: string;
  fileName: string;
  phase: "before" | "after";
  pngSize: PngSize;
  before: AndroidDisplayMapping | undefined;
  after: AndroidDisplayMapping | undefined;
}

async function cleanupStagedCapture(staged: StagedPairedCapture | undefined): Promise<void> {
  if (staged === undefined) return;
  await fs.promises.rm(staged.stagingDir, { recursive: true, force: true }).catch(() => {});
}

async function stageAndroidPairedPng(params: {
  ctx: ServerContext;
  serial: string;
  fileName: string;
  phase: "before" | "after";
  beforeProbe?: AndroidDisplayMapping;
  signal?: AbortSignal;
  deadlineMs?: number;
}): Promise<{ capture?: StagedPairedCapture; mapping?: AndroidDisplayMapping }> {
  if (params.signal?.aborted) return {};
  let stagingDir: string | undefined;
  try {
    const before =
      params.beforeProbe ??
      (await probeDisplayWithinBudget(
        params.serial,
        params.ctx.env,
        params.signal,
        params.deadlineMs,
      ));
    if (params.signal?.aborted) return {};
    const captureBudget = remainingEvidenceBudgetMs(params.deadlineMs);
    if (captureBudget !== undefined && captureBudget <= 0) return { mapping: before };
    stagingDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pickforge-android-tap-"));
    const stagedPath = path.join(stagingDir, params.fileName);
    await screenshot({
      serial: params.serial,
      outPath: stagedPath,
      env: params.ctx.env,
      timeoutMs: captureBudget,
      signal: params.signal,
    });
    const pngSize = await readValidatedPngSize(stagedPath);
    if (pngSize === undefined || params.signal?.aborted) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      return {};
    }
    const after = await probeDisplayWithinBudget(
      params.serial,
      params.ctx.env,
      params.signal,
      params.deadlineMs,
    );
    if (params.signal?.aborted) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      return {};
    }
    return {
      capture: {
        stagingDir,
        stagedPath,
        fileName: params.fileName,
        phase: params.phase,
        pngSize,
        before,
        after,
      },
      mapping: after,
    };
  } catch {
    if (stagingDir !== undefined) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    }
    return {};
  }
}

async function publishStagedPairedPng(
  run: RunHandle,
  staged: StagedPairedCapture,
  artifacts: string[],
  record: EvidenceRecordMeta,
): Promise<void> {
  try {
    if (await isEvidenceTruncated(run).catch(() => true)) return;
    const outPath = await captureRunArtifact(
      run,
      "screenshots",
      staged.fileName,
      async (dest) => {
        await fs.promises.copyFile(staged.stagedPath, dest);
      },
    );
    artifacts.push(outPath);
    recordAndroidCaptureLink(
      record,
      outPath,
      staged.phase,
      staged.pngSize,
      staged.before,
      staged.after,
    );
  } catch {
    // Optional paired screenshot publication must never mask tap outcome.
  }
}

async function attachDaemonDisplayEpoch(
  ctx: ServerContext,
  target: AndroidTarget,
  data: Record<string, unknown>,
): Promise<void> {
  if (target.sessionId === undefined) return;
  const epochRes = await callSessionAndroidDaemon(
    target.sessionId,
    ctx.env,
    { op: "displayEpoch" },
    { timeoutMs: 2_000 },
  ).catch(() => undefined);
  if (epochRes?.status === "ok" && epochRes.response.ok && epochRes.response.displayEpoch !== undefined) {
    data.displayEpoch = epochRes.response.displayEpoch;
  }
}

async function runAndroidScreenshotTool(
  ctx: ServerContext,
  target: AndroidTarget,
  args: { out?: string; runSlug?: string; inline?: boolean; maxInlineDimension?: number },
  evidence: Pick<EvidenceOperationContext, "actionId" | "run">,
): Promise<ToolReport> {
  return withAndroidAgentPermit(target, ctx.env, async () => {
    const capture = async (outPath: string): Promise<void> => {
      await screenshot({ serial: target.serial, outPath, env: ctx.env });
    };
    const intoRun = evidence.run !== undefined && args.out === undefined && args.runSlug === undefined;
    let data: Record<string, unknown>;
    let outPath: string;
    if (intoRun && evidence.run !== undefined) {
      outPath = await captureRunArtifact(evidence.run, "screenshots", `${evidence.actionId}.png`, capture);
      data = { path: outPath, runId: evidence.run.runId, runDir: evidence.run.dir };
    } else {
      const destination = await resolveScreenshotTarget(ctx, args, "android", target.sessionId);
      data = await captureToTarget(destination, capture);
      outPath = destination.outPath;
    }
    Object.assign(data, targetData(target));
    await attachDaemonDisplayEpoch(ctx, target, data);
    const image = await imageContent(outPath, {
      inline: args.inline,
      maxInlineDimension: args.maxInlineDimension,
      repeatKey: `android:${target.sessionId ?? target.serial}`,
    });
    Object.assign(data, image.meta);
    return { data, extraContent: image.content };
  });
}

function registerAndroidTool4(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "android_screenshot",
    {
      title: "Android screenshot",
      description:
        "Capture the device screen as PNG. By default the image joins the " +
        "session's active evidence run, or creates a one-shot run when evidence " +
        "is disabled or no session is selected. The inline preview fits about 1400 vision tokens. " +
        "Tap with device pixels: divide a preview point by inlineImageScale.",
      inputSchema: {
        ...targetArgs,
        out: z.string().min(1).optional().describe("Explicit output path instead of a run artifact"),
        runSlug: z.string().min(1).optional().describe('Run slug (default "android")'),
        inline: z
          .boolean()
          .optional()
          .describe(
            "Include the screenshot inline as base64 image content (default true). Set false to save vision tokens when only the file path is needed. When the pixels match the previous inline image of this session, the image is left out and inlineImageUnchanged is true; set true to resend it.",
          ),
        maxInlineDimension: z
          .number()
          .int()
          .min(64)
          .max(4096)
          .optional()
          .describe("Bound the inline preview's longest side to this many pixels (64-4096) instead of the default budget of about 1400 vision tokens; the full-resolution PNG on disk and tap coordinates are unchanged."),
      },
    },
    (args) =>
      runTool(async () => {
        const target = await resolveAndroidTarget(ctx, args);
        return withMcpEvidence(
          ctx,
          {
            sessionId: target.sessionId,
            tool: "android_screenshot",
            artifacts: (result) =>
              typeof result.data?.path === "string" ? [result.data.path] : [],
          },
          (evidence) => runAndroidScreenshotTool(ctx, target, args, evidence),
        );
      }),
  );
}

interface PairedTapRunOptions {
  ctx: ServerContext;
  target: AndroidTarget;
  x: number;
  y: number;
  evidence: EvidenceOperationContext;
  artifacts: string[];
  signal?: AbortSignal;
}

interface PostTapEvidenceOptions {
  ctx: ServerContext;
  serial: string;
  evidence: EvidenceOperationContext;
  artifacts: string[];
  beforeTap: AndroidDisplayMapping | undefined;
  stagedBefore: StagedPairedCapture | undefined;
  canPair: boolean;
  tapError: unknown;
  signal: AbortSignal | undefined;
}

async function capturePreTapDisplayMapping(
  ctx: ServerContext,
  serial: string,
  evidence: EvidenceOperationContext,
  canPair: boolean,
  signal: AbortSignal | undefined,
): Promise<{ mapping?: AndroidDisplayMapping; staged?: StagedPairedCapture }> {
  const preTapDeadline = Date.now() + OPTIONAL_TAP_EVIDENCE_BUDGET_MS;
  const { actionId, run } = evidence;
  let mapping: AndroidDisplayMapping | undefined;
  let staged: StagedPairedCapture | undefined;
  if (canPair && run !== undefined) {
    const result = await stageAndroidPairedPng({
      ctx,
      serial,
      fileName: `${actionId}-before.png`,
      phase: "before",
      signal,
      deadlineMs: preTapDeadline,
    });
    mapping = result.mapping;
    staged = result.capture;
  }
  if (!signal?.aborted && run !== undefined && mapping === undefined) {
    mapping = await probeDisplayWithinBudget(serial, ctx.env, signal, preTapDeadline);
  }
  return { mapping, staged };
}

async function captureAndPublishAfterTapPng(
  opts: PostTapEvidenceOptions,
  afterTap: AndroidDisplayMapping | undefined,
  postTapDeadline: number,
): Promise<void> {
  const { ctx, serial, evidence, artifacts, canPair, signal } = opts;
  const { actionId, run, record } = evidence;
  if (!canPair || run === undefined || signal?.aborted) return;
  const stagedAfter = await stageAndroidPairedPng({
    ctx,
    serial,
    fileName: `${actionId}-after.png`,
    phase: "after",
    beforeProbe: afterTap,
    signal,
    deadlineMs: postTapDeadline,
  });
  try {
    if (stagedAfter.capture !== undefined && !signal?.aborted) {
      await publishStagedPairedPng(run, stagedAfter.capture, artifacts, record);
    }
  } finally {
    await cleanupStagedCapture(stagedAfter.capture);
  }
}

async function finalizePostTapEvidence(opts: PostTapEvidenceOptions): Promise<void> {
  const { ctx, serial, evidence, artifacts, beforeTap, stagedBefore, tapError, signal } = opts;
  const { run, record } = evidence;
  if (stagedBefore !== undefined && run !== undefined) {
    await publishStagedPairedPng(run, stagedBefore, artifacts, record);
  }
  const postTapDeadline = Date.now() + OPTIONAL_TAP_EVIDENCE_BUDGET_MS;
  const afterTap =
    run === undefined || signal?.aborted
      ? undefined
      : await probeDisplayWithinBudget(serial, ctx.env, signal, postTapDeadline);
  if (
    beforeTap !== undefined &&
    afterTap !== undefined &&
    sameAndroidDisplayMapping(beforeTap, afterTap)
  ) {
    record.verifiedMapping = {
      coordinateSpace: "android-logical",
      fields: { display: toSanitizedDisplayMapping(afterTap) },
    };
  }
  if (tapError !== undefined) throw tapError;
  await captureAndPublishAfterTapPng(opts, afterTap, postTapDeadline);
}

async function runPairedAndroidTap(opts: PairedTapRunOptions): Promise<void> {
  const { ctx, target, x, y, evidence, artifacts, signal } = opts;
  throwIfRequestAborted(signal, "before evidence capture");
  const canPair =
    evidence.run !== undefined && !(await isEvidenceTruncated(evidence.run).catch(() => true));
  const preTap = await capturePreTapDisplayMapping(ctx, target.serial, evidence, canPair, signal);
  try {
    throwIfRequestAborted(signal, "before sending tap");
    evidence.record.inputState = "attempted";
    let tapError: unknown;
    try {
      await tap({ serial: target.serial, x, y, env: ctx.env, signal });
      evidence.record.inputState = "completed";
    } catch (error) {
      tapError = error;
    }
    await finalizePostTapEvidence({
      ctx,
      serial: target.serial,
      evidence,
      artifacts,
      beforeTap: preTap.mapping,
      stagedBefore: preTap.staged,
      canPair,
      tapError,
      signal,
    });
  } finally {
    await cleanupStagedCapture(preTap.staged);
  }
}

function registerAndroidTool5(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "android_tap",
    {
      title: "Android tap",
      description: "Tap at the given screen coordinates.",
      inputSchema: {
        ...targetArgs,
        x: z.number().int().nonnegative().describe("X coordinate"),
        y: z.number().int().nonnegative().describe("Y coordinate"),
        confirmed: confirmedArg,
        asked: askedArg,
        meanwhile: meanwhileArg,
      },
    },
    (args, extra) =>
      runTool(async () => {
        const signal = extra.mcpReq.signal;
        throwIfRequestAborted(signal, "before resolving target");
        const target = await resolveAndroidTarget(ctx, args);
        throwIfRequestAborted(signal, "before loading config");
        const pairCaptures =
          target.sessionId !== undefined &&
          isAndroidTapCapturesEnabled(await loadConfig(ctx.projectDir, ctx.env).catch(() => ({})));
        const artifacts: string[] = [];
        return withMcpEvidence(
          ctx,
          {
            sessionId: target.sessionId,
            tool: "android_tap",
            target: { x: args.x, y: args.y },
            input: true,
            ...(pairCaptures ? { artifacts: () => artifacts } : {}),
          },
          async (evidence) => {
            if (pairCaptures) {
              await withAndroidAgentPermit(target, ctx.env, () =>
                runPairedAndroidTap({
                  ctx,
                  target,
                  x: args.x,
                  y: args.y,
                  evidence,
                  artifacts,
                  signal,
                }),
              );
            } else {
              throwIfRequestAborted(signal, "before sending tap");
              await withAndroidAgentPermit(target, ctx.env, async () => {
                evidence.record.inputState = "attempted";
                const daemon =
                  target.sessionId === undefined
                    ? { status: "unavailable" as const }
                    : await callSessionAndroidDaemon(
                        target.sessionId,
                        ctx.env,
                        { op: "tap", x: args.x, y: args.y, agent: true },
                        { signal },
                      );
                if (daemon.status === "unknown") {
                  throw new Error(`Android tap outcome unknown (${daemon.reason}); inspect screen before retrying`);
                }
                if (daemon.status === "ok") {
                  if (!daemon.response.ok) throw new Error(daemon.response.error ?? "Android tap failed");
                } else {
                  await tap({
                    serial: target.serial,
                    x: args.x,
                    y: args.y,
                    env: ctx.env,
                    signal,
                  });
                }
                evidence.record.inputState = "completed";
              });
            }
            return { data: { ...targetData(target), x: args.x, y: args.y } };
          },
        );
      }),
  );
}

const swipeCoordinate = (label: string) =>
  z.number().int().min(0).max(MAX_SWIPE_COORDINATE).describe(label);

function registerAndroidSwipe(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "android_swipe",
    {
      title: "Android swipe",
      description:
        "Swipe from (fromX, fromY) to (toX, toY) in screen pixels, for " +
        "example to scroll a list or dismiss a sheet. The same start and end " +
        "with a duration is a long press.",
      inputSchema: {
        ...targetArgs,
        fromX: swipeCoordinate("Start X coordinate"),
        fromY: swipeCoordinate("Start Y coordinate"),
        toX: swipeCoordinate("End X coordinate"),
        toY: swipeCoordinate("End Y coordinate"),
        durationMs: z
          .number()
          .int()
          .min(0)
          .max(MAX_SWIPE_DURATION_MS)
          .optional()
          .describe("Gesture duration in milliseconds (device default 300)"),
        confirmed: confirmedArg,
        meanwhile: meanwhileArg,
      },
    },
    (args) =>
      runTool(async () => {
        const target = await resolveAndroidTarget(ctx, args);
        const gesture = {
          fromX: args.fromX,
          fromY: args.fromY,
          toX: args.toX,
          toY: args.toY,
          ...(args.durationMs === undefined ? {} : { durationMs: args.durationMs }),
        };
        return withMcpEvidence(
          ctx,
          {
            sessionId: target.sessionId,
            tool: "android_swipe",
            target: { fromX: args.fromX, fromY: args.fromY, x: args.toX, y: args.toY },
          },
          async () => {
            await withAndroidAgentPermit(target, ctx.env, () =>
              swipe({ serial: target.serial, env: ctx.env, ...gesture }),
            );
            return { data: { ...targetData(target), ...gesture } };
          },
        );
      }),
  );
}

function registerAndroidTool6(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "android_type",
    {
      title: "Android type",
      description: "Type ASCII text into the focused field. A phone session accepts any text.",
      inputSchema: {
        ...targetArgs,
        text: z.string().min(1).describe("Text to type"),
      },
    },
    (args) =>
      runTool(async () => {
        const target = await resolveAndroidTarget(ctx, args);
        return withMcpEvidence(
          ctx,
          {
            sessionId: target.sessionId,
            tool: "android_type",
            typedValue: { value: args.text, inputType: "text" },
          },
          async () => {
            await withAndroidAgentPermit(target, ctx.env, () =>
              typeText({
                serial: target.serial,
                text: args.text,
                env: ctx.env,
              }),
            );
            return { data: { ...targetData(target), length: args.text.length } };
          },
        );
      }),
  );
}

function registerAndroidTool7(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "android_back",
    {
      title: "Android back",
      description: "Press the back button.",
      inputSchema: { ...targetArgs },
    },
    (args) =>
      runTool(async () => {
        const target = await resolveAndroidTarget(ctx, args);
        return withMcpEvidence(
          ctx,
          { sessionId: target.sessionId, tool: "android_back" },
          async () => {
            await withAndroidAgentPermit(target, ctx.env, () =>
              back({ serial: target.serial, env: ctx.env }),
            );
            return { data: targetData(target) };
          },
        );
      }),
  );
}

function registerAndroidTool8(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "android_home",
    {
      title: "Android home",
      description: "Press the home button.",
      inputSchema: { ...targetArgs },
    },
    (args) =>
      runTool(async () => {
        const target = await resolveAndroidTarget(ctx, args);
        return withMcpEvidence(
          ctx,
          { sessionId: target.sessionId, tool: "android_home" },
          async () => {
            await withAndroidAgentPermit(target, ctx.env, () =>
              home({ serial: target.serial, env: ctx.env }),
            );
            return { data: targetData(target) };
          },
        );
      }),
  );
}

function formatToolTextArtifact(
  runId: string,
  saved: SavedTextEvidenceArtifact,
): Record<string, unknown> {
  const { record, absolutePath } = saved;
  if (record.status === "captured") {
    return {
      runId,
      origin: record.origin,
      kind: record.kind,
      status: record.status,
      path: absolutePath,
      relativePath: record.path,
      format: record.format,
      bytes: record.bytes,
    };
  }
  return {
    runId,
    origin: record.origin,
    kind: record.kind,
    status: record.status,
    reason: record.reason,
  };
}

async function captureAndroidTextArtifact(
  evidence: EvidenceOperationContext,
  origin: "android-ui-tree" | "android-logcat",
  content: string,
  opts: { format: "text" | "xml"; preserveXmlPasswordFlags?: boolean },
): Promise<Record<string, unknown> | undefined> {
  if (evidence.run === undefined) return undefined;
  const saved = await saveTextEvidenceArtifact(evidence.run, {
    actionId: evidence.actionId,
    origin,
    content,
    format: opts.format,
    preserveXmlPasswordFlags: opts.preserveXmlPasswordFlags,
  });
  evidence.record.textArtifacts.push(saved.record);
  return formatToolTextArtifact(evidence.run.runId, saved);
}

function recordUnavailableAndroidArtifact(
  evidence: EvidenceOperationContext,
  origin: "android-ui-tree" | "android-logcat",
  error: unknown,
): void {
  if (evidence.run === undefined) return;
  const entry: EvidenceTextArtifactRecord = unavailableTextArtifact(
    origin,
    error instanceof Error ? error.message : String(error),
  );
  evidence.record.textArtifacts.push(entry);
}

const DENSITY_CACHE_TTL_MS = 15_000;
const DENSITY_CACHE_MAX_ENTRIES = 32;
interface DensityCacheState {
  entries: Map<string, { density: number; expiresAt: number }>;
  generations: Map<string, number>;
  globalGeneration: number;
}
const contextDensityCaches = new WeakMap<ServerContext, DensityCacheState>();

function densityCacheFor(ctx: ServerContext): DensityCacheState {
  let state = contextDensityCaches.get(ctx);
  if (state === undefined) {
    state = { entries: new Map(), generations: new Map(), globalGeneration: 0 };
    contextDensityCaches.set(ctx, state);
  }
  return state;
}

function densityGeneration(state: DensityCacheState, serial: string): number {
  return state.globalGeneration + (state.generations.get(serial) ?? 0);
}

function readCachedDensity(ctx: ServerContext, serial: string): number | undefined {
  const { entries } = densityCacheFor(ctx);
  const entry = entries.get(serial);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= Date.now()) {
    entries.delete(serial);
    return undefined;
  }
  return entry.density;
}

function writeCachedDensity(
  ctx: ServerContext,
  serial: string,
  density: number | null,
  expectedGen: number,
): void {
  if (density === null) return;
  const state = densityCacheFor(ctx);
  if (densityGeneration(state, serial) !== expectedGen) return;
  if (state.entries.size >= DENSITY_CACHE_MAX_ENTRIES && !state.entries.has(serial)) {
    const oldest = state.entries.keys().next().value;
    if (oldest !== undefined) state.entries.delete(oldest);
  }
  state.entries.set(serial, { density, expiresAt: Date.now() + DENSITY_CACHE_TTL_MS });
}

export function invalidateAndroidDensityCache(
  ctx: ServerContext,
  serial?: string,
): void {
  const state = densityCacheFor(ctx);
  if (serial === undefined) {
    state.globalGeneration += 1;
    state.entries.clear();
  } else {
    state.generations.set(serial, (state.generations.get(serial) ?? 0) + 1);
    state.entries.delete(serial);
  }
}

async function readUiTree(
  target: AndroidTarget,
  ctx: ServerContext,
  args: UiTreeArgs,
  evidence: EvidenceOperationContext,
): Promise<ToolReport> {
  let xml: string;
  try {
    xml = await getUiTree({ serial: target.serial, env: ctx.env });
  } catch (error) {
    recordUnavailableAndroidArtifact(evidence, "android-ui-tree", error);
    throw error;
  }
  const cachedDensity = readCachedDensity(ctx, target.serial);
  let density: number | null;
  if (cachedDensity !== undefined) {
    density = cachedDensity;
  } else {
    const gen = densityGeneration(densityCacheFor(ctx), target.serial);
    density = await getScreenDensity({ serial: target.serial, env: ctx.env });
    writeCachedDensity(ctx, target.serial, density, gen);
  }
  const observation = observeUiTree(xml, density, args);
  const evidenceArtifact = await captureAndroidTextArtifact(
    evidence, "android-ui-tree", uiTreeText(observation),
    "xml" in observation ? { format: "xml", preserveXmlPasswordFlags: true } : { format: "text" },
  );
  // Always collect fresh evidence, even when the caller already has this exact tree.
  return uiTreeReport(observation, targetData(target), density, {
    known: args.known,
    extra: evidenceArtifact === undefined ? {} : { evidenceArtifact },
  });
}

function registerAndroidTool9(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "android_get_ui_tree",
    {
      title: "Android UI tree",
      description:
        "Read the current UI hierarchy (uiautomator dump). By default a " +
        "compact tree follows the JSON summary: one line per node with text, " +
        "a label (desc), a resource id or an action, indented under its kept " +
        "ancestors. Bounds are [left,top][right,bottom] in device pixels, " +
        "ready for android_tap; dp = px * 160 / density. Compact output also " +
        "includes heuristic accessibility findings (clickable targets <48dp " +
        "and unlabeled clickables) with clipping, overlap, and contrast " +
        "reported as unknown; use Google's Accessibility Test Framework (ATF) " +
        "for authoritative native coverage (axe covers web content only). " +
        "Pass raw=true for the full XML. Output over maxChars is cut and " +
        "marked truncated.",
      inputSchema: {
        ...targetArgs,
        known: z.string().regex(/^[a-f0-9]{64}$/).optional()
          .describe("Pass the last digest to omit matching redacted output (unchanged=true). A truncated match covers only the returned view."),
        raw: z
          .boolean()
          .optional()
          .describe("Return the full uiautomator XML instead of the compact tree"),
        maxChars: z
          .number()
          .int()
          .min(MIN_UI_TREE_MAX_CHARS)
          .max(MAX_UI_TREE_MAX_CHARS)
          .optional()
          .describe(
            `Output size limit in characters (default ${DEFAULT_COMPACT_MAX_CHARS}, ` +
              `raw ${DEFAULT_RAW_MAX_CHARS})`,
          ),
        accessibility: z
          .boolean()
          .optional()
          .describe(
            "Include heuristic accessibility findings and #352-compatible checks " +
              "in compact output (default true; ignored when raw=true)",
          ),
        meanwhile: meanwhileArg,
      },
    },
    (args) =>
      runTool(async () => {
        const target = await resolveAndroidTarget(ctx, args);
        return withMcpEvidence(
          ctx,
          { sessionId: target.sessionId, tool: "android_get_ui_tree" },
          (evidence) =>
            withAndroidAgentPermit(target, ctx.env, () =>
              readUiTree(target, ctx, args, evidence),
            ),
        );
      }),
  );
}

function registerAndroidTool10(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "android_logcat",
    {
      title: "Android logcat",
      description:
        "Dump recent device log lines with secrets redacted, or clear the " +
        "log buffer with clear=true.",
      inputSchema: {
        ...targetArgs,
        lines: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Number of recent lines (default 500)"),
        filter: z
          .string()
          .min(1)
          .optional()
          .describe('Logcat filter spec, e.g. "ActivityManager:I *:S"'),
        clear: z
          .boolean()
          .optional()
          .describe("Clear the log buffer instead of dumping it"),
      },
    },
    (args) =>
      runTool(async () => {
        const target = await resolveAndroidTarget(ctx, args);
        return withMcpEvidence(
          ctx,
          {
            sessionId: target.sessionId,
            tool: "android_logcat",
            target: args.filter === undefined ? undefined : { name: args.filter },
          },
          async (evidence) => {
            if (args.clear === true) {
              await clearLogcat({ serial: target.serial, env: ctx.env });
              return { data: { ...targetData(target), cleared: true } };
            }
            let rawLogcat: string;
            try {
              rawLogcat = await logcat({
                serial: target.serial,
                lines: args.lines,
                filter: args.filter,
                env: ctx.env,
              });
            } catch (error) {
              recordUnavailableAndroidArtifact(evidence, "android-logcat", error);
              throw error;
            }
            const output = redactSecrets(rawLogcat);
            const evidenceArtifact = await captureAndroidTextArtifact(
              evidence,
              "android-logcat",
              output,
              { format: "text" },
            );
            return {
              data: {
                ...targetData(target),
                output,
                ...(evidenceArtifact === undefined ? {} : { evidenceArtifact }),
              },
            };
          },
        );
      }),
  );
}

function registerAndroidTool11(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "android_run_adb",
    {
      title: "Run adb command",
      description:
        "Run a raw adb command as an argument array. Output is redacted; " +
        "use the pickforge-lab CLI for unredacted adb access.",
      inputSchema: {
        ...targetArgs,
        args: z
          .array(z.string())
          .min(1)
          .describe('adb arguments, e.g. ["shell", "pm", "list", "packages"]'),
        timeoutMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Command timeout in milliseconds"),
      },
    },
    (args) =>
      runTool(async () => {
        let target: AndroidTarget | undefined;
        if (args.serial !== undefined || args.session !== undefined) {
          target = await resolveAndroidTarget(ctx, args);
        } else {
          try {
            target = await resolveAndroidTarget(ctx, args);
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            if (!message.startsWith("No running android session")) {
              throw error;
            }
            target = undefined;
          }
        }
        return withMcpEvidence(
          ctx,
          {
            sessionId: target?.sessionId,
            tool: "android_run_adb",
            target: { name: args.args[0] },
          },
          async () => {
            const execAdb = async () => {
              try {
                const result = await runAdb({
                  args: args.args,
                  serial: target?.serial,
                  env: ctx.env,
                  timeoutMs: args.timeoutMs,
                });
                const data: Record<string, unknown> = {
                  ...(target === undefined ? {} : targetData(target)),
                  code: result.code,
                  stdout: redactSecrets(result.stdout),
                  stderr: redactSecrets(result.stderr),
                };
                return {
                  data,
                  errors: result.ok ? [] : [`adb exited with code ${result.code}`],
                };
              } finally {
                invalidateAndroidDensityCache(ctx, target?.serial);
              }
            };
            if (target !== undefined) {
              return withAndroidAgentPermit(target, ctx.env, execAdb);
            }
            await assertNoRunningAndroidHumanLease(ctx.env);
            return execAdb();
          },
        );
      }),
  );
}

const rotationSchema = z
  .number()
  .int()
  .refine(
    (value): value is RotationDegrees =>
      (ROTATION_DEGREES as readonly number[]).includes(value),
    { message: "Expected rotation 0, 90, 180, or 270" },
  );

interface DeviceStateToolArgs {
  session?: string;
  serial?: string;
  fold?: (typeof FOLD_ACTIONS)[number];
  posture?: (typeof DEVICE_POSTURES)[number];
  displayPreset?: (typeof DISPLAY_PRESETS)[number];
  rotation?: RotationDegrees;
  rotate?: boolean;
  reset?: boolean;
}

function hasDeviceMutation(args: DeviceStateToolArgs): boolean {
  return hasDeviceStateChange(args);
}

async function handleAndroidDeviceState(
  ctx: ServerContext,
  target: AndroidTarget,
  args: DeviceStateToolArgs,
): Promise<ToolReport> {
  const mutation = hasDeviceMutation(args);
  if (args.reset === true && mutation) {
    throw new Error("Pass reset=true alone, not combined with state mutations");
  }
  if (args.reset === true) {
    invalidateAndroidDensityCache(ctx, target.serial);
    try {
      const result =
        target.sessionId === undefined
          ? await resetDeviceState({ serial: target.serial, env: ctx.env })
          : await resetAndroidSessionDeviceState(target.sessionId, ctx.env, {
              env: ctx.env,
            });
      return {
        data: {
          ...targetData(target),
          reset: true,
          restored: result.restored,
          state: result.state,
        },
      };
    } finally {
      invalidateAndroidDensityCache(ctx, target.serial);
    }
  }
  if (!mutation) {
    const state = await getDeviceDisplayState({
      serial: target.serial,
      env: ctx.env,
    });
    return { data: { ...targetData(target), state } };
  }
  const change: DeviceStateChange = {
    ...(args.fold === undefined ? {} : { fold: args.fold }),
    ...(args.posture === undefined ? {} : { posture: args.posture }),
    ...(args.displayPreset === undefined ? {} : { displayPreset: args.displayPreset }),
    ...(args.rotation === undefined ? {} : { rotation: args.rotation }),
    ...(args.rotate === true ? { rotate: true } : {}),
  };
  invalidateAndroidDensityCache(ctx, target.serial);
  try {
    const applied =
      target.sessionId === undefined
        ? await applyDeviceStateChange({
            serial: target.serial,
            env: ctx.env,
            change,
          })
        : await mutateAndroidSessionDeviceState(target.sessionId, change, ctx.env, {
            env: ctx.env,
          });
    return {
      data: {
        ...targetData(target),
        before: applied.before,
        state: applied.after,
        defaults: applied.defaults,
      },
    };
  } finally {
    invalidateAndroidDensityCache(ctx, target.serial);
  }
}

function registerAndroidDeviceStateTool(
  server: McpServer,
  ctx: ServerContext,
): void {
  server.registerTool(
    "android_device_state",
    {
      title: "Android device state",
      description:
        "Inspect or change Android emulator fold, posture, Resizable display " +
        "preset, or screen rotation without relaunching the app, or reset " +
        "back to the session's default device state. With no mutation flags " +
        "and reset omitted, returns the current observed display size, " +
        "density, rotation, and device state. Requires an AVD emulator serial " +
        "for mutations; unsupported controls fail explicitly with an error.",
      inputSchema: {
        ...targetArgs,
        fold: z
          .enum(FOLD_ACTIONS)
          .optional()
          .describe('Foldable hinge state: "folded" or "unfolded"'),
        posture: z
          .enum(DEVICE_POSTURES)
          .optional()
          .describe(
            'Foldable posture: "closed", "half-opened", "opened", "flipped", or "tent"',
          ),
        displayPreset: z
          .enum(DISPLAY_PRESETS)
          .optional()
          .describe(
            'Resizable AVD display preset: "phone", "unfolded", "tablet", or "desktop"',
          ),
        rotation: rotationSchema
          .optional()
          .describe("Target screen rotation in degrees: 0, 90, 180, or 270"),
        rotate: z
          .boolean()
          .optional()
          .describe("Rotate the emulator screen by one 90-degree step"),
        reset: z
          .boolean()
          .optional()
          .describe(
            "Restore the device to its recorded pre-mutation defaults (or upright/unfolded)",
          ),
      },
    },
    (args) =>
      runTool(async () => {
        const target = await resolveAndroidTarget(ctx, args);
        return withMcpEvidence(
          ctx,
          { sessionId: target.sessionId, tool: "android_device_state" },
          () =>
            withAndroidAgentPermit(target, ctx.env, () =>
              handleAndroidDeviceState(ctx, target, args),
            ),
        );
      }),
  );
}

const ANDROID_KEYCODE_SCHEMA = z
  .string()
  .regex(/^(KEYCODE_[A-Z0-9_]+|\d+)$/, "Expected KEYCODE_* or numeric Android keycode");

const androidSequenceStepSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("tap"), x: z.number().int().nonnegative(), y: z.number().int().nonnegative(), sourceChip: z.string().max(80).optional() }),
  z.object({ kind: z.literal("longPress"), x: z.number().int().nonnegative(), y: z.number().int().nonnegative(), durationMs: z.number().int().min(400).max(5_000).optional(), sourceChip: z.string().max(80).optional() }),
  z.object({ kind: z.literal("swipe"), fromX: swipeCoordinate("Start X"), fromY: swipeCoordinate("Start Y"), toX: swipeCoordinate("End X"), toY: swipeCoordinate("End Y"), durationMs: z.number().int().min(0).max(MAX_SWIPE_DURATION_MS).optional() }),
  z.object({ kind: z.literal("type"), text: z.string().min(1) }),
  z.object({ kind: z.literal("key"), key: ANDROID_KEYCODE_SCHEMA }),
  z.object({ kind: z.literal("back") }),
  z.object({ kind: z.literal("home") }),
  z.object({ kind: z.literal("wait"), ms: z.number().int().min(0).max(MAX_ANDROID_SEQUENCE_WAIT_MS) }),
]);

function assertSequenceWaitBudget(steps: readonly AndroidSequenceStep[]): void {
  let totalWait = 0;
  for (const step of steps) {
    if (step.kind === "wait") totalWait += step.ms;
  }
  if (totalWait > MAX_ANDROID_SEQUENCE_WAIT_MS) {
    throw new Error(
      `Android sequence total wait (${totalWait}ms) exceeds ${MAX_ANDROID_SEQUENCE_WAIT_MS}ms budget`,
    );
  }
}

async function executeFallbackAndroidStep(
  serial: string,
  env: ServerContext["env"],
  step: AndroidSequenceStep,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (step.kind === "wait") {
    await delay(step.ms, undefined, { signal });
  } else if (step.kind === "tap") {
    await tap({ serial, x: step.x, y: step.y, env, signal });
  } else if (step.kind === "longPress") {
    await swipe({ serial, fromX: step.x, fromY: step.y, toX: step.x, toY: step.y, durationMs: step.durationMs ?? 700, env, signal });
  } else if (step.kind === "swipe") {
    await swipe({ serial, fromX: step.fromX, fromY: step.fromY, toX: step.toX, toY: step.toY, durationMs: step.durationMs, env, signal });
  } else if (step.kind === "type") {
    await typeText({ serial, text: step.text, env, signal });
  } else if (step.kind === "key") {
    await pressKey({ serial, key: step.key, env, signal });
  } else if (step.kind === "back") {
    await back({ serial, env, signal });
  } else {
    await home({ serial, env, signal });
  }
}

async function assertSequenceLeaseFree(target: AndroidTarget, ctx: ServerContext): Promise<void> {
  if (target.sessionId === undefined) return;
  const busy = await checkHumanLeaseBusy(target.sessionId, ctx.env);
  if (busy !== undefined) throw new HumanControlActiveError(busy);
}

function formatFallbackStepError(step: AndroidSequenceStep, stepsCompleted: number, error: unknown): Error {
  const detail =
    step.kind === "type"
      ? "text input failed"
      : redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 160);
  return new Error(`Android sequence partial failure after ${stepsCompleted} step(s): ${detail}`);
}

async function runFallbackSequence(
  target: AndroidTarget,
  ctx: ServerContext,
  steps: readonly AndroidSequenceStep[],
  signal: AbortSignal | undefined,
): Promise<{ stepsCompleted: number; mutated: boolean }> {
  let stepsCompleted = 0;
  let mutated = false;
  for (const step of steps) {
    throwIfRequestAborted(signal, `before sequence step ${stepsCompleted + 1}`);
    await assertSequenceLeaseFree(target, ctx);
    try {
      await executeFallbackAndroidStep(target.serial, ctx.env, step, signal);
    } catch (error) {
      throw formatFallbackStepError(step, stepsCompleted, error);
    }
    stepsCompleted += 1;
    if (step.kind !== "wait") mutated = true;
  }
  return { stepsCompleted, mutated };
}

async function executeAndroidSequenceUnderPermit(params: {
  ctx: ServerContext;
  target: AndroidTarget;
  steps: readonly AndroidSequenceStep[];
  expectedDisplayEpoch?: string;
  hasMutationStep: boolean;
  evidence: EvidenceOperationContext;
  signal: AbortSignal | undefined;
}): Promise<number> {
  const { ctx, target, steps, expectedDisplayEpoch, hasMutationStep, evidence, signal } = params;
  if (hasMutationStep) evidence.record.inputState = "attempted";
  const daemon =
    target.sessionId === undefined
      ? { status: "unavailable" as const }
      : await callSessionAndroidDaemon(
          target.sessionId,
          ctx.env,
          { op: "sequence", steps: [...steps], expectedDisplayEpoch, agent: true },
          { signal },
        );
  if (daemon.status === "unknown") {
    throw new Error(`Android sequence outcome unknown (${daemon.reason}); inspect screen before retrying`);
  }
  if (daemon.status === "ok") {
    if (!daemon.response.ok) {
      throw new Error(
        `${daemon.response.error ?? "Android sequence failed"} (stepsCompleted=${daemon.response.stepsCompleted ?? 0})`,
      );
    }
    if (hasMutationStep) evidence.record.inputState = "completed";
    return daemon.response.stepsCompleted ?? steps.length;
  }
  if (expectedDisplayEpoch !== undefined) {
    throw new Error(
      "Cannot verify expectedDisplayEpoch because the Android session daemon is unavailable; re-observe or omit expectedDisplayEpoch",
    );
  }
  const fallback = await runFallbackSequence(target, ctx, steps, signal);
  if (fallback.mutated) evidence.record.inputState = "completed";
  return fallback.stepsCompleted;
}

function registerAndroidSequenceTool(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "android_sequence",
    {
      title: "Android sequence",
      description:
        "Run up to 32 Android gestures/actions (tap, longPress, swipe, type, key, back, home, wait) in one round-trip under a single HumanLease permit.",
      inputSchema: {
        ...targetArgs,
        steps: z.array(androidSequenceStepSchema).min(1).max(32),
        expectedDisplayEpoch: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Opaque displayEpoch.token from a prior observation"),
      },
    },
    (args, extra) =>
      runTool(async () => {
        const signal = extra.mcpReq.signal;
        throwIfRequestAborted(signal, "before starting android_sequence");
        assertSequenceWaitBudget(args.steps);
        const target = await resolveAndroidTarget(ctx, args);
        const hasMutationStep = args.steps.some((step) => step.kind !== "wait");
        return withMcpEvidence(
          ctx,
          { sessionId: target.sessionId, tool: "android_sequence", input: hasMutationStep },
          async (evidence) => {
            const stepsCompleted = await withAndroidAgentPermit(target, ctx.env, () =>
              executeAndroidSequenceUnderPermit({
                ctx,
                target,
                steps: args.steps,
                expectedDisplayEpoch: args.expectedDisplayEpoch,
                hasMutationStep,
                evidence,
                signal,
              }),
            );
            return { data: { ...targetData(target), stepsCompleted } };
          },
        );
      }),
  );
}

export function registerAndroidTools(mcpServer: McpServer, ctx: ServerContext): void {
  const server = withPhoneSessions(mcpServer, ctx);
  registerAndroidTool1(server, ctx);
  registerAndroidTool2(server, ctx);
  registerAndroidTool3(server, ctx);
  registerAndroidTool4(server, ctx);
  registerAndroidTool5(server, ctx);
  registerAndroidSwipe(server, ctx);
  registerAndroidTool6(server, ctx);
  registerAndroidTool7(server, ctx);
  registerAndroidTool8(server, ctx);
  registerAndroidTool9(server, ctx);
  registerAndroidTool10(server, ctx);
  registerAndroidTool11(server, ctx);
  registerAndroidDeviceStateTool(server, ctx);
  registerAndroidSequenceTool(server, ctx);
}
