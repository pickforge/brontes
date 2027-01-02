import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PhoneError } from "@pickforge/lab-android";
import {
  appendAction,
  beginCliEvidenceRun,
  captureRunArtifact,
  holdSessionUse,
  isEvidenceEnabled,
  loadConfig,
  resolveRunnableSession,
  sanitizeErrorText,
  resolveScreenshotTarget as resolveTarget,
  type CliRunTarget,
  type EnvLike,
  type EvidenceAction,
  type EvidenceCaptureLink,
  type EvidenceDevice,
  type RunHandle,
  type RunnableSessionType,
  type ScreenshotTarget,
  type SessionRecord,
} from "@pickforge/lab-core";

export {
  captureToTarget,
  requireDisplay,
  type RunnableSessionType,
  type ScreenshotTarget,
} from "@pickforge/lab-core";

export interface BaseCliOptions {
  json?: boolean;
  projectDir?: string;
}

export interface CommandResult {
  data?: Record<string, unknown>;
  lines?: string[];
  errors?: string[];
}

export function resolveProjectDir(opts: { projectDir?: string }): string {
  return path.resolve(opts.projectDir ?? process.cwd());
}

export function parseIntArg(value: string, label: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(
      `Invalid ${label} "${value}": expected a non-negative integer`,
    );
  }
  return Number(value);
}

export function parseSignedIntArg(value: string, label: string): number {
  if (!/^-?\d+$/.test(value)) {
    throw new Error(`Invalid ${label} "${value}": expected an integer`);
  }
  return Number(value);
}

/** The code, and what a refused phone action needs next. Checked by name to keep lab-android out of the hot paths. */
export function errorData(error: unknown): Record<string, unknown> {
  return error instanceof Error && error.name === "PhoneError" ? (error as PhoneError).data : {};
}

export async function runReported(
  opts: { json?: boolean },
  fn: () => Promise<CommandResult>,
): Promise<number> {
  let result: CommandResult;
  try {
    result = await fn();
  } catch (error) {
    result = {
      data: errorData(error),
      errors: [error instanceof Error ? error.message : String(error)],
    };
  }
  const errors = (result.errors ?? []).map((error) => sanitizeErrorText(error));
  const report: Record<string, unknown> = { ok: errors.length === 0 };
  for (const [key, value] of Object.entries(result.data ?? {})) {
    if (key !== "ok" && key !== "errors") {
      report[key] = value;
    }
  }
  report.errors = errors;
  if (opts.json === true) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const line of result.lines ?? []) {
      console.log(line);
    }
    for (const error of errors) {
      console.error(`error: ${error}`);
    }
  }
  return errors.length === 0 ? 0 : 1;
}

export async function resolveSessionRecord(
  type: RunnableSessionType,
  opts: { session?: string; projectDir?: string },
  env: EnvLike = process.env,
): Promise<SessionRecord> {
  const record = await resolveRunnableSession(type, opts.session, {
    env,
    projectDir: resolveProjectDir(opts),
    consumerLabel: "command",
    createHint: `create one with: pickforge-lab session create --type ${type}`,
    selectHint: "pick one with --session <id>",
  });
  await holdSessionUse(record.id, env);
  return record;
}

export interface ScreenshotTargetOptions extends BaseCliOptions {
  out?: string;
  run?: string;
}

export async function resolveScreenshotTarget(
  opts: ScreenshotTargetOptions,
  defaultSlug: string,
  sessionId?: string,
): Promise<ScreenshotTarget> {
  return resolveTarget({
    projectDir: resolveProjectDir(opts),
    out: opts.out,
    runSlug: opts.run,
    defaultSlug,
    sessionId,
    conflictError: "use either --out or --run, not both",
  });
}

export interface CliRunScreenshotOptions {
  projectDir: string;
  target: CliRunTarget;
  slug: string;
  tool: string;
  sessionId?: string;
  device?: EvidenceDevice;
  actionTarget?: Record<string, unknown>;
  capture: (outPath: string) => Promise<void>;
  captureLink?: (relativePath: string) => EvidenceCaptureLink | undefined;
}

