import { deflateSync, crc32 } from "node:zlib";
import { readPngScanlines, MAX_SHARE_IMAGE_BYTES, PNG_SIGNATURE } from "./evidence-png.js";
import {
  GLYPH_COLOR,
  GLYPH_HALO_COLOR,
  GLYPH_STROKE_WIDTH,
  GLYPH_HALO_WIDTH,
  GLYPH_DASH,
} from "./evidence-glyph-style.js";
import type { GlyphPart, GlyphPoint, PointerGlyph } from "./evidence-glyphs.js";

/** RGBA buffers are capped at 32 MiB; filtered scanlines at 72 MiB. */
export const MAX_RASTER_PIXELS = 8 * 1024 * 1024;
export interface PngRaster {
  width: number;
  height: number;
  pixels: Buffer;
}

function validRasterDimension(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

export function assertRasterSize(width: number, height: number): void {
  if (
    !validRasterDimension(width) ||
    !validRasterDimension(height) ||
    width * height > MAX_RASTER_PIXELS
  ) {
    throw new Error("PNG exceeds raster pixel cap or has invalid dimensions");
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const da = Math.abs(p - a);
  const db = Math.abs(p - b);
  const dc = Math.abs(p - c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}

function unfilterSub(raw: Buffer, row: number, stride: number, channels: number): void {
  for (let x = channels; x < stride; x += 1) {
    raw[row + x] = (raw[row + x]! + raw[row + x - channels]!) & 255;
  }
}

function unfilterUp(raw: Buffer, row: number, prev: number, stride: number): void {
  for (let x = 0; x < stride; x += 1) {
    raw[row + x] = (raw[row + x]! + raw[prev + x]!) & 255;
  }
}

function unfilterAverage(
  raw: Buffer,
  row: number,
  prev: number,
  stride: number,
  channels: number,
): void {
  if (prev < 0) {
    for (let x = channels; x < stride; x += 1) {
      raw[row + x] = (raw[row + x]! + (raw[row + x - channels]! >> 1)) & 255;
    }
    return;
  }
  const head = Math.min(channels, stride);
  for (let x = 0; x < head; x += 1) {
    raw[row + x] = (raw[row + x]! + (raw[prev + x]! >> 1)) & 255;
  }
  for (let x = channels; x < stride; x += 1) {
    raw[row + x] = (raw[row + x]! + ((raw[row + x - channels]! + raw[prev + x]!) >> 1)) & 255;
  }
}

function unfilterPaeth(
  raw: Buffer,
  row: number,
  prev: number,
  stride: number,
  channels: number,
): void {
  if (prev < 0) {
    // When b = 0 and c = 0, paeth(a, 0, 0) === a.
    unfilterSub(raw, row, stride, channels);
    return;
  }
  const head = Math.min(channels, stride);
  for (let x = 0; x < head; x += 1) {
    // When a = 0 and c = 0, paeth(0, b, 0) === b.
    raw[row + x] = (raw[row + x]! + raw[prev + x]!) & 255;
  }
  for (let x = channels; x < stride; x += 1) {
    const a = raw[row + x - channels]!;
    const b = raw[prev + x]!;
    const c = raw[prev + x - channels]!;
    raw[row + x] = (raw[row + x]! + paeth(a, b, c)) & 255;
  }
}

/**
 * Undo the PNG filter of one scanline in place. `row` is the offset of its first
 * sample, right after the filter byte. Returns false for an unknown filter.
 */
export function unfilterPngRow(
  raw: Buffer,
  row: number,
  stride: number,
  channels: number,
  hasPrev: boolean,
): boolean {
  const prev = hasPrev ? row - stride - 1 : -1;
  const filter = raw[row - 1]!;
  if (filter === 0) return true;
  if (filter === 1) {
    unfilterSub(raw, row, stride, channels);
  } else if (filter === 2) {
    if (hasPrev) unfilterUp(raw, row, prev, stride);
  } else if (filter === 3) {
    unfilterAverage(raw, row, prev, stride, channels);
  } else if (filter === 4) {
    unfilterPaeth(raw, row, prev, stride, channels);
  } else {
    return false;
  }
  return true;
}

function unfilter(raw: Buffer, stride: number, height: number, channels: number): Buffer {
  for (let y = 0; y < height; y += 1) {
    if (!unfilterPngRow(raw, y * (stride + 1) + 1, stride, channels, y > 0)) {
      throw new Error("Unsupported PNG row filter");
    }
  }
  return raw;
}

interface PngLayout {
  width: number;
  height: number;
  depth: number;
  color: number;
  samples: number;
  palette?: Buffer;
  transparent?: Buffer;
}
interface PngPass {
  x: number;
  y: number;
  dx: number;
  dy: number;
  width: number;
  height: number;
  stride: number;
}

function pngPasses(layout: PngLayout, interlaced: boolean): PngPass[] {
  const steps = interlaced
    ? [
        [0, 0, 8, 8],
        [4, 0, 8, 8],
        [0, 4, 4, 8],
        [2, 0, 4, 4],
        [0, 2, 2, 4],
        [1, 0, 2, 2],
        [0, 1, 1, 2],
      ]
    : [[0, 0, 1, 1]];
  return steps
    .map(([x, y, dx, dy]) => {
      const width = Math.max(0, Math.ceil((layout.width - x!) / dx!));
      const height = Math.max(0, Math.ceil((layout.height - y!) / dy!));
      return {
        x: x!,
        y: y!,
        dx: dx!,
        dy: dy!,
        width,
        height,
        stride: Math.ceil((width * layout.samples * layout.depth) / 8),
      };
    })
    .filter((pass) => pass.width > 0 && pass.height > 0);
}

function sample(row: Buffer, index: number, depth: number): number {
  if (depth === 16) {
    return row.readUInt16BE(index * 2);
  }
  if (depth === 8) {
    return row[index]!;
  }
  const bit = index * depth;
  return (row[Math.floor(bit / 8)]! >> (8 - depth - (bit % 8))) & ((1 << depth) - 1);
}

/** Expand a palette once, then copy one native word per pixel, including Adam7 passes. */
function decodeIndexed(raw: Buffer, pass: PngPass, layout: PngLayout, pixels: Buffer): void {
  const palette = layout.palette;
  if (!palette || palette.length % 3 !== 0 || palette.length > 768) {
    throw new Error("Invalid PNG palette");
  }
  const colors = new Uint32Array(palette.length / 3);
  const rgba = new Uint8Array(colors.buffer);
  for (let i = 0; i < colors.length; i += 1) {
    rgba[i * 4] = palette[i * 3]!;
    rgba[i * 4 + 1] = palette[i * 3 + 1]!;
    rgba[i * 4 + 2] = palette[i * 3 + 2]!;
    rgba[i * 4 + 3] = layout.transparent?.[i] ?? 255;
  }
  const output = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length / 4);
  for (let y = 0; y < pass.height; y += 1) {
    const row = raw.subarray(y * (pass.stride + 1) + 1, (y + 1) * (pass.stride + 1));
    let dest = (pass.y + y * pass.dy) * layout.width + pass.x;
    for (let x = 0; x < pass.width; x += 1, dest += pass.dx) {
      const index = layout.depth === 8 ? row[x]! : sample(row, x, layout.depth);
      if (index >= colors.length) throw new Error("PNG palette index out of range");
      output[dest] = colors[index]!;
    }
  }
}

// Compare tRNS against the original samples, before rounding them to bytes.
function writePixel(
  row: Buffer, start: number, layout: PngLayout, pixels: Buffer, dest: number,
): void {
  const { depth, color, transparent } = layout;
  const gray = color === 0 || color === 4;
  const r = sample(row, start, depth);
  const g = gray ? r : sample(row, start + 1, depth);
  const b = gray ? r : sample(row, start + 2, depth);
  const max = (1 << depth) - 1;
  pixels[dest] = Math.round((r * 255) / max);
  pixels[dest + 1] = Math.round((g * 255) / max);
  pixels[dest + 2] = Math.round((b * 255) / max);
  if (color === 4 || color === 6) {
    const alpha = sample(row, start + layout.samples - 1, depth);
    pixels[dest + 3] = Math.round((alpha * 255) / max);
    return;
  }
  pixels[dest + 3] = 255;
  if (transparent?.length !== (gray ? 2 : 6)) return;
  if (r !== transparent.readUInt16BE(0)) return;
  if (gray || (g === transparent.readUInt16BE(2) && b === transparent.readUInt16BE(4))) {
    pixels[dest + 3] = 0;
  }
}

function decodePass(raw: Buffer, pass: PngPass, layout: PngLayout, pixels: Buffer): void {
  const bpp = Math.max(1, Math.ceil((layout.samples * layout.depth) / 8));
  const decoded = unfilter(raw, pass.stride, pass.height, bpp);
  if (layout.color === 3) return decodeIndexed(decoded, pass, layout, pixels);
  for (let y = 0; y < pass.height; y += 1) {
    const row = decoded.subarray(y * (pass.stride + 1) + 1, (y + 1) * (pass.stride + 1));
    for (let x = 0; x < pass.width; x += 1) {
      const index = ((pass.y + y * pass.dy) * layout.width + pass.x + x * pass.dx) * 4;
      writePixel(row, x * layout.samples, layout, pixels, index);
    }
  }
}

/** Copy common capture rows directly; RGB transparency compares unscaled bytes. */
function decodeRgb8(raw: Buffer, layout: PngLayout, pixels: Buffer): void {
  const channels = layout.samples;
  const stride = layout.width * channels;
  unfilter(raw, stride, layout.height, channels);
  const transparency = layout.transparent;
  const transparentRgb =
    layout.color === 2 && transparency?.length === 6
      ? [transparency.readUInt16BE(0), transparency.readUInt16BE(2), transparency.readUInt16BE(4)]
      : undefined;
  const tr = transparentRgb?.[0];
  const tg = transparentRgb?.[1];
  const tb = transparentRgb?.[2];
  for (let y = 0; y < layout.height; y += 1) {
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const output = y * layout.width * 4;
    if (channels === 4) {
      row.copy(pixels, output);
      continue;
    }
    for (let x = 0; x < layout.width; x += 1) {
      const source = x * 3;
      const target = output + x * 4;
      const r = row[source]!;
      const g = row[source + 1]!;
      const b = row[source + 2]!;
      pixels[target] = r;
      pixels[target + 1] = g;
      pixels[target + 2] = b;
      pixels[target + 3] = tr !== undefined && r === tr && g === tg && b === tb ? 0 : 255;
    }
  }
}

function canCopyRgb8(layout: PngLayout, interlaced: boolean): boolean {
  return !interlaced && layout.depth === 8 && (layout.color === 2 || layout.color === 6);
}

/** Decode all PNG colour depths and Adam7 passes into bounded RGBA8 buffers. */
export function decodePng(bytes: Buffer): PngRaster {
  if (bytes.length > MAX_SHARE_IMAGE_BYTES) {
    throw new Error("PNG exceeds compressed byte cap");
  }
  if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE) || bytes.length < 33) {
    throw new Error("Invalid PNG");
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  assertRasterSize(width, height);
  const layout = readPngScanlines(bytes, 9 * MAX_RASTER_PIXELS);
  if (!layout) throw new Error("Invalid PNG");
  const { raw, interlaced } = layout;
  const pixels = Buffer.alloc(width * height * 4);
  if (canCopyRgb8(layout, interlaced)) {
    decodeRgb8(raw, layout, pixels);
    return { width, height, pixels };
  }
  let offset = 0;
  for (const pass of pngPasses(layout, interlaced)) {
    const end = offset + pass.height * (pass.stride + 1);
    decodePass(raw.subarray(offset, end), pass, layout, pixels);
    offset = end;
  }
  return { width, height, pixels };
}

function chunk(type: string, data: Buffer): Buffer {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(type, 4, 4, "ascii");
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)) >>> 0, result.length - 4);
  return result;
}

