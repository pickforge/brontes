import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  appendLearnMoment,
  detectSensitiveContext,
  findOnPath,
  getSession,
  learnDemoDir,
  requireLearnSession,
  runCommand,
  sanitizeUntrustedText,
  withCapturePermit,
  type EnvLike,
  type LearnSessionRecord,
} from "@pickforge/lab-core";
import { desktopWindows } from "./windows.js";
import { verifyOwnedDisplayTarget } from "./x11-target.js";

const WINDOW_ID_RE = /^(?:0x[0-9a-fA-F]+|\d+)$/;

export interface LearnDesktopWindowInfo {
  id: string;
  title: string;
  width: number;
  height: number;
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

export async function listLearnDesktopWindows(
  sessionId: string,
  env: EnvLike = process.env,
): Promise<LearnDesktopWindowInfo[]> {
  const { display } = await resolveOwnedDesktopDisplay(sessionId, env);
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
  windowId: string;
  windowTitle: string;
  ocrAvailable: boolean;
  sensitiveBlocked: boolean;
}

async function captureSingleWindowPng(
  display: string,
  windowId: string,
  outPath: string,
  env: EnvLike,
): Promise<void> {
  if (!WINDOW_ID_RE.test(windowId)) {
    throw new Error(`Invalid X11 window id "${windowId}"`);
  }
  const importBin = findOnPath("import", env);
  if (importBin === null) {
    throw new Error("ImageMagick `import` não encontrado no PATH; captura isolada de janela recusada.");
  }
  const res = await runCommand(importBin, ["-window", windowId, outPath], {
    env: { ...env, DISPLAY: display },
    timeoutMs: 15_000,
  });
  if (res.code !== 0) {
    throw new Error(`Falha ao capturar apenas a janela selecionada ${windowId}: ${res.stderr.trim()}`);
  }
}

async function readStrictWindowOcr(framePath: string, tesseractBin: string, env: EnvLike): Promise<string> {
  const res = await runCommand(tesseractBin, [framePath, "stdout", "--psm", "6"], { env, timeoutMs: 10_000 });
  if (res.code !== 0) {
    throw new Error(`OCR local falhou na triagem de sensibilidade da janela: ${res.stderr.trim() || `exit ${res.code}`}`);
  }
  return res.stdout.trim();
}

/**
 * Capture one explicit semantic moment strictly from the verified selected
 * window inside an isolated Brontes Lab desktop session. Respects human
 * takeover permits, validates active recording state and ownership BEFORE
 * capture, fails closed without OCR, and deletes temporary PNGs immediately.
 */
export async function captureDesktopLearnMoment(
  opts: CaptureDesktopLearnMomentOptions,
): Promise<CaptureDesktopLearnMomentResult> {
  const env = opts.env ?? process.env;
  // Validate state & ownership BEFORE taking any screenshot (A2/O6).
  const demo = await requireLearnSession(opts.demoId, env);
  if (demo.status !== "recording") {
    throw new Error(`Captura recusada: demonstração ${opts.demoId} está em estado "${demo.status}"`);
  }
  if (demo.sourceKind !== "desktop-window" || demo.sourceSessionId !== opts.sessionId) {
    throw new Error(`Captura recusada: demonstração ${opts.demoId} não pertence à sessão desktop ${opts.sessionId}`);
  }
  const recordedWindowId = demo.selectedTarget.targetId;
  if (opts.windowId && recordedWindowId && opts.windowId !== recordedWindowId) {
    throw new Error(
      `Captura recusada: janela ${opts.windowId} não corresponde à janela selecionada ${recordedWindowId} da demonstração ${opts.demoId}.`,
    );
  }
  const requestedWindowId = recordedWindowId ?? opts.windowId;
  if (!requestedWindowId) {
    throw new Error("Selecione explicitamente uma janela desktop (windowId) antes de capturar.");
  }
  // Fail closed when OCR is unavailable so sensitive windows never bypass screening (A3/O4).
  const tesseractBin = findOnPath("tesseract", env);
  if (tesseractBin === null) {
    throw new Error("tesseract não encontrado no PATH; captura desktop recusada (fail-closed sem triagem OCR).");
  }

  return withCapturePermit(opts.sessionId, env, async () => {
    const { display } = await resolveOwnedDesktopDisplay(opts.sessionId, env);
    const wins = await desktopWindows(display, env);
    const chosen = wins.find((w) => w.id === requestedWindowId);
    if (chosen === undefined) {
      throw new Error(`Janela selecionada ${requestedWindowId} não encontrada ou encerrada no display ${display}`);
    }
    const windowTitle = sanitizeUntrustedText(chosen.name, 120).text || `Janela ${chosen.id}`;

    const demoDir = learnDemoDir(opts.demoId, env);
    const tempDir = path.join(demoDir, "frames");
    await fs.promises.mkdir(tempDir, { recursive: true, mode: 0o700 });
    const tempFrame = path.join(tempDir, `win-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.png`);

    let rawOcr = "";
    try {
      // Capture ONLY the verified selected window, never the whole framebuffer (A1/O5).
      await captureSingleWindowPng(display, chosen.id, tempFrame, env);
      rawOcr = await readStrictWindowOcr(tempFrame, tesseractBin, env);
    } finally {
      // Minimize locally: always delete the temporary PNG after OCR inspection (A2/A3/O4/O6).
      await fs.promises.rm(tempFrame, { force: true });
    }

    const sensitivity = detectSensitiveContext({ title: windowTitle, text: rawOcr });
    if (sensitivity.sensitive) {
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
      if (!appended.accepted) throw new Error("Demonstração deixou de estar ativa durante a captura.");
      return { session: appended.session, windowId: chosen.id, windowTitle, ocrAvailable: true, sensitiveBlocked: true };
    }

    const cleanOcr = sanitizeUntrustedText(rawOcr, 420).text;
    const confirmed = /(?:registrad|confirmad|sucesso|protocolo|salvo|conclu[ií]d)/i.test(cleanOcr);
    const appended = await appendLearnMoment(
      opts.demoId,
      {
        sourceKind: "desktop-window",
        kind: confirmed ? "verify" : "click",
        windowTitle,
        target: { role: "window", name: windowTitle, label: windowTitle },
        ...(cleanOcr ? { ocrExcerpt: cleanOcr } : {}),
        ...(confirmed ? { outcomeHint: cleanOcr.slice(0, 160) } : {}),
      },
      env,
    );
    if (!appended.accepted) throw new Error("Demonstração deixou de estar ativa durante a captura.");
    return { session: appended.session, windowId: chosen.id, windowTitle, ocrAvailable: true, sensitiveBlocked: false };
  });
}
