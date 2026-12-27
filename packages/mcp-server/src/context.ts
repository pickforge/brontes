import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { PhoneError } from "@pickforge/lab-android";
import {
  decodePng,
  encodePng,
  resolveRunStorage,
  sanitizeErrorText,
  readProjectFileBounded,
  observationBudget,
  readOwnedRunFile,
  readPickforgeEnv,
  resolveConfinedPath,
  resolveRunnableSession,
  resolveScreenshotTarget as resolveTarget,
  type AutoCloseMode,
  type EnvLike,
  type PngRaster,
  type RunnableSessionType,
  type ScreenshotTarget,
  type SessionRecord,
} from "@pickforge/lab-core";

export {
  captureRunArtifact,
  captureToTarget,
  requireDisplay,
  type RunnableSessionType,
  type ScreenshotTarget,
} from "@pickforge/lab-core";

const MAX_INLINE_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_DOWNSCALE_SOURCE_BYTES = 8 * 1024 * 1024;
export const MIN_INLINE_DIMENSION = 64;
export const MAX_INLINE_DIMENSION = 4096;

export interface ViewerLauncher {
  available(env: EnvLike): Promise<boolean>;
  launch(sessionId: string, env: EnvLike): Promise<import("@pickforge/lab-desktop-linux").NativeViewerHostIdentity | undefined>;
}

/** Lets sessions close after their owners end. The CLI supplies the watcher process. */
export type AutoCloseStarter = (ids: readonly string[], mode: AutoCloseMode, env: EnvLike) => Promise<unknown>;

export interface CreateMcpServerOptions {
  projectDir?: string;
  env?: EnvLike;
  viewerLauncher?: ViewerLauncher;
  autoClose?: AutoCloseStarter;
}

export interface ServerContext {
  projectDir: string;
  env: EnvLike;
  viewerLauncher?: ViewerLauncher;
  autoClose?: AutoCloseStarter;
}

export function resolveContext(
  opts: CreateMcpServerOptions = {},
): ServerContext {
  const env = opts.env ?? process.env;
  const projectDir = path.resolve(
    opts.projectDir ?? readPickforgeEnv(env, "PROJECT_DIR") ?? process.cwd(),
  );
  return { projectDir, env, viewerLauncher: opts.viewerLauncher, autoClose: opts.autoClose };
}

export interface ToolReport {
  data?: Record<string, unknown>;
  errors?: string[];
  extraContent?: CallToolResult["content"];
  evidenceStatus?: "ok" | "error" | "timeout" | "cancelled";
}

export function reportResult(report: ToolReport): CallToolResult {
  const errors = (report.errors ?? []).map((error) => sanitizeErrorText(error));
  const body: Record<string, unknown> = { ok: errors.length === 0 };
  for (const [key, value] of Object.entries(report.data ?? {})) {
    if (key !== "ok" && key !== "errors") {
      body[key] = value;
    }
  }
  body.errors = errors;
  const content: CallToolResult["content"] = [
    { type: "text", text: JSON.stringify(body) },
    ...(report.extraContent ?? []),
  ];
  return errors.length === 0 ? { content } : { content, isError: true };
}

export async function runTool(
  fn: () => Promise<ToolReport>,
): Promise<CallToolResult> {
  try {
    return reportResult(await fn());
  } catch (error) {
    return reportResult({
      ...(error instanceof PhoneError ? { data: error.data } : {}),
      errors: [error instanceof Error ? error.message : String(error)],
    });
  }
}

export interface InlineImage {
  content: CallToolResult["content"];
  meta: Record<string, unknown>;
}

export interface InlineImageOptions {
  /** When false, skip reading and base64-encoding the image into tool output. */
  inline?: boolean;
  /** Downscale the inline preview so its longest side fits within this pixel bound. */
  maxInlineDimension?: number;
  /** Omit the image when it repeats the last inline image for this key, unless inline is true. */
  repeatKey?: string;
}

/** Default inline budget in vision tokens, about one 1366x768 frame. */
export const DEFAULT_INLINE_IMAGE_TOKENS = 1400;
const VISION_PATCH_PX = 28;
const MAX_REPEAT_KEYS = 64;
const lastInlineImages = new Map<string, { digest: string; source: string }>();

/** Vision tokens Claude bills for an image: one per started 28x28 pixel patch. */
function visionTokens(width: number, height: number): number {
  return Math.ceil(width / VISION_PATCH_PX) * Math.ceil(height / VISION_PATCH_PX);
}

function fitTokenBudget(width: number, height: number, budget: number): { width: number; height: number } {
  let scale = Math.min(1, Math.sqrt((budget * VISION_PATCH_PX ** 2) / (width * height)));
  for (;;) {
    const w = Math.max(1, Math.floor(width * scale));
    const h = Math.max(1, Math.floor(height * scale));
    if (visionTokens(w, h) <= budget) return { width: w, height: h };
    scale *= 0.99;
  }
}

function fitLongestSide(width: number, height: number, maxDim: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxDim) return { width, height };
  const factor = maxDim / longest;
  return {
    width: Math.max(1, Math.round(width * factor)),
    height: Math.max(1, Math.round(height * factor)),
  };
}

