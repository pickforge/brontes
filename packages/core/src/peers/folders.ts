import fs from "node:fs";
import path from "node:path";
import { isClosedName } from "./secrets.js";
import { folderLabel } from "./store.js";

const MAX_ENTRIES = 1_000;

export interface PeerFile {
  name: string;
  type: "file" | "folder";
  size?: number;
}

/** One answer for "missing" and "closed", so a caller learns nothing about what is there. */
export class NotShared extends Error {
  constructor() {
    super("Not in an open folder of that machine");
  }
}

function isClosedPart(part: string): boolean {
  return ["", ".", ".."].includes(part) || part.includes("\0") || isClosedName(part);
}

/** `path` starts with the name of an open folder, such as `Projects/site/index.html`. */
async function locate(folders: string[], raw: string): Promise<{ file: string; root: string }> {
  const [label, ...rest] = raw.replace(/\/+$/, "").split("/");
  const folder = folders.find((known) => folderLabel(known) === label);
  if (folder === undefined || rest.some(isClosedPart)) throw new NotShared();
  try {
    const root = await fs.promises.realpath(folder);
    const file = await fs.promises.realpath(path.join(root, ...rest));
    // A link may lead to another place or to a closed name.
    const inside = path.relative(root, file);
    if (path.isAbsolute(inside) || (inside !== "" && inside.split(path.sep).some((part) => part === ".." || isClosedName(part)))) throw new NotShared();
    return { file, root };
  } catch {
    throw new NotShared();
  }
}

export async function listShared(folders: string[], raw: string): Promise<{ files: PeerFile[]; truncated: boolean }> {
  if (raw === "") return { files: folders.map((folder) => ({ name: folderLabel(folder), type: "folder" as const })), truncated: false };
  const { file } = await locate(folders, raw);
  const entries = await fs.promises.readdir(file, { withFileTypes: true }).catch(() => { throw new NotShared(); });
  const open = entries.filter((entry) => !isClosedName(entry.name) && (entry.isFile() || entry.isDirectory()));
  open.sort((a, b) => a.name.localeCompare(b.name));
  const files = await Promise.all(open.slice(0, MAX_ENTRIES).map(async (entry): Promise<PeerFile> => {
    if (entry.isDirectory()) return { name: entry.name, type: "folder" };
    const stat = await fs.promises.lstat(path.join(file, entry.name)).catch(() => undefined);
    return { name: entry.name, type: "file", ...(stat === undefined ? {} : { size: stat.size }) };
  }));
  return { files, truncated: open.length > MAX_ENTRIES };
}

/** The open file is the one that was checked, also when somebody swaps the path meanwhile. */
export async function openShared(folders: string[], raw: string): Promise<{ handle: fs.promises.FileHandle; size: number; name: string }> {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const { file } = await locate(folders, raw);
  const handle = await fs.promises.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK).catch(() => { throw new NotShared(); });
  try {
    const opened = await handle.stat({ bigint: true });
    const checked = await fs.promises.lstat((await locate(folders, raw)).file, { bigint: true });
    if (!opened.isFile() || opened.dev !== checked.dev || opened.ino !== checked.ino) throw new NotShared();
    return { handle, size: Number(opened.size), name: path.basename(file) };
  } catch (error) {
    await handle.close();
    throw error instanceof NotShared ? error : new NotShared();
  }
}
