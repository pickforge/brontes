import { createHash } from "node:crypto";
import fs from "node:fs";
import type { Readable } from "node:stream";

/** One message on the wire: a JSON line, then the bytes of each file in the same order. */
export interface PeerMessage {
  id: string;
  text: string;
  replyTo?: string;
  sentAt: string;
  files: { name: string; size: number; sha256: string }[];
}

export const MAX_TEXT = 64 * 1024;
export const MAX_FILES = 50;
export const MAX_MESSAGE_BYTES = 8 * 1024 ** 3;
const MAX_HEADER_BYTES = 512 * 1024;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function isMessageId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/** Safe as a file name in the inbox: one part, visible, no control characters. */
export function isPlainName(value: unknown): value is string {
  return typeof value === "string" && /^[^./\\\p{Cc}\p{Cf}][^/\\\p{Cc}\p{Cf}]*$/u.test(value) && Buffer.byteLength(value) <= 200;
}

function isText(value: unknown): value is string {
  return typeof value === "string" && Buffer.byteLength(value) <= MAX_TEXT;
}

function isDate(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

type FileEntry = PeerMessage["files"][number];

function isFileEntry(value: unknown): value is FileEntry {
  const { name, size, sha256 } = (value ?? {}) as Partial<FileEntry>;
  return isPlainName(name) && isSize(size) && /^[0-9a-f]{64}$/.test(String(sha256));
}

function isSize(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isFileList(value: unknown): value is FileEntry[] {
  if (!Array.isArray(value) || value.length > MAX_FILES || !value.every(isFileEntry)) return false;
  const names = new Set(value.map(({ name }) => name.toLowerCase()));
  return names.size === value.length && value.reduce((sum, { size }) => sum + size, 0) <= MAX_MESSAGE_BYTES;
}

export function parseMessage(raw: string): PeerMessage {
  const { id, text, replyTo, sentAt, files } = JSON.parse(raw) as Partial<Record<keyof PeerMessage, unknown>>;
  if (!isMessageId(id) || !isText(text) || !isDate(sentAt) || !isFileList(files)) throw new Error("Not a valid message");
  const message = { id, text, sentAt: new Date(sentAt).toISOString(), files: files.map(({ name, size, sha256 }) => ({ name, size, sha256 })) };
  if (replyTo === undefined) return message;
  if (!isMessageId(replyTo)) throw new Error("Not a valid message");
  return { ...message, replyTo };
}

export async function* writeFrame(message: PeerMessage, paths: string[]): AsyncGenerator<Buffer> {
  yield Buffer.from(`${JSON.stringify(message)}\n`);
  for (const [index, file] of paths.entries()) {
    const { size } = message.files[index]!;
    if (size > 0) yield* fs.createReadStream(file, { end: size - 1 }) as AsyncIterable<Buffer>;
  }
}

/** Reads a frame piece by piece, so a large file never sits in memory. */
export class FrameReader {
  private rest: Buffer = Buffer.alloc(0);
  private readonly chunks: AsyncIterator<Buffer>;

  constructor(stream: Readable) {
    this.chunks = (stream as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  }

  private async more(): Promise<Buffer> {
    const next = await this.chunks.next();
    if (next.done === true) throw new Error("The transfer ended early");
    return next.value;
  }

  async message(): Promise<PeerMessage> {
    let line = this.rest;
    while (!line.includes(10)) {
      if (line.length > MAX_HEADER_BYTES) throw new Error("Not a valid message");
      line = Buffer.concat([line, await this.more()]);
    }
    const end = line.indexOf(10);
    this.rest = line.subarray(end + 1);
    return parseMessage(line.subarray(0, end).toString("utf8"));
  }

  async saveFile(target: string, { size, sha256 }: { size: number; sha256: string }): Promise<void> {
    const hash = createHash("sha256");
    const handle = await fs.promises.open(target, "wx", 0o600);
    try {
      for (let left = size; left > 0;) {
        if (this.rest.length === 0) this.rest = await this.more();
        const part = this.rest.subarray(0, left);
        this.rest = this.rest.subarray(part.length);
        hash.update(part);
        await handle.writeFile(part);
        left -= part.length;
      }
    } finally {
      await handle.close();
    }
    if (hash.digest("hex") !== sha256) throw new Error("A file changed on the way");
  }
}
