import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { EnvLike } from "../paths.js";
import { runCommand } from "../proc.js";
import { helloPeer, NotSaved, PeerRefused, PeerUnreachable, pullMessage, pushMessage, type PeerTarget } from "./client.js";
import { dropPending, moveOnce, pendingMessages, prepareMessage, queueMessage, requireSendable, sweepMail, type OutgoingInput } from "./mailbox.js";
import { startPeerServer } from "./server.js";
import { readPeerConfig, type PeerRef } from "./store.js";
import { findNode, readTailnet, type Tailnet, type TailnetNode } from "./tailnet.js";

const LOOK_MS = 15_000;
const PULL_WAIT_MS = 25_000;
const SKIP_MS = 60_000;
const MAX_SKIPPED = 200;
const LOCALSEND_MS = 180_000;

export type Delivery = "delivered" | "queued";

async function isAllowed(peer: PeerRef, env: EnvLike): Promise<boolean> {
  return (await readPeerConfig(env)).allowed.some(({ id }) => id === peer.id);
}

/** Resolves a name to a machine that this one allows. */
export async function allowedPeer(query: string, env: EnvLike = process.env): Promise<TailnetNode> {
  const node = findNode(await readTailnet(), query);
  if (!(await isAllowed(node, env))) throw new Error(`${node.name} is not allowed here. The person can run: brontes-lab peer allow ${node.name}`);
  return node;
}

export interface PeerState {
  name: string;
  os: string;
  answers: boolean;
  /** Folders that this machine may read there. */
  folders: string[];
  /** Messages from here that it did not get yet. */
  waiting: number;
  note?: string;
}

export async function describePeers(env: EnvLike = process.env): Promise<{ self: string; peers: PeerState[]; notAllowed: string[] }> {
  const [{ self, peers }, { allowed }] = await Promise.all([readTailnet(), readPeerConfig(env)]);
  const ids = new Set(allowed.map(({ id }) => id));
  const states = await Promise.all(peers.filter(({ id }) => ids.has(id)).map((node) => describePeer(node, env)));
  return { self: self.name, peers: states, notAllowed: peers.filter(({ id }) => !ids.has(id)).map(({ name }) => name) };
}

async function describePeer(node: TailnetNode, env: EnvLike): Promise<PeerState> {
  const state = { name: node.name, os: node.os, answers: false, folders: [], waiting: (await pendingMessages(node.id, env)).length };
  if (isPhone(node)) return { ...state, note: "Send only. The person accepts in LocalSend" };
  if (!node.online) return { ...state, note: "It is off. Messages wait for it" };
  try {
    return { ...state, answers: true, folders: (await helloPeer(node)).folders };
  } catch (error) {
    return { ...state, note: error instanceof PeerUnreachable ? "It does not answer from here. Messages wait until it collects them" : (error as Error).message };
  }
}

function isPhone({ os }: TailnetNode): boolean {
  return os === "android" || os === "iOS";
}

export async function sendToPeer(query: string, input: OutgoingInput, env: EnvLike = process.env): Promise<{ id?: string; to: string; delivery: Delivery }> {
  const node = await allowedPeer(query, env);
  if (isPhone(node)) return sendToPhone(node, input, env);
  const outgoing = await prepareMessage(input, env);
  const delivery = await pushMessage(node, outgoing).then(async (): Promise<Delivery> => {
    await fs.promises.rm(outgoing.dir, { recursive: true, force: true });
    return "delivered";
  }, async (error: unknown): Promise<Delivery> => {
    if (error instanceof PeerRefused) {
      await fs.promises.rm(outgoing.dir, { recursive: true, force: true });
      throw error;
    }
    // A machine that is off or behind a one-way rule gets it later. The same message twice counts once.
    await queueMessage(node, outgoing, env);
    return "queued";
  });
  return { id: outgoing.message.id, to: node.name, delivery };
}

