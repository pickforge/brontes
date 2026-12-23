import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AUTO_CLOSE_LOG, appendAutoCloseEvent, noteSessionUse, readAutoCloseState, recordAutoCloseWatcher, setAutoCloseMode,
} from "../src/session-auto-close.js";
import { detectSessionOwners, sessionOwnerEnded, type ProcessInfo } from "../src/session-owner.js";
import { retainSessionLogs, pruneSessionLogs } from "../src/session-retention.js";
import { createSession, destroySessionRecord, getSession, sessionDataDir, type SessionRecord } from "../src/session.js";
import { watchSession, type SessionWatchRuntime } from "../src/session-watch.js";
import { acquireAgentPermit, acquireHumanLease, acquireOwnedAgentPermit, isSessionInputClosed, releaseAgentPermit, type AgentPermit } from "../src/takeover.js";

const T3_THREAD = "mcp:launch:abc123";
let home: string;
let env: Record<string, string>;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-auto-close-"));
  env = { PICKFORGE_HOME: home, PATH: `${home}:/usr/bin:/bin` };
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function chain(...names: Array<string | [string, ...string[]]>): (pid: number) => ProcessInfo | undefined {
  return (pid) => {
    const entry = names[pid - 100];
    if (entry === undefined) return undefined;
    const [name, ...args] = typeof entry === "string" ? [entry] : entry;
    return { name: name!, args: [name!, ...args], ppid: pid + 1, startTicks: pid };
  };
}

function ownerNames(owners: ReturnType<typeof detectSessionOwners>): string[] {
  return owners.map((owner) => owner.kind === "process" ? owner.name : owner.kind);
}

describe("session owners", () => {
  it.each([
    ["an agent in a terminal", chain(["bash", "-c", "x"], "claude", "zsh", "alacritty"), ["claude"]],
    ["a person in a terminal", chain("zsh", "alacritty"), ["zsh"]],
    ["a script a person runs, whose terminal stays open", chain("python3", "zsh", "tmux: server"), ["zsh"]],
    ["an agent inside an editor", chain(["bash", "-c", "x"], "claude", "code", "systemd"), ["code"]],
    ["an agent that a command line started", chain("codex", ["bash", "-c", "codex; wait"], "tmux: server"), ["codex"]],
    ["a tool shell detached from its agent", chain(["bash", "-lc", "x"], "systemd"), ["unknown"]],
    ["an unreadable ancestor", chain("claude"), ["unknown"]],
  ])("finds the owner for %s", (_name, read, expected) => {
    expect(ownerNames(detectSessionOwners({}, 100, read))).toEqual(expected);
  });

  it("trusts a thread id alone only below a T3 Code process", () => {
    const t3 = { T3CODE_THREAD_ID: T3_THREAD };
    expect(ownerNames(detectSessionOwners(t3, 100, chain("claude", "t3", "systemd")))).toEqual(["t3-thread"]);
    // A tmux server that a finished thread started leaks the id to other agents.
    expect(ownerNames(detectSessionOwners(t3, 100, chain("claude", "zsh", "tmux: server")))).toEqual(["t3-thread", "claude"]);
    expect(ownerNames(detectSessionOwners(t3, 100, chain("codex", ["bash", "-c", "codex; wait"], "tmux: server"))))
      .toEqual(["t3-thread", "codex"]);
    // A detached command loses its ancestors. In a tmux pane its id proves nothing.
    expect(detectSessionOwners(t3, 100, chain("systemd"))).toEqual([{ kind: "t3-thread", id: T3_THREAD, unverified: true }]);
    expect(ownerNames(detectSessionOwners({ ...t3, TMUX: "x" }, 100, chain("systemd")))).toEqual(["t3-thread", "unknown"]);
    expect(ownerNames(detectSessionOwners({ T3CODE_THREAD_ID: "--help" }, 100, chain("t3", "systemd")))).toEqual(["unknown"]);
  });

  const finished = {
    status: "completed", settled: true, archived: false, snoozed: false, activeRunId: null,
    pendingRequestCount: 0, parentThreadId: null, relationshipToParent: null, pullRequests: [{ watching: false }],
  };
  const subagent = { ...finished, settled: false, parentThreadId: "parent", relationshipToParent: "subagent" };

  async function threadEnded(threads: Record<string, unknown>): Promise<boolean> {
    for (const [id, thread] of Object.entries(threads)) {
      fs.writeFileSync(path.join(home, `${id}.json`), JSON.stringify({ thread }));
    }
    fs.writeFileSync(path.join(home, "t3"), `#!/bin/sh\nexec cat "${home}/$3.json"\n`, { mode: 0o755 });
    return sessionOwnerEnded({ kind: "t3-thread", id: "own" }, env);
  }

  it.each([
    ["settled", { own: finished }, true],
    ["open", { own: { ...finished, settled: false } }, false],
    ["running", { own: { ...finished, activeRunId: "run" } }, false],
    ["waiting for the user", { own: { ...finished, pendingRequestCount: 1 } }, false],
    ["snoozed", { own: { ...finished, snoozed: true } }, false],
    ["watching a pull request", { own: { ...finished, pullRequests: [{ watching: true }] } }, false],
    ["in an unknown state", { own: { ...finished, status: "waiting" } }, false],
    ["reported without a needed field", { own: { ...finished, settled: undefined } }, false],
    ["missing", {}, false],
    ["a subagent of a settled thread", { own: subagent, parent: finished }, true],
    ["a subagent of an open thread", { own: subagent, parent: { ...finished, settled: false } }, false],
  ])("reads a T3 thread that is %s", async (_name, threads, expected) => {
    expect(await threadEnded(threads)).toBe(expected);
  });
});

