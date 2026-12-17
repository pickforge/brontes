import fs from "node:fs";
import path from "node:path";
import { findOnPath } from "./path-lookup.js";
import { runCommand } from "./proc.js";
import { detectSensitiveContext, sanitizeUntrustedText } from "./learn-security.js";
import {
  appendLearnMoment,
  cancelLearnSession,
  createLearnSession,
  finishLearnSession,
  learnDemoDir,
} from "./learn-store.js";
import type { EnvLike } from "./paths.js";
import type { LearnSessionRecord, RawLearnMomentInput } from "./learn-types.js";

const MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const DEFAULT_MAX_FRAMES = 12;
const HARD_MAX_FRAMES = 24;
const ALLOWED_VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mkv", ".mov", ".avi"]);

export interface ImportLocalVideoOptions {
  videoPath: string;
  title?: string;
  goalHint?: string;
  maxFrames?: number;
  sourceSessionId?: string;
  projectDir?: string;
  env?: EnvLike;
}

export interface VideoProbeInfo {
  durationSec: number;
  width: number;
  height: number;
  hasVideo: boolean;
}

export interface ImportedVideoSummary {
  session: LearnSessionRecord;
  probe: VideoProbeInfo;
  extractedFrames: number;
  blockedFrames: number;
  ocrAvailable: boolean;
}

function boundedMaxFrames(value: number | undefined): number {
  const resolved = value ?? DEFAULT_MAX_FRAMES;
  if (!Number.isSafeInteger(resolved) || resolved < 1 || resolved > HARD_MAX_FRAMES) {
    throw new Error(`Invalid maxFrames ${resolved}: expected integer 1..${HARD_MAX_FRAMES}`);
  }
  return resolved;
}

async function probeVideoLocal(videoPath: string, env: EnvLike): Promise<VideoProbeInfo> {
  const ffprobe = findOnPath("ffprobe", env);
  if (ffprobe === null) {
    throw new Error("ffprobe não encontrado no PATH; instale ffmpeg para importar vídeo local.");
  }
  const res = await runCommand(
    ffprobe,
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height:format=duration",
      "-of",
      "json",
      videoPath,
    ],
    { env, timeoutMs: 15_000 },
  );
  if (res.code !== 0) {
    throw new Error(`Falha ao inspecionar vídeo local com ffprobe: ${res.stderr.trim()}`);
  }
  const parsed = JSON.parse(res.stdout) as {
    streams?: Array<{ width?: number; height?: number }>;
    format?: { duration?: string };
  };
  const stream = parsed.streams?.[0];
  const durationSec = Number(parsed.format?.duration ?? 0);
  if (!stream || !Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error("Arquivo de vídeo local sem trilha de vídeo válida.");
  }
  return {
    durationSec,
    width: stream.width ?? 0,
    height: stream.height ?? 0,
    hasVideo: true,
  };
}

/**
 * Sample frames evenly across the FULL video duration using exact per-frame
 * input seek (-ss), preserving accurate timestamps even on long videos (A25).
 */
async function extractSampledFramesAcrossDuration(
  videoPath: string,
  framesDir: string,
  durationSec: number,
  maxFrames: number,
  env: EnvLike,
): Promise<Array<{ file: string; elapsedMs: number }>> {
  const ffmpeg = findOnPath("ffmpeg", env);
  if (ffmpeg === null) {
    throw new Error("ffmpeg não encontrado no PATH; instale ffmpeg para importar vídeo local.");
  }
  await fs.promises.mkdir(framesDir, { recursive: true, mode: 0o700 });
  const count = Math.min(maxFrames, Math.max(2, Math.ceil(durationSec)));
  const maxSeek = Math.max(0, durationSec - 0.05);
  const extracted: Array<{ file: string; elapsedMs: number }> = [];

  for (let idx = 0; idx < count; idx += 1) {
    const seekSec = count === 1 ? 0 : Math.min(maxSeek, (idx * maxSeek) / (count - 1));
    const outFile = path.join(framesDir, `frame-${String(idx + 1).padStart(3, "0")}.png`);
    const res = await runCommand(
      ffmpeg,
      [
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-ss",
        seekSec.toFixed(3),
        "-i",
        videoPath,
        "-an",
        "-vf",
        "scale='min(1280,iw)':-2",
        "-frames:v",
        "1",
        outFile,
      ],
      { env, timeoutMs: 15_000 },
    );
    if (res.code === 0 && fs.existsSync(outFile)) {
      extracted.push({ file: outFile, elapsedMs: Math.round(seekSec * 1000) });
    }
  }
  if (extracted.length === 0) {
    throw new Error("Nenhum quadro essencial pôde ser extraído do vídeo local.");
  }
  return extracted;
}

async function runStrictLocalOcr(
  imagePath: string,
  tesseractBin: string,
  env: EnvLike,
): Promise<string> {
  const res = await runCommand(
    tesseractBin,
    [imagePath, "stdout", "--psm", "6"],
    { env, timeoutMs: 10_000 },
  );
  if (res.code !== 0) {
    throw new Error(`OCR local falhou ao inspecionar quadro: ${res.stderr.trim() || `exit ${res.code}`}`);
  }
  return res.stdout.trim();
}

