import { runCommand, type EnvLike } from "@pickforge/lab-core";
import type { CaptureRegion } from "./x11-capture.js";

type Frame = CaptureRegion & { pixels: Buffer; channels: 3 | 4 };
const pad = 12;

function validate(frame: Frame, fields: CaptureRegion[]) {
  if (!fields.length || fields.length > 16) throw new Error("Supply 1 to 16 OCR fields");
  for (const { x, y, width, height } of fields) {
    const validSize = width >= 1 && width <= 768 && height >= 1 && height <= 128;
    const inside = x >= frame.x && y >= frame.y &&
      x + width <= frame.x + frame.width && y + height <= frame.y + frame.height;
    if (!validSize || !inside || ![x, y, width, height].every(Number.isInteger)) {
      throw new Error("OCR fields must fit the capture and be at most 768 × 128 pixels");
    }
  }
}

function normalize(
  gray: Buffer, offset: number, width: number, f: CaptureRegion,
  { sum, low, high }: { sum: number; low: number; high: number },
) {
  // Use the whole field so a border or glyph at the corner cannot flip it.
  const dark = sum / (f.width * f.height) < (low + high) / 2;
  for (let y = 0; y < f.height; y++) {
    for (let j = offset + y * width; j < offset + y * width + f.width; j++) {
      const contrast = dark ? high - gray[j]! : gray[j]! - low;
      gray[j] = high - low < 24 ? 255 : Math.round(contrast * 255 / (high - low));
    }
  }
}

// Pack one line per field. Keep blank and changed rows in place so later
// numbers can never slide up into an earlier field.
function pack(frame: Frame, fields: CaptureRegion[], compare?: Frame) {
  const width = Math.max(...fields.map(f => f.width)) + 2 * pad;
  const stride = Math.max(...fields.map(f => f.height)) + 2 * pad;
  const height = stride * fields.length;
  const gray = Buffer.alloc(width * height, 255);
  const { pixels, channels } = frame;
  const changed = fields.map((f, i) => {
    const start = ((f.y - frame.y) * frame.width + f.x - frame.x) * channels;
    const end = start + f.width * channels;
    const offset = (i * stride + pad) * width + pad;
    let low = 255, high = 0, sum = 0;
    for (let y = 0; y < f.height; y++) {
      const row = y * frame.width * channels;
      if (compare && !pixels.subarray(start + row, end + row).equals(compare.pixels.subarray(start + row, end + row))) {
        gray.fill(255, i * stride * width, (i + 1) * stride * width);
        return true;
      }
      for (let x = 0; x < f.width; x++) {
        const j = start + row + x * channels;
        if (channels === 4 && pixels[j + 3] !== 255) throw new Error("Use opaque screenshots for OCR");
        const v = (77 * pixels[j]! + 150 * pixels[j + 1]! + 29 * pixels[j + 2]!) >> 8;
        gray[offset + y * width + x] = v;
        sum += v;
        low = Math.min(low, v);
        high = Math.max(high, v);
      }
    }
    normalize(gray, offset, width, f, { sum, low, high });
    return false;
  });
  const input = Buffer.concat([Buffer.from(`P5\n${width} ${height}\n255\n`), gray]);
  return { input, stride, changed };
}

function readWord(cells: string[], stride: number) {
  const top = Number(cells[7]), height = Number(cells[9]), confidence = Number(cells[10]);
  const index = Math.floor(top / stride);
  const text = cells[11]?.trim();
  const fits = Number.isInteger(top) && Number.isInteger(height) && height >= 1 && top + height <= (index + 1) * stride;
  const validScore = Number.isFinite(confidence) && confidence >= 0 && confidence <= 100;
  if (!text || !fits || !validScore) {
    throw new Error("Invalid OCR word or overlapping fields");
  }
  return { index, confidence, text, key: cells.slice(1, 5).join("/") };
}

function recognize(tsv: string, fields: CaptureRegion[], stride: number, changed: boolean[]) {
  if (!tsv.startsWith("level\tpage_num\t")) throw new Error("Invalid OCR output");
  const rows = fields.map(() => ({ words: [] as string[], confidence: 100, line: "" }));
  for (const line of tsv.split("\n")) {
    const cells = line.split("\t");
    if (cells[0] !== "5" || cells[11]?.trim() === "") continue;
    const { index, confidence, text, key } = readWord(cells, stride);
    const row = rows[index];
    if (!row) throw new Error("OCR word outside requested fields");
    if (row.line && row.line !== key) row.confidence = 0;
    row.line = key;
    row.confidence = Math.min(row.confidence, confidence);
    row.words.push(text);
  }
  return rows.map(({ words, confidence }, i) => {
    const reason = changed[i] ? "changed" : !words.length ? "empty" : confidence < 90 ? "uncertain" : null;
    return { bounds: fields[i], text: reason ? null : words.join(" "), reason, confidence: words.length ? confidence : null };
  });
}

export async function readDesktopFields(
  frame: Frame, fields: CaptureRegion[],
  { compare, signal, env = process.env }: { compare?: Frame; signal?: AbortSignal; env?: EnvLike } = {},
) {
  validate(frame, fields);
  if (compare && (compare.width !== frame.width || compare.height !== frame.height || compare.channels !== frame.channels)) {
    throw new Error("Use matching screenshot sizes for OCR");
  }
  const { input, stride, changed } = pack(frame, fields, compare);
  const result = await runCommand("tesseract", ["stdin", "stdout", "-l", "por+eng", "--oem", "1", "--psm", "6", "tsv"], {
    cleanEnv: true, env: { PATH: env.PATH, OMP_THREAD_LIMIT: "1", LANG: "C.UTF-8" },
    input, signal, timeoutMs: 10000, killGraceMs: 100, maxOutputBytes: 128 * 1024,
  }).catch(() => undefined);
  signal?.throwIfAborted();
  if (result?.timedOut) throw new Error("Local OCR timed out. Inspect the screenshots instead.");
  if (!result?.ok || result.stdoutTruncated || result.stderrTruncated || result.stderr.includes("Failed loading language")) {
    throw new Error("Local OCR failed. Check Tesseract and both por and eng language packs.");
  }
  return recognize(result.stdout, fields, stride, changed);
}
