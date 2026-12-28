import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { EnvLike } from "../paths.js";
import type { PeerFile } from "./folders.js";
import { FrameReader, isPlainName, MAX_MESSAGE_BYTES, writeFrame } from "./frame.js";
import { receiveMessage, requireSpace, type OutgoingMessage } from "./mailbox.js";
import { peersDir, type PeerRef } from "./store.js";

export const PEER_PORT = 47706;
export const PEER_PROTOCOL = 1;
/** A web page cannot send this header to another origin without asking first, and nobody answers yes. */
export const PEER_HEADER = "x-brontes-peer";
export const MESSAGE_HEADER = "x-brontes-message";
const CONNECT_MS = 5_000;
const IDLE_MS = 60_000;
const MAX_JSON_BYTES = 1024 * 1024;

/** The machine did not answer at all. The message can wait in the outbox. */
export class PeerUnreachable extends Error {
  constructor(name: string) {
    super(`${name} does not answer`);
  }
}

/** The machine answered and said no. */
export class PeerRefused extends Error {}

export interface PeerTarget extends PeerRef {
  address: string;
  port?: number;
}

interface CallOptions {
  method?: string;
  body?: Readable;
  signal?: AbortSignal;
}

function connect(peer: PeerTarget, route: string, { method = "GET", body, signal }: CallOptions): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: peer.address, port: peer.port ?? PEER_PORT, path: route, method, agent: false, signal,
      // Every caller here ends the connection. If the other side did, an early answer to an upload could get lost.
      headers: { [PEER_HEADER]: String(PEER_PROTOCOL), connection: "keep-alive" },
    });
    let connected = false;
    const timer = setTimeout(() => request.destroy(new PeerUnreachable(peer.name)), CONNECT_MS);
    request.once("socket", (socket) => socket.once("connect", () => {
      connected = true;
      clearTimeout(timer);
    }));
    request.setTimeout(IDLE_MS, () => request.destroy(new Error(`${peer.name} stopped answering`)));
    // An answer can come before the upload ends. Then nobody reads the rest, and the connection would stay open.
    // Node marks the request as done then, so only the socket itself can still be closed.
    const finish = (): void => {
      request.socket?.destroy();
      body?.destroy();
    };
    request.once("response", (response) => {
      response.once("end", finish).once("close", finish);
      resolve(response);
    });
    request.once("error", (error) => {
      clearTimeout(timer);
      finish();
      reject(connected || signal?.aborted ? error : new PeerUnreachable(peer.name));
    });
    if (body === undefined) request.end();
    else {
      body.once("error", (error) => request.destroy(error));
      body.pipe(request);
    }
  });
}

async function readText(response: http.IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of response as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > MAX_JSON_BYTES) throw new Error("The answer is too large");
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}

async function call(peer: PeerTarget, route: string, options: CallOptions = {}): Promise<http.IncomingMessage> {
  const response = await connect(peer, route, options);
  if (response.statusCode === 200 || response.statusCode === 204) return response;
  if (response.statusCode === 403) {
    response.destroy();
    throw new PeerRefused(`${peer.name} does not allow this machine. Run there: brontes-lab peer allow <this machine>`);
  }
  let reason = "";
  try {
    reason = String((JSON.parse(await readText(response)) as { error?: unknown }).error ?? "").replace(/\p{Cc}/gu, " ").slice(0, 200);
  } catch {
    // The status is enough.
  } finally {
    response.destroy(); // Also ends an upload that nobody reads any more.
  }
  throw new PeerRefused(`${peer.name} refused: ${reason || `status ${response.statusCode}`}`);
}

async function json<T>(peer: PeerTarget, route: string, options?: CallOptions): Promise<T> {
  const response = await call(peer, route, options);
  try {
    return JSON.parse(await readText(response)) as T;
  } finally {
    response.destroy(); // The other side may know the message already and not read the rest.
  }
}

export async function helloPeer(peer: PeerTarget): Promise<{ folders: string[] }> {
  const { folders } = await json<{ folders?: unknown }>(peer, "/v1/hello");
  return { folders: Array.isArray(folders) ? folders.filter((name) => typeof name === "string") : [] };
}

export async function listPeerFiles(peer: PeerTarget, folder = ""): Promise<{ files: PeerFile[]; truncated: boolean }> {
  return json(peer, `/v1/files?path=${encodeURIComponent(folder)}`);
}

/** Fetches into this machine's own folder and never replaces a file. */
export async function getPeerFile(peer: PeerTarget, file: string, env: EnvLike = process.env, outDir?: string): Promise<{ path: string; size: number }> {
  const name = path.posix.basename(file);
  if (!isPlainName(name) && !/^\.[\w.-]+$/.test(name)) throw new Error("That is not a file name");
  const response = await call(peer, `/v1/file?path=${encodeURIComponent(file)}`);
  const size = Number(response.headers["content-length"]);
  const dir = outDir ?? path.join(peersDir(env), "fetched", peer.name);
  let work: string | undefined;
  try {
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_MESSAGE_BYTES) throw new Error("The file is too large");
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await requireSpace(dir, size);
    work = await fs.promises.mkdtemp(path.join(dir, ".part-"));
    const staged = path.join(work, "file");
    // A cut connection fails here, because Node checks the announced length.
    await pipeline(response, fs.createWriteStream(staged, { flags: "wx", mode: 0o600 }));
    return { path: await placeNew(staged, dir, name), size };
  } finally {
    response.destroy();
    if (work !== undefined) await fs.promises.rm(work, { recursive: true, force: true });
  }
}

async function placeNew(staged: string, dir: string, name: string): Promise<string> {
  const { name: stem, ext } = path.parse(name);
  for (let copy = 1; copy <= 1_000; copy++) {
    const target = path.join(dir, copy === 1 ? name : `${stem}-${copy}${ext}`);
    try {
      await fs.promises.link(staged, target);
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error(`Too many copies of ${name}`);
}

/** Returns once the other side has all of the message. */
export async function pushMessage(peer: PeerTarget, { message, paths }: OutgoingMessage): Promise<void> {
  const { id } = await json<{ id?: unknown }>(peer, "/v1/messages", { method: "POST", body: Readable.from(writeFrame(message, paths)) });
  if (id !== message.id) throw new Error(`${peer.name} did not confirm the message`);
}

/** This machine could not save one message. Others may still fit. */
export class NotSaved extends Error {
  constructor(readonly id: string, reason: string) {
    super(reason);
  }
}

interface PullOptions {
  waitMs?: number;
  /** Messages to leave there for now. */
  skip?: string[];
  signal?: AbortSignal;
}

/** Collects one message that waits for us there. Waits for the next one when there is none. */
export async function pullMessage(peer: PeerTarget, env: EnvLike = process.env, { waitMs = 0, skip = [], signal }: PullOptions = {}): Promise<string | undefined> {
  const response = await call(peer, `/v1/outbox?wait=${waitMs}&skip=${skip.join(",")}`, { signal });
  if (response.statusCode === 204) {
    response.destroy();
    return undefined;
  }
  try {
    const { id } = await receiveMessage({ id: peer.id, name: peer.name }, new FrameReader(response), env).catch((error: unknown) => {
      const waiting = response.headers[MESSAGE_HEADER];
      if (typeof waiting !== "string" || signal?.aborted) throw error;
      throw new NotSaved(waiting, (error as Error).message);
    });
    (await call(peer, `/v1/outbox/done?id=${id}`, { method: "POST" })).destroy();
    return id;
  } finally {
    response.destroy();
  }
}
