import { afterEach, describe, expect, it, vi } from "vitest";
import { startHumanTakeover, endHumanTakeover, type HumanTakeoverHandle, type NativeViewerCommand } from "@pickforge/lab-desktop-linux";
import { NativeControl } from "../src/viewer/native-control.js";

const held = vi.hoisted(() => ({ stopRenewing: vi.fn(), stop: vi.fn() }));
vi.mock("@pickforge/lab-desktop-linux", () => ({ startHumanTakeover: vi.fn(), endHumanTakeover: vi.fn() }));
vi.mock("../src/commands/takeover-hold.js", () => ({ holdHumanLease: () => held }));
afterEach(() => vi.clearAllMocks());

it("answers takeRequested with unavailable while return cleanup is pending", async () => {
  const commands: NativeViewerCommand[] = [];
  const handle = { leaseId: "lease", heartbeatMs: 100 } as HumanTakeoverHandle;
  vi.mocked(startHumanTakeover).mockResolvedValue(handle);
  let finish!: () => void;
  vi.mocked(endHumanTakeover).mockImplementation(() => new Promise((resolve) => { finish = () => resolve({ reason: "return" }); }));
  const control = new NativeControl({ sessionId: "test", env: {}, send: (command) => commands.push(command),
    kill() {}, taken() {}, returned() {} });
  await control.take();
  control.viewerExited();
  const ending = control.end("returned");
  await vi.waitFor(() => expect(endHumanTakeover).toHaveBeenCalled());
  await control.take();
  expect(commands).toContainEqual({ cmd: "control", state: "revoked", leaseId: "", reason: "unavailable" });
  finish();
  await ending;
});

it("surfaces explicit startup acquisition failures while answering the viewer", async () => {
  const send = vi.fn();
  vi.mocked(startHumanTakeover).mockRejectedValue(new Error("Lease drain timeout"));
  const control = new NativeControl({ sessionId: "test", env: {}, send, kill() {}, taken() {}, returned() {} });
  await expect(control.take(true)).rejects.toThrow("Lease drain timeout");
  expect(send).toHaveBeenCalledWith({ cmd: "control", state: "revoked", leaseId: "", reason: "unavailable" });
});

describe("control lifecycle", () => {
  const handle = { sessionId: "test", leaseId: "lease", heartbeatMs: 100 } as HumanTakeoverHandle;
  const env = { PICKFORGE_HOME: "/nonexistent" };

  function mockTakeover(order: string[]): void {
    vi.mocked(startHumanTakeover).mockImplementation(async () => {
      order.push("acquire");
      return handle as never;
    });
    vi.mocked(endHumanTakeover).mockImplementation(async (_handle, opts) => {
      order.push("release");
      return { reason: opts.reason };
    });
  }

  it("keeps the heartbeat until input stops and the lease is released", async () => {
    const order: string[] = [];
    mockTakeover(order);
    held.stopRenewing.mockImplementation(() => { order.push("stopRenewing"); });
    const returned = vi.fn();
    const control = new NativeControl({ sessionId: "test", env, send() {}, kill() {},
      taken: () => order.push("input"), returned });
    await control.take();
    control.viewerReady();
    control.viewerExited();
    await control.end("returned");
    expect(order).toEqual(["acquire", "input", "release", "stopRenewing"]);
    expect(held.stop).toHaveBeenCalledOnce();
    expect(returned).toHaveBeenCalledWith("returned");
  });

  it("keeps the watchdog alive when cleanup fails", async () => {
    vi.mocked(startHumanTakeover).mockResolvedValue(handle);
    vi.mocked(endHumanTakeover).mockRejectedValue(new Error("cleanup failed"));
    const returned = vi.fn();
    const control = new NativeControl({ sessionId: "test", env, send() {}, kill() {}, taken() {}, returned });
    await control.take();
    control.viewerExited();
    await control.end("lease-lost");
    expect(returned).toHaveBeenCalledWith("lease-lost");
    expect(held.stopRenewing).toHaveBeenCalled();
    expect(held.stop).not.toHaveBeenCalled();
  });
});
