import fs from "node:fs";
import type { DirHandle } from "@pickforge/lab-core";

/** The theme name that session apps load. */
export const CURSOR_THEME = "pickforge-brontes";
/** Every cursor image is this square, in logical pixels. */
export const CURSOR_SIZE = 56;
const NOMINAL_SIZE = 24;

export type CursorShape =
  | "arrow" | "text" | "link" | "busy" | "grab" | "grabbing" | "blocked" | "crosshair";

type Prim = { line: readonly [number, number, number, number] } |
  { arc: readonly [cx: number, cy: number, r: number, start: number, sweep: number] };
type Part = "kite" | { prims: readonly Prim[]; width: number };

const TURN = 2 * Math.PI;
const line = (x1: number, y1: number, x2: number, y2: number): Prim => ({ line: [x1, y1, x2, y2] });
const ring = (cx: number, cy: number, r: number): Prim => ({ arc: [cx, cy, r, 0, TURN] });
const dot = (x: number, y: number): Prim => line(x, y, x, y);

// Seals sit at the kite's tail around (20.5, 21.5). The viewer draws the same
// geometry in crates/pickforge-viewer/src/ui/cursor.rs; keep both in step.
const SHAPES: Record<CursorShape, { id: number; centered: boolean; parts: readonly Part[] }> = {
  arrow: { id: 0, centered: false, parts: ["kite"] },
  text: { id: 1, centered: true, parts: [{ width: 1.6, prims: [line(12, 4, 12, 20), line(9.4, 4, 14.6, 4), line(9.4, 20, 14.6, 20)] }] },
  link: { id: 2, centered: false, parts: ["kite", { width: 1.4, prims: [ring(20.5, 21.5, 2.4)] }] },
  busy: { id: 3, centered: false, parts: ["kite", { width: 1.4, prims: [{ arc: [20.5, 21.5, 3, -Math.PI / 2, TURN * 0.75] }] }] },
  grab: { id: 4, centered: false, parts: ["kite", { width: 1.8, prims: [dot(19, 20), dot(22, 20), dot(19, 23), dot(22, 23)] }] },
  grabbing: { id: 5, centered: false, parts: ["kite", { width: 1.5, prims: [dot(19.6, 20.6), dot(21.4, 20.6), dot(19.6, 22.4), dot(21.4, 22.4)] }] },
  blocked: { id: 6, centered: false, parts: ["kite", { width: 1.4, prims: [ring(20.5, 21.5, 3), line(18.4, 19.4, 22.6, 23.6)] }] },
  crosshair: { id: 7, centered: true, parts: [{ width: 1.4, prims: [line(12, 2.5, 12, 9), line(12, 15, 12, 21.5), line(2.5, 12, 9, 12), line(15, 12, 21.5, 12)] }] },
};

/** X cursor names, from the freedesktop list and the legacy core names. */
const NAMES: Record<CursorShape, readonly string[]> = {
  arrow: ["default", "left_ptr", "arrow", "top_left_arrow"],
  text: ["text", "xterm", "ibeam"],
  link: ["pointer", "hand", "hand1", "hand2", "pointing_hand"],
  busy: ["wait", "watch", "progress", "left_ptr_watch"],
  grab: ["grab", "openhand", "move", "fleur", "all-scroll"],
  grabbing: ["grabbing", "closedhand", "dnd-move"],
  blocked: ["not-allowed", "no-drop", "crossed_circle", "forbidden", "dnd-no-drop"],
  crosshair: ["crosshair", "cross", "tcross"],
};

/** The hotspot in image pixels. */
export function cursorHotspot(shape: CursorShape): number {
  return SHAPES[shape].centered ? CURSOR_SIZE / 2 : 12;
}

// The rounded kite, dilated with a round 3 px nib.
function kiteDistance(x: number, y: number): number {
  let d = Infinity;
  let inside = false;
  let a = 6;
  let b = 19;
  for (const [p, q] of [[3, 3], [18, 11], [10, 13], [6, 19]] as const) {
    const dx = p - a;
    const dy = q - b;
    const u = x - a;
    const v = y - b;
    const t = Math.max(0, Math.min(1, (u * dx + v * dy) / (dx * dx + dy * dy)));
    d = Math.min(d, Math.hypot(u - t * dx, v - t * dy));
    if ((b > y) !== (q > y) && u < v * dx / dy) inside = !inside;
    a = p;
    b = q;
  }
  return (inside ? -d : d) - 3;
}

function primDistance(prim: Prim, x: number, y: number): number {
  if ("line" in prim) {
    const [x1, y1, x2, y2] = prim.line;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = dx * dx + dy * dy;
    const t = len === 0 ? 0 : Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / len));
    return Math.hypot(x - x1 - t * dx, y - y1 - t * dy);
  }
  const [cx, cy, r, start, sweep] = prim.arc;
  const angle = Math.atan2(y - cy, x - cx);
  const offset = ((angle - start) % TURN + TURN) % TURN;
  if (offset <= sweep) return Math.abs(Math.hypot(x - cx, y - cy) - r);
  const end = start + sweep;
  return Math.min(
    Math.hypot(x - cx - r * Math.cos(start), y - cy - r * Math.sin(start)),
    Math.hypot(x - cx - r * Math.cos(end), y - cy - r * Math.sin(end)),
  );
}

/** Distance to the part's outer edge, and the rim width inside it. */
function partDistance(part: Part, x: number, y: number): [number, number] {
  if (part === "kite") return [kiteDistance(x, y), 2.6];
  const d = Math.min(...part.prims.map((prim) => primDistance(prim, x, y)));
  return [d - part.width / 2 - 2.1, 2.1];
}

