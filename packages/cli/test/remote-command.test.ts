import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const daemon = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("@pickforge/lab-core", async (orig) => ({
  ...(await orig<typeof import("@pickforge/lab-core")>()),
  startDaemon: daemon.start,
}));

import { remoteStatePath } from "../src/remote/contract.js";
import { removeRemoteStateFile, startRemoteHub, writeRemoteStateFile, type RemoteHub } from "../src/remote/hub.js";
import {
  runRemoteHubInternal,
  runRemoteStart,
  runRemoteStatus,
  runRemoteStop,
  runRemoteUrl,
} from "../src/commands/remote.js";

const TOKEN = "t".repeat(48);

describe("brontes-lab remote commands", () => {
  let home: string;
  let env: Record<string, string>;
  let hubs: RemoteHub[];
  let out: string[];
  let err: string[];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "pf-remote-cmd-"));
    env = { ...(process.env as Record<string, string>), PICKFORGE_HOME: home };
    hubs = [];
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => void out.push(String(m)));
    vi.spyOn(console, "error").mockImplementation((m: string) => void err.push(String(m)));
    daemon.start.mockReset();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const h of hubs) await h.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function liveHub(): Promise<RemoteHub> {
    const hub = await startRemoteHub({ port: 0, token: TOKEN, registryEnv: env });
    hubs.push(hub);
    await writeRemoteStateFile(hub.port, TOKEN, env);
    return hub;
  }
  const last = (): Record<string, any> => JSON.parse(out[out.length - 1]!);
  const writeState = (state: unknown, mode = 0o600): void => {
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(remoteStatePath(env), JSON.stringify(state), { mode });
    fs.chmodSync(remoteStatePath(env), mode);
  };

  it("reports an inactive hub when no valid state exists", async () => {
    expect(await runRemoteStatus({ json: true }, env)).toBe(0);
    expect(last()).toMatchObject({ ok: true, running: false, sessions: [] });
    for (const bad of [
      { pid: "x", startTicks: 1, port: 1, token: TOKEN },
      { pid: 1, startTicks: 1, port: 0, token: TOKEN },
      { pid: 1, startTicks: 1, port: 70000, token: TOKEN },
      { pid: 1, startTicks: 1, port: 1, token: "short" },
    ]) {
      writeState(bad);
      expect(await runRemoteStatus({}, env)).toBe(0);
    }
    expect(out.at(-1)).toBe("Brontes Remote Hub inativo.");
    writeState({ pid: process.pid, startTicks: 1, port: 1, token: TOKEN }, 0o644);
    expect(await runRemoteStatus({ json: true }, env)).toBe(0);
    expect(last().running).toBe(false);
  });

  it("reports a live hub and reuses it on start", async () => {
    const hub = await liveHub();
    expect(await runRemoteStatus({ json: true }, env)).toBe(0);
    expect(last()).toMatchObject({ running: true, port: hub.port, sessions: [] });
    expect(await runRemoteStatus({}, env)).toBe(0);
    expect(out.at(-1)).toContain("0 sessões");
    expect(await runRemoteStart({ json: true }, env)).toBe(0);
    expect(last()).toMatchObject({ reused: true, port: hub.port });
    expect(await runRemoteStart({}, env)).toBe(0);
    expect(out.at(-1)).toContain("em execução");
    expect(daemon.start).not.toHaveBeenCalled();
  });

  it("mints a launch URL for the hub or one session and validates input", async () => {
    const hub = await liveHub();
    expect(await runRemoteUrl({ json: true }, env)).toBe(0);
    expect(last().url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${hub.port}/#code=`));
    expect(await runRemoteUrl({ json: true, session: "brow-abc123" }, env)).toBe(0);
    expect(last()).toMatchObject({ sessionId: "brow-abc123" });
    expect(last().path).toMatch(/^\/s\/brow-abc123#code=/);
    expect(await runRemoteUrl({ session: "../bad" }, env)).toBe(1);
    expect(err.at(-1)).toContain("Invalid --session id");
  });

  it("refuses to mint a URL without a hub when ensure is off, and starts one when allowed", async () => {
    expect(await runRemoteUrl({ ensure: false }, env)).toBe(1);
    expect(err.at(-1)).toContain("não está em execução");

    daemon.start.mockImplementation(async () => {
      await liveHub();
      return { release: vi.fn() };
    });
    expect(await runRemoteUrl({ json: true, port: "0" }, env)).toBe(0);
    expect(daemon.start).toHaveBeenCalledTimes(1);
    expect(daemon.start.mock.calls[0]![1]).toEqual(expect.arrayContaining(["internal", "remote-hub", "--port", "0"]));
    expect(last().url).toContain("#code=");
  });

  it("starts a detached hub through the daemon launcher", async () => {
    daemon.start.mockImplementation(async () => {
      await liveHub();
      return { release: vi.fn() };
    });
    expect(await runRemoteStart({ port: "0" }, env)).toBe(0);
    expect(out.at(-1)).toContain("iniciado em");
    expect(await runRemoteStart({ port: "abc" }, env)).toBe(0);
  });

  it("rejects an invalid port", async () => {
    expect(await runRemoteStart({ port: "x1" }, env)).toBe(1);
    expect(err.at(-1)).toContain("--port");
  });

  it("stops nothing when no state exists and clears the state of a dead hub", async () => {
    expect(await runRemoteStop({ json: true }, env)).toBe(0);
    expect(last()).toMatchObject({ stopped: false });
    writeState({ pid: 2 ** 22 - 3, startTicks: 5, port: 1, token: TOKEN });
    expect(await runRemoteStop({ json: true }, env)).toBe(0);
    expect(last()).toMatchObject({ stopped: true, outcome: "already-dead" });
    expect(fs.existsSync(remoteStatePath(env))).toBe(false);
    await removeRemoteStateFile(env);
  });

  it("runs the foreground hub until a termination signal and removes its state", async () => {
    const handlers: Array<() => void> = [];
    vi.spyOn(process, "once").mockImplementation(((ev: string, fn: () => void) => {
      if (ev === "SIGTERM" || ev === "SIGINT") handlers.push(fn);
      return process;
    }) as never);
    const run = runRemoteHubInternal({ port: "0" }, env);
    await vi.waitFor(() => expect(handlers.length).toBe(2));
    expect(fs.existsSync(remoteStatePath(env))).toBe(true);
    handlers[0]!();
    expect(await run).toBe(0);
    expect(fs.existsSync(remoteStatePath(env))).toBe(false);
  });

  it("runs start in the foreground when the daemon is disabled", async () => {
    const handlers: Array<() => void> = [];
    vi.spyOn(process, "once").mockImplementation(((ev: string, fn: () => void) => {
      if (ev === "SIGTERM" || ev === "SIGINT") handlers.push(fn);
      return process;
    }) as never);
    const run = runRemoteStart({ daemon: false, port: "0", json: true }, env);
    await vi.waitFor(() => expect(handlers.length).toBe(2));
    expect(out.some((l) => l.includes('"reused":false'))).toBe(true);
    handlers[0]!();
    expect(await run).toBe(0);

    const human = runRemoteStart({ daemon: false, port: "0" }, env);
    await vi.waitFor(() => expect(handlers.length).toBe(4));
    expect(out.some((l) => l.includes("Ctrl+C"))).toBe(true);
    handlers[2]!();
    expect(await human).toBe(0);
  });
});
