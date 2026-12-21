import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AGENT_PERMITS_DIR,
  acquireHumanLease,
  createSession,
  readProcessIdentity,
  releaseHumanLease,
  sessionDataDir,
  updateSession,
  type SessionRecord,
} from "@pickforge/lab-core";
import {
  createDeferred,
  SESSION_CHECK_FAILED_ERROR_CODE,
  SESSION_ENDED_ERROR_CODE,
  TAKEOVER_BUSY_ERROR_CODE,
  createDevtoolsPermitGate,
  createSessionEndedIntercept,
  createTakeoverBusyIntercept,
  resolveLiveBrowserSession,
  type BrowserSessionStatus,
  type LiveBrowserSession,
} from "../src/index.js";

// A test can pause a lease check of the relay right after its read.
const leaseRead = vi.hoisted(() => ({ after: undefined as ((lease: unknown) => Promise<void>) | undefined }));
vi.mock("@pickforge/lab-core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@pickforge/lab-core")>();
  return {
    ...core,
    checkHumanLeaseBusy: async (...args: Parameters<typeof core.checkHumanLeaseBusy>) => {
      const lease = await core.checkHumanLeaseBusy(...args);
      await leaseRead.after?.(lease);
      return lease;
    },
  };
});

const temporaryDirectories: string[] = [];

