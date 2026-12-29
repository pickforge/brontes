import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { EnvLike } from "../paths.js";
import { MESSAGE_HEADER, PEER_HEADER, PEER_PORT, PEER_PROTOCOL } from "./client.js";
import { listShared, NotShared, openShared } from "./folders.js";
import { FrameReader, writeFrame } from "./frame.js";
import { dropPending, isMoving, moveOnce, pendingMessages, receiveMessage } from "./mailbox.js";
import { folderLabel, readPeerConfig, type PeerRef } from "./store.js";
import { whoIs } from "./tailnet.js";

const MAX_CONNECTIONS = 64;
const MAX_WAIT_MS = 25_000;
const SOCKET_IDLE_MS = 60_000;

export interface PeerServerOptions {
  address: string;
  port?: number;
  env?: EnvLike;
  /** For tests, which have no private network. */
  identify?: (address: string, port: number) => Promise<PeerRef | undefined>;
}

interface Call {
  peer: PeerRef;
  url: URL;
  request: http.IncomingMessage;
  response: http.ServerResponse;
  env: EnvLike;
  folders: string[];
}

const ROUTES: Record<string, (call: Call) => Promise<void>> = {
  "GET /v1/hello": async ({ response, folders }) => reply(response, 200, { protocol: PEER_PROTOCOL, folders: folders.map(folderLabel) }),
  "GET /v1/files": async ({ response, folders, url }) => reply(response, 200, await listShared(folders, url.searchParams.get("path") ?? "")),
  "GET /v1/file": sendFile,
  "POST /v1/messages": async ({ request, response, peer, env }) => {
    const { id } = await receiveMessage(peer, new FrameReader(request), env);
    reply(response, 200, { id });
  },
  "GET /v1/outbox": sendWaiting,
  "POST /v1/outbox/done": async ({ response, peer, env, url }) => {
    await dropPending(peer.id, url.searchParams.get("id") ?? "", env);
    reply(response, 200, {});
  },
};

function reply(response: http.ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function sendFile({ response, folders, url }: Call): Promise<void> {
  const { handle, size } = await openShared(folders, url.searchParams.get("path") ?? "");
  try {
    response.writeHead(200, { "content-type": "application/octet-stream", "content-length": size });
    if (size === 0) response.end();
    // A file that shrinks meanwhile breaks the announced length, so the other side drops it.
    else await pipeline(handle.createReadStream({ end: size - 1, autoClose: false }), response);
  } finally {
    await handle.close();
  }
}

async function sendWaiting({ response, peer, env, url }: Call): Promise<void> {
  const end = Date.now() + Math.min(Math.max(Number(url.searchParams.get("wait")) || 0, 0), MAX_WAIT_MS);
  const skip = new Set((url.searchParams.get("skip") ?? "").split(","));
  while (!response.destroyed) {
    const next = (await pendingMessages(peer.id, env)).find(({ message: { id } }) => !skip.has(id) && !isMoving(id));
    if (next !== undefined) {
      response.writeHead(200, { "content-type": "application/octet-stream", [MESSAGE_HEADER]: next.message.id });
      await moveOnce(next.message.id, () => pipeline(Readable.from(writeFrame(next.message, next.paths)), response));
      return;
    }
    if (Date.now() >= end) break;
    await sleep(500);
  }
  response.writeHead(204).end();
}

/** Only this machine's own address counts as host, so a web page cannot reach it under another name. */
function isDirect(request: http.IncomingMessage, address: string, port: number): boolean {
  const { host, origin } = request.headers;
  return host === `${address}:${port}` && origin === undefined && request.headers[PEER_HEADER] === String(PEER_PROTOCOL);
}

/** Answers allowed machines on the private network address only. */
export async function startPeerServer(options: PeerServerOptions): Promise<{ port: number; close(): Promise<void> }> {
  const { address, env = process.env, identify = whoIs } = options;
  const callers = new WeakMap<object, Promise<PeerRef | undefined>>();
  const caller = ({ socket }: http.IncomingMessage): Promise<PeerRef | undefined> => {
    let known = callers.get(socket);
    if (known === undefined) callers.set(socket, known = identify(socket.remoteAddress ?? "", socket.remotePort ?? 0));
    return known;
  };
  const answer = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    const { allowed, folders } = await readPeerConfig(env);
    const peer = isDirect(request, address, (server.address() as AddressInfo).port) ? await caller(request) : undefined;
    if (peer === undefined || !allowed.some(({ id }) => id === peer.id)) return reply(response, 403, { error: "Not allowed" });
    const url = new URL(request.url ?? "/", "http://peer");
    const route = ROUTES[`${request.method} ${url.pathname}`];
    if (route === undefined) return reply(response, 404, { error: "Unknown request" });
    await route({ peer, url, request, response, env, folders });
  };
  const server = http.createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      if (response.headersSent) response.destroy();
      else reply(response, error instanceof NotShared ? 404 : 400, { error: publicReason(error) });
    }).finally(() => {
      // After an early answer, an unread upload would hide that the other side hung up.
      request.removeAllListeners("readable");
      request.resume();
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  server.requestTimeout = 0; // A large file may take long. A silent socket ends below.
  server.setTimeout(SOCKET_IDLE_MS);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? PEER_PORT, address, resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

/** Errors from the file system name local paths, so the other machine gets a plain reason. */
function publicReason(error: unknown): string {
  return error instanceof Error && !("code" in error) ? error.message : "This machine could not do it";
}