function classifyOcrMoment(
  ocrText: string,
  elapsedMs: number,
): RawLearnMomentInput {
  const clean = sanitizeUntrustedText(ocrText, 420).text;
  const confirmed = /(?:registrad|conclu[ií]d|sucesso|confirmad|protocolo|salvo)/i.test(clean);
  const submitCue = /(?:registrar|enviar|confirmar|salvar|criar)\s+[a-zà-ÿ]+/i.exec(clean)?.[0];
  return {
    elapsedMs,
    sourceKind: "local-video",
    kind: confirmed ? "verify" : "video-keyframe",
    ocrExcerpt: clean || "Quadro sem texto OCR visível (confirmar na revisão)",
    ...(confirmed ? { outcomeHint: clean.slice(0, 160) } : {}),
    ...(submitCue ? { target: { role: "button", name: submitCue, label: submitCue } } : {}),
  };
}

async function processExtractedFrames(
  sessionId: string,
  frames: ReadonlyArray<{ file: string; elapsedMs: number }>,
  tesseractBin: string,
  env: EnvLike,
): Promise<{ blockedFrames: number }> {
  let blockedFrames = 0;
  let lastOcrSignature = "";
  for (const frame of frames) {
    let rawOcr: string;
    try {
      rawOcr = await runStrictLocalOcr(frame.file, tesseractBin, env);
    } finally {
      await fs.promises.rm(frame.file, { force: true });
    }
    const sensitive = detectSensitiveContext({ text: rawOcr });
    if (sensitive.sensitive) {
      blockedFrames += 1;
      await appendLearnMoment(
        sessionId,
        { elapsedMs: frame.elapsedMs, sourceKind: "local-video", kind: "sensitive-blocked", blockedReason: sensitive.reasons.join("; ") },
        env,
      );
      continue;
    }
    const sig = rawOcr.replace(/\s+/g, " ").trim().toLowerCase();
    if (sig !== "" && sig === lastOcrSignature) continue;
    lastOcrSignature = sig;
    await appendLearnMoment(sessionId, classifyOcrMoment(rawOcr, frame.elapsedMs), env);
  }
  return { blockedFrames };
}

/**
 * Import a local video file, extract timestamped keyframes across full duration,
 * screen every frame with fail-closed local OCR (deleting every temporary PNG
 * after inspection so no raw private frames persist), and build an editable draft.
 */
export async function importLocalVideoForLearn(
  opts: ImportLocalVideoOptions,
): Promise<ImportedVideoSummary> {
  const env = opts.env ?? process.env;
  const resolved = path.resolve(opts.videoPath);
  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
    throw new Error(`Extensão de vídeo não suportada: "${ext || "(sem extensão)"}"`);
  }
  const stat = await fs.promises.stat(resolved);
  if (!stat.isFile()) {
    throw new Error(`Caminho não é um arquivo regular: ${resolved}`);
  }
  if (stat.size === 0 || stat.size > MAX_VIDEO_BYTES) {
    throw new Error(`Tamanho de vídeo fora do limite permitido (1 byte .. ${MAX_VIDEO_BYTES} bytes)`);
  }
  const tesseractBin = findOnPath("tesseract", env);
  if (tesseractBin === null) {
    throw new Error("tesseract não encontrado no PATH; importação de vídeo recusada (fail-closed sem triagem OCR de telas sensíveis).");
  }

  const maxFrames = boundedMaxFrames(opts.maxFrames);
  const probe = await probeVideoLocal(resolved, env);
  const session = await createLearnSession(
    {
      sourceKind: "local-video",
      sourceSessionId: opts.sourceSessionId,
      projectDir: opts.projectDir,
      selectedTarget: {
        kind: "local-video",
        title: opts.title ?? path.basename(resolved, ext),
        videoPath: path.basename(resolved),
      },
      goalHint: opts.goalHint,
    },
    env,
  );

  const framesDir = path.join(learnDemoDir(session.id, env), "frames");
  try {
    const frames = await extractSampledFramesAcrossDuration(resolved, framesDir, probe.durationSec, maxFrames, env);
    const { blockedFrames } = await processExtractedFrames(session.id, frames, tesseractBin, env);
    const finished = await finishLearnSession(
      session.id,
      {
        title: opts.title ?? path.basename(resolved, ext),
        goalHint: opts.goalHint,
        summary: `Importação local de vídeo (${frames.length} quadros analisados, ${blockedFrames} bloqueados por sensibilidade)`,
      },
      env,
    );
    return { session: finished, probe, extractedFrames: frames.length, blockedFrames, ocrAvailable: true };
  } catch (error) {
    await cancelLearnSession(session.id, env).catch(() => {});
    throw error;
  } finally {
    await fs.promises.rm(framesDir, { recursive: true, force: true });
  }
}
