import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pickforgeHome, type EnvLike } from "../paths.js";
import { FrameReader, isMessageId, isPlainName, MAX_FILES, MAX_MESSAGE_BYTES, MAX_TEXT, parseMessage, type PeerMessage } from "./frame.js";
import { isSecretName } from "./secrets.js";
import { peersDir, writeJson, type PeerRef } from "./store.js";

const KEEP_FREE_BYTES = 1024 ** 3;
const OUTBOX_DAYS = 7;
const POLL_MS = 500;
const INBOX_PAGE = 20;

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
  if (bytes === 0) return; // A text always fits.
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

/** The state folder is closed under any name, but what came from another machine may go on to the next. */
async function isClosedPath(file: string, env: EnvLike): Promise<boolean> {
  const below = async (dir: string): Promise<string | undefined> => {
    const real = await fs.promises.realpath(dir).catch(() => undefined);
    return real !== undefined && file.startsWith(`${real}${path.sep}`) ? file.slice(real.length + 1) : undefined;
  };
  const came = await below(path.join(peersDir(env), "received")) ?? await below(path.join(peersDir(env), "fetched"));
  if (came === undefined && await below(pickforgeHome(env)) !== undefined) return true;
  return (came ?? file).split(path.sep).some(isSecretName);
}

export async function requireSendable(raw: string, env: EnvLike = process.env): Promise<{ file: string; name: string; size: number }> {
  const file = await fs.promises.realpath(raw);
  const stat = await fs.promises.stat(file);
  const name = path.basename(raw);
  if (!stat.isFile()) throw new Error(`${raw} is not a file. Pack a folder first`);
  if (!isPlainName(name)) throw new Error(`${name} cannot be sent under this name`);
  if (await isClosedPath(file, env) || isSecretName(name)) throw new Error(`${raw} looks like a key or a login and stays here`);
  return { file, name, size: stat.size };
}

/** Copies the files first, so what happens to them later does not matter. */
export async function prepareMessage(input: OutgoingInput, env: EnvLike = process.env): Promise<OutgoingMessage> {
  const text = input.text ?? "";
  const sources = await Promise.all((input.files ?? []).map((file) => requireSendable(file, env)));
  requireValid(text, input.replyTo, sources);
  const dir = await staging(env);
  try {
    await requireSpace(dir, sources.reduce((sum, { size }) => sum + size, 0));
    const files: PeerMessage["files"] = [];
    for (const [index, { file, name }] of sources.entries()) files.push({ name, ...(await copyOut(file, path.join(dir, String(index)))) });
    const message = parseMessage(JSON.stringify({ id: randomUUID(), text, replyTo: input.replyTo, files, sentAt: new Date().toISOString() }));
    await writeJson(path.join(dir, "message.json"), message);
    return outgoing(dir, message);
  } catch (error) {
    await fs.promises.rm(dir, { recursive: true, force: true });
    throw error;
  }
}

function requireValid(text: string, replyTo: string | undefined, files: { name: string; size: number }[]): void {
  if (text === "" && files.length === 0) throw new Error("Nothing to send: pass a text or a file");
  if (Buffer.byteLength(text) > MAX_TEXT) throw new Error("The text is longer than 64 KB. Send it as a file");
  if (replyTo !== undefined && !isMessageId(replyTo)) throw new Error("replyTo is not the id of a message");
  if (files.length > MAX_FILES) throw new Error(`At most ${MAX_FILES} files in one message`);
  if (new Set(files.map(({ name }) => name.toLowerCase())).size < files.length) throw new Error("Two files have the same name");
  if (files.reduce((sum, { size }) => sum + size, 0) > MAX_MESSAGE_BYTES) throw new Error("Files are too large for one message");
}

/** Keeps a message for a machine that did not take it now. */
export async function queueMessage(peer: PeerRef, { message, dir }: OutgoingMessage, env: EnvLike = process.env): Promise<OutgoingMessage> {
  const target = path.join(outboxDir(peer.id, env), message.id);
  await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fs.promises.rename(dir, target);
  return outgoing(target, message);
}

const moving = new Set<string>();

/** The service both pushes and hands over. This keeps one message from travelling twice at once. */
export async function moveOnce(id: string, move: () => Promise<void>): Promise<void> {
  if (moving.has(id)) return;
  moving.add(id);
  try {
    await move();
  } finally {
    moving.delete(id);
  }
}

