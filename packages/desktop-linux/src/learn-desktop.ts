import fs from "node:fs";
import path from "node:path";
import {
  appendLearnMoment,
  detectSensitiveContext,
  findOnPath,
  getSession,
  learnDemoDir,
  runCommand,
  sanitizeUntrustedText,
  type EnvLike,
  type LearnSessionRecord,
} from "@pickforge/lab-core";
import { screenshot } from "./screenshot.js";
import { desktopWindows } from "./windows.js";
import { verifyOwnedDisplayTarget } from "./x11-target.js";

export interface LearnDesktopWindowInfo {
  id: string;
  title: string;
  width: number;
  height: number;
}

export async function listLearnDesktopWindows(
  sessionId: string,
  env: EnvLike = process.env,
): Promise<LearnDesktopWindowInfo[]> {
  const record = await getSession(sessionId, env);
  const display = record?.desktop?.display;
  if (record?.status !== "running" || display === undefined) {
    throw new Error(`Desktop session ${sessionId} is not running`);
  }
  if ((await verifyOwnedDisplayTarget(sessionId, display, env)) === undefined) {
    throw new Error(`Refusing display ${display}: not owned by desktop session ${sessionId}`);
  }
  const wins = await desktopWindows(display, env);
  return wins.map((w) => ({
    id: w.id,
    title: sanitizeUntrustedText(w.name, 120).text,
    width: w.geometry.width,
    height: w.geometry.height,
  }));
}

export interface CaptureDesktopLearnMomentOptions {
  demoId: string;
  sessionId: string;
  windowId?: string;
  env?: EnvLike;
}

export interface CaptureDesktopLearnMomentResult {
  session: LearnSessionRecord;
  windowTitle: string;
  ocrAvailable: boolean;
  sensitiveBlocked: boolean;
}

async function resolveOwnedDesktopDisplay(
  sessionId: string,
  env: EnvLike,
): Promise<{ display: string; title?: string }> {
  const record = await getSession(sessionId, env);
  const display = record?.desktop?.display;
  if (record?.status !== "running" || display === undefined) {
    throw new Error(`Desktop session ${sessionId} is not running`);
  }
  if ((await verifyOwnedDisplayTarget(sessionId, display, env)) === undefined) {
    throw new Error(`Refusing display ${display}: not owned by desktop session ${sessionId}`);
  }
  return { display, title: record.title };
}

async function readLocalScreenshotOcr(
  framePath: string,
  env: EnvLike,
): Promise<{ rawOcr: string; ocrAvailable: boolean }> {
  const tesseract = findOnPath("tesseract", env);
  if (tesseract === null) return { rawOcr: "", ocrAvailable: false };
  const res = await runCommand(tesseract, [framePath, "stdout", "--psm", "6"], { env, timeoutMs: 10_000 });
  return { rawOcr: res.code === 0 ? res.stdout.trim() : "", ocrAvailable: true };
}

/**
 * Capture one explicit semantic moment from a selected window inside an
 * isolated Brontes Lab desktop session. Never captures raw keystrokes,
 * clipboard, or audio. Sensitive frames are deleted immediately before storage.
 */
export async function captureDesktopLearnMoment(
  opts: CaptureDesktopLearnMomentOptions,
): Promise<CaptureDesktopLearnMomentResult> {
  const env = opts.env ?? process.env;
  const { display, title: sessionTitle } = await resolveOwnedDesktopDisplay(opts.sessionId, env);
  const wins = await desktopWindows(display, env);
  const chosen = opts.windowId ? wins.find((w) => w.id === opts.windowId) : wins[0];
  const windowTitle = sanitizeUntrustedText(chosen?.name ?? sessionTitle ?? "Janela Lab", 120).text;

  const demoDir = learnDemoDir(opts.demoId, env);
  const framesDir = path.join(demoDir, "frames");
  await fs.promises.mkdir(framesDir, { recursive: true, mode: 0o700 });
  const framePath = path.join(framesDir, `desktop-${Date.now()}.png`);

  await screenshot({ display, outPath: framePath, env });
  const { rawOcr, ocrAvailable } = await readLocalScreenshotOcr(framePath, env);
  const sensitivity = detectSensitiveContext({ title: windowTitle, text: rawOcr });
  if (sensitivity.sensitive) {
    await fs.promises.rm(framePath, { force: true });
    const appended = await appendLearnMoment(
      opts.demoId,
      {
        sourceKind: "desktop-window",
        kind: "sensitive-blocked",
        windowTitle,
        blockedReason: sensitivity.reasons.join("; "),
      },
      env,
    );
    return { session: appended.session, windowTitle, ocrAvailable, sensitiveBlocked: true };
  }

  const cleanOcr = sanitizeUntrustedText(rawOcr, 420).text;
  const confirmed = /(?:registrad|confirmad|sucesso|protocolo|salvo|conclu[ií]do)/i.test(cleanOcr);
  const appended = await appendLearnMoment(
    opts.demoId,
    {
      sourceKind: "desktop-window",
      kind: confirmed ? "verify" : "click",
      windowTitle,
      target: { role: "window", name: windowTitle, label: windowTitle },
      framePath: path.relative(demoDir, framePath),
      ...(cleanOcr ? { ocrExcerpt: cleanOcr } : {}),
      ...(confirmed ? { outcomeHint: cleanOcr.slice(0, 160) } : {}),
    },
    env,
  );
  return { session: appended.session, windowTitle, ocrAvailable, sensitiveBlocked: false };
}
