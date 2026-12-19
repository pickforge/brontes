import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const renew = vi.hoisted(() => vi.fn());
const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("@pickforge/lab-desktop-linux", () => ({ renewHumanTakeover: renew }));
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

import { defaultSpawnWatchdog, holdHumanLease } from "../src/commands/takeover-hold.js";

const handle = (over: Record<string, unknown> = {}) =>
  ({
    sessionId: "brow-abc123",
    leaseId: "lease-1",
    heartbeatMs: 1_000,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...over,
  }) as never;

describe("holdHumanLease", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    renew.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("renews on each heartbeat and kills the watchdog once on stop", async () => {
    renew.mockResolvedValue({ expiresAt: new Date(Date.now() + 90_000).toISOString() });
    const kill = vi.fn();
    const onRenew = vi.fn();
    const onLost = vi.fn();
    const held = holdHumanLease(handle(), { registryEnv: {}, onLost, onRenew, spawnWatchdog: () => ({ kill }) });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onRenew).toHaveBeenCalledTimes(1);
    held.stop();
    held.stop();
    expect(kill).toHaveBeenCalledTimes(1);
    expect(held.lost).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it("is lost when the lease vanishes, renewal fails, renewal is refused, or the deadline passes", async () => {
    for (const setup of [
      () => renew.mockResolvedValue(undefined),
      () => renew.mockRejectedValue(new Error("fs")),
    ]) {
      renew.mockReset();
      setup();
      const onLost = vi.fn();
      const held = holdHumanLease(handle(), { registryEnv: {}, onLost, existingWatchdog: { kill: vi.fn() } });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(onLost).toHaveBeenCalledTimes(1);
      expect(held.lost).toBe(true);
      held.stop();
    }
    const refused = vi.fn();
    holdHumanLease(handle(), { registryEnv: {}, onLost: refused, shouldRenew: () => false, existingWatchdog: { kill: vi.fn() } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refused).toHaveBeenCalledTimes(1);
    expect(renew).toHaveBeenCalledTimes(1);

    const expired = vi.fn();
    holdHumanLease(handle({ expiresAt: new Date(Date.now() + 500).toISOString(), heartbeatMs: 10_000 }), {
      registryEnv: {},
      onLost: expired,
      existingWatchdog: { kill: vi.fn() },
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it("does not report loss after stopRenewing and skips overlapping renewals", async () => {
    let resolveRenew!: (v: unknown) => void;
    renew.mockImplementation(() => new Promise((r) => (resolveRenew = r)));
    const onLost = vi.fn();
    const held = holdHumanLease(handle(), { registryEnv: {}, onLost, existingWatchdog: { kill: vi.fn() } });
    await vi.advanceTimersByTimeAsync(1_000);
    held.stopRenewing();
    resolveRenew(undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onLost).not.toHaveBeenCalled();
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it("ignores a late renewal result when overlapping heartbeats are skipped", async () => {
    let resolveRenew!: (v: unknown) => void;
    renew.mockImplementation(() => new Promise((r) => (resolveRenew = r)));
    const held = holdHumanLease(handle(), { registryEnv: {}, onLost: vi.fn(), existingWatchdog: { kill: vi.fn() } });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(renew).toHaveBeenCalledTimes(1);
    resolveRenew(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(held.lost).toBe(true);
  });
});

describe("defaultSpawnWatchdog", () => {
  const argv1 = process.argv[1];
  afterEach(() => {
    process.argv[1] = argv1!;
    spawnMock.mockReset();
  });

  it("is a no-op without a CLI entry point", () => {
    process.argv[1] = undefined as never;
    expect(() => defaultSpawnWatchdog(handle()).kill()).not.toThrow();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("spawns a detached sibling with VNC identity and terminates it once", () => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn(), kill: vi.fn() });
    spawnMock.mockReturnValue(child);
    process.argv[1] = "/tmp/cli.js";
    const wd = defaultSpawnWatchdog(handle({ unstoppedVnc: { vncPid: 7, vncPort: 5900, vncStartTimeTicks: 11 } }));
    const args = spawnMock.mock.calls[0]![1] as string[];
    expect(args).toEqual(expect.arrayContaining(["takeover-watchdog", "--lease", "lease-1", "--vnc-pid", "7", "--vnc-port", "5900", "--vnc-start-ticks", "11"]));
    expect(spawnMock.mock.calls[0]![2]).toMatchObject({ detached: true, stdio: "ignore" });
    child.emit("error", new Error("spawn"));
    wd.kill();
    wd.kill();
    expect(child.kill).toHaveBeenCalledTimes(1);
    child.kill.mockImplementation(() => {
      throw new Error("gone");
    });
    const noTicks = defaultSpawnWatchdog(handle({ unstoppedVnc: { vncPid: 7, vncPort: 5900 } }));
    expect(spawnMock.mock.calls[1]![1]).not.toContain("--vnc-start-ticks");
    expect(() => noTicks.kill()).not.toThrow();
  });
});
