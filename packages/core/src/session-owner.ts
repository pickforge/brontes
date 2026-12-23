import fs from "node:fs";
import path from "node:path";
import type { EnvLike } from "./env-compat.js";
import { identityIsAlive, parseProcStat, runCommand } from "./proc.js";

/** Who drives a session. It can close by itself only after every owner has ended. */
export type SessionOwner =
  /** `unverified`: the id was in the environment, but no T3 Code ancestor confirmed it. */
  | { kind: "t3-thread"; id: string; home?: string; unverified?: true }
  | { kind: "process"; name: string; pid: number; startTicks: number; pidNamespace: string }
  /** Nothing proves when this owner ends, so its session never closes by itself. */
  | { kind: "unknown" };

export interface ProcessInfo {
  name: string;
  args: string[];
  ppid: number;
  startTicks: number;
}

export type ReadProcess = (pid: number) => ProcessInfo | undefined;

const MAX_ANCESTORS = 64;
const T3_QUERY_TIMEOUT_MS = 60_000;
const T3_THREAD_ID = /^[A-Za-z0-9][\w:.%-]{0,511}$/;
/** Unlisted states keep the session open: "waiting" has no active run, for example. */
const T3_FINISHED_STATUSES = new Set(["completed", "idle", "failed", "interrupted", "cancelled"]);

const T3_PROCESS = /^t3(?:$|[ -]?code)/i;

const SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash", "ksh", "nu"]);
const AGENTS = new Set([
  "claude", "codex", "opencode", "gemini", "agy", "cursor-agent", "copilot", "grok", "kimi",
  "amp", "goose", "droid", "crush", "aider", "pi",
]);
const SCRIPT_RUNTIMES = new Set(["node", "bun", "MainThread"]);
/**
 * Processes that outlive the agents and shells they start. A missing name is
 * safe: that process then counts as part of the owner and keeps the session open.
 * Names are cut to 15 characters, as the kernel stores them.
 */
const HOSTS = new Set([
  "systemd", "init", "login", "sshd", "sshd-session", "tmux: server", "screen", "zellij",
  "alacritty", "foot", "kitty", "ghostty", "wezterm-gui", "konsole", "gnome-terminal-",
  "ptyxis-agent", "kgx", "xterm", "urxvt", "tilix", "xfce4-terminal",
]);

function readProcess(pid: number): ProcessInfo | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const parsed = parseProcStat(stat);
    if (parsed === undefined) return undefined;
    const args = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1);
    const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
    // Only a known agent name is taken from the arguments, which can hold inline code.
    const script = SCRIPT_RUNTIMES.has(comm) ? path.basename(args[1] ?? "").replace(/\.[cm]?js$/, "") : "";
    return { name: AGENTS.has(script) ? script : comm, args, ppid: parsed.ppid, startTicks: parsed.startTicks };
  } catch {
    return undefined;
  }
}

function pidNamespace(): string | undefined {
  try {
    return fs.readlinkSync("/proc/self/ns/pid");
  } catch {
    return undefined;
  }
}

type Ancestor = ProcessInfo & { pid: number };

/** Nearest first, up to a host process. Undefined when an ancestor is unreadable. */
function ancestorsBelowHost(pid: number, read: ReadProcess): Ancestor[] | undefined {
  const chain: Ancestor[] = [];
  for (let current = pid; current > 1; ) {
    const info = read(current);
    if (info === undefined || chain.length === MAX_ANCESTORS) return undefined;
    if (HOSTS.has(info.name)) break;
    chain.push({ ...info, pid: current });
    current = info.ppid;
  }
  return chain;
}

/** A shell with a command or script argument is a tool call, not someone's terminal. */
function isInteractiveShell(info: ProcessInfo): boolean {
  return SHELLS.has(info.name) &&
    info.args.slice(1).every((arg) => arg.startsWith("--") || /^-[^c]*$/.test(arg));
}

function owningProcess(chain: Ancestor[] | undefined): Ancestor | undefined {
  const top = chain?.at(-1);
  if (chain === undefined || top === undefined) return undefined;
  const program = [...chain].reverse().find((info) => !isInteractiveShell(info));
  // An agent that someone started from a terminal ends before that terminal.
  if (program !== undefined && AGENTS.has(program.name)) return program;
  if (isInteractiveShell(top) || !SHELLS.has(top.name)) return top;
  // Below a `sh -c`, only a program is worth waiting for. A lone one is a tool
  // call that can end while the agent behind it is still working.
  return [...chain].reverse().find((info) => !SHELLS.has(info.name));
}