interface BoxBounds {
  sx0: number;
  sx1: number;
  sy0: number;
  sy1: number;
}

function averageBoxPixel(
  src: PngRaster,
  box: BoxBounds,
  dst: Buffer,
  offset: number,
): void {
  let r = 0, g = 0, b = 0, a = 0;
  const count = (box.sy1 - box.sy0) * (box.sx1 - box.sx0);
  for (let sy = box.sy0; sy < box.sy1; sy += 1) {
    const rowBase = sy * src.width * 4;
    for (let sx = box.sx0; sx < box.sx1; sx += 1) {
      const i = rowBase + sx * 4;
      r += src.pixels[i]!;
      g += src.pixels[i + 1]!;
      b += src.pixels[i + 2]!;
      a += src.pixels[i + 3]!;
    }
  }
  dst[offset] = Math.round(r / count);
  dst[offset + 1] = Math.round(g / count);
  dst[offset + 2] = Math.round(b / count);
  dst[offset + 3] = Math.round(a / count);
}

function downscaleBoxRgba(src: PngRaster, dstW: number, dstH: number): PngRaster {
  const dst = Buffer.alloc(dstW * dstH * 4);
  for (let y = 0; y < dstH; y += 1) {
    const sy0 = Math.floor((y * src.height) / dstH);
    const sy1 = Math.max(sy0 + 1, Math.floor(((y + 1) * src.height) / dstH));
    for (let x = 0; x < dstW; x += 1) {
      const sx0 = Math.floor((x * src.width) / dstW);
      const sx1 = Math.max(sx0 + 1, Math.floor(((x + 1) * src.width) / dstW));
      averageBoxPixel(src, { sx0, sx1, sy0, sy1 }, dst, (y * dstW + x) * 4);
    }
  }
  return { width: dstW, height: dstH, pixels: dst };
}

/** Hash pixel-bearing chunks only, so encoder timestamps never hide a repeat. */
function pngPixelDigest(raw: Buffer): string {
  const hash = createHash("sha256");
  for (let offset = 8; offset + 12 <= raw.length;) {
    const length = raw.readUInt32BE(offset);
    const type = raw.toString("ascii", offset + 4, offset + 8);
    if (type === "IHDR" || type === "PLTE" || type === "tRNS" || type === "IDAT") {
      hash.update(raw.subarray(offset + 4, offset + 8 + length));
    }
    if (type === "IEND") break;
    offset += length + 12;
  }
  return hash.digest("hex");
}

const imageSource = (filePath: string | undefined): string => filePath ?? "not saved";

/** Where the full image is. A phone screenshot has no file unless the caller asked for one. */
function fullImageHint(filePath: string | undefined): string {
  return filePath === undefined ? 'pass "out" to save it' : `read it from ${filePath}`;
}

function inlineSizeExceeded(size: number, filePath: string | undefined): InlineImage {
  return {
    content: [],
    meta: {
      inlineImage: false,
      inlineImageReason:
        `image is ${size} bytes, over the ` +
        `${MAX_INLINE_IMAGE_BYTES} byte inline limit; ${fullImageHint(filePath)}`,
    },
  };
}

function buildInlinePreview(raw: Buffer, opts: InlineImageOptions, filePath: string | undefined): InlineImage {
  if (raw.length < 33 || raw.toString("latin1", 0, 16) !== "\x89PNG\r\n\x1a\n\0\0\0\rIHDR") {
    throw new Error("Invalid PNG");
  }
  const sourceSize = { width: raw.readUInt32BE(16), height: raw.readUInt32BE(20) };
  const target = opts.maxInlineDimension === undefined
    ? fitTokenBudget(sourceSize.width, sourceSize.height, DEFAULT_INLINE_IMAGE_TOKENS)
    : fitLongestSide(sourceSize.width, sourceSize.height, opts.maxInlineDimension);
  const meta = {
    inlineImage: true,
    inlineSourceImageSize: sourceSize,
    inlineImageSize: target,
    inlineImageScale: { x: target.width / sourceSize.width, y: target.height / sourceSize.height },
  };
  const digest = opts.repeatKey === undefined
    ? undefined
    : `${pngPixelDigest(raw)}:${target.width}x${target.height}`;
  const previous = opts.repeatKey === undefined ? undefined : lastInlineImages.get(opts.repeatKey);
  if (opts.inline !== true && previous !== undefined && previous.digest === digest) {
    return {
      content: [],
      meta: {
        inlineImage: false,
        inlineImageUnchanged: true,
        inlineImageReason:
          `pixels match the previous inline image (${previous.source}); pass inline: true to resend`,
      },
    };
  }
  let data = raw;
  if (target.width !== sourceSize.width || target.height !== sourceSize.height) {
    data = encodePng(downscaleBoxRgba(decodePng(raw), target.width, target.height));
  }
  if (data.length > MAX_INLINE_IMAGE_BYTES) {
    return inlineSizeExceeded(data.length, filePath);
  }
  if (opts.repeatKey !== undefined && digest !== undefined) {
    lastInlineImages.delete(opts.repeatKey);
    if (lastInlineImages.size >= MAX_REPEAT_KEYS) {
      lastInlineImages.delete(lastInlineImages.keys().next().value!);
    }
    lastInlineImages.set(opts.repeatKey, { digest, source: imageSource(filePath) });
  }
  return {
    content: [{ type: "image", data: data.toString("base64"), mimeType: "image/png" }],
    meta,
  };
}

