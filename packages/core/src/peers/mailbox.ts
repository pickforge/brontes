import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { EnvLike } from "../paths.js";
import { FrameReader, isMessageId, isPlainName, MAX_FILES, MAX_MESSAGE_BYTES, MAX_TEXT, parseMessage, type PeerMessage } from "./frame.js";
import { isSecretName } from "./secrets.js";
import { peersDir, writeJson, type PeerRef } from "./store.js";

const KEEP_FREE_BYTES = 1024 ** 3;
const OUTBOX_DAYS = 7;
const POLL_MS = 500;

export interface ReceivedMessage extends Omit<PeerMessage, "files"> {
  from: PeerRef;
  receivedAt: string;
  read: boolean;
  files: { name: string; size: number; path: string }[];
}

export interface OutgoingMessage {
  message: PeerMessage;
  dir: string;
  paths: string[];
}

export interface OutgoingInput {
  text?: string;
  files?: string[];
  replyTo?: string;
}

async function staging(env: EnvLike): Promise<string> {
  const parent = path.join(peersDir(env), "incoming");
  await fs.promises.mkdir(parent, { recursive: true, mode: 0o700 });
  return fs.promises.mkdtemp(path.join(parent, "part-"));
}

export async function requireSpace(dir: string, bytes: number): Promise<void> {
  const { bavail, bsize } = await fs.promises.statfs(dir);
  if (bavail * bsize < bytes + KEEP_FREE_BYTES) throw new Error("Not enough free space");
}

// --- Outbox ---

function outboxDir(peer: string, env: EnvLike): string {
  return path.join(peersDir(env), "outbox", peer);
}

/** Copies the file while it takes the checksum, so a later change on disk does not matter. */
async function copyOut(source: string, target: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash("sha256");
  let size = 0;
  async function* measured(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    for await (const chunk of chunks) {
      hash.update(chunk);
      size += chunk.length;
      if (size > MAX_MESSAGE_BYTES) throw new Error("Files are too large for one message");
      yield chunk;
    }
  }
  await fs.promises.writeFile(target, measured(fs.createReadStream(source) as AsyncIterable<Buffer>), { flag: "wx", mode: 0o600 });
  return { size, sha256: hash.digest("hex") };
}

export async function requireSendable(raw: string): Promise<{ file: string; name: string; size: number }> {
  const file = await fs.promises.realpath(raw);
  const stat = await fs.promises.stat(file);
  const name = path.basename(raw);
  if (!stat.isFile()) throw new Error(`${raw} is not a file. Pack a folder first`);
  if (!isPlainName(name)) throw new Error(`${name} cannot be sent under this name`);
  if ([name, ...file.split(path.sep)].some(isSecretName)) throw new Error(`${raw} looks like a key or a login and stays here`);
  return { file, name, size: stat.size };
}

/** Everything goes through the outbox, so a machine that is off gets it later. */
export async function queueMessage(peer: PeerRef, input: OutgoingInput, env: EnvLike = process.env): Promise<OutgoingMessage> {
  const text = input.text ?? "";
  const sources = await Promise.all((input.files ?? []).map(requireSendable));
  if (text === "" && sources.length === 0) throw new Error("Nothing to send: pass a text or a file");
  if (Buffer.byteLength(text) > MAX_TEXT) throw new Error("The text is longer than 64 KB. Send it as a file");
  if (sources.length > MAX_FILES) throw new Error(`At most ${MAX_FILES} files in one message`);
  const dir = await staging(env);
  try {
    await requireSpace(dir, sources.reduce((sum, { size }) => sum + size, 0));
    const files: PeerMessage["files"] = [];
    for (const [index, { file, name }] of sources.entries()) files.push({ name, ...(await copyOut(file, path.join(dir, String(index)))) });
    const message = parseMessage(JSON.stringify({
      id: randomUUID(), text, files, sentAt: new Date().toISOString(), ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }),
    }));
    await writeJson(path.join(dir, "message.json"), message);
    const target = path.join(outboxDir(peer.id, env), message.id);
    await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.promises.rename(dir, target);
    return outgoing(target, message);
  } catch (error) {
    await fs.promises.rm(dir, { recursive: true, force: true });
    throw error;
  }
}