/** The owners of the command that this process runs. */
export function detectSessionOwners(
  env: EnvLike,
  parentPid: number = process.ppid,
  read: ReadProcess = readProcess,
): SessionOwner[] {
  const chain = ancestorsBelowHost(parentPid, read);
  const owning = owningProcess(chain);
  const namespace = pidNamespace();
  const processOwner: SessionOwner = owning === undefined || namespace === undefined
    ? { kind: "unknown" }
    : {
        kind: "process", name: owning.name, pid: owning.pid,
        startTicks: owning.startTicks, pidNamespace: namespace,
      };
  const threadId = env.T3CODE_THREAD_ID;
  if (threadId === undefined || threadId === "") return [processOwner];
  if (!T3_THREAD_ID.test(threadId)) return [{ kind: "unknown" }];
  const thread: SessionOwner & { kind: "t3-thread" } = {
    kind: "t3-thread", id: threadId, ...(env.T3CODE_HOME ? { home: path.resolve(env.T3CODE_HOME) } : {}),
  };
  return withT3Provenance(thread, processOwner, chain, env);
}

/**
 * The thread id alone is proof only below a T3 Code process. A tmux server
 * started inside a thread passes the id to every later pane, so whatever runs
 * there must end too.
 */
function withT3Provenance(
  thread: SessionOwner & { kind: "t3-thread" }, processOwner: SessionOwner, chain: Ancestor[] | undefined, env: EnvLike,
): SessionOwner[] {
  if (chain?.some((info) => T3_PROCESS.test(info.name)) === true) return [thread];
  // A detached command has no ancestor to name. Outside a multiplexer, and with
  // every ancestor readable, the thread can still vouch for it later.
  const inMultiplexer = Boolean(env.TMUX || env.STY || env.ZELLIJ);
  const detached = chain !== undefined && processOwner.kind === "unknown" && !inMultiplexer;
  return detached ? [{ ...thread, unverified: true }] : [thread, processOwner];
}

interface T3Thread {
  status: string;
  settled: boolean;
  archived: boolean;
  snoozed: boolean;
  activeRunId: string | null;
  pendingRequestCount: number;
  parentThreadId: string | null;
  relationshipToParent: string | null;
  pullRequests?: Array<{ watching?: boolean }>;
}

const T3_FIELDS: Record<Exclude<keyof T3Thread, "pullRequests">, string[]> = {
  status: ["string"],
  settled: ["boolean"],
  archived: ["boolean"],
  snoozed: ["boolean"],
  activeRunId: ["string", "null"],
  pendingRequestCount: ["number"],
  parentThreadId: ["string", "null"],
  relationshipToParent: ["string", "null"],
};

/** Undefined when this T3 Code version does not report a field the decision needs. */
function parseT3Thread(stdout: string): T3Thread | undefined {
  const thread = (JSON.parse(stdout) as { thread?: Partial<T3Thread> | null }).thread;
  if (typeof thread !== "object" || thread === null) return undefined;
  return Object.entries(T3_FIELDS).every(([name, types]) => {
    const value = thread[name as keyof T3Thread];
    return types.includes(value === null ? "null" : typeof value);
  }) ? thread as T3Thread : undefined;
}

function t3ThreadCanWake(thread: T3Thread): boolean {
  const waiting = thread.activeRunId !== null || thread.pendingRequestCount !== 0 || thread.snoozed;
  const watching = thread.pullRequests?.some((pr) => pr.watching !== false) === true;
  return waiting || watching || !T3_FINISHED_STATUSES.has(thread.status);
}

async function t3ThreadEnded(id: string, home: string | undefined, env: EnvLike, depth = 0): Promise<boolean> {
  if (!T3_THREAD_ID.test(id) || depth > 8) return false;
  const result = await runCommand("t3", [
    "thread", "show", id, "--messages", "0", "--json", ...(home === undefined ? [] : ["--base-dir", home]),
  ], { env: { ...env }, timeoutMs: T3_QUERY_TIMEOUT_MS });
  if (result.code !== 0) return false;
  const thread = parseT3Thread(result.stdout);
  if (thread === undefined || t3ThreadCanWake(thread)) return false;
  if (thread.settled || thread.archived) return true;
  // Nobody settles a subagent thread. It ends with the thread that started it.
  return thread.relationshipToParent === "subagent" && thread.parentThreadId !== null &&
    t3ThreadEnded(thread.parentThreadId, home, env, depth + 1);
}

/** True only on proof. An error, an unknown state or an unreadable process is not proof. */
export async function sessionOwnerEnded(owner: SessionOwner, env: EnvLike = process.env): Promise<boolean> {
  try {
    if (owner.kind === "t3-thread") return owner.unverified !== true && await t3ThreadEnded(owner.id, owner.home, env);
    if (owner.kind !== "process") return false;
    return owner.pidNamespace === pidNamespace() && !identityIsAlive(owner.pid, owner.startTicks);
  } catch {
    return false;
  }
}