describe("session watch", () => {
  const ENDED = { kind: "t3-thread", id: "ended" } as const;

  async function openSession(idleMs = 1_200): Promise<SessionRecord> {
    const record = await createSession({ type: "desktop", projectDir: home, status: "running" }, env);
    fs.mkdirSync(sessionDataDir(record.id, env));
    await appendAutoCloseEvent(record.id, { event: "policy", mode: "auto", idleMs }, env);
    await appendAutoCloseEvent(record.id, { event: "owner", owner: ENDED }, env);
    await recordAutoCloseWatcher(record.id, process.pid, env);
    return record;
  }

  function runtime(over: Partial<SessionWatchRuntime> = {}): SessionWatchRuntime {
    return {
      ownerEnded: async (owner) => owner.kind !== "unknown",
      inUse: async () => false,
      destroy: async (id) => {
        const record = await getSession(id, env);
        await retainSessionLogs(record!, env);
        await destroySessionRecord(id, env);
      },
      ...over,
    };
  }

  /** Runs the watcher long enough to close an idle session, then ends it. */
  async function outcomeAfter(id: string, over: Partial<SessionWatchRuntime>, ms = 5_000): Promise<string> {
    const watching = watchSession(id, runtime(over), env);
    const timer = setTimeout(() => void setAutoCloseMode(id, "keep", env), ms);
    return watching.finally(() => clearTimeout(timer));
  }

  it("closes a forgotten session, keeps its log and lets prune delete it", async () => {
    const { id } = await openSession();
    expect(await outcomeAfter(id, {}, 20_000)).toBe("closed");
    expect(await getSession(id, env)).toBeUndefined();
    const log = fs.readFileSync(path.join(sessionDataDir(id, env), AUTO_CLOSE_LOG), "utf8");
    expect(log).toMatch(/"closing".*ended: T3 thread ended/);
    expect(await pruneSessionLogs(0, env)).toEqual([id]);
  }, 25_000);

  it("stays open while an owner is active, something uses it or a check is in doubt", async () => {
    const owner = (id: string) => appendAutoCloseEvent(id, { event: "owner", owner: { kind: "unknown" } }, env);
    const permits: AgentPermit[] = [];
    let checks = 0;
    const cases: Record<string, (id: string) => Promise<Partial<SessionWatchRuntime>>> = {
      "active owner": async () => ({ ownerEnded: async () => false }),
      "unknown owner": async (id) => { await owner(id); return {}; },
      "corrupt state": async (id) => {
        fs.appendFileSync(path.join(sessionDataDir(id, env), AUTO_CLOSE_LOG), "{\n");
        return {};
      },
      "policy without an idle time": async (id) => {
        fs.appendFileSync(path.join(sessionDataDir(id, env), AUTO_CLOSE_LOG), '{"event":"policy","mode":"auto"}\n');
        return {};
      },
      "long command": async (id) => {
        permits.push(await acquireAgentPermit(id, env));
        return {};
      },
      "human control": async (id) => { await acquireHumanLease(id, env); return {}; },
      "recording or viewer": async () => ({ inUse: async () => true }),
      "failed use check": async () => ({ inUse: async () => { throw new Error("EIO"); } }),
      "owner that comes back": async () => ({ ownerEnded: async () => (checks += 1) % 2 === 1 }),
    };
    const outcomes = await Promise.all(Object.entries(cases).map(async ([name, arrange]) => {
      const { id } = await openSession();
      const outcome = await outcomeAfter(id, await arrange(id));
      return [name, outcome, await getSession(id, env) !== undefined];
    }));
    await Promise.all(permits.map(releaseAgentPermit));
    expect(outcomes).toEqual(Object.keys(cases).map((name) => [name, "released", true]));
  }, 20_000);

  it("never touches a session from before the feature", async () => {
    const { id } = await createSession({ type: "desktop", projectDir: home, status: "running" }, env);
    await noteSessionUse(id, env);
    expect(await readAutoCloseState(id, env)).toBeUndefined();
    expect(await getSession(id, env)).toBeDefined();
  });

  it("doubts a detached thread command until the same thread proves itself", async () => {
    const { id } = await openSession();
    const owner = { kind: "t3-thread", id: "bg" } as const;
    await appendAutoCloseEvent(id, { event: "owner", owner: { ...owner, unverified: true } }, env);
    expect((await readAutoCloseState(id, env))?.owners).toContainEqual({ ...owner, unverified: true });
    expect(await sessionOwnerEnded({ ...owner, unverified: true }, env)).toBe(false);
    await appendAutoCloseEvent(id, { event: "owner", owner }, env);
    expect((await readAutoCloseState(id, env))?.owners).toEqual([ENDED, owner]);
  });

  it("reopens a session that someone claims while it is closing", async () => {
    const { id } = await openSession();
    let closed = false;
    const claims: string[] = [];
    // The last use check runs with input closed. Whoever claims first wins.
    const outcome = await outcomeAfter(id, {
      inUse: async () => {
        if (closed || !await isSessionInputClosed(id, env)) return false;
        closed = true;
        await acquireAgentPermit(id, env).catch((error: Error) => claims.push(error.message));
        await setAutoCloseMode(id, "keep", env);
        return false;
      },
      destroy: async () => { throw new Error("must not run"); },
    });
    expect(claims).toEqual([expect.stringContaining("input is closed")]);
    expect(outcome).toBe("released");
    await releaseAgentPermit(await acquireAgentPermit(id, env));
  }, 20_000);

  it("adds each caller as an owner and honors the global setting", async () => {
    const { id } = await openSession();
    await releaseAgentPermit(await acquireOwnedAgentPermit(id, { ...env, T3CODE_THREAD_ID: "other" }));
    expect((await readAutoCloseState(id, env))?.owners)
      .toContainEqual(expect.objectContaining({ kind: "t3-thread", id: "other" }));
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ session: { autoClose: false } }));
    expect(await setAutoCloseMode(id, "auto", env)).toBe("off");
  });
});