function outgoing(dir: string, message: PeerMessage): OutgoingMessage {
  return { message, dir, paths: message.files.map((_, index) => path.join(dir, String(index))) };
}

/** Oldest first. A message that nobody collected for a week is dropped. */
export async function pendingMessages(peer: string, env: EnvLike = process.env): Promise<OutgoingMessage[]> {
  const names = await fs.promises.readdir(outboxDir(peer, env)).catch(() => []);
  const all = await Promise.all(names.filter(isMessageId).map(async (id) => {
    const dir = path.join(outboxDir(peer, env), id);
    const raw = await fs.promises.readFile(path.join(dir, "message.json"), "utf8").catch(() => undefined);
    if (raw === undefined) return undefined;
    const message = parseMessage(raw);
    if (Date.now() - Date.parse(message.sentAt) <= OUTBOX_DAYS * 86_400_000) return outgoing(dir, message);
    await fs.promises.rm(dir, { recursive: true, force: true });
    return undefined;
  }));
  return all.filter((item) => item !== undefined).sort((a, b) => a.message.sentAt.localeCompare(b.message.sentAt));
}

export async function dropPending(peer: string, id: string, env: EnvLike = process.env): Promise<void> {
  if (isMessageId(id)) await fs.promises.rm(path.join(outboxDir(peer, env), id), { recursive: true, force: true });
}

// --- Inbox ---

function inboxFile(id: string, env: EnvLike): string {
  return path.join(peersDir(env), "inbox", `${id}.json`);
}

/** Saves one message with its files, or nothing. The same message twice counts once. */
export async function receiveMessage(from: PeerRef, reader: FrameReader, env: EnvLike = process.env): Promise<PeerMessage> {
  const message = await reader.message();
  const dir = await staging(env);
  try {
    await requireSpace(dir, message.files.reduce((sum, { size }) => sum + size, 0));
    for (const file of message.files) await reader.saveFile(path.join(dir, file.name), file);
    const target = path.join(peersDir(env), "received", message.id);
    await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    if (await fs.promises.access(inboxFile(message.id, env)).then(() => true, () => false)) return message;
    // Two copies can arrive at once. The folder decides which one counts.
    try {
      await fs.promises.rename(dir, target);
    } catch (error) {
      if (!["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    const received: ReceivedMessage = {
      ...message, from, receivedAt: new Date().toISOString(), read: false,
      files: message.files.map(({ name, size }) => ({ name, size, path: path.join(target, name) })),
    };
    await writeJson(inboxFile(message.id, env), received);
    return message;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

export interface InboxQuery {
  /** Only answers to this message, also when another agent here read them. */
  replyTo?: string;
  /** Read ones too, newest 50. */
  all?: boolean;
  waitMs?: number;
}

export async function readInbox(query: InboxQuery = {}, env: EnvLike = process.env, signal?: AbortSignal): Promise<ReceivedMessage[]> {
  const end = Date.now() + (query.waitMs ?? 0);
  while (true) {
    const found = await matching(query, env);
    if (found.length > 0 || Date.now() >= end) {
      for (const message of found) if (!message.read) await writeJson(inboxFile(message.id, env), { ...message, read: true });
      return found;
    }
    await sleep(POLL_MS, undefined, { signal });
  }
}

async function matching({ replyTo, all }: InboxQuery, env: EnvLike): Promise<ReceivedMessage[]> {
  const dir = path.join(peersDir(env), "inbox");
  const names = (await fs.promises.readdir(dir).catch(() => [])).filter((name) => isMessageId(name.replace(/\.json$/, "")));
  const messages = await Promise.all(names.map(async (name) => JSON.parse(await fs.promises.readFile(path.join(dir, name), "utf8")) as ReceivedMessage));
  return messages
    .filter((message) => replyTo === undefined ? all === true || !message.read : message.replyTo === replyTo)
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
    .slice(-50);
}