/** A phone needs no new app: the person accepts the files in LocalSend. */
async function sendToPhone(node: TailnetNode, { text, files = [] }: OutgoingInput, env: EnvLike): Promise<{ to: string; delivery: Delivery }> {
  if (text !== undefined && files.length > 0) throw new Error("A phone takes a text or files, not both at once");
  await Promise.all(files.map((file) => requireSendable(file, env)));
  const what = text === undefined ? ["--", ...files] : ["--text", text];
  const result = await runCommand("localsend-cli", ["send", "--to", node.address, ...what], { timeoutMs: LOCALSEND_MS }).catch(() => undefined);
  if (result === undefined) throw new Error("Install localsend-cli on this machine to reach a phone");
  if (!result.ok) throw new Error(`${node.name} did not take it. LocalSend must be open there and the person must accept`);
  return { to: node.name, delivery: "delivered" };
}

export interface PeerServiceOptions {
  env?: EnvLike;
  signal: AbortSignal;
  log?: (line: string) => void;
}

/** Answers other machines, collects what waits for us there and retries what they did not get. */
export async function runPeerService({ env = process.env, signal, log = () => {} }: PeerServiceOptions): Promise<void> {
  const { self } = await readTailnet();
  const server = await startPeerServer({ address: self.address, env });
  log(`listening on ${self.address}:${server.port}`);
  const pulling = new Map<string, TailnetNode>();
  try {
    while (!signal.aborted) {
      await sweepMail(env).catch((error: Error) => log(error.message));
      const tailnet = await readTailnet().catch(() => undefined);
      if (tailnet !== undefined && tailnet.self.address !== self.address) throw new Error("The private network address changed");
      for (const peer of await reachable(tailnet, env)) {
        void retryPending(peer, env, log);
        const known = pulling.get(peer.id);
        if (known !== undefined) {
          Object.assign(known, peer); // It may have a new name since the collecting began.
          continue;
        }
        pulling.set(peer.id, peer);
        void pullAll(peer, env, signal, log).finally(() => pulling.delete(peer.id));
      }
      await sleep(LOOK_MS, undefined, { signal }).catch(() => {});
    }
  } finally {
    await server.close();
  }
}

async function reachable(tailnet: Tailnet | undefined, env: EnvLike): Promise<TailnetNode[]> {
  const { allowed } = await readPeerConfig(env);
  const ids = new Set(allowed.map(({ id }) => id));
  return (tailnet?.peers ?? []).filter((node) => node.online && ids.has(node.id) && !isPhone(node));
}

const retrying = new Set<string>();

async function retryPending(peer: PeerTarget, env: EnvLike, log: (line: string) => void): Promise<void> {
  if (retrying.has(peer.id)) return;
  retrying.add(peer.id);
  try {
    for (const item of await pendingMessages(peer.id, env)) {
      if (!(await isAllowed(peer, env))) return;
      await moveOnce(item.message.id, async () => {
        await pushMessage(peer, item);
        await dropPending(peer.id, item.message.id, env);
      }).catch((error: unknown) => {
        if (!(error instanceof PeerRefused)) throw error;
        log(error.message);
      });
    }
  } catch (error) {
    if (!(error instanceof PeerUnreachable)) log(`${peer.name}: ${(error as Error).message}`);
  } finally {
    retrying.delete(peer.id);
  }
}

async function pullAll(peer: PeerTarget, env: EnvLike, signal: AbortSignal, log: (line: string) => void): Promise<void> {
  const failed = new Map<string, number>();
  try {
    while (!signal.aborted) {
      if (!(await isAllowed(peer, env))) return;
      const skip = [...failed].filter(([, until]) => until > Date.now()).map(([id]) => id).slice(-MAX_SKIPPED);
      const id = await pullMessage(peer, env, { waitMs: PULL_WAIT_MS, skip, signal }).catch((error: unknown) => {
        // One message that does not fit must not hold the others back.
        if (!(error instanceof NotSaved)) throw error;
        failed.set(error.id, Date.now() + SKIP_MS);
        log(`${peer.name}: ${error.message}`);
        return undefined;
      });
      if (id !== undefined) log(`message from ${peer.name}`);
    }
  } catch (error) {
    if (!(error instanceof PeerUnreachable) && !signal.aborted) log(`${peer.name}: ${(error as Error).message}`);
  }
}