async function recordScreenshotFailure(
  cliRun: { run: RunHandle; ephemeral: boolean },
  evidenceEnabled: boolean,
  baseAction: Omit<EvidenceAction, "status" | "durationMs">,
  startedAt: Date,
  error: unknown,
): Promise<void> {
  if (evidenceEnabled) {
    await appendAction(cliRun.run, {
      ...baseAction,
      durationMs: Date.now() - startedAt.getTime(),
      status: "error",
      error: sanitizeErrorText(error instanceof Error ? error.message : String(error)),
    }).catch(() => {});
  }
  if (cliRun.ephemeral) await cliRun.run.finish("failed").catch(() => {});
}

async function rotateCappedScreenshot(
  opts: CliRunScreenshotOptions,
  fileName: string,
  prevRun: RunHandle,
  bytes: Buffer,
  action: EvidenceAction,
): Promise<{ run: RunHandle; outPath: string; truncated: boolean }> {
  await prevRun.removeArtifact("screenshots", fileName).catch(() => {});
  const next = await beginCliEvidenceRun(opts.projectDir, {
    target: opts.target,
    slug: opts.slug,
    evidence: true,
    ...(opts.device === undefined ? {} : { device: opts.device }),
  });
  const outPath = await captureRunArtifact(next.run, "screenshots", fileName, async (dest) => {
    await fs.promises.writeFile(dest, bytes);
  });
  await next.run.addArtifact("screenshot", fileName, outPath);
  const appended = await appendAction(next.run, action);
  if (next.ephemeral) await next.run.finish("completed");
  return { run: next.run, outPath, truncated: appended.outcome === "capped" };
}

export async function captureCliRunScreenshot(
  opts: CliRunScreenshotOptions,
): Promise<{ data: Record<string, unknown>; outPath: string; run: RunHandle }> {
  const evidenceEnabled = isEvidenceEnabled(await loadConfig(opts.projectDir));
  const cliRun = await beginCliEvidenceRun(opts.projectDir, {
    target: opts.target,
    slug: opts.slug,
    evidence: evidenceEnabled,
    ...(opts.device === undefined ? {} : { device: opts.device }),
  });
  const actionId = randomUUID();
  const fileName = `${actionId}.png`;
  const relative = path.join("screenshots", fileName);
  const startedAt = new Date();
  const baseAction = {
    actionId,
    source: "cli",
    tool: opts.tool,
    ...(opts.sessionId === undefined ? {} : { sessionId: opts.sessionId }),
    ...(opts.actionTarget === undefined ? {} : { target: opts.actionTarget }),
    startedAt: startedAt.toISOString(),
  };
  try {
    let run = cliRun.run;
    let capturedBytes: Buffer | undefined;
    const captureIntoStaging = async (dest: string): Promise<void> => {
      await opts.capture(dest);
      if (evidenceEnabled && cliRun.reused) {
        capturedBytes = await fs.promises.readFile(dest);
      }
    };
    let outPath = await captureRunArtifact(run, "screenshots", fileName, captureIntoStaging);
    const link = opts.captureLink?.(relative);
    const action: EvidenceAction = {
      ...baseAction,
      durationMs: Date.now() - startedAt.getTime(),
      status: "ok",
      artifacts: [relative],
      ...(link === undefined ? {} : { captures: [link] }),
    };
    let truncated = false;
    if (evidenceEnabled) {
      const appended = await appendAction(run, action);
      if (appended.outcome === "capped" && cliRun.reused && capturedBytes !== undefined) {
        const rotated = await rotateCappedScreenshot(opts, fileName, run, capturedBytes, action);
        run = rotated.run;
        outPath = rotated.outPath;
        truncated = rotated.truncated;
      } else {
        await run.addArtifact("screenshot", fileName, outPath);
        truncated = appended.outcome === "capped";
      }
    } else {
      await run.addArtifact("screenshot", fileName, outPath);
    }
    if (cliRun.ephemeral) await run.finish("completed");
    return {
      data: {
        path: outPath,
        runId: run.runId,
        runDir: run.dir,
        ...(truncated ? { evidenceTruncated: true } : {}),
      },
      outPath,
      run,
    };
  } catch (error) {
    await recordScreenshotFailure(cliRun, evidenceEnabled, baseAction, startedAt, error);
    throw error;
  }
}
