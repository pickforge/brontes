import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  allowedPeer,
  allowPeer,
  closeFolder,
  denyPeer,
  describePeers,
  findNode,
  findOnPath,
  getPeerFile,
  listPeerFiles,
  openFolder,
  pickforgeHome,
  readInbox,
  readTailnet,
  runCommand,
  runPeerService,
  sendToPeer,
} from "@pickforge/lab-core";
import { parseIntArg, runReported, type BaseCliOptions } from "./shared.js";

const UNIT = "brontes-peer.service";
const UPDATE_CHECK_MS = 30_000;

/** Text from another machine must not move the cursor or colour the terminal. */
function plain(text: string): string {
  return text.replace(/[^\P{Cc}\n\t]/gu, "");
}

export async function runPeerList(opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    const state = await describePeers();
    const lines = state.peers.map(({ name, answers, folders, waiting, note }) => [
      `${name}: ${answers ? "answers" : note}`, ...(folders.length > 0 ? [`open: ${folders.map(plain).join(", ")}`] : []), ...(waiting > 0 ? [`${waiting} waiting`] : []),
    ].join(", "));
    if (lines.length === 0) lines.push("No machine is allowed yet. Run: brontes-lab peer allow <machine>");
    return { data: { ...state }, lines };
  });
}

export async function runPeerSend(machine: string, files: string[], opts: BaseCliOptions & { text?: string; replyTo?: string }): Promise<number> {
  return runReported(opts, async () => {
    const sent = await sendToPeer(machine, { text: opts.text, files: files.map((file) => path.resolve(file)), replyTo: opts.replyTo });
    return { data: { ...sent }, lines: [sent.delivery === "delivered" ? `delivered to ${sent.to}` : `${sent.to} does not answer now. The message waits up to 7 days`] };
  });
}

export async function runPeerInbox(opts: BaseCliOptions & { wait?: string; replyTo?: string; all?: boolean }): Promise<number> {
  return runReported(opts, async () => {
    const waitMs = opts.wait === undefined ? 0 : parseIntArg(opts.wait, "wait") * 1000;
    const messages = await readInbox({ replyTo: opts.replyTo, all: opts.all, waitMs });
    const lines = messages.flatMap(({ id, from, text, files }) => [`${from.name} (${id}):`, ...(text === "" ? [] : [plain(text)]), ...files.map((file) => file.path)]);
    return { data: { messages }, lines: lines.length > 0 ? lines : ["nothing new"] };
  });
}

export async function runPeerFiles(machine: string, folder: string | undefined, opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    const { files, truncated } = await listPeerFiles(await allowedPeer(machine), folder);
    const lines = files.map(({ name, type, size }) => plain(type === "folder" ? `${name}/` : `${name}  ${size ?? "?"} bytes`));
    return { data: { files, truncated }, lines: truncated ? [...lines, "There are more. Only the first 1000 are shown"] : lines };
  });
}

export async function runPeerGet(machine: string, file: string, opts: BaseCliOptions & { out?: string }): Promise<number> {
  return runReported(opts, async () => {
    const got = await getPeerFile(await allowedPeer(machine), file, process.env, opts.out === undefined ? undefined : path.resolve(opts.out));
    return { data: { ...got }, lines: [got.path] };
  });
}

export async function runPeerAllow(machine: string, opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    const { id, name } = findNode(await readTailnet(), machine);
    await allowPeer({ id, name });
    return { data: { allowed: name }, lines: [`${name} may send here and read the open folders`] };
  });
}

export async function runPeerDeny(machine: string, opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    const tailnet = await readTailnet().catch(() => undefined);
    const node = tailnet?.peers.find(({ name }) => name.toLowerCase() === machine.toLowerCase());
    await denyPeer(node?.name ?? machine, process.env, node?.id);
    return { data: { denied: machine }, lines: [`${machine} gets no answer here any more`] };
  });
}

export async function runPeerOpen(folder: string, opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    const opened = await openFolder(folder);
    return { data: { opened }, lines: [`allowed machines can read ${opened}`] };
  });
}

export async function runPeerClose(folder: string, opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    const closed = await closeFolder(folder);
    return { data: { closed }, lines: [`${closed} is closed`] };
  });
}

/** The installed command, because an update moves it to another folder. A checkout has only its own path. */
async function launcher(): Promise<string[]> {
  const entry = await fs.promises.realpath(process.argv[1] ?? "");
  const command = findOnPath("brontes-lab");
  const target = command === null ? undefined : await fs.promises.realpath(command);
  const bundle = path.resolve(entry, "../../../bin");
  if (command !== null && (target === entry || target?.startsWith(`${bundle}/`))) return [command];
  return [process.execPath, entry];
}

function version(command: string): string {
  try {
    const file = fs.realpathSync(command);
    return `${file} ${fs.statSync(file).mtimeMs}`;
  } catch {
    return "gone";
  }
}

/** Runs until a signal, or until an update replaced this program. The user service then starts the new one. */
export async function runPeerServe(): Promise<number> {
  const stop = new AbortController();
  const command = (await launcher()).at(-1) ?? "";
  const started = version(command);
  const updated = setInterval(() => {
    if (version(command) !== started) stop.abort();
  }, UPDATE_CHECK_MS);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
  try {
    await runPeerService({ signal: stop.signal, log: (line) => console.log(plain(line)) });
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    clearInterval(updated);
  }
}

function unitFile(): string {
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "systemd", "user", UNIT);
}

/** systemd reads these characters itself, also between quotes. */
function quoted(value: string): string {
  return `"${value.replace(/["\\]/g, "\\$&").replace(/%/g, "%%")}"`;
}

async function systemctl(...args: string[]): Promise<void> {
  await runCommand("systemctl", ["--user", ...args], { check: true, timeoutMs: 30_000 });
}

export async function runPeerStart(opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    if (process.platform !== "linux") throw new Error("Only Linux can start it by itself for now. Run: brontes-lab peer serve");
    const { self } = await readTailnet();
    const command = await launcher();
    const bins = [...command.slice(0, 1), process.execPath].map((file) => path.dirname(file));
    await fs.promises.mkdir(path.dirname(unitFile()), { recursive: true });
    await fs.promises.writeFile(unitFile(), `[Unit]
Description=Brontes messages and files between your machines

[Service]
ExecStart=${command.map((part) => quoted(part).replace(/\$/g, "$$$$")).join(" ")} peer serve
Environment=${quoted(`PICKFORGE_HOME=${pickforgeHome()}`)}
Environment=${quoted(`PATH=${[...new Set(bins), "/usr/local/bin", "/usr/bin", "/bin"].join(":")}`)}
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`);
    await systemctl("daemon-reload");
    await systemctl("enable", UNIT);
    await systemctl("restart", UNIT);
    return { data: { started: true, name: self.name, address: self.address }, lines: [`${self.name} answers allowed machines`] };
  });
}

export async function runPeerStop(opts: BaseCliOptions): Promise<number> {
  return runReported(opts, async () => {
    if (fs.existsSync(unitFile())) {
      await systemctl("disable", "--now", UNIT);
      await fs.promises.rm(unitFile());
      await systemctl("daemon-reload");
    }
    return { data: { stopped: true }, lines: ["this machine does not answer other machines"] };
  });
}
