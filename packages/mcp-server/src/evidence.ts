import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  appendAction,
  ObservationTimeoutError,
  beginEvidenceRun,
  isEvidenceEnabled,
  isEvidenceRun,
  loadConfig,
  sanitizeActionTarget,
  sanitizeDisplayMapping,
  sanitizeErrorText,
  sanitizeTypedValue,
  unavailableTextArtifact,
  writeEvidenceReport,
  type ActionCoordinateSpace,
  type EvidenceAction,
  type EvidenceCaptureLink,
  type EvidenceInputState,
  type EvidenceTextArtifactRecord,
  type RunHandle,
  type SanitizedTypedValue,
} from "@pickforge/lab-core";
import type { OwnedDisplayIdentity } from "@pickforge/lab-desktop-linux";
import type { ServerContext, ToolReport } from "./context.js";

/** Neutral evidence-only verifier for any coordinate space (#230). */
export interface CoordinateSpaceVerifier<S = unknown> {
  space: ActionCoordinateSpace;
  probe: () => Promise<S | undefined>;
  matches: (before: S, after: S) => boolean;
  targetFields?: (verified: S) => Record<string, unknown>;
}

/** Private record metadata. It is never copied into tool results. */
export interface EvidenceRecordMeta {
  inputState?: EvidenceInputState;
  /** Capture paths may be absolute; only confirmed artifacts are linked. */
  captures: EvidenceCaptureLink[];
  /** Captured or unavailable text artifacts (UI trees, logs, reports) (#388). */
  textArtifacts: EvidenceTextArtifactRecord[];
  /** Focused window rect learned during the operation; only the sanitized target keeps it. */
  focus?: { x: number; y: number; width: number; height: number };
  /** Verified coordinate-space mapping settled directly around input inside the operation. */
  verifiedMapping?: {
    coordinateSpace: ActionCoordinateSpace;
    fields?: Record<string, unknown>;
  };
}

export interface EvidenceOperationContext {
  actionId: string;
  run?: RunHandle;
  record: EvidenceRecordMeta;
}

export interface McpEvidenceOptions<T, S = unknown> {
  sessionId?: string;
  tool: string;
  target?: Record<string, unknown>;
  typedValue?: { value: string; inputType?: string };
  artifacts?: (result: T, run: RunHandle) => readonly string[];
  refreshReportAfterRecord?: boolean;
  /** Records inputState, starting at "not-attempted". */
  input?: boolean;
  /** Evidence-only owned display check, run before and after the operation. */
  ownedDisplay?: () => Promise<OwnedDisplayIdentity | undefined>;
  /** Neutral evidence-only coordinate-space check, run before and after the operation. */
  coordinateSpace?: CoordinateSpaceVerifier<S>;
  /** Opt-in: report dropped or unconfirmed attachments without losing input results. */
  onRecordingFailure?: (result: T, reason: "capped" | "unconfirmed") => T;
}

export function evidenceStatus(error: unknown): EvidenceAction["status"] {
  const name = error instanceof Error ? error.name.toLowerCase() : "";
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (name.includes("abort") || message.includes("cancel")) return "cancelled";
  if (name.includes("timeout") || message.includes("timed out")) return "timeout";
  return "error";
}

function reportEvidenceFailure(tool: string, error: unknown): void {
  const detail = sanitizeErrorText(
    error instanceof Error ? error.message : String(error),
  );
  process.stderr.write(`[pickforge-lab evidence] ${tool}: ${detail}\n`);
}

async function evidenceRun(
  ctx: ServerContext,
  sessionId: string,
): Promise<RunHandle | undefined> {
  const config = await loadConfig(ctx.projectDir, ctx.env);
  if (!isEvidenceEnabled(config)) return undefined;
  return (
    await beginEvidenceRun(
      ctx.projectDir,
      sessionId,
      { slug: "computer-use" },
      ctx.env,
    )
  ).run;
}

async function refreshFinalizedReport(run: RunHandle): Promise<void> {
  const manifest = await run.readManifest();
  if (
    !isEvidenceRun(manifest) ||
    manifest.sessionId !== run.manifest.sessionId ||
    manifest.status === "running"
  ) {
    return;
  }
  await writeEvidenceReport(run, manifest);
}