export function isMoving(id: string): boolean {
  return moving.has(id);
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

/** Drops what expired, also for machines that never came back, and what a killed transfer left. */
export async function sweepMail(env: EnvLike = process.env): Promise<void> {
  for (const peer of await listNames(path.join(peersDir(env), "outbox"))) await pendingMessages(peer, env);
  const parent = path.join(peersDir(env), "incoming");
  for (const name of await listNames(parent)) {
    const stat = await fs.promises.stat(path.join(parent, name)).catch(() => undefined);
    if (stat !== undefined && Date.now() - stat.mtimeMs > 86_400_000) await fs.promises.rm(path.join(parent, name), { recursive: true, force: true });
  }
}

async function listNames(dir: string): Promise<string[]> {
  return fs.promises.readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}

// --- Inbox ---

type Box = "new" | "read";

function boxDir(box: Box, env: EnvLike): string {
  return path.join(peersDir(env), "inbox", box);
}

/** The name alone tells the age and what it answers, so a long history is never opened. */
function recordName({ id, sentAt, replyTo }: PeerMessage): string {
  return [String(Date.parse(sentAt)).padStart(15, "0"), id, ...(replyTo === undefined ? [] : [replyTo])].join("_") + ".json";
}

let saving: Promise<unknown> = Promise.resolve();

/** Saves one message with its files, or nothing. The same message twice counts once. */
export async function receiveMessage(from: PeerRef, reader: FrameReader, env: EnvLike = process.env): Promise<PeerMessage> {
  const message = await reader.message();
  // The files of a message that is here already are not needed, also when they would not fit again.
  if (await isKnown(message.id, env)) return message;
  const dir = await staging(env);
  try {
    await requireSpace(dir, message.files.reduce((sum, { size }) => sum + size, 0));
    for (const file of message.files) await reader.saveFile(path.join(dir, file.name), file);
    // Only the service receives, so one copy after the other is enough to notice the second.
    const saved = saving.then(() => saveMessage(from, message, dir, env));
    saving = saved.catch(() => {});
    await saved;
    return message;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

async function isKnown(id: string, env: EnvLike): Promise<boolean> {
  const names = [...await listNames(boxDir("new", env)), ...await listNames(boxDir("read", env))];
  return names.some((name) => name.split("_")[1]?.startsWith(id));
}

async function saveMessage(from: PeerRef, message: PeerMessage, dir: string, env: EnvLike): Promise<void> {
  if (await isKnown(message.id, env)) return;
  const target = path.join(peersDir(env), "received", message.id);
  await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fs.promises.rm(target, { recursive: true, force: true }); // Left by a crash before the record.
  await fs.promises.rename(dir, target);
  await writeJson(path.join(boxDir("new", env), recordName(message)), {
    ...message, from, receivedAt: new Date().toISOString(), files: message.files.map(({ name, size }) => ({ name, size, path: path.join(target, name) })),
  });
}

export interface InboxQuery {
  /** Only answers to this message, also when another agent here read them. */
  replyTo?: string;
  /** Read ones too, the newest. */
  all?: boolean;
  waitMs?: number;
}

/** A new message goes to one reader only, also when several agents wait. */
export async function readInbox(query: InboxQuery = {}, env: EnvLike = process.env, signal?: AbortSignal): Promise<ReceivedMessage[]> {
  const end = Date.now() + (query.waitMs ?? 0);
  while (true) {
    const found = await matching(query, env);
    if (found.length > 0 || Date.now() >= end) return found;
    await sleep(POLL_MS, undefined, { signal });
  }
}

async function matching({ replyTo, all }: InboxQuery, env: EnvLike): Promise<ReceivedMessage[]> {
  const history = all === true || replyTo !== undefined;
  const list = async (box: Box): Promise<string[]> =>
    (await listNames(boxDir(box, env))).filter((name) => name.endsWith(replyTo === undefined ? ".json" : `_${replyTo}.json`));
  // In this order, a message that another reader takes meanwhile still shows in one of the two.
  const names = await list("new");
  if (history) names.push(...await list("read"));
  const sorted = [...new Set(names)].sort();
  const messages = await Promise.all((history ? sorted.slice(-INBOX_PAGE) : sorted.slice(0, INBOX_PAGE)).map(async (name) => {
    const first = await claim(name, env);
    if (!first && !history) return undefined;
    return { ...(JSON.parse(await fs.promises.readFile(path.join(boxDir("read", env), name), "utf8")) as Omit<ReceivedMessage, "read">), read: !first };
  }));
  return messages.filter((message) => message !== undefined);
}

/** A rename succeeds once, so it decides who reads the message. */
async function claim(name: string, env: EnvLike): Promise<boolean> {
  const target = path.join(boxDir("read", env), name);
  await fs.promises.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  return fs.promises.rename(path.join(boxDir("new", env), name), target).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
}
