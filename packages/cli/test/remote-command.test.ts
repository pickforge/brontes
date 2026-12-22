import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const daemon = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(), list: vi.fn(), lease: vi.fn() }));
vi.mock("@pickforge/lab-core", async (orig) => ({
  ...(await orig<typeof import("@pickforge/lab-core")>()),
  startDaemon: daemon.start,
  stopProcessGroupVerified: (...a: unknown[]) => daemon.stop(...a),
  listSessions: (...a: unknown[]) => daemon.list(...a),
  readHumanLease: (...a: unknown[]) => daemon.lease(...a),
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
const { stopProcessGroupVerified: realStop } = await vi.importActual<typeof import("@pickforge/lab-core")>("@pickforge/lab-core");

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
    daemon.stop.mockReset().mockImplementation(realStop);
    daemon.list.mockReset().mockResolvedValue([]);
    daemon.lease.mockReset().mockResolvedValue(undefined);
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
    expect(out.at(-2)).toContain("0 sessões");
    expect(await runRemoteStart({ json: true }, env)).toBe(0);
    expect(last()).toMatchObject({ reused: true, port: hub.port });
    expect(await runRemoteStart({}, env)).toBe(0);
    expect(out.at(-1)).toContain("em execução");
    expect(daemon.start).not.toHaveBeenCalled();
  });

  it("mints a launch URL for the hub or one session and validates input", async () => {
    const hub = await liveHub();
    const directEnv = { PICKFORGE_HOME: home };
    expect(await runRemoteUrl({ json: true }, directEnv)).toBe(0);
    expect(last().url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${hub.port}/#code=`));
    expect(last().embed).toBe("direct");
    expect(await runRemoteUrl({ json: true, session: "brow-abc123" }, directEnv)).toBe(0);
    expect(last()).toMatchObject({ sessionId: "brow-abc123", embed: "direct", autoControl: false });
    expect(last().path).toMatch(/^\/s\/brow-abc123#code=/);

    // Auto-detects T3 Code env and supports explicit --embed / --control flags.
    expect(await runRemoteUrl({ json: true, session: "brow-abc123" }, { ...directEnv, T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:3773/mcp" })).toBe(0);
    expect(last()).toMatchObject({ embed: "t3", autoControl: false });
    expect(last().path).toContain("&embed=t3");
    expect(await runRemoteUrl({ json: true, session: "brow-abc123", embed: "direct", control: true }, { ...directEnv, T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:3773/mcp" })).toBe(0);
    expect(last()).toMatchObject({ embed: "direct", autoControl: true });
    expect(last().path).toContain("&embed=direct");
    expect(last().path).toContain("&control=1");
    expect(last().path).not.toContain("embed=t3");
    expect(await runRemoteUrl({ embed: "bogus" }, directEnv)).toBe(1);
    expect(err.at(-1)).toContain("Invalid --embed");

    expect(await runRemoteUrl({ session: "../bad" }, directEnv)).toBe(1);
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
    expect(await runRemoteStart({ port: "abc" }, env)).toBe(1);
    expect(await runRemoteUrl({ port: "70000" }, env)).toBe(1);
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

  describe("hub from another build", () => {
    // A hub started before #672 wrote no build into its state file; a later one writes its own.
    async function legacyHub(build?: unknown): Promise<{ hub: RemoteHub; state: Record<string, any> }> {
      const hub = await liveHub();
      const { build: _build, ...state } = JSON.parse(fs.readFileSync(remoteStatePath(env), "utf8"));
      writeState(build === undefined ? state : { ...state, build });
      return { hub, state };
    }
    const otherBuild = { version: "0.0.1", id: "0123456789ab" };
    const humanLease = (ownerPid: number, ownerStartTicks: number) => ({
      leaseId: "l1", sessionId: "desk-1", ownerPid, ownerStartTicks, createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(), ttlMs: 60_000, heartbeatMs: 1_000,
    });
    // Same request the T3 preview tab sends through `environment-port`.
    const t3Get = (port: number): Promise<number> => new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/", headers: { Host: `localhost:${port}` } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).on("error", reject);
    });
    const restartOnStop = (old: RemoteHub): void => {
      daemon.stop.mockImplementation(async () => {
        await old.close();
        return { outcome: "terminated", signaled: true };
      });
      daemon.start.mockImplementation(async (_cmd: string, args: string[]) => {
        const port = Number(args[args.indexOf("--port") + 1]);
        const hub = await startRemoteHub({ port, token: TOKEN, registryEnv: env });
        hubs.push(hub);
        await writeRemoteStateFile(hub.port, TOKEN, env);
        return { release: vi.fn() };
      });
    };

    it("restarts it on the same port for start and url, and serves the T3 localhost Host", async () => {
      const { hub: old, state } = await legacyHub();
      expect(await runRemoteStatus({ json: true }, env)).toBe(0);
      expect(last()).toMatchObject({ running: true, hubBuild: null, sameBuild: false });
      expect(last().installedBuild.version).toMatch(/^\d+\.\d+\.\d+/);

      // A human lease held by another process does not block the restart.
      fs.mkdirSync(path.join(home, "sessions", "desk-1"), { recursive: true });
      fs.writeFileSync(path.join(home, "sessions", "desk-1", "human.lease.json"), "{}");
      daemon.lease.mockResolvedValue(humanLease(1, 1));
      restartOnStop(old);
      expect(await runRemoteStart({ json: true }, env)).toBe(0);
      expect(last()).toMatchObject({ reused: false, replacedPid: state.pid, port: old.port });
      expect(daemon.stop).toHaveBeenCalledWith({ pid: state.pid, startTicks: state.startTicks });
      expect(await t3Get(old.port)).toBe(200);
      expect(await runRemoteStatus({ json: true }, env)).toBe(0);
      expect(last()).toMatchObject({ sameBuild: true, hubBuild: last().installedBuild });

      // A #672+ hub from another build stops new grants before it is stopped.
      const again = await legacyHub(otherBuild);
      const drain = vi.spyOn(again.hub.control, "drainIfIdle");
      restartOnStop(again.hub);
      expect(await runRemoteUrl({ json: true, ensure: false }, env)).toBe(0);
      expect(drain).toHaveReturnedWith([]);
      expect(last().url).toContain(`:${again.hub.port}/#code=`);
      expect(daemon.start).toHaveBeenCalledTimes(2);
    });

    it("refuses to restart while the old hub holds human control", async () => {
      const { hub, state } = await legacyHub();
      // The lease is found from the session directory even when the session record is unreadable.
      // An orphaned directory without a lease file is skipped, even if reading it would throw.
      fs.mkdirSync(path.join(home, "sessions", "desk-1"), { recursive: true });
      fs.writeFileSync(path.join(home, "sessions", "desk-1", "human.lease.json"), "{}");
      fs.mkdirSync(path.join(home, "sessions", "orphan-1"), { recursive: true });
      daemon.lease.mockImplementation(async (id: string) => {
        if (id === "orphan-1") throw new Error("Takeover coordination identity changed");
        return id === "desk-1" ? humanLease(state.pid, state.startTicks) : undefined;
      });
      expect(await runRemoteStart({}, env)).toBe(1);
      expect(err.at(-1)).toContain("controle humano em desk-1");
      expect(await runRemoteUrl({}, env)).toBe(1);
      // A session directory that cannot be inspected fails the check instead of hiding a lease.
      if (process.getuid?.() !== 0) {
        const locked = path.join(home, "sessions", "locked-1");
        fs.mkdirSync(locked, { mode: 0o000 });
        expect(await runRemoteStart({}, env)).toBe(1);
        expect(err.at(-1)).toContain("EACCES");
        fs.chmodSync(locked, 0o700);
      }
      expect(await runRemoteStop({ json: true, ifStale: true }, env)).toBe(0);
      expect(last()).toMatchObject({ stopped: false, reason: "human-control", sessions: ["desk-1"] });
      expect(daemon.stop).not.toHaveBeenCalled();
      expect(daemon.start).not.toHaveBeenCalled();
      expect(await runRemoteStatus({ json: true }, env)).toBe(0);
      expect(last()).toMatchObject({ running: true, pid: state.pid, port: hub.port });

      // A #672+ hub answers for its own control slots.
      await legacyHub(otherBuild);
      daemon.lease.mockResolvedValue(undefined);
      vi.spyOn(hubs.at(-1)!.control, "drainIfIdle").mockReturnValue(["desk-9"]);
      expect(await runRemoteUrl({}, env)).toBe(1);
      expect(err.at(-1)).toContain("controle humano em desk-9");
      expect(daemon.stop).not.toHaveBeenCalled();
    });

    it("stops only a stale hub with --if-stale", async () => {
      expect(await runRemoteStop({ json: true, ifStale: true }, env)).toBe(0);
      expect(last()).toMatchObject({ stopped: false, reason: "not-running" });
      await liveHub();
      expect(await runRemoteStop({ json: true, ifStale: true }, env)).toBe(0);
      expect(last()).toMatchObject({ stopped: false, reason: "current-build" });
      const { hub } = await legacyHub();
      daemon.stop.mockResolvedValue({ outcome: "terminated", signaled: true });
      expect(await runRemoteStop({ json: true, ifStale: true }, env)).toBe(0);
      expect(last()).toMatchObject({ stopped: true, reason: "other-build", port: hub.port });
      expect(fs.existsSync(remoteStatePath(env))).toBe(false);
    });
  });
});