function runRelative(run: RunHandle, candidate: string): string | undefined {
  const absolute = path.isAbsolute(candidate)
    ? path.resolve(candidate)
    : path.resolve(run.dir, candidate);
  const relative = path.relative(run.dir, absolute);
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative)
    ? undefined
    : relative;
}

async function confinedArtifacts(
  run: RunHandle,
  candidates: readonly string[],
): Promise<string[]> {
  const realRun = await fs.promises.realpath(run.dir);
  const artifacts: string[] = [];
  for (const candidate of candidates) {
    const relative = runRelative(run, candidate);
    if (relative === undefined) continue;
    const absolute = path.join(run.dir, relative);
    try {
      const stat = await fs.promises.lstat(absolute);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      const realArtifact = await fs.promises.realpath(absolute);
      if (realArtifact !== path.join(realRun, relative)) continue;
      artifacts.push(relative);
    } catch {
      continue;
    }
  }
  return artifacts;
}

function sanitizedTarget(
  target: Record<string, unknown> | undefined,
  typedValue: SanitizedTypedValue | undefined,
): Record<string, unknown> | undefined {
  const sanitized: Record<string, unknown> = {
    ...sanitizeActionTarget(target),
  };
  if (typedValue !== undefined) Object.assign(sanitized, typedValue);
  return Object.keys(sanitized).length === 0 ? undefined : sanitized;
}

/** Links only captures whose run-relative path is a confirmed artifact. */
function confirmedCaptures(
  run: RunHandle,
  captures: readonly EvidenceCaptureLink[],
  artifacts: readonly string[],
): EvidenceCaptureLink[] {
  const size = (value: number) => Number.isSafeInteger(value) && value > 0;
  return captures.flatMap(({ path: file, phase, width, height, display }) => {
    const relative = runRelative(run, file);
    if (relative === undefined || !artifacts.includes(relative) || !size(width) || !size(height)) {
      return [];
    }
    const sanitizedDisplay = sanitizeDisplayMapping(display);
    return [{
      path: relative,
      phase,
      width,
      height,
      ...(sanitizedDisplay === undefined ? {} : { display: sanitizedDisplay }),
    }];
  });
}

function confirmedTextArtifacts(
  textArtifacts: readonly EvidenceTextArtifactRecord[],
  artifacts: readonly string[],
): EvidenceTextArtifactRecord[] {
  return textArtifacts.map((item) => {
    if (item.status === "unavailable") return item;
    if (item.path !== undefined && artifacts.includes(item.path)) return item;
    return unavailableTextArtifact(
      item.origin,
      "Captured artifact could not be verified",
      item.capturedAt,
    );
  });
}

async function removeWrittenTextArtifacts(
  tool: string,
  run: RunHandle,
  textArtifacts: readonly EvidenceTextArtifactRecord[],
): Promise<void> {
  for (const item of textArtifacts) {
    if (item.status !== "captured" || item.path === undefined) continue;
    await run.removeArtifact("logs", path.basename(item.path)).catch((error) => {
      reportEvidenceFailure(tool, error);
    });
  }
}

async function removeWrittenCaptures(
  tool: string,
  run: RunHandle,
  captures: readonly EvidenceCaptureLink[],
): Promise<void> {
  const seen = new Set<string>();
  for (const item of captures) {
    const relative = runRelative(run, item.path);
    if (relative === undefined || seen.has(relative)) continue;
    seen.add(relative);
    const parts = relative.split(path.sep);
    if (parts.length !== 2 || parts[0] !== "screenshots") continue;
    await run.removeArtifact(parts[0], parts[1]!).catch((error) => {
      reportEvidenceFailure(tool, error);
    });
  }
}

