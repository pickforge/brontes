import fs from "node:fs";
import { inflateSync } from "node:zlib";
import type { DirHandle } from "@pickforge/lab-core";
import { CURSOR_PIXELS, CURSOR_SHAPES, CURSOR_SIZE } from "./cursor-images.js";

/** The theme name that session apps load. */
export const CURSOR_THEME = "pickforge-brontes";
export { CURSOR_SIZE };
const NOMINAL_SIZE = 24;

/** The CSS name of a shape, such as "default" or "pointer". */
export type CursorShape = (typeof CURSOR_SHAPES)[number]["names"][0];

let decoded: Buffer | undefined;

function shapeIndex(shape: CursorShape): number {
  return CURSOR_SHAPES.findIndex((entry) => entry.names[0] === shape);
}

/** The hotspot in image pixels. */
export function cursorHotspot(shape: CursorShape): number {
  return CURSOR_SHAPES[shapeIndex(shape)]!.hotspot;
}

/**
 * The shape as CURSOR_SIZE² premultiplied ARGB pixels, row by row.
 * crates/pickforge-cursor paints them and marks each image with its shape.
 */
export function cursorPixels(shape: CursorShape): Uint32Array {
  decoded ??= inflateSync(Buffer.from(CURSOR_PIXELS, "base64"));
  const length = CURSOR_SIZE * CURSOR_SIZE;
  const start = shapeIndex(shape) * length * 4;
  return Uint32Array.from({ length }, (_, i) => decoded!.readUInt32LE(start + i * 4));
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
      for (const { names } of CURSOR_SHAPES) {
        const file = xcursorFile(names[0]);
        for (const name of names) await writeChild(cursors, name, file, true);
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
