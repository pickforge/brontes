import fs from "node:fs";
import path from "node:path";
import { pickforgeHome, type EnvLike } from "../paths.js";
import { isClosedName, isSecretName } from "./secrets.js";

export interface PeerRef {
  /** Tailscale's stable node ID. A name can move to another machine, this cannot. */
  id: string;
  name: string;
}

export interface PeerConfig {
  /** The machines that may talk to this one. */
  allowed: PeerRef[];
  /** Absolute folders that allowed machines may read. */
  folders: string[];
}

export function peersDir(env: EnvLike = process.env): string {
  return path.join(pickforgeHome(env), "peers");
}

export function isPeerId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9]{1,64}$/.test(value);
}

export async function readPeerConfig(env: EnvLike = process.env): Promise<PeerConfig> {
  const file = path.join(peersDir(env), "config.json");
  let raw: string;
  try {
    raw = await fs.promises.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { allowed: [], folders: [] };
    throw error;
  }
  const { allowed, folders } = JSON.parse(raw) as Partial<PeerConfig>;
  if (!Array.isArray(allowed) || !allowed.every((peer) => isPeerId(peer?.id) && typeof peer.name === "string")) throw new Error(`${file} is not valid`);
  if (!Array.isArray(folders) || !folders.every((folder) => typeof folder === "string" && path.isAbsolute(folder))) throw new Error(`${file} is not valid`);
  return { allowed, folders };
}

async function savePeerConfig(config: PeerConfig, env: EnvLike): Promise<void> {
  await writeJson(path.join(peersDir(env), "config.json"), config);
}

/** Readers see the old file or the new one, never a part. */
export async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const dir = await fs.promises.mkdtemp(path.join(path.dirname(file), ".write-"));
  try {
    const staged = path.join(dir, "file");
    await fs.promises.writeFile(staged, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    await fs.promises.rename(staged, file);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

export async function allowPeer(peer: PeerRef, env: EnvLike = process.env): Promise<void> {
  const config = await readPeerConfig(env);
  // An old entry with this name is a machine that was replaced.
  await savePeerConfig({ ...config, allowed: [...config.allowed.filter(({ id, name }) => id !== peer.id && name !== peer.name), peer] }, env);
}

/** `id` is the machine that has this name now. Without it, the name from the day it was allowed counts. What waits for it goes too. */
export async function denyPeer(name: string, env: EnvLike = process.env, id?: string): Promise<void> {
  const config = await readPeerConfig(env);
  const peer = config.allowed.find((known) => id === undefined ? known.name === name : known.id === id);
  if (peer === undefined) throw new Error(`"${name}" is not allowed on this machine`);
  await savePeerConfig({ ...config, allowed: config.allowed.filter((known) => known !== peer) }, env);
  await fs.promises.rm(path.join(peersDir(env), "outbox", peer.id), { recursive: true, force: true });
}

/** How other machines name an open folder. */
export function folderLabel(folder: string): string {
  return path.basename(folder);
}

export async function openFolder(raw: string, env: EnvLike = process.env): Promise<string> {
  const folder = await fs.promises.realpath(raw);
  if (!(await fs.promises.stat(folder)).isDirectory()) throw new Error(`${raw} is not a folder`);
  const home = await fs.promises.realpath(env.HOME || "/").catch(() => "/");
  if (`${home}/`.startsWith(folder === "/" ? "/" : `${folder}/`)) throw new Error("Open a folder inside your home folder, not the whole of it");
  if (folder.split(path.sep).some(isSecretName)) throw new Error(`${folder} holds secrets and stays closed`);
  const state = path.relative(folder, await fs.promises.realpath(pickforgeHome(env)).catch(() => pickforgeHome(env)));
  if (!state.startsWith("..") && !state.split(path.sep).some(isClosedName)) throw new Error(`${folder} holds the state of Brontes and stays closed`);
  const config = await readPeerConfig(env);
  const same = config.folders.find((known) => known !== folder && folderLabel(known) === folderLabel(folder));
  if (same !== undefined) throw new Error(`Another open folder has the same name: ${same}`);
  await savePeerConfig({ ...config, folders: [...config.folders.filter((known) => known !== folder), folder] }, env);
  return folder;
}

export async function closeFolder(raw: string, env: EnvLike = process.env): Promise<string> {
  const config = await readPeerConfig(env);
  const folder = config.folders.find((known) => known === path.resolve(raw) || folderLabel(known) === raw);
  if (folder === undefined) throw new Error(`${raw} is not open`);
  await savePeerConfig({ ...config, folders: config.folders.filter((known) => known !== folder) }, env);
  return folder;
}