function downgradeEvidenceArtifactInResult<T extends ToolReport>(
  result: T,
  reason: string,
): T {
  const data = result.data;
  if (data === undefined || !("evidenceArtifact" in data)) return result;
  const existing = data.evidenceArtifact;
  if (typeof existing !== "object" || existing === null) return result;
  const rec = existing as Record<string, unknown>;
  if (rec.status !== "captured") return result;
  return {
    ...result,
    data: {
      ...data,
      evidenceArtifact: {
        origin: rec.origin,
        kind: rec.kind,
        status: "unavailable",
        reason: sanitizeErrorText(reason),
      },
    },
  };
}

interface EvidenceAttempt {
  actionId: string;
  startedAt: Date;
  run?: RunHandle;
  sessionId?: string;
  tool: string;
  target?: Record<string, unknown>;
  typedValue?: SanitizedTypedValue;
  record: EvidenceRecordMeta;
}

async function startEvidenceAttempt<T, S>(
  ctx: ServerContext,
  options: McpEvidenceOptions<T, S>,
): Promise<EvidenceAttempt> {
  let run: RunHandle | undefined;
  if (options.sessionId !== undefined) {
    try {
      run = await evidenceRun(ctx, options.sessionId);
    } catch (error) {
      reportEvidenceFailure(options.tool, error);
    }
  }
  const typedValue =
    options.typedValue === undefined
      ? undefined
      : sanitizeTypedValue(
          options.typedValue.value,
          options.typedValue.inputType,
        );
  return {
    actionId: crypto.randomUUID(),
    startedAt: new Date(),
    run,
    sessionId: options.sessionId,
    tool: options.tool,
    target: sanitizedTarget(options.target, typedValue),
    typedValue,
    record:
      options.input === true
        ? { inputState: "not-attempted", captures: [], textArtifacts: [] }
        : { captures: [], textArtifacts: [] },
  };
}

function resolveCoordinateVerifier<T, S>(
  options: McpEvidenceOptions<T, S>,
): CoordinateSpaceVerifier<unknown> | undefined {
  if (options.coordinateSpace !== undefined) {
    const custom = options.coordinateSpace;
    return {
      space: custom.space,
      probe: custom.probe,
      matches: (before, after) => custom.matches(before as S, after as S),
      targetFields:
        custom.targetFields === undefined
          ? undefined
          : (verified) => custom.targetFields!(verified as S),
    };
  }
  const check = options.ownedDisplay;
  if (check === undefined) return undefined;
  return {
    space: "xvfb-root",
    probe: check,
    matches: (before, after) => {
      const b = before as OwnedDisplayIdentity;
      const a = after as OwnedDisplayIdentity;
      return a.display === b.display && a.pid === b.pid && a.startTicks === b.startTicks;
    },
  };
}

async function probeCoordinateSpace(
  attempt: EvidenceAttempt,
  verifier: CoordinateSpaceVerifier<unknown> | undefined,
): Promise<unknown> {
  if (attempt.run === undefined || verifier === undefined) return undefined;
  try {
    return await verifier.probe();
  } catch {
    return undefined;
  }
}

/**
 * Adds the focus learned during the operation and stamps the verified
 * coordinate space (plus any allowlisted mapping fields) only when the mapping
 * was verified both before and after the input.
 */
async function settleTarget<T, S>(
  attempt: EvidenceAttempt,
  options: McpEvidenceOptions<T, S>,
  verifier: CoordinateSpaceVerifier<unknown> | undefined,
  before: unknown,
): Promise<void> {
  const { focus, verifiedMapping } = attempt.record;
  let verifiedSpace: ActionCoordinateSpace | undefined = verifiedMapping?.coordinateSpace;
  let mappingFields: Record<string, unknown> = verifiedMapping?.fields ?? {};
  if (verifiedSpace === undefined && verifier !== undefined && before !== undefined) {
    const after = await probeCoordinateSpace(attempt, verifier);
    if (after !== undefined && verifier.matches(before, after)) {
      verifiedSpace = verifier.space;
      mappingFields = verifier.targetFields?.(after) ?? {};
    }
  }
  if (verifiedSpace === undefined && focus === undefined) return;
  const target = {
    ...options.target,
    ...(focus === undefined ? {} : { focus }),
    ...(verifiedSpace === undefined ? {} : { ...mappingFields, coordinateSpace: verifiedSpace }),
  };
  attempt.target = sanitizedTarget(target, attempt.typedValue);
}