/** Deterministic RGBA encoding, with filter zero and a fixed zlib level. */
export function encodePng(raster: PngRaster): Buffer {
  const { width, height, pixels } = raster;
  assertRasterSize(width, height);
  if (pixels.length !== width * height * 4) {
    throw new Error("Invalid raster buffer length");
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y += 1) {
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

type Geometry = {
  bounds: [number, number, number, number];
  distance: (x: number, y: number) => number;
  distanceBound?: (x: number, y: number) => number;
};
const dashOn = (length: number) => {
  const period = GLYPH_DASH[0] + GLYPH_DASH[1];
  return ((length % period) + period) % period < GLYPH_DASH[0];
};

function segment(
  from: GlyphPoint,
  to: GlyphPoint,
  x: number,
  y: number,
): {
  distance: number;
  along: number;
  projection: number;
  length: number;
} {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy);
  const projection = length === 0 ? 0 : ((x - from.x) * dx + (y - from.y) * dy) / length;
  const along = Math.max(0, Math.min(length, projection));
  return {
    distance: Math.hypot(
      x - from.x - (length === 0 ? 0 : (dx * along) / length),
      y - from.y - (length === 0 ? 0 : (dy * along) / length),
    ),
    along,
    projection,
    length,
  };
}

function strokes(points: GlyphPoint[], dashed: boolean, butt = dashed): Geometry {
  return {
    bounds: [
      Math.min(...points.map((p) => p.x)),
      Math.min(...points.map((p) => p.y)),
      Math.max(...points.map((p) => p.x)),
      Math.max(...points.map((p) => p.y)),
    ],
    distanceBound: (x, y) =>
      Math.min(
        ...points
          .slice(1)
          .map((to, i) => segment(points[i]!, to, x, y).distance - GLYPH_STROKE_WIDTH / 2),
      ),
    distance: (x, y) => {
      let best = Infinity;
      let offset = 0;
      for (let i = 1; i < points.length; i += 1) {
        const from = points[i - 1]!;
        const to = points[i]!;
        const hit = segment(from, to, x, y);
        const within =
          !butt || (hit.length > 0 && hit.projection >= 0 && hit.projection <= hit.length);
        if (within && (!dashed || dashOn(offset + hit.along))) {
          best = Math.min(best, hit.distance - GLYPH_STROKE_WIDTH / 2);
        }
        offset += Math.hypot(to.x - from.x, to.y - from.y);
      }
      return best;
    },
  };
}

/** Rectangles use miter joins; only uninterrupted dashes join at a corner. */
function box(
  part: Extract<
    GlyphPart,
    {
      shape: "box";
    }
  >,
): Geometry {
  const { x, y, width: w, height: h, dashed } = part;
  const points = [
    { x, y },
    { x: x + w, y },
    { x: x + w, y: y + h },
    { x, y: y + h },
    { x, y },
  ];
  const edges = strokes(points, dashed, true);
  const perimeter = 2 * (w + h);
  const phases = [0, w, w + h, 2 * w + h];
  const corners = points
    .slice(0, 4)
    .map((point, index) => ({ point, index }))
    .filter(({ index: i }) => {
      const before = i === 0 ? perimeter : phases[i]!;
      return !dashed || (dashOn(before - 1e-7) && dashOn(phases[i]! + 1e-7));
    });
  return {
    bounds: edges.bounds,
    distanceBound: (px, py) =>
      Math.min(
        edges.distanceBound!(px, py),
        ...points
          .slice(0, 4)
          .map((p) => Math.max(Math.abs(px - p.x), Math.abs(py - p.y)) - GLYPH_STROKE_WIDTH / 2),
      ),
    distance: (px, py) =>
      Math.min(
        edges.distance(px, py),
        ...corners.map(({ point: p, index }) => {
          const outsideX = index === 0 || index === 3 ? px < p.x : px > p.x;
          const outsideY = index < 2 ? py < p.y : py > p.y;
          return outsideX && outsideY
            ? Math.max(Math.abs(px - p.x), Math.abs(py - p.y)) - GLYPH_STROKE_WIDTH / 2
            : Infinity;
        }),
      ),
  };
}

function arrow(
  part: Extract<
    GlyphPart,
    {
      shape: "arrow";
    }
  >,
): Geometry {
  const length = Math.hypot(part.dx, part.dy);
  const ux = part.dx / length;
  const uy = part.dy / length;
  const tip = { x: part.at.x + ux * part.offset, y: part.at.y + uy * part.offset };
  const base = { x: tip.x - ux * part.size, y: tip.y - uy * part.size };
  const left = { x: base.x - (uy * part.size) / 2, y: base.y + (ux * part.size) / 2 };
  const right = { x: base.x + (uy * part.size) / 2, y: base.y - (ux * part.size) / 2 };
  const points = [tip, left, right, tip];
  return {
    bounds: strokes(points, false).bounds,
    distance: (x, y) => {
      const localX = (x - base.x) * ux + (y - base.y) * uy;
      const localY = -(x - base.x) * uy + (y - base.y) * ux;
      const inside =
        localX >= 0 && localX <= part.size && Math.abs(localY) <= (part.size - localX) / 2;
      const distance = Math.min(
        ...points.slice(1).map((p, i) => segment(points[i]!, p, x, y).distance),
      );
      return inside ? -distance : distance;
    },
  };
}

function geometry(part: GlyphPart): Geometry {
  if (part.shape === "ring" || part.shape === "dot") {
    const { at, radius } = part;
    return {
      bounds: [at.x - radius, at.y - radius, at.x + radius, at.y + radius],
      distanceBound: (x, y) =>
        part.shape === "dot"
          ? Math.hypot(x - at.x, y - at.y) - radius
          : Math.abs(Math.hypot(x - at.x, y - at.y) - radius) - GLYPH_STROKE_WIDTH / 2,
      distance: (x, y) => {
        const dx = x - at.x;
        const dy = y - at.y;
        if (part.shape === "dot") {
          return Math.hypot(dx, dy) - radius;
        }
        const angle = (Math.atan2(dy, dx) + Math.PI * 2) % (Math.PI * 2);
        return part.dashed && !dashOn(angle * radius)
          ? Infinity
          : Math.abs(Math.hypot(dx, dy) - radius) - GLYPH_STROKE_WIDTH / 2;
      },
    };
  }
  if (part.shape === "line") {
    return strokes([part.from, part.to], part.dashed);
  }
  if (part.shape === "arrow") {
    return arrow(part);
  }
  if (part.shape === "box") {
    return box(part);
  }
  const { at, size } = part;
  const top = at.y - size / 2;
  const bottom = at.y + size / 2;
  const cap = size / 4;
  const pieces = [
    strokes(
      [
        { x: at.x, y: top },
        { x: at.x, y: bottom },
      ],
      false,
    ),
    strokes(
      [
        { x: at.x - cap, y: top },
        { x: at.x + cap, y: top },
      ],
      false,
    ),
    strokes(
      [
        { x: at.x - cap, y: bottom },
        { x: at.x + cap, y: bottom },
      ],
      false,
    ),
  ];
  return {
    bounds: [at.x - cap, top, at.x + cap, bottom],
    distance: (x, y) => Math.min(...pieces.map((p) => p.distance(x, y))),
  };
}

function blend(pixels: Buffer, index: number, color: number[], coverage: number): void {
  const sourceAlpha = coverage / 16;
  const destAlpha = pixels[index + 3]! / 255;
  const alpha = sourceAlpha + destAlpha * (1 - sourceAlpha);
  for (let c = 0; c < 3; c += 1) {
    pixels[index + c] = Math.round(
      (color[c]! * sourceAlpha + pixels[index + c]! * destAlpha * (1 - sourceAlpha)) / alpha,
    );
  }
  pixels[index + 3] = Math.round(alpha * 255);
}

function drawLayer(raster: PngRaster, shape: Geometry, color: string, expansion: number): void {
  const rgb = [1, 3, 5].map((i) => Number.parseInt(color.slice(i, i + 2), 16));
  const [left, top, right, bottom] = shape.bounds;
  const margin = GLYPH_HALO_WIDTH;
  for (
    let y = Math.max(0, Math.floor(top - margin));
    y < Math.min(raster.height, Math.ceil(bottom + margin));
    y += 1
  ) {
    for (
      let x = Math.max(0, Math.floor(left - margin));
      x < Math.min(raster.width, Math.ceil(right + margin));
      x += 1
    ) {
      // Dash gaps are discontinuous. Use the continuous stroke as a lower bound.
      const bound = shape.distanceBound ?? shape.distance;
      if (bound(x + 0.5, y + 0.5) > expansion + 1) {
        continue;
      }
      const coverage = sampleCoverage(shape, x, y, expansion);
      if (coverage > 0) {
        blend(raster.pixels, (y * raster.width + x) * 4, rgb, coverage);
      }
    }
  }
}

function sampleCoverage(shape: Geometry, x: number, y: number, expansion: number): number {
  let coverage = 0;
  for (let sy = 0; sy < 4; sy += 1) {
    for (let sx = 0; sx < 4; sx += 1) {
      if (shape.distance(x + (sx + 0.5) / 4, y + (sy + 0.5) / 4) <= expansion) {
        coverage += 1;
      }
    }
  }
  return coverage;
}

/** Four-by-four coverage sampling. Labels are deliberately excluded. */
export function drawPointerGlyph(raster: PngRaster, glyph: PointerGlyph): void {
  assertRasterSize(raster.width, raster.height);
  if (glyph.width !== raster.width || glyph.height !== raster.height) {
    throw new Error("Glyph size differs from PNG size");
  }
  for (const part of glyph.parts) {
    const shape = geometry(part);
    drawLayer(raster, shape, GLYPH_HALO_COLOR, (GLYPH_HALO_WIDTH - GLYPH_STROKE_WIDTH) / 2);
    drawLayer(raster, shape, GLYPH_COLOR, 0);
  }
}