export async function imageContent(
  filePath: string,
  opts: InlineImageOptions = {},
): Promise<InlineImage> {
  if (opts.inline === false) {
    return { content: [], meta: { inlineImage: false } };
  }
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    return {
      content: [],
      meta: {
        inlineImage: false,
        inlineImageReason: `image file not readable: ${filePath}`,
      },
    };
  }
  if (stat.size > MAX_DOWNSCALE_SOURCE_BYTES) {
    return inlineSizeExceeded(stat.size, filePath);
  }
  return inlineImage(await fs.promises.readFile(filePath), opts, filePath);
}

export function inlineImage(raw: Buffer, opts: InlineImageOptions, filePath: string | undefined): InlineImage {
  if (opts.inline === false) return { content: [], meta: { inlineImage: false } };
  if (raw.length > MAX_DOWNSCALE_SOURCE_BYTES) return inlineSizeExceeded(raw.length, filePath);
  try {
    return buildInlinePreview(raw, opts, filePath);
  } catch (error) {
    // Frames above the raster cap keep the old full-size inline path.
    if (opts.maxInlineDimension === undefined && raw.length <= MAX_INLINE_IMAGE_BYTES) {
      if (opts.repeatKey !== undefined) lastInlineImages.delete(opts.repeatKey);
      return {
        content: [{ type: "image", data: raw.toString("base64"), mimeType: "image/png" }],
        meta: { inlineImage: true },
      };
    }
    const detail = error instanceof Error ? error.message : String(error);
    const bound = opts.maxInlineDimension === undefined
      ? `the ${DEFAULT_INLINE_IMAGE_TOKENS} token budget`
      : `maxInlineDimension=${opts.maxInlineDimension}`;
    return {
      content: [],
      meta: {
        inlineImage: false,
        inlineImageReason: `image could not be resized to ${bound} (${detail}); ${fullImageHint(filePath)}`,
      },
    };
  }
}

export async function resolveSessionRecord(
  ctx: ServerContext,
  type: RunnableSessionType,
  id: string | undefined,
  resolve: typeof resolveRunnableSession = resolveRunnableSession,
): Promise<SessionRecord> {
  return resolve(type, id, {
    env: ctx.env,
    projectDir: ctx.projectDir,
    consumerLabel: "tool",
    createHint: `create one with the session_create tool (type "${type}")`,
    selectHint: 'pick one with the "session" argument',
  });
}

export async function resolveProjectPath(
  ctx: ServerContext,
  requestedPath: string,
): Promise<string> {
  return resolveConfinedPath({
    baseDir: ctx.projectDir,
    requestedPath,
    errorMessage:
      `Refusing to use a working directory outside the project directory: ${requestedPath}`,
  });
}

export interface ScreenshotTargetArgs {
  out?: string;
  runSlug?: string;
}

export async function resolveScreenshotTarget(
  ctx: ServerContext,
  args: ScreenshotTargetArgs,
  defaultSlug: string,
  sessionId?: string,
): Promise<ScreenshotTarget> {
  return resolveTarget({
    projectDir: ctx.projectDir,
    out: args.out,
    outBaseDir: ctx.projectDir,
    runSlug: args.runSlug,
    defaultSlug,
    sessionId,
    conflictError: 'Use either "out" or "runSlug", not both',
    env: ctx.env,
  });
}

function screenshotNameInRun(runDir: string, requestedPath: string): string | undefined {
  const relative = path.relative(path.resolve(runDir, "screenshots"), path.resolve(requestedPath));
  if (relative.startsWith("..") || path.isAbsolute(relative) || relative.includes(path.sep)) {
    return undefined;
  }
  if (!/^[A-Za-z0-9._-]+\.png$/.test(relative)) return undefined;
  return relative;
}

export async function resolveWaitBaseline(
  ctx: ServerContext,
  requestedPath: string,
  deadline: number = Date.now() + 10_000,
): Promise<Buffer> {
  observationBudget(deadline);
  const refusal =
    `Refusing to read wait baseline outside the project directory or a verified run screenshot: ${requestedPath}`;
  const resolved = path.resolve(ctx.projectDir, requestedPath);
  const relative = path.relative(path.resolve(ctx.projectDir), resolved);
  if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
    return readProjectFileBounded(ctx.projectDir, resolved, deadline);
  }
  const storage = await resolveRunStorage(ctx.projectDir, ctx.env);
  observationBudget(deadline);
  const runId = path.relative(storage.runsDir, resolved).split(path.sep)[0]!;
  const name = screenshotNameInRun(path.join(storage.runsDir, runId), resolved);
  if (runId === ".." || name === undefined) throw new Error(refusal);
  return readOwnedRunFile(ctx.projectDir, runId, "screenshots", name, ctx.env, deadline);
}