function baseAction(
  attempt: EvidenceAttempt,
  status: EvidenceAction["status"],
): EvidenceAction {
  const action: EvidenceAction = {
    actionId: attempt.actionId,
    source: "mcp",
    tool: attempt.tool,
    startedAt: attempt.startedAt.toISOString(),
    durationMs: Date.now() - attempt.startedAt.getTime(),
    status,
  };
  if (attempt.sessionId !== undefined) action.sessionId = attempt.sessionId;
  if (attempt.target !== undefined) action.target = attempt.target;
  if (attempt.record.inputState !== undefined) action.inputState = attempt.record.inputState;
  return action;
}

async function successAction<T extends ToolReport, S>(
  attempt: EvidenceAttempt,
  options: McpEvidenceOptions<T, S>,
  result: T,
  run: RunHandle,
): Promise<EvidenceAction> {
  const errors = result.errors ?? [];
  const action = baseAction(
    attempt,
    result.evidenceStatus ?? (errors.length === 0 ? "ok" : "error"),
  );
  const optionPaths =
    options.artifacts === undefined ? [] : options.artifacts(result, run);
  const textPaths = attempt.record.textArtifacts.flatMap((item) =>
    item.status === "captured" && item.path !== undefined ? [item.path] : [],
  );
  const candidatePaths = [...new Set([...optionPaths, ...textPaths])];
  const artifacts =
    candidatePaths.length === 0
      ? []
      : await confinedArtifacts(run, candidatePaths);
  if (artifacts.length > 0) action.artifacts = artifacts;
  const captures = confirmedCaptures(run, attempt.record.captures, artifacts);
  if (captures.length > 0) action.captures = captures;
  const textArtifacts = confirmedTextArtifacts(attempt.record.textArtifacts, artifacts);
  if (textArtifacts.length > 0) action.textArtifacts = textArtifacts;
  if (errors.length > 0) {
    action.error = sanitizeErrorText(errors.join("; "));
  }
  return action;
}

async function recordBestEffort(
  tool: string,
  operation: () => Promise<void>,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    reportEvidenceFailure(tool, error);
  }
}

function cappedTextArtifacts(
  textArtifacts: readonly EvidenceTextArtifactRecord[],
): EvidenceTextArtifactRecord[] {
  return textArtifacts.map((item) =>
    item.status === "unavailable"
      ? item
      : unavailableTextArtifact(
          item.origin,
          "Evidence run cap reached",
          item.capturedAt,
        ),
  );
}

async function handleCappedSuccess<T extends ToolReport, S>(
  attempt: EvidenceAttempt,
  options: McpEvidenceOptions<T, S>,
  result: T,
  action: EvidenceAction,
  run: RunHandle,
): Promise<T> {
  let next = result;
  const hasText = attempt.record.textArtifacts.length > 0;
  const hasCaptures = attempt.record.captures.length > 0;
  if (hasText) {
    await removeWrittenTextArtifacts(options.tool, run, attempt.record.textArtifacts);
    next = downgradeEvidenceArtifactInResult(next, "Evidence run cap reached");
  }
  if (hasCaptures) {
    await removeWrittenCaptures(options.tool, run, attempt.record.captures);
  }
  if (options.onRecordingFailure !== undefined) {
    const failed = options.onRecordingFailure(next, "capped");
    // Capped means the caller record was dropped. The ordinary bounded
    // metadata path can retain the input's partial effect, without artifacts.
    await recordFailure(attempt, new Error(failed.errors?.join("; ")), false);
    return failed;
  }
  if (hasText || hasCaptures) {
    const { artifacts: _a, captures: _c, ...base } = action;
    const metadataAction: EvidenceAction = {
      ...base,
      ...(hasText ? { textArtifacts: cappedTextArtifacts(attempt.record.textArtifacts) } : {}),
    };
    await recordBestEffort(options.tool, async () => {
      await appendAction(run, metadataAction);
    });
    if (options.refreshReportAfterRecord === true) {
      await recordBestEffort(options.tool, () => refreshFinalizedReport(run));
    }
  }
  return next;
}