afterEach(() => {
  leaseRead.after = undefined;
  for (const dir of temporaryDirectories.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function temporaryDirectory(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-devtools-mcp-"));
  temporaryDirectories.push(dir);
  return dir;
}
function browserRecord(
  id: string,
  projectDir: string,
  status: SessionRecord["status"] = "running",
): SessionRecord {
  return {
    id,
    type: "browser",
    createdAt: "2026-07-12T00:00:00.000Z",
    status,
    projectDir,
    desktop: { display: ":200", xvfbPid: 11 },
    browser: {
      transport: "extension",
      browserPid: 12,
      browserStartTimeTicks: 13,
      binaryPath: "/chrome",
      profileMode: "ephemeral",
      profileDir: "/profile",
    },
  };
}

function browserStatus(
  record: SessionRecord,
  alive: boolean,
): BrowserSessionStatus {
  return {
    record,
    xvfbAlive: alive,
    displayAlive: alive,
    browserAlive: alive,
    alive,
  };
}

describe("resolveLiveBrowserSession", () => {
  it("resolves exactly one live project-local browser and pins its process", async () => {
    const project = path.resolve("/wanted");
    const wanted = browserRecord("brow-aaaaaa11", project);
    const other = browserRecord("brow-bbbbbb22", "/other");
    const dead = browserRecord("brow-cccccc33", project);
    const resolved = await resolveLiveBrowserSession({
      projectDir: project,
      env: {},
      list: async () => [other, dead, wanted],
      status: async (id) => browserStatus(id === wanted.id ? wanted : dead, id === wanted.id),
    });
    expect(resolved.record.id).toBe(wanted.id);
  });

  it("fails closed for dead, other-project, and ambiguous sessions", async () => {
    const project = "/wanted";
    const one = browserRecord("brow-aaaaaa11", project);
    const two = browserRecord("brow-bbbbbb22", project);
    const other = browserRecord("brow-cccccc33", "/other");
    await expect(
      resolveLiveBrowserSession({
        projectDir: project,
        env: {},
        list: async () => [one, other],
        status: async (id) => browserStatus(id === one.id ? one : other, false),
      }),
    ).rejects.toThrow("No live browser session for this project");
    await expect(
      resolveLiveBrowserSession({
        projectDir: project,
        env: {},
        list: async () => [one, two],
        status: async (id) => browserStatus(id === one.id ? one : two, true),
      }),
    ).rejects.toThrow(`Multiple live browser sessions for this project (${one.id}, ${two.id})`);
  });
});

async function liveSession(env: { PICKFORGE_HOME: string }, extension = false): Promise<LiveBrowserSession> {
  const identity = readProcessIdentity(process.pid);
  if (identity?.startTicks === undefined) throw new Error("own process identity is unavailable");
  const record = await createSession(
    {
      type: "browser",
      projectDir: "/project",
      status: "running",
      browser: {
        transport: extension ? "extension" : "desktop",
        browserPid: process.pid,
        browserStartTimeTicks: identity.startTicks,
        binaryPath: "/chrome",
        profileMode: "ephemeral",
        profileDir: "/profile",
      },
    },
    env,
  );
  return { record };
}

function registryEnv(): { PICKFORGE_HOME: string } {
  return { PICKFORGE_HOME: path.join(temporaryDirectory(), "home") };
}

it("refuses tool calls while the human controls the browser", async () => {
  const env = registryEnv();
  const { record } = await liveSession(env);
  const intercept = createTakeoverBusyIntercept(record.id, env);
  const message = { jsonrpc: "2.0", id: 42, method: "tools/call" } as const;
  const lease = await acquireHumanLease(record.id, env);
  expect(await intercept(message)).toMatchObject({ error: { code: TAKEOVER_BUSY_ERROR_CODE } });
  await releaseHumanLease(record.id, lease.leaseId, env);
  expect(await intercept(message)).toBeUndefined();
});

describe("createSessionEndedIntercept", () => {
  const ended = (id: number) => ({
    jsonrpc: "2.0",
    id,
    error: {
      code: SESSION_ENDED_ERROR_CODE,
      message:
        "Pickforge: the browser session has ended; create a new session and restart the DevTools relay",
    },
  });

  it("blocks when the session's Chrome is no longer the pinned live process", async () => {
    const env = registryEnv();
    const session = await liveSession(env, true);
    const pinned = session.record.browser;
    if (pinned === undefined) throw new Error("missing browser leg");
    const moved = createSessionEndedIntercept(session, env);
    await updateSession(
      session.record.id,
      { browser: { ...pinned, browserStartTimeTicks: pinned.browserStartTimeTicks + 1 } },
      env,
    );
    expect(await moved({ jsonrpc: "2.0", id: 6, method: "tools/call" })).toEqual(ended(6));

    const other = await liveSession(env, true);
    const dead = createSessionEndedIntercept(
      {
        ...other,
        record: {
          ...other.record,
          browser: { ...pinned, browserStartTimeTicks: pinned.browserStartTimeTicks + 1 },
        },
      },
      env,
    );
    await updateSession(
      other.record.id,
      { browser: { ...pinned, browserStartTimeTicks: pinned.browserStartTimeTicks + 1 } },
      env,
    );
    expect(await dead({ jsonrpc: "2.0", id: 7, method: "tools/call" })).toEqual(ended(7));
  });
});

describe("DevTools relay agent permits", () => {
  function permitCount(id: string, env: { PICKFORGE_HOME: string }): number {
    const dir = path.join(sessionDataDir(id, env), AGENT_PERMITS_DIR);
    if (!fs.existsSync(dir)) return 0;
    return fs.readdirSync(dir).filter((name) => name.endsWith(".json")).length;
  }

  it("latches the end for a session that left running and passes other messages", async () => {
    const env = registryEnv();
    const session = await liveSession(env);
    const gate = createDevtoolsPermitGate(session.record.id, env);
    expect(await gate.intercept({ jsonrpc: "2.0", id: "x", method: "tools/list" })).toBeUndefined();
    expect(await gate.intercept({ jsonrpc: "2.0", method: "notifications/cancelled" })).toBeUndefined();
    expect(permitCount(session.record.id, env)).toBe(0);
    await updateSession(session.record.id, { status: "error" }, env);
    expect(await gate.intercept({ jsonrpc: "2.0", id: 1, method: "tools/call" })).toMatchObject({
      id: 1,
      error: { code: SESSION_ENDED_ERROR_CODE },
    });
    await updateSession(session.record.id, { status: "running" }, env);
    expect(await gate.intercept({ jsonrpc: "2.0", id: 2, method: "tools/call" })).toMatchObject({
      id: 2,
      error: { code: SESSION_ENDED_ERROR_CODE },
    });
    expect(permitCount(session.record.id, env)).toBe(0);
    await gate.close();
  });

  // Root reads the record despite its mode, so the check cannot fail there.
  it.skipIf(process.getuid?.() === 0)("refuses only the call whose permit check cannot read the session", async () => {
    const env = registryEnv();
    const session = await liveSession(env);
    const gate = createDevtoolsPermitGate(session.record.id, env);
    const record = path.join(env.PICKFORGE_HOME, "sessions", `${session.record.id}.json`);
    fs.chmodSync(record, 0);
    try {
      expect(await gate.intercept({ jsonrpc: "2.0", id: 1, method: "tools/call" })).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: SESSION_CHECK_FAILED_ERROR_CODE,
          message: "Pickforge: could not check the browser session; try the call again",
        },
      });
    } finally {
      fs.chmodSync(record, 0o600);
    }
    expect(permitCount(session.record.id, env)).toBe(0);
    expect(await gate.intercept({ jsonrpc: "2.0", id: 2, method: "tools/call" })).toBeUndefined();
    expect(permitCount(session.record.id, env)).toBe(1);
    await gate.close();
    expect(permitCount(session.record.id, env)).toBe(0);
  });

  it("releases one permit per response for a reused id", async () => {
    const env = registryEnv();
    const session = await liveSession(env);
    const gate = createDevtoolsPermitGate(session.record.id, env);
    expect(await gate.intercept({ jsonrpc: "2.0", id: 5, method: "tools/call" })).toBeUndefined();
    expect(await gate.intercept({ jsonrpc: "2.0", id: 5, method: "tools/call" })).toBeUndefined();
    expect(permitCount(session.record.id, env)).toBe(2);
    // A request from the child with the same id is not a response.
    await gate.release({ jsonrpc: "2.0", id: 5, method: "roots/list" });
    await gate.release({ jsonrpc: "2.0", id: "5", result: {} });
    expect(permitCount(session.record.id, env)).toBe(2);
    await gate.release({ jsonrpc: "2.0", id: 5, result: {} });
    expect(permitCount(session.record.id, env)).toBe(1);
    await gate.release({ jsonrpc: "2.0", id: 5, error: { code: 1, message: "failed" } });
    expect(permitCount(session.record.id, env)).toBe(0);
    await gate.release({ jsonrpc: "2.0", id: 5, result: {} });
    expect(gate.takeUnanswered()).toEqual([]);
    await gate.close();
  });

  it("keeps the permit of a call admitted after a lease the watcher read has ended", async () => {
    const env = registryEnv();
    const id = (await liveSession(env)).record.id;
    const gate = createDevtoolsPermitGate(id, env, 10);
    expect(await gate.intercept({ jsonrpc: "2.0", id: 1, method: "tools/call" })).toBeUndefined();
    // The watcher reads the lease, then waits while the call is answered,
    // takeover ends and a new call is admitted.
    const read = createDeferred<void>();
    const resume = createDeferred<void>();
    leaseRead.after = async (lease) => {
      if (lease === undefined) return;
      leaseRead.after = undefined;
      read.resolve();
      await resume.promise;
    };
    const leased = acquireHumanLease(id, env);
    await read.promise;
    await gate.release({ jsonrpc: "2.0", id: 1, result: {} });
    await releaseHumanLease(id, (await leased).leaseId, env);
    expect(await gate.intercept({ jsonrpc: "2.0", id: 2, method: "tools/call" })).toBeUndefined();
    expect(permitCount(id, env)).toBe(1);
    resume.resolve();
    await delay(50);
    expect(permitCount(id, env)).toBe(1);
    await gate.close();
    expect(permitCount(id, env)).toBe(0);
  });

});