const clamp = (v: number) => Math.min(1, Math.max(0, v));

/** Premultiplied ARGB at a shape-space point: obsidian core, marble rim, soft shadow. */
function shapePixel(parts: readonly Part[], x: number, y: number): number {
  const shadowD = Math.min(...parts.map((part) => partDistance(part, x, y - 4)[0]));
  let a = 0.36 * Math.max(0, 1 - Math.max(0, shadowD) / 9) ** 2;
  let r = 10 * a;
  let g = 10 * a;
  let b = 11 * a;
  const over = (alpha: number, [cr, cg, cb]: readonly number[]) => {
    r = cr! * alpha + r * (1 - alpha);
    g = cg! * alpha + g * (1 - alpha);
    b = cb! * alpha + b * (1 - alpha);
    a = alpha + a * (1 - alpha);
  };
  for (const part of parts) {
    const [d, rim] = partDistance(part, x, y);
    over(clamp(0.5 - d), [233, 230, 223]);
    over(clamp(0.5 - d - rim), [10, 10, 11]);
  }
  return ((Math.round(a * 255) << 24) | (Math.round(r) << 16) | (Math.round(g) << 8) | Math.round(b)) >>> 0;
}

// Two nearly clear pixels tell the viewer which shape the session shows.
// Chrome does not name its cursors, so the image carries the shape.
const MARK = 0x0300_0000;

/** The shape as CURSOR_SIZE² premultiplied ARGB pixels, row by row. */
export function cursorPixels(shape: CursorShape): Uint32Array {
  const { id, centered, parts } = SHAPES[shape];
  const hot = cursorHotspot(shape);
  const origin = centered ? hot - 12 : hot - 1.5;
  const pixels = new Uint32Array(CURSOR_SIZE * CURSOR_SIZE);
  for (let i = 0; i < pixels.length; i++) {
    pixels[i] = shapePixel(parts, i % CURSOR_SIZE - origin, Math.floor(i / CURSOR_SIZE) - origin);
  }
  pixels[CURSOR_SIZE + 1] = MARK;
  pixels[CURSOR_SIZE + 2] = ((id + 1) << 24) >>> 0;
  return pixels;
}

/** One Xcursor file with a single image. */
function xcursorFile(shape: CursorShape): Buffer {
  const pixels = cursorPixels(shape);
  const hot = cursorHotspot(shape);
  const out = Buffer.alloc(16 + 12 + 36 + pixels.length * 4);
  out.write("Xcur", 0, "latin1");
  out.writeUInt32LE(16, 4);
  out.writeUInt32LE(0x10000, 8);
  out.writeUInt32LE(1, 12);
  out.writeUInt32LE(0xfffd0002, 16);
  out.writeUInt32LE(NOMINAL_SIZE, 20);
  out.writeUInt32LE(28, 24);
  const header = [36, 0xfffd0002, NOMINAL_SIZE, 1, CURSOR_SIZE, CURSOR_SIZE, hot, hot, 0];
  header.forEach((value, i) => out.writeUInt32LE(value, 28 + i * 4));
  pixels.forEach((pixel, i) => out.writeUInt32LE(pixel, 64 + i * 4));
  return out;
}

/** The environment that selects the theme for Xcursor clients. */
export const CURSOR_THEME_ENV = { XCURSOR_THEME: CURSOR_THEME, XCURSOR_SIZE: String(NOMINAL_SIZE) } as const;

/**
 * Install the theme in a session-owned home: `~/.icons` is on the default
 * Xcursor path, and GTK and Chrome read the theme name from GTK settings.
 * `config` is the home's config directory name. Every step goes through the
 * pinned home and refuses symlinks, so an app in the session cannot redirect
 * a reinstall. Never call this for an inherited home. Existing GTK settings
 * stay as they are.
 */
export async function installCursorTheme(home: DirHandle, config: string): Promise<void> {
  await within(home, [".icons", CURSOR_THEME], async (theme) => {
    await writeChild(theme, "index.theme", `[Icon Theme]\nName=${CURSOR_THEME}\n`, true);
    await within(theme, ["cursors"], async (cursors) => {
      for (const shape of Object.keys(SHAPES) as CursorShape[]) {
        const file = xcursorFile(shape);
        for (const name of NAMES[shape]) await writeChild(cursors, name, file, true);
      }
    });
  });
  const settings = `[Settings]\ngtk-cursor-theme-name=${CURSOR_THEME}\ngtk-cursor-theme-size=${NOMINAL_SIZE}\n`;
  for (const version of ["gtk-3.0", "gtk-4.0"]) {
    await within(home, [config, version], (dir) => writeChild(dir, "settings.ini", settings, false));
  }
}

async function within(dir: DirHandle, names: string[], body: (dir: DirHandle) => Promise<void>): Promise<void> {
  const [name, ...rest] = names;
  if (name === undefined) return body(dir);
  const child = await dir.ensureChildDir(name, 0o700);
  try {
    await within(child, rest, body);
  } finally {
    await child.close();
  }
}

/**
 * Create a regular file, never through a symlink or an existing link. With
 * `replace`, an old entry is removed first; otherwise an existing file is kept.
 */
async function writeChild(dir: DirHandle, name: string, data: string | Buffer, replace: boolean): Promise<void> {
  if (replace) await dir.unlinkChild(name);
  const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fs.constants;
  let file;
  try {
    file = await dir.openFile(name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  } catch (error) {
    if (!replace && (error as NodeJS.ErrnoException).code === "EEXIST") return;
    throw error;
  }
  try {
    await file.writeFile(data);
  } finally {
    await file.close();
  }
}