async function recordSuccess<T extends ToolReport, S>(
  attempt: EvidenceAttempt,
  options: McpEvidenceOptions<T, S>,
  result: T,
): Promise<T> {
  const run = attempt.run;
  if (run === undefined) return result;
  try {
    const action = await successAction(attempt, options, result, run);
    if (options.onRecordingFailure !== undefined &&
        (action.artifacts?.length ?? 0) !== (options.artifacts?.(result, run).length ?? 0)) {
      throw new Error("Requested evidence attachments could not be verified");
    }
    const appended = await appendAction(run, action);
    if (appended.outcome === "capped") {
      return await handleCappedSuccess(attempt, options, result, action, run);
    }
    // Both appended and truncated mean the caller record was written.
  } catch (error) {
    reportEvidenceFailure(options.tool, error);
    const downgraded =
      attempt.record.textArtifacts.length > 0
        ? downgradeEvidenceArtifactInResult(
            result,
            "Evidence journal write could not be confirmed",
          )
        : result;
    // A thrown append can have an uncertain write result. Do not retry it or
    // create a duplicate record, and do not discard the operation's result.
    return options.onRecordingFailure?.(downgraded, "unconfirmed") ?? downgraded;
  }
  if (options.refreshReportAfterRecord === true) {
    await recordBestEffort(options.tool, () => refreshFinalizedReport(run));
  }
  return result;
}

async function recordFailure(
  attempt: EvidenceAttempt,
  error: unknown,
  includeCaptures = true,
): Promise<void> {
  const run = attempt.run;
  if (run === undefined) return;
  await recordBestEffort(attempt.tool, async () => {
    const status = attempt.tool === "desktop_wait"
      ? (error instanceof ObservationTimeoutError ? "timeout" : "error")
      : evidenceStatus(error);
    const action = baseAction(attempt, status);
    action.error = sanitizeErrorText(
      error instanceof Error ? error.message : String(error),
    );
    if (includeCaptures && attempt.record.captures.length > 0) {
      const capturePaths = [...new Set(attempt.record.captures.map((item) => item.path))];
      const artifacts = await confinedArtifacts(run, capturePaths);
      if (artifacts.length > 0) action.artifacts = artifacts;
      const captures = confirmedCaptures(run, attempt.record.captures, artifacts);
      if (captures.length > 0) action.captures = captures;
    }
    if (attempt.record.textArtifacts.length > 0) {
      await removeWrittenTextArtifacts(attempt.tool, run, attempt.record.textArtifacts);
      action.textArtifacts = attempt.record.textArtifacts.map((item) =>
        item.status === "unavailable"
          ? item
          : unavailableTextArtifact(
              item.origin,
              action.error ?? "Tool failed before recording artifact",
              item.capturedAt,
            ),
      );
    }
    const appended = await appendAction(run, action);
    if (appended.outcome === "capped" && includeCaptures && attempt.record.captures.length > 0) {
      await removeWrittenCaptures(attempt.tool, run, attempt.record.captures);
      const { artifacts: _a, captures: _c, ...metadataAction } = action;
      await appendAction(run, metadataAction);
    }
  });
}

export async function withMcpEvidence<T extends ToolReport, S = unknown>(
  ctx: ServerContext,
  options: McpEvidenceOptions<T, S>,
  operation: (evidence: EvidenceOperationContext) => Promise<T>,
): Promise<T> {
  const attempt = await startEvidenceAttempt(ctx, options);
  const verifier = resolveCoordinateVerifier(options);
  const before = await probeCoordinateSpace(attempt, verifier);
  let result: T;
  try {
    result = await operation({
      actionId: attempt.actionId,
      run: attempt.run,
      record: attempt.record,
    });
  } catch (error) {
    await settleTarget(attempt, options, verifier, before);
    await recordFailure(attempt, error);
    throw error;
  }
  await settleTarget(attempt, options, verifier, before);
  return await recordSuccess(attempt, options, result);
}
