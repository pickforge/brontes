import fs from "node:fs";
import path from "node:path";
import { findOnPath } from "./path-lookup.js";
import { runCommand } from "./proc.js";
import { detectSensitiveContext, sanitizeUntrustedText } from "./learn-security.js";
import {
  appendLearnMoment,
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

async function extractBoundedKeyframes(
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
  // Sample essential frames starting at t=0, strictly ignoring audio (-an).
  const targetFps = durationSec <= maxFrames ? 1 : Math.max(0.2, maxFrames / durationSec);
  const pattern = path.join(framesDir, "frame-%03d.png");
  const res = await runCommand(
    ffmpeg,
    [
      "-hide_banner",
      "-nostdin",
      "-loglevel",
      "error",
      "-i",
      videoPath,
      "-an",
      "-vf",
      `fps=${targetFps.toFixed(3)}:start_time=0:round=down,scale='min(1280,iw)':-2`,
      "-frames:v",
      String(maxFrames),
      pattern,
    ],
    { env, timeoutMs: 30_000 },
  );
  if (res.code !== 0) {
    throw new Error(`Falha ao extrair quadros essenciais localmente: ${res.stderr.trim()}`);
  }
  const files = (await fs.promises.readdir(framesDir))
    .filter((f) => /^frame-\d+\.png$/.test(f))
    .sort();
  const stepMs = files.length > 1 ? Math.round((durationSec * 1000) / files.length) : 0;
  return files.map((name, idx) => ({
    file: path.join(framesDir, name),
    elapsedMs: Math.round(idx * stepMs),
  }));
}

async function runLocalOcr(
  imagePath: string,
  tesseractBin: string | null,
  env: EnvLike,
): Promise<string> {
  if (tesseractBin === null) return "";
  const res = await runCommand(
    tesseractBin,
    [imagePath, "stdout", "--psm", "6"],
    { env, timeoutMs: 10_000 },
  );
  if (res.code !== 0) return "";
  return res.stdout.trim();
}

function classifyOcrMoment(
  ocrText: string,
  elapsedMs: number,
  frameRel: string,
): RawLearnMomentInput {
  const clean = sanitizeUntrustedText(ocrText, 420).text;
  const confirmed = /(?:registrado|conclu[ií]do|sucesso|confirmado|protocolo|salvo)/i.test(clean);
  const submitCue = /(?:registrar|enviar|confirmar|salvar|criar)\s+[a-zà-ÿ]+/i.exec(clean)?.[0];
  return {
    elapsedMs,
    sourceKind: "local-video",
    kind: confirmed ? "verify" : "video-keyframe",
    framePath: frameRel,
    ocrExcerpt: clean || "Quadro essencial sem texto OCR reconhecido",
    ...(confirmed ? { outcomeHint: clean.slice(0, 160) } : {}),
    ...(submitCue ? { target: { role: "button", name: submitCue, label: submitCue } } : {}),
  };
}

/**
 * Import a local video file, extract essential keyframes with timestamps and
 * local OCR semantics, block sensitive frames immediately, and build an
 * editable draft without ever transmitting the video over any network.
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

  const maxFrames = boundedMaxFrames(opts.maxFrames);
  const probe = await probeVideoLocal(resolved, env);
  const session = await createLearnSession(
    {
      sourceKind: "local-video",
      selectedTarget: {
        kind: "local-video",
        title: opts.title ?? path.basename(resolved, ext),
        videoPath: path.basename(resolved),
      },
      goalHint: opts.goalHint,
    },
    env,
  );

  const demoDir = learnDemoDir(session.id, env);
  const framesDir = path.join(demoDir, "frames");
  const frames = await extractBoundedKeyframes(resolved, framesDir, probe.durationSec, maxFrames, env);
  const tesseractBin = findOnPath("tesseract", env);

  let blockedFrames = 0;
  let lastOcrSignature = "";
  for (const frame of frames) {
    const rawOcr = await runLocalOcr(frame.file, tesseractBin, env);
    const sensitive = detectSensitiveContext({ text: rawOcr });
    if (sensitive.sensitive) {
      // Minimize locally: delete sensitive keyframe immediately so it never persists.
      await fs.promises.rm(frame.file, { force: true });
      blockedFrames += 1;
      await appendLearnMoment(
        session.id,
        {
          elapsedMs: frame.elapsedMs,
          sourceKind: "local-video",
          kind: "sensitive-blocked",
          blockedReason: sensitive.reasons.join("; "),
        },
        env,
      );
      continue;
    }
    const sig = rawOcr.replace(/\s+/g, " ").trim().toLowerCase();
    if (sig !== "" && sig === lastOcrSignature) {
      // Collapse duplicate consecutive frames with identical semantic text.
      await fs.promises.rm(frame.file, { force: true });
      continue;
    }
    lastOcrSignature = sig;
    await appendLearnMoment(
      session.id,
      classifyOcrMoment(rawOcr, frame.elapsedMs, path.relative(demoDir, frame.file)),
      env,
    );
  }

  const finished = await finishLearnSession(
    session.id,
    {
      title: opts.title ?? path.basename(resolved, ext),
      goalHint: opts.goalHint,
      summary: `Importação local de vídeo (${frames.length} quadros analisados, ${blockedFrames} bloqueados por sensibilidade)`,
    },
    env,
  );
  return {
    session: finished,
    probe,
    extractedFrames: frames.length,
    blockedFrames,
    ocrAvailable: tesseractBin !== null,
  };
}
