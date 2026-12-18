import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal });
}

export function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Read a file in a browser profile without following a symlink. The profile is
 * writable from inside the sandbox, so any entry may be a planted link.
 * Returns undefined when the file is missing; refuses anything but a regular file.
 */
export function readProfileFile(dir: string, name: string): string | undefined {
  const file = path.join(dir, name);
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") throw new Error(`Refusing symlinked profile file: ${file}`);
    throw error;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Refusing non-regular profile file: ${file}`);
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Replace a file in a browser profile through a fresh temp file and rename.
 * `O_EXCL | O_NOFOLLOW` never opens a planted link, and rename replaces a link
 * at the target instead of writing through it.
 */
export function writeProfileFile(dir: string, name: string, content: string): void {
  const temp = path.join(dir, `.${name}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(
    temp,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fs.writeFileSync(fd, content);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, path.join(dir, name));
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}
