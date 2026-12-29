import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { readProcessGroupLeaderIdentity, stopProcessGroupVerified, type SessionRecord } from "@pickforge/lab-core";
import type { HumanTakeoverHandle, startHumanTakeover, StartHumanTakeoverOptions, X11DaemonRequest } from "@pickforge/lab-desktop-linux";
import { callAndroidDaemonSocket, startAndroidDaemonServer } from "@pickforge/lab-android";
import { runAndroidDaemonInternal } from "../src/commands/android-daemon.js";
import { startRemoteHub, type RemoteHub } from "../src/remote/hub.js";
import {
  isAllowedOrigin,
  packBinaryJpegFrame,
  sanitizeDeviceName,
  timingSafeTokenEqual,
  unpackBinaryJpegFrame,
  validateRemoteText,
} from "../src/remote/contract.js";
import { buildDaemonInputRpc, RemoteControlManager, type RemoteControlDeps } from "../src/remote/control.js";

const HUB_TOKEN = "a".repeat(48);
const SAMPLE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

function fakeSession(id = "brw-abc123"): SessionRecord {
  return {
    id,
    type: "browser",
    status: "running",
    projectDir: "/tmp/demo",
    createdAt: new Date().toISOString(),
    title: "Demo Browser",
    desktop: { display: ":99", width: 1280, height: 800, xvfbPid: 1234, xvfbStartTimeTicks: 10 },
  } as unknown as SessionRecord;
}

function fakeTakeoverHandle(sessionId: string, ttlMs = 30_000): HumanTakeoverHandle {
  return {
    sessionId,
    leaseId: `lease-${Math.random().toString(36).slice(2)}`,
    display: ":99",
    ttlMs,
    heartbeatMs: 10_000,
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    projectDir: "/tmp/demo",
    transport: "viewer",
  };
}

function httpReq(
  port: number,
  method: string,
  route: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; raw: Buffer }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: route,
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...(payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) }),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, raw: Buffer.concat(chunks) }));
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe("Brontes Remote Hub security, auth, streaming, and exclusive control", () => {
  const hubs: RemoteHub[] = [];
  afterEach(async () => {
    while (hubs.length > 0) {
      await hubs.pop()!.close();
    }
  });

  it("packs/unpacks BRJF frames and enforces text bounds", () => {
    const packed = packBinaryJpegFrame({
      sessionWidth: 1280,
      sessionHeight: 800,
      frameWidth: 640,
      frameHeight: 400,
      seq: 7,
      jpeg: SAMPLE_JPEG,
    });
    const unpacked = unpackBinaryJpegFrame(packed);
    expect(unpacked).toBeDefined();
    expect(unpacked?.sessionWidth).toBe(1280);
    expect(unpacked?.frameWidth).toBe(640);
    expect(unpacked?.seq).toBe(7);
    expect(unpacked?.jpeg.equals(SAMPLE_JPEG)).toBe(true);
    expect(validateRemoteText("olá\n")).toBe("olá");
    expect(validateRemoteText("a\x00b")).toBeUndefined();
    expect(validateRemoteText("x".repeat(4097))).toBeUndefined();
  });

  it("enforces Host/Origin, single-use launch code, cookie+token+CSRF, and session scoping", async () => {
    const hub = await startRemoteHub({
      port: 0,
      token: HUB_TOKEN,
      listLabSessions: async () => [fakeSession("brw-1"), fakeSession("brw-2")],
    });
    hubs.push(hub);

    // Rejects spoofed Host header, accepts t3lo.test:<port> for iOS T3 tunnel.
    const badHost = await httpReq(hub.port, "GET", "/", { Host: "evil.example:80" });
    expect(badHost.status).toBe(403);
    const iosHost = await httpReq(hub.port, "GET", "/", { Host: `t3lo.test:${hub.port}` });
    expect(iosHost.status).toBe(200);
    expect(iosHost.headers["content-security-policy"]).toContain("frame-ancestors 'none'");

    // Mint scoped launch code with Hub Bearer; exchange once, replay fails.
    const mint = await httpReq(hub.port, "POST", "/api/launch", { Authorization: `Bearer ${HUB_TOKEN}` }, { sessionId: "brw-1" });
    expect(mint.status).toBe(200);
    const { code } = JSON.parse(mint.raw.toString("utf8")) as { code: string };

    const ex1 = await httpReq(hub.port, "POST", "/api/launch/exchange", { Origin: `http://127.0.0.1:${hub.port}` }, { code });
    expect(ex1.status).toBe(200);
    const cookie = (ex1.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
    expect(ex1.headers["set-cookie"]?.[0]).toContain("HttpOnly");
    expect(ex1.headers["set-cookie"]?.[0]).toContain("SameSite=Strict");
    const grant = JSON.parse(ex1.raw.toString("utf8")) as { sessionToken: string; csrfToken: string };

    const ex2 = await httpReq(hub.port, "POST", "/api/launch/exchange", {}, { code });
    expect(ex2.status).toBe(401);

    // Cookie alone without X-Brontes-Remote-Token is rejected (cross-port RFC 6265 defense).
    const cookieOnly = await httpReq(hub.port, "GET", "/api/sessions", { Cookie: cookie });
    expect(cookieOnly.status).toBe(401);

    // Scoped grant sees only brw-1 and cannot destroy or create sessions.
    const list = await httpReq(hub.port, "GET", "/api/sessions", {
      Cookie: cookie,
      "X-Brontes-Remote-Token": grant.sessionToken,
    });
    expect(list.status).toBe(200);
    const sessions = (JSON.parse(list.raw.toString("utf8")) as { sessions: Array<{ id: string }> }).sessions;
    expect(sessions.map((s) => s.id)).toEqual(["brw-1"]);

    const forbiddenCreate = await httpReq(
      hub.port,
      "POST",
      "/api/sessions",
      {
        Cookie: cookie,
        Origin: `http://127.0.0.1:${hub.port}`,
        "X-Brontes-Remote-Token": grant.sessionToken,
        "X-Brontes-Csrf": grant.csrfToken,
      },
      { type: "browser" },
    );
    expect(forbiddenCreate.status).toBe(403);

    // Only the Hub token can stop new control grants.
    const webDrain = await httpReq(
      hub.port,
      "POST",
      "/api/drain",
      { Cookie: cookie, Origin: `http://127.0.0.1:${hub.port}`, "X-Brontes-Remote-Token": grant.sessionToken, "X-Brontes-Csrf": grant.csrfToken },
      {},
    );
    expect(webDrain.status).toBe(401);

    // Rejects tokens in WS query string.
    const wsRejected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/sessions/brw-1?token=${HUB_TOKEN}`, {
        headers: { Origin: `http://127.0.0.1:${hub.port}` },
      });
      ws.on("unexpected-response", (_req, res) => resolve(res.statusCode === 400));
      ws.on("error", () => {});
    });
    expect(wsRejected).toBe(true);
  });

  it("enforces exclusive single-writer control, generation/seq ordering, lease safety margin, and releaseAll", async () => {
    const rpcCalls: X11DaemonRequest[] = [];
    const revokedA: string[] = [];
    let now = 1_000;
    const mgr = new RemoteControlManager({
      nowMs: () => now,
      heartbeatTimeoutMs: 5_000,
      leaseSafetyMarginMs: 4_000,
      ensureDaemon: async () => "/tmp/sock",
      startTakeover: (async (sid: string, opts?: StartHumanTakeoverOptions) => {
        expect(opts?.transport).toBe("viewer");
        return fakeTakeoverHandle(sid, 10_000);
      }) as typeof startHumanTakeover,
      endTakeover: async () => ({ leaseId: "x", sessionId: "brw-1", vncState: "none", evidence: {} }) as never,
      releaseStuck: async () => {},
      spawnWatchdog: () => ({ kill: vi.fn() }),
      callDaemon: async (_sid, _env, req) => {
        rpcCalls.push(req);
        return { status: "ok", response: { ok: true } };
      },
    });

    const a = await mgr.acquire({
      sessionId: "brw-1",
      env: {},
      controllerId: "dev-a",
      controllerDevice: "Celular A",
      callbacks: { onRevoked: (r) => revokedA.push(r) },
    });
    expect(a.ok).toBe(true);
    if (!a.ok) return;

    const okClick = await mgr.dispatchInput({
      sessionId: "brw-1",
      controllerId: "dev-a",
      generation: a.generation,
      seq: 1,
      action: { kind: "click", x: 100, y: 200 },
    });
    expect(okClick.ok).toBe(true);

    // Stale seq is rejected.
    const staleSeq = await mgr.dispatchInput({
      sessionId: "brw-1",
      controllerId: "dev-a",
      generation: a.generation,
      seq: 1,
      action: { kind: "click", x: 100, y: 200 },
    });
    expect(staleSeq.ok).toBe(false);

    // Second device explicitly taking control revokes first device and calls releaseAll.
    const b = await mgr.acquire({
      sessionId: "brw-1",
      env: {},
      controllerId: "dev-b",
      controllerDevice: "Desktop B",
      callbacks: { onRevoked: () => {} },
    });
    expect(b.ok).toBe(true);
    expect(revokedA).toEqual(["taken-over"]);
    expect(rpcCalls.some((r) => r.op === "releaseAll")).toBe(true);
    if (!b.ok) return;
    expect(b.generation).toBeGreaterThan(a.generation);
    expect(mgr.drainIfIdle(1_000)).toEqual(["brw-1"]);

    // Input within LEASE_SAFETY_MARGIN_MS of lease expiry is blocked before checkHumanLeaseBusy opens.
    now += 7_000;
    const nearExpiry = await mgr.dispatchInput({
      sessionId: "brw-1",
      controllerId: "dev-b",
      generation: b.generation,
      seq: 1,
      action: { kind: "click", x: 50, y: 50 },
    });
    expect(nearExpiry.ok).toBe(false);
    await mgr.releaseAll("stopping");

    // An idle drain refuses new grants until it expires.
    expect(mgr.drainIfIdle(1_000)).toEqual([]);
    const grant = { sessionId: "brw-1", env: {}, controllerId: "dev-c", controllerDevice: "C", callbacks: { onRevoked: () => {} } };
    expect(await mgr.acquire(grant)).toMatchObject({ ok: false, error: expect.stringContaining("reiniciando") });
    now += 1_001;
    expect((await mgr.acquire(grant)).ok).toBe(true);
    await mgr.releaseAll("stopping");
  });

  it("retains the recovery watchdog when cleanup fails on release", async () => {
    const watchdogKill = vi.fn();
    const mgr = new RemoteControlManager({
      ensureDaemon: async () => "/tmp/fake-daemon",
      startTakeover: (async (sid: string) => fakeTakeoverHandle(sid, 20_000)) as unknown as typeof startHumanTakeover,
      endTakeover: async () => { throw new Error("cleanup failed"); },
      releaseStuck: async () => {},
      spawnWatchdog: () => ({ kill: watchdogKill }),
      callDaemon: async () => ({ status: "ok", response: { ok: true } }),
    });
    const res = await mgr.acquire({
      sessionId: "brw-fail",
      env: {},
      controllerId: "dev-c",
      controllerDevice: "Celular",
      callbacks: { onRevoked: () => {} },
    });
    expect(res.ok).toBe(true);
    await mgr.release({ sessionId: "brw-fail", controllerId: "dev-c", reason: "returned" });
    expect(watchdogKill).not.toHaveBeenCalled();
  });

  it("validates contract helpers and tolerates malformed frames", () => {
    expect(unpackBinaryJpegFrame(Buffer.from("BRJF"))).toBeUndefined();
    expect(unpackBinaryJpegFrame(Buffer.alloc(40))).toBeUndefined();
    const huge = packBinaryJpegFrame({ sessionWidth: 0, sessionHeight: 1e9, frameWidth: 1, frameHeight: 1, seq: -1, jpeg: SAMPLE_JPEG });
    expect(unpackBinaryJpegFrame(huge)).toMatchObject({ sessionWidth: 1, sessionHeight: 0xffff });
    expect(validateRemoteText("a\r\nb\rc")).toBe("a\nb\nc");
    expect(validateRemoteText("\n")).toBeUndefined();
    expect(validateRemoteText(5)).toBeUndefined();
    expect(validateRemoteText("a\x7f")).toBeUndefined();
    expect(sanitizeDeviceName(undefined)).toBe("Dispositivo remoto");
    expect(sanitizeDeviceName("\x01\x02 ")).toBe("Dispositivo remoto");
    expect([...sanitizeDeviceName("x".repeat(100))]).toHaveLength(64);
    expect(timingSafeTokenEqual(undefined, "a")).toBe(false);
    expect(timingSafeTokenEqual("a", "")).toBe(false);
    expect(timingSafeTokenEqual("ab", "abc")).toBe(false);
    expect(timingSafeTokenEqual("abc", "abc")).toBe(true);
    expect(isAllowedOrigin(undefined, "127.0.0.1:1", 1)).toBe(false);
    expect(isAllowedOrigin("http://127.0.0.1:1", "evil:1", 1)).toBe(false);
    expect(isAllowedOrigin("https://127.0.0.1:1", "127.0.0.1:1", 1)).toBe(true);
    expect(isAllowedOrigin("http://evil", "127.0.0.1:1", 1)).toBe(false);
  });

  it("maps remote input actions to bounded daemon RPCs", () => {
    expect(buildDaemonInputRpc({ kind: "move", x: 1.4, y: 2 })).toEqual({ op: "move", x: 1, y: 2 });
    expect(buildDaemonInputRpc({ kind: "mouseDown", x: 12, y: 34, button: 1 })).toEqual({ op: "mouseDown", x: 12, y: 34, button: 1 });
    expect(buildDaemonInputRpc({ kind: "mouseUp", x: 12, y: 34, button: 1 })).toEqual({ op: "mouseUp", x: 12, y: 34, button: 1 });
    expect(buildDaemonInputRpc({ kind: "move", x: -1, y: 2 })).toBeUndefined();
    expect(buildDaemonInputRpc({ kind: "move", x: NaN, y: 2 })).toBeUndefined();
    expect(buildDaemonInputRpc({ kind: "click", x: 1, y: 2 })).toEqual({ op: "click", x: 1, y: 2, button: 1 });
    expect(buildDaemonInputRpc({ kind: "doubleClick", x: 1, y: 2, button: 3 })).toEqual({ op: "doubleClick", x: 1, y: 2, button: 3 });
    expect(buildDaemonInputRpc({ kind: "click", x: 1, y: 2, button: 9 })).toBeUndefined();
    expect(buildDaemonInputRpc({ kind: "scroll", deltaX: 0, deltaY: 0 })).toBeUndefined();
    expect(buildDaemonInputRpc({ kind: "scroll", deltaX: 0, deltaY: 100000 })).toBeUndefined();
    expect(buildDaemonInputRpc({ kind: "scroll", deltaX: NaN, deltaY: 1 })).toBeUndefined();
    expect(buildDaemonInputRpc({ kind: "scroll", deltaX: 1, deltaY: 2, x: 3 })).toBeUndefined();
    expect(buildDaemonInputRpc({ kind: "scroll", deltaX: 1, deltaY: 2 })).toEqual({ op: "scroll", deltaX: 1, deltaY: 2 });
    expect(buildDaemonInputRpc({ kind: "scroll", deltaX: 1, deltaY: 2, x: 3, y: 4 })).toEqual({ op: "scroll", deltaX: 1, deltaY: 2, x: 3, y: 4 });
    expect(buildDaemonInputRpc({ kind: "scroll", deltaX: 1, deltaY: 2, x: -3, y: 4 })).toBeUndefined();
    const drag = { kind: "drag", fromX: 1, fromY: 2, toX: 3, toY: 4 } as const;
    expect(buildDaemonInputRpc(drag)).toMatchObject({ op: "drag", button: 1, durationMs: 250 });
    expect(buildDaemonInputRpc({ ...drag, durationMs: 60_000 })).toBeUndefined();
    expect(buildDaemonInputRpc({ ...drag, button: 0 })).toBeUndefined();
    expect(buildDaemonInputRpc({ ...drag, toX: -1 })).toBeUndefined();
    expect(buildDaemonInputRpc({ kind: "typeText", text: "ola" })).toEqual({ op: "typeText", text: "ola" });
    expect(buildDaemonInputRpc({ kind: "paste", text: "a\0" })).toBeUndefined();
    expect(buildDaemonInputRpc({ kind: "pressKey", key: "Return" })).toEqual({ op: "pressKey", key: "Return" });
    expect(buildDaemonInputRpc({ kind: "pressKey", key: "" })).toBeUndefined();
    expect(buildDaemonInputRpc({ kind: "pressKey", key: "a\0" })).toBeUndefined();
    expect(buildDaemonInputRpc({ kind: "bogus" } as never)).toBeUndefined();
  });

  describe("control manager lease lifecycle", () => {
    function makeMgr(over: Partial<RemoteControlDeps> = {}, nowRef = { now: 1_000 }) {
      const calls: X11DaemonRequest[] = [];
      const ended: string[] = [];
      const mgr = new RemoteControlManager({
        nowMs: () => nowRef.now,
        heartbeatTimeoutMs: 5_000,
        leaseSafetyMarginMs: 1_000,
        ensureDaemon: async () => "/tmp/sock",
        startTakeover: (async (sid: string) => fakeTakeoverHandle(sid, 60_000)) as unknown as typeof startHumanTakeover,
        endTakeover: (async (_h: unknown, o?: { reason?: string }) => {
          ended.push(o?.reason ?? "");
          return {} as never;
        }) as never,
        releaseStuck: async () => {},
        spawnWatchdog: () => ({ kill: vi.fn() }),
        callDaemon: async (_s, _e, req) => {
          calls.push(req);
          return { status: "ok", response: { ok: true } };
        },
        ...over,
      });
      return { mgr, calls, ended, nowRef };
    }
    const acq = (mgr: RemoteControlManager, id = "dev-1") =>
      mgr.acquire({ sessionId: "brw-1", env: {}, controllerId: id, controllerDevice: "D", callbacks: { onRevoked: () => {} } });
    const click = { kind: "click", x: 1, y: 1 } as const;

    it("is idempotent for the same controller and reports snapshots", async () => {
      const { mgr } = makeMgr();
      expect(mgr.snapshot("brw-1")).toMatchObject({ hasControl: false, generation: 0 });
      const a = await acq(mgr);
      const again = await acq(mgr);
      expect(again).toMatchObject({ ok: true, generation: (a as { generation: number }).generation });
      expect(mgr.snapshot("brw-1")).toMatchObject({ hasControl: true, controllerId: "dev-1" });
      expect(mgr.isController("brw-1", "dev-1")).toBe(true);
      expect(mgr.isController("brw-1", "dev-2")).toBe(false);
      expect(mgr.heartbeat("brw-1", "dev-1", 1)).toBe(true);
      expect(mgr.heartbeat("brw-1", "dev-1", 99)).toBe(false);
      expect(mgr.heartbeat("brw-1", "other", 1)).toBe(false);
      await mgr.release({ sessionId: "brw-1", controllerId: "other", reason: "returned" });
      expect(mgr.isController("brw-1", "dev-1")).toBe(true);
      await mgr.releaseAll();
      expect(mgr.snapshot("brw-1").hasControl).toBe(false);
      expect(mgr.snapshot("brw-1").generation).toBe(1);
    });

    it("fails closed when the daemon or takeover is unavailable", async () => {
      const noDaemon = makeMgr({ ensureDaemon: async () => undefined });
      expect(await acq(noDaemon.mgr)).toMatchObject({ ok: false });
      const noLease = makeMgr({ startTakeover: (async () => { throw new Error("busy"); }) as never });
      expect(await acq(noLease.mgr)).toMatchObject({ ok: false });
    });

    it("rejects inputs from non-controllers, stale generations and invalid actions", async () => {
      const { mgr, calls } = makeMgr();
      const base = { sessionId: "brw-1", controllerId: "dev-1", generation: 1, seq: 1, action: click };
      expect(await mgr.dispatchInput(base)).toMatchObject({ ok: false, code: "NO_CONTROL" });
      await acq(mgr);
      expect(await mgr.dispatchInput({ ...base, generation: 7 })).toMatchObject({ code: "STALE_GENERATION" });
      expect(await mgr.dispatchInput({ ...base, seq: 1.5 })).toMatchObject({ code: "STALE_SEQ" });
      expect(await mgr.dispatchInput({ ...base, seq: 0 })).toMatchObject({ code: "STALE_SEQ" });
      expect(await mgr.dispatchInput({ ...base, action: { kind: "move", x: -1, y: 0 } })).toMatchObject({ code: "INVALID_INPUT" });
      expect(calls).toEqual([]);
      expect(await mgr.dispatchInput(base)).toEqual({ ok: true });
      expect(calls).toHaveLength(1);
    });

    it("revokes after heartbeat expiry and reports daemon failures", async () => {
      const { mgr, ended, nowRef } = makeMgr();
      await acq(mgr);
      nowRef.now += 6_000;
      const res = await mgr.dispatchInput({ sessionId: "brw-1", controllerId: "dev-1", generation: 1, seq: 1, action: click });
      expect(res).toMatchObject({ ok: false, code: "HEARTBEAT_EXPIRED" });
      expect(ended).toEqual(["timeout"]);
      expect(mgr.snapshot("brw-1").hasControl).toBe(false);

      let fail = false;
      const failing = makeMgr({
        callDaemon: async (_s, _e, req) => (fail && req.op !== "releaseAll" ? { status: "unavailable" } : { status: "ok", response: { ok: true } }),
      });
      await acq(failing.mgr);
      fail = true;
      expect(await failing.mgr.dispatchInput({ sessionId: "brw-1", controllerId: "dev-1", generation: 2 - 1, seq: 1, action: click })).toMatchObject({ code: "INPUT_FAILED" });
    });

    it("never ends the takeover when stuck input cannot be released, and survives callback errors", async () => {
      const { mgr, ended } = makeMgr({
        callDaemon: async () => { throw new Error("socket"); },
        releaseStuck: async () => { throw new Error("x11"); },
      });
      const revoked: string[] = [];
      await mgr.acquire({
        sessionId: "brw-1", env: {}, controllerId: "dev-1", controllerDevice: "D",
        callbacks: { onRevoked: (r) => { revoked.push(r); throw new Error("cb"); }, onStateChanged: () => { throw new Error("cb"); } },
      }).catch(() => {});
      await mgr.release({ sessionId: "brw-1", reason: "disconnected" });
      expect(ended).toEqual([]);
      expect(revoked).toEqual(["disconnected"]);
    });

    it("accepts stuck-key release through the daemon when the X11 fallback fails, and ends the takeover on error", async () => {
      const a = makeMgr({ releaseStuck: async () => { throw new Error("x11"); } });
      await acq(a.mgr);
      await a.mgr.release({ sessionId: "brw-1", reason: "returned" });
      expect(a.ended).toEqual(["return"]);
      const b = makeMgr({ endTakeover: (async () => { throw new Error("hook"); }) as never });
      await acq(b.mgr);
      await b.mgr.release({ sessionId: "brw-1", reason: "lease-lost" });
      expect(b.mgr.snapshot("brw-1").hasControl).toBe(false);
    });
  });
});

describe("Remote Hub HTTP API and WebSocket protocol", () => {
  const hubs: RemoteHub[] = [];
  const sockets: WebSocket[] = [];
  const dirs: string[] = [];
  const bearer = { Authorization: `Bearer ${HUB_TOKEN}` };
  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    while (hubs.length > 0) await hubs.pop()!.close();
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  interface Setup {
    hub: RemoteHub;
    daemonCalls: X11DaemonRequest[];
    frames: { calls: number; next: () => Record<string, unknown> | undefined };
    gate: { hold: Promise<void> | undefined };
  }

  async function setup(sessionIds: string[] = ["brow-abc123"]): Promise<Setup> {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pf-remote-hub-"));
    dirs.push(home);
    fs.mkdirSync(path.join(home, "sessions"), { recursive: true });
    for (const id of sessionIds) {
      fs.writeFileSync(path.join(home, "sessions", `${id}.json`), JSON.stringify(fakeSession(id)));
    }
    fs.writeFileSync(path.join(home, "sessions", "desk-abc123.json"), JSON.stringify({ ...fakeSession("desk-abc123"), type: "android" }));
    const daemonCalls: X11DaemonRequest[] = [];
    const frames = {
      calls: 0,
      next: (): Record<string, unknown> | undefined => ({
        ok: true,
        jpegBase64: SAMPLE_JPEG.toString("base64"),
        width: 1280,
        height: 800,
        frameWidth: 640,
        frameHeight: 400,
        damageSeq: 3,
      }),
    };
    const gate: Setup["gate"] = { hold: undefined };
    const hub = await startRemoteHub({
      port: 0,
      token: HUB_TOKEN,
      registryEnv: { PICKFORGE_HOME: home },
      fetchFrameJpeg: async () => {
        frames.calls += 1;
        return frames.next() as never;
      },
      controlDeps: {
        ensureDaemon: async () => "/tmp/sock",
        startTakeover: (async (sid: string) => fakeTakeoverHandle(sid, 60_000)) as unknown as typeof startHumanTakeover,
        endTakeover: async () => ({}) as never,
        releaseStuck: async () => {},
        spawnWatchdog: () => ({ kill: vi.fn() }),
        callDaemon: async (_s, _e, req) => {
          daemonCalls.push(req);
          await gate.hold;
          return { status: "ok", response: { ok: true } };
        },
      },
    });
    hubs.push(hub);
    return { hub, daemonCalls, frames, gate };
  }

  const api = (hub: RemoteHub, method: string, route: string, body?: unknown, headers: Record<string, string> = bearer) =>
    httpReq(hub.port, method, route, headers, body);
  const json = (r: { raw: Buffer }): Record<string, any> => JSON.parse(r.raw.toString("utf8"));

  class Client {
    readonly events: Array<Record<string, any>> = [];
    readonly binary: Buffer[] = [];
    closeCode?: number;
    private waiters: Array<() => void> = [];
    constructor(readonly ws: WebSocket) {
      sockets.push(ws);
      ws.on("message", (data, isBinary) => {
        if (isBinary) this.binary.push(data as Buffer);
        else this.events.push(JSON.parse(data.toString()));
        this.waiters.splice(0).forEach((w) => w());
      });
      ws.on("close", (code) => {
        this.closeCode = code;
        this.waiters.splice(0).forEach((w) => w());
      });
    }
    async until(pred: () => boolean, ms = 4_000): Promise<void> {
      const end = Date.now() + ms;
      while (!pred()) {
        if (Date.now() > end) throw new Error(`timeout; events=${JSON.stringify(this.events)} close=${this.closeCode}`);
        await new Promise<void>((r) => {
          this.waiters.push(r);
          setTimeout(r, 50);
        });
      }
    }
    send(msg: unknown): void {
      this.ws.send(JSON.stringify(msg));
    }
    find(type: string, extra?: (e: Record<string, any>) => boolean): Record<string, any> | undefined {
      return this.events.find((e) => e.type === type && (extra?.(e) ?? true));
    }
    async waitFor(type: string, extra?: (e: Record<string, any>) => boolean): Promise<Record<string, any>> {
      await this.until(() => this.find(type, extra) !== undefined);
      return this.find(type, extra)!;
    }
  }

  async function connect(hub: RemoteHub, sid: string, headers: Record<string, string> = bearer): Promise<Client> {
    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/ws/sessions/${sid}`, { headers: { Origin: `http://127.0.0.1:${hub.port}`, ...headers } });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new Client(ws);
  }

  async function upgradeStatus(hub: RemoteHub, route: string, headers: Record<string, string>): Promise<number> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${hub.port}${route}`, { headers });
      ws.on("unexpected-response", (_q, res) => resolve(res.statusCode ?? 0));
      ws.on("open", () => resolve(101));
      ws.on("error", () => {});
      sockets.push(ws);
    });
  }

  async function webGrant(hub: RemoteHub, sessionId?: string) {
    const { code } = json(await api(hub, "POST", "/api/launch", sessionId === undefined ? {} : { sessionId }));
    const ex = await httpReq(hub.port, "POST", "/api/launch/exchange", { Origin: `http://127.0.0.1:${hub.port}` }, { code });
    const g = json(ex) as { sessionToken: string; csrfToken: string };
    const cookie = (ex.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
    return { ...g, cookie };
  }

  it("accepts the T3 localhost preview only on the Hub port with a matching browser origin", async () => {
    const { hub } = await setup();
    const host = `localhost:${hub.port}`;
    const preview = { Host: host, Origin: `http://${host}` };
    const mismatch = { Host: host, Origin: `http://127.0.0.1:${hub.port}` };
    const page = "/s/brow-abc123";
    for (const other of [`localhost:${hub.port - 1}`, `sub.localhost:${hub.port}`]) {
      expect((await httpReq(hub.port, "GET", page, { Host: other })).status).toBe(403);
    }
    expect((await httpReq(hub.port, "GET", page, { Host: host })).status).toBe(200);

    const { code } = hub.mintLaunchCode({ sessionId: "brow-abc123" });
    expect((await httpReq(hub.port, "POST", "/api/launch/exchange", mismatch, { code })).status).toBe(403);
    expect((await httpReq(hub.port, "POST", "/api/launch/exchange", preview, { code })).status).toBe(200);
    expect(await upgradeStatus(hub, "/ws/sessions/brow-abc123", mismatch)).toBe(403);
    expect(await upgradeStatus(hub, "/ws/sessions/brow-abc123", preview)).toBe(101);
  });

  it("serves static assets, health and rejects bad routes and bodies", async () => {
    const { hub } = await setup();
    expect((await api(hub, "GET", "/s/brow-abc123", undefined, {})).status).toBe(200);
    const head = await api(hub, "HEAD", "/assets/remote.js", undefined, {});
    expect(head.status).toBe(200);
    expect(head.raw.length).toBe(0);
    expect((await api(hub, "GET", "/assets/remote.css", undefined, {})).headers["content-type"]).toContain("text/css");
    expect((await api(hub, "GET", "/api/health", undefined, {})).status).toBe(401);
    expect(json(await api(hub, "GET", "/api/health"))).toMatchObject({ ok: true, port: hub.port });
    expect((await api(hub, "GET", "/api/nope")).status).toBe(404);
    expect((await api(hub, "POST", "/api/launch", {}, {})).status).toBe(401);
    expect((await api(hub, "POST", "/api/launch", { sessionId: "../x" })).status).toBe(400);
    const sloppy = await httpReq(hub.port, "POST", "/api/launch", { ...bearer, "Content-Type": "application/json" }, undefined);
    expect(sloppy.status).toBe(200);
    expect(json(sloppy).sessionId).toBeNull();
    expect((await api(hub, "POST", "/api/launch", [1])).status).toBe(400);
    expect((await api(hub, "POST", "/api/launch", { pad: "x".repeat(20_000) })).status).toBe(500);
    expect((await api(hub, "POST", "/api/launch/exchange", { code: "short" })).status).toBe(400);
    expect((await api(hub, "POST", "/api/launch/exchange", { code: "x".repeat(40) }, { Origin: "http://evil.example" })).status).toBe(403);
    expect((await api(hub, "POST", "/api/launch/exchange", { code: "x".repeat(40) }, {})).status).toBe(401);
    expect(() => hub.mintLaunchCode({ sessionId: "bad id" })).toThrow("Invalid sessionId");
    await expect(startRemoteHub({ port: 0, token: "short" })).rejects.toThrow("at least 32");
  });

  it("limits pending launch codes and lists only capable running sessions", async () => {
    const { hub } = await setup(["brow-abc123", "brow-def456"]);
    const first = hub.mintLaunchCode();
    for (let i = 0; i < 130; i++) hub.mintLaunchCode();
    expect((await httpReq(hub.port, "POST", "/api/launch/exchange", {}, { code: first.code })).status).toBe(401);
    const list = json(await api(hub, "GET", "/api/sessions"));
    expect(list.sessions.map((s: { id: string }) => s.id).sort()).toEqual(["brow-abc123", "brow-def456"]);
    expect(list.sessions[0]).toMatchObject({ projectName: "demo", hasControl: false });
  });

  it("serves frames and enforces CSRF and scope on session routes", async () => {
    const { hub, frames } = await setup(["brow-abc123", "brow-def456"]);
    const ok = await api(hub, "GET", "/api/sessions/brow-abc123/frame.jpg?quality=5&maxWidth=100000");
    expect(ok.status).toBe(200);
    expect(ok.headers["x-brontes-frame-width"]).toBe("640");
    expect(ok.headers["x-brontes-damage-seq"]).toBe("3");
    expect(ok.raw.equals(SAMPLE_JPEG)).toBe(true);
    frames.next = () => ({ ok: false });
    expect((await api(hub, "GET", "/api/sessions/brow-abc123/frame.jpg")).status).toBe(503);
    expect((await api(hub, "GET", "/api/sessions/brow-zzz999/frame.jpg")).status).toBe(404);
    expect((await api(hub, "GET", "/api/sessions/brow-abc123/frame.jpg", undefined, {})).status).toBe(401);
    expect((await api(hub, "PUT", "/api/sessions/brow-abc123")).status).toBe(404);
    expect((await api(hub, "DELETE", "/api/sessions/brow-zzz999")).status).toBe(404);
    expect((await api(hub, "POST", "/api/sessions", { isolation: "container" })).status).toBe(400);
    expect((await api(hub, "POST", "/api/sessions", undefined, {})).status).toBe(401);

    const g = await webGrant(hub, "brow-abc123");
    const web = { Cookie: g.cookie, "X-Brontes-Remote-Token": g.sessionToken, Origin: `http://127.0.0.1:${hub.port}`, "X-Brontes-Csrf": g.csrfToken };
    expect((await api(hub, "GET", "/api/sessions/brow-def456/frame.jpg", undefined, web)).status).toBe(403);
    expect((await api(hub, "DELETE", "/api/sessions/brow-abc123", undefined, web)).status).toBe(403);
    const badCsrf = { ...web, "X-Brontes-Csrf": "nope" };
    expect((await api(hub, "POST", "/api/sessions/brow-abc123/control", { op: "take" }, badCsrf)).status).toBe(401);
    const badOrigin = { ...web, Origin: "http://evil.example" };
    expect((await api(hub, "POST", "/api/sessions/brow-abc123/control", { op: "take" }, badOrigin)).status).toBe(401);
    const badToken = { ...web, "X-Brontes-Remote-Token": "z".repeat(43) };
    expect((await api(hub, "GET", "/api/sessions", undefined, badToken)).status).toBe(401);
    expect((await api(hub, "GET", "/api/sessions", undefined, { Cookie: "brontes_remote_sid=unknown", "X-Brontes-Remote-Token": g.sessionToken })).status).toBe(401);
  });

  it("drives exclusive control over the HTTP control route", async () => {
    const { hub } = await setup();
    const ctl = (body: unknown) => api(hub, "POST", "/api/sessions/brow-abc123/control", body);
    expect((await ctl({})).status).toBe(400);
    expect((await ctl({ op: "bogus" })).status).toBe(400);
    expect((await api(hub, "POST", "/api/sessions/brow-zzz999/control", { op: "take" })).status).toBe(404);
    const take = await ctl({ op: "take", controllerId: "controller-1", deviceName: "Tablet" });
    expect(take.status).toBe(200);
    const gen = json(take).generation as number;
    expect((await ctl({ op: "heartbeat", controllerId: "controller-1", generation: gen })).status).toBe(200);
    expect((await ctl({ op: "heartbeat", controllerId: "controller-1", generation: 99 })).status).toBe(409);
    expect((await ctl({ op: "input", controllerId: "controller-1", generation: gen, seq: 1, action: { kind: "nope" } })).status).toBe(400);
    expect((await ctl({ op: "input", controllerId: "controller-1", generation: gen, seq: 1, action: { kind: "click", x: 5, y: 5 } })).status).toBe(200);
    expect((await ctl({ op: "input", controllerId: "controller-1", generation: gen, seq: 1, action: { kind: "click", x: 5, y: 5 } })).status).toBe(409);
    expect((await ctl({ op: "input", controllerId: "short", generation: gen, seq: 2, action: { kind: "click", x: 5, y: 5 } })).status).toBe(409);
    expect(hub.control.isController("brow-abc123", "controller-1")).toBe(true);
    expect((await ctl({ op: "release", controllerId: "controller-1" })).status).toBe(200);
    expect(hub.control.isController("brow-abc123", "controller-1")).toBe(false);
  });

  it("rejects bad WebSocket upgrades", async () => {
    const { hub } = await setup();
    const origin = `http://127.0.0.1:${hub.port}`;
    expect(await upgradeStatus(hub, "/ws/sessions/brow-abc123", { Origin: "http://evil.example" })).toBe(403);
    expect(await upgradeStatus(hub, "/ws/other", { ...bearer, Origin: origin })).toBe(404);
    expect(await upgradeStatus(hub, "/ws/sessions/brow-abc123?code=x", { Origin: origin })).toBe(400);
    expect(await upgradeStatus(hub, "/ws/sessions/brow-abc123", { Origin: origin, Host: "evil.example:1" })).toBe(403);
  });

  it("streams frames, applies config, answers pings and drives control over a bearer-authenticated socket", async () => {
    const { hub, daemonCalls } = await setup();
    const c = await connect(hub, "brow-abc123");
    const hello = await c.waitFor("hello");
    expect(hello).toMatchObject({ sessionId: "brow-abc123", width: 1280, hasControl: false });
    await c.until(() => c.binary.length > 0);
    expect(unpackBinaryJpegFrame(c.binary[0]!)).toMatchObject({ frameWidth: 640, seq: 1 });

    c.send({ type: "ping" });
    await c.waitFor("pong");
    c.send({ type: "frameAck", seq: 1 });
    c.send({ type: "frameAck", seq: "x" });
    c.send({ type: "config", fps: 99, quality: 1, maxWidth: 10, paused: true });
    c.send({ type: "config", paused: false, forceKeyframe: true });
    c.send({ type: "unknown" });
    c.ws.send("not json");
    c.ws.send("[1]");

    c.send({ type: "heartbeat", generation: 1 });
    c.send({ type: "take", deviceName: "Celular" });
    const granted = await c.waitFor("controlGranted");
    await c.waitFor("state", (e) => e.hasControl === true && e.controllerDevice === "Celular");

    c.send({ type: "input", seq: 1, generation: granted.generation, action: { kind: "click", x: 3, y: 4 } });
    await c.waitFor("ack", (e) => e.seq === 1 && e.ok === true);
    c.send({ type: "input", seq: 2, generation: granted.generation, action: { kind: "bogus" } });
    await c.waitFor("ack", (e) => e.seq === 2 && e.code === "INVALID_INPUT");
    c.send({ type: "heartbeat", generation: granted.generation });
    c.send({ type: "heartbeat", generation: 999 });
    await c.waitFor("revoked", (e) => e.reason === "lease-lost");
    expect(daemonCalls.some((r) => r.op === "click")).toBe(true);

    c.send({ type: "release" });
    await c.waitFor("revoked", (e) => e.reason === "returned");
    await c.until(() => !hub.control.isController("brow-abc123", "x") && !hub.control.snapshot("brow-abc123").hasControl);

    c.send({ type: "take" });
    await c.until(() => c.events.filter((e) => e.type === "controlGranted").length === 2);
    c.ws.close();
    await c.until(() => c.closeCode !== undefined);
    await vi.waitFor(() => expect(hub.control.snapshot("brow-abc123").hasControl).toBe(false));
  });

  it("bounds the per-socket input queue while reserving headroom for mouseUp", async () => {
    const { hub, gate } = await setup();
    const c = await connect(hub, "brow-abc123");
    c.send({ type: "take" });
    const granted = await c.waitFor("controlGranted");
    let open!: () => void;
    gate.hold = new Promise<void>((r) => (open = r));
    for (let seq = 1; seq <= 40; seq++) {
      c.send({ type: "input", seq, generation: granted.generation, action: { kind: "move", x: seq, y: 1 } });
    }
    await c.until(() => c.events.filter((e) => e.code === "INPUT_OVERFLOW").length >= 7);
    c.send({ type: "input", seq: 41, generation: granted.generation, action: { kind: "mouseUp", x: 10, y: 10, button: 1 } });
    open();
    await c.until(() => c.events.filter((e) => e.type === "ack" && e.ok === true).length >= 31);
    expect(c.events.some((e) => e.type === "ack" && e.seq === 41 && e.ok === true)).toBe(true);
  });

  it("authenticates a cookie-scoped socket through the first message", async () => {
    const { hub } = await setup(["brow-abc123", "brow-def456"]);
    const g = await webGrant(hub, "brow-abc123");
    const wrongScope = await connect(hub, "brow-def456", { Cookie: g.cookie });
    wrongScope.send({ type: "auth", token: g.sessionToken });
    await wrongScope.until(() => wrongScope.closeCode === 4401);

    const bad = await connect(hub, "brow-abc123", {});
    bad.send({ type: "auth", token: "y".repeat(43) });
    await bad.until(() => bad.closeCode === 4401);

    const noAuth = await connect(hub, "brow-abc123", {});
    noAuth.send({ type: "ping" });
    await noAuth.until(() => noAuth.closeCode === 4401);

    const binary = await connect(hub, "brow-abc123", {});
    binary.ws.send(Buffer.from([1, 2, 3]));
    await binary.until(() => binary.closeCode === 1003);

    const good = await connect(hub, "brow-abc123", { Cookie: g.cookie });
    good.send({ type: "auth", token: g.sessionToken, deviceName: "Phone" });
    await good.waitFor("hello");
    good.ws.close();

    const hubTokenViaMsg = await connect(hub, "brow-abc123", {});
    hubTokenViaMsg.send({ type: "auth", token: HUB_TOKEN });
    await hubTokenViaMsg.waitFor("hello");
    hubTokenViaMsg.ws.close();

    const anyGrant = await connect(hub, "brow-abc123", {});
    anyGrant.send({ type: "auth", token: g.sessionToken });
    await anyGrant.waitFor("hello");
  });

  it("reports ended sessions, incompatible daemons and closes viewers on hub stop", async () => {
    const { hub, frames } = await setup();
    const gone = await connect(hub, "brow-999999");
    await gone.waitFor("sessionEnded");
    await gone.until(() => gone.closeCode === 4003);

    frames.next = () => ({ ok: false, error: "unknown op frameJpeg" });
    const c = await connect(hub, "brow-abc123");
    await c.waitFor("error", (e) => e.code === "DAEMON_INCOMPATIBLE");
    frames.next = () => ({ ok: true, unchanged: true, damageSeq: 4 });
    c.send({ type: "config", forceKeyframe: true });
    await hub.close();
    await c.until(() => c.closeCode === 4004);
  });

  it("closes the socket and releases control when the session disappears mid-stream", async () => {
    const { hub, frames, daemonCalls } = await setup();
    const c = await connect(hub, "brow-abc123");
    await c.waitFor("hello");
    c.send({ type: "take" });
    await c.waitFor("controlGranted");
    daemonCalls.length = 0;
    frames.next = () => undefined;
    c.send({ type: "config", fps: 20 });
    expect(c.closeCode).toBeUndefined();
    const dir = dirs[0]!;
    fs.rmSync(path.join(dir, "sessions", "brow-abc123.json"));
    await c.waitFor("sessionEnded");
    await c.until(() => c.closeCode === 4003);
  });

  it("streams pure Android sessions via daemon and fallback and dispatches Hub Android controls", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-hub-android-"));
    dirs.push(dir);
    const binDir = path.join(dir, "sdk", "platform-tools");
    fs.mkdirSync(binDir, { recursive: true });
    const miniPng = path.join(dir, "mini.png");
    fs.writeFileSync(
      miniPng,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    fs.writeFileSync(
      path.join(binDir, "adb"),
      [
        "#!/bin/sh",
        'case "$*" in',
        `  *"screencap -p"*) cat ${JSON.stringify(miniPng)}; exit 0 ;;`,
        '  *"wm size"*) echo "Physical size: 1080x2400"; exit 0 ;;',
        '  *"dumpsys window displays"*) echo \'mDisplayInfo=DisplayInfo{"Screen", displayId 0, real 1080 x 2400, rotation 0, uniqueId "local:1"}\'; exit 0 ;;',
        "esac",
        "exit 0",
      ].join("\n"),
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(binDir, "convert"),
      `#!/bin/sh\nprintf '\\377\\330\\377\\340\\000\\020JFIF\\377\\331'\nexit 0\n`,
      { mode: 0o755 },
    );
    const env = {
      HOME: dir,
      PICKFORGE_HOME: dir,
      PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      ANDROID_HOME: path.join(dir, "sdk"),
      ANDROID_SDK_ROOT: path.join(dir, "sdk"),
    };
    const socketDir = path.join(dir, "sessions", "andr-111111");
    fs.mkdirSync(socketDir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "sessions", "andr-111111.json"),
      JSON.stringify({
        id: "andr-111111",
        type: "android",
        status: "running",
        projectDir: dir,
        createdAt: new Date().toISOString(),
        android: { avdName: "pixel", serial: "emulator-5554", consolePort: 5554, emulatorPid: process.pid },
      }),
    );

    const hub = await startRemoteHub({ port: 0, token: HUB_TOKEN, registryEnv: env });
    hubs.push(hub);
    const listRes = await httpReq(hub.port, "GET", "/api/sessions", { Authorization: `Bearer ${HUB_TOKEN}` });
    expect(listRes.status).toBe(200);
    expect(listRes.raw.toString("utf8")).toContain("andr-111111");

    const c = await connect(hub, "andr-111111");
    await c.waitFor("hello");
    await c.until(() => c.binary.length >= 1);
    c.send({ type: "take" });
    const granted = await c.waitFor("controlGranted");
    const generation = granted.generation as number;
    let seq = 1;
    for (const action of [
      { kind: "click", x: 100, y: 200 },
      { kind: "doubleClick", x: 100, y: 200 },
      { kind: "drag", fromX: 10, fromY: 20, toX: 30, toY: 40, durationMs: 120 },
      { kind: "typeText", text: "hi" },
      { kind: "pressKey", key: "Return" },
      { kind: "pressKey", key: "Escape" },
      { kind: "pressKey", key: "BackSpace" },
      { kind: "pressKey", key: "Tab" },
      { kind: "pressKey", key: "UnsupportedKey" },
      { kind: "move", x: 5, y: 5 },
    ]) {
      c.send({ type: "input", generation, seq: seq++, action });
    }
    await c.waitFor("ack", (e) => e.code === "UNSUPPORTED");

    const daemon = await startAndroidDaemonServer({
      sessionId: "andr-111111",
      serial: "emulator-5554",
      socketDir,
      env,
      sdk: null,
    });
    try {
      const beforeDaemonFrames = c.binary.length;
      c.send({ type: "config", forceKeyframe: true });
      await c.until(() => c.binary.length > beforeDaemonFrames);
      const daemonActions = [
        { kind: "click", x: 50, y: 60 },
        { kind: "doubleClick", x: 50, y: 60 },
        { kind: "drag", fromX: 1, fromY: 2, toX: 3, toY: 4 },
        { kind: "typeText", text: "ok" },
        { kind: "pressKey", key: "Return" },
      ];
      for (const action of daemonActions) {
        c.send({ type: "input", generation, seq: seq++, action });
      }
      const lastSeq = seq - 1;
      await c.waitFor("ack", (e) => e.seq === lastSeq);
      c.send({ type: "release", generation });
      await c.waitFor("revoked");
    } finally {
      await daemon.close();
    }

    const workerPromise = runAndroidDaemonInternal(
      { session: "andr-111111", serial: "emulator-5554", ownerPid: String(process.pid), ownerStartTicks: "999999999", sdk: path.join(dir, "sdk") },
      env,
    );
    for (let i = 0; i < 40; i += 1) {
      const ping = await callAndroidDaemonSocket(socketDir, { op: "ping" }, { timeoutMs: 150 });
      if (ping.status === "ok") break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await callAndroidDaemonSocket(socketDir, { op: "shutdown" }, { timeoutMs: 1_000 });
    expect(await workerPromise).toBe(0);
  });

  it("renders floating Remote Hub UI with 48px targets, zero occlusion, Escape focus restore, zoom and reduced motion", async () => {
    const browser = ["chromium", "google-chrome", "chromium-browser"].find(
      (bin) => spawnSync("which", [bin], { stdio: "ignore" }).status === 0,
    );
    if (!browser) {
      if (process.env.PICKFORGE_REQUIRE_BROWSER === "1") {
        throw new Error("Chromium binary required when PICKFORGE_REQUIRE_BROWSER=1");
      }
      return;
    }

    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pf-remote-ui-home-"));
    dirs.push(home);
    fs.mkdirSync(path.join(home, "sessions"), { recursive: true });
    const daemonCalls: X11DaemonRequest[] = [];
    const sessions: SessionRecord[] = [
      { ...fakeSession("brow-a1b2c3"), title: "Painel do Laboratório" } as unknown as SessionRecord,
      { ...fakeSession("brow-d4e5f6"), title: "", projectDir: "" } as unknown as SessionRecord,
      { ...fakeSession("brow-f7a8b9"), title: "", projectDir: "/tmp/Checkout" } as unknown as SessionRecord,
    ];
    for (const s of sessions) {
      fs.writeFileSync(path.join(home, "sessions", `${s.id}.json`), JSON.stringify(s));
    }
    const validJpegBase64 =
      "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABMAAEBAAAAAAAAAAAAAAAAAAAABwEBAQAAAAAAAAAAAAAAAAAAAAEQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCQgKP/2Q==";
    const hub = await startRemoteHub({
      port: 0,
      token: HUB_TOKEN,
      registryEnv: { PICKFORGE_HOME: home },
      listLabSessions: async () => sessions,
      fetchFrameJpeg: async () => ({
        ok: true,
        jpegBase64: validJpegBase64,
        width: 1280,
        height: 800,
        frameWidth: 16,
        frameHeight: 16,
        damageSeq: 3,
      }),
      controlDeps: {
        ensureDaemon: async () => "/tmp/sock",
        startTakeover: (async (sid: string) => fakeTakeoverHandle(sid, 60_000)) as unknown as typeof startHumanTakeover,
        endTakeover: async () => ({}) as never,
        releaseStuck: async () => {},
        spawnWatchdog: () => ({ kill: vi.fn() }),
        callDaemon: async (_s, _e, req) => {
          daemonCalls.push(req);
          return { status: "ok", response: { ok: true } };
        },
      },
    });
    hubs.push(hub);
    const launch = hub.mintLaunchCode();
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-remote-ui-chrome-"));
    dirs.push(profileDir);

    const chromeArgs = [
      "--headless=new",
      "--disable-gpu",
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${profileDir}`,
      "--window-size=1280,800",
      ...(process.env.PICKFORGE_CHROME_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
      "about:blank",
    ];
    const child = spawn(browser, chromeArgs, { detached: true, stdio: ["ignore", "ignore", "pipe"] });
    const identity = child.pid !== undefined ? readProcessGroupLeaderIdentity(child.pid) : undefined;
    try {
      const wsUrl = await new Promise<string>((resolve, reject) => {
        let stderr = "";
        const timer = setTimeout(() => reject(new Error(`Chrome DevTools URL timeout: ${stderr}`)), 45_000);
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
          const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
          if (m) {
            clearTimeout(timer);
            resolve(m[1]!);
          }
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Chrome exited early (${String(code)}): ${stderr}`));
        });
      });

      const debugPort = new URL(wsUrl).port;
      const targets = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as Array<{
        type: string;
        webSocketDebuggerUrl?: string;
      }>;
      const pageWsUrl = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
      expect(pageWsUrl).toBeTruthy();

      const cdp = new WebSocket(pageWsUrl!);
      await new Promise<void>((resolve, reject) => {
        cdp.once("open", () => resolve());
        cdp.once("error", reject);
      });
      let cdpId = 0;
      const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
      cdp.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as { id?: number; result?: Record<string, unknown>; error?: { message?: string } };
        if (msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) entry.reject(new Error(msg.error.message || "CDP error"));
          else entry.resolve(msg.result ?? {});
        }
      });
      const send = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
          const id = ++cdpId;
          pending.set(id, { resolve, reject });
          cdp.send(JSON.stringify({ id, method, params }));
        });
      const evalJs = async <T>(expression: string): Promise<T> => {
        const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        const exc = res.exceptionDetails as { text?: string } | undefined;
        if (exc) throw new Error(`Page eval failed: ${exc.text ?? "exception"}`);
        return (res.result as { value: T }).value;
      };
      const waitForJs = async (predicate: string, timeoutMs = 8_000): Promise<void> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await evalJs<boolean>(predicate)) return;
          await new Promise((r) => setTimeout(r, 40));
        }
        const stateDiag = await evalJs<string>(
          `JSON.stringify({ empty: document.getElementById("empty-text")?.textContent, meta: document.getElementById("session-meta")?.textContent, banner: document.getElementById("banner")?.textContent, href: location.href })`,
        ).catch(() => "diag-failed");
        throw new Error(`Timed out waiting for: ${predicate} (${stateDiag})`);
      };

      try {
        await send("Page.enable");
        await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
        await send("Page.navigate", { url: `http://127.0.0.1:${hub.port}/#code=${launch.code}` });
        await waitForJs(`!document.getElementById("btn-mode-control")?.disabled && document.getElementById("empty-state")?.hidden`);

        const desktopWatch = await evalJs<{
          ground: string;
          dockBg: string;
          overflow: boolean;
          canvasClear: boolean;
          targetsOk: boolean;
          cursorsOk: boolean;
          meta: string;
          watchRect: { x: number; w: number };
          controlRect: { x: number; w: number };
        }>(`(() => {
          const screen = document.getElementById("screen").getBoundingClientRect();
          const dock = document.getElementById("control-dock").getBoundingClientRect();
          const plate = document.getElementById("btn-sessions").getBoundingClientRect();
          const visibleBtns = [...document.querySelectorAll("button")].filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          const wRect = document.getElementById("btn-mode-watch").getBoundingClientRect();
          const cRect = document.getElementById("btn-mode-control").getBoundingClientRect();
          return {
            ground: getComputedStyle(document.body).backgroundColor,
            dockBg: getComputedStyle(document.getElementById("control-dock")).backgroundColor,
            overflow: document.documentElement.scrollWidth > window.innerWidth,
            canvasClear: dock.top >= screen.bottom - 1 && plate.top >= screen.bottom - 1,
            targetsOk: visibleBtns.every((b) => { const r = b.getBoundingClientRect(); return r.width >= 48 && r.height >= 48; }),
            cursorsOk: visibleBtns.every((b) => getComputedStyle(b).cursor === "pointer"),
            meta: document.getElementById("session-meta").textContent || "",
            watchRect: { x: Math.round(wRect.x), w: Math.round(wRect.width) },
            controlRect: { x: Math.round(cRect.x), w: Math.round(cRect.width) },
          };
        })()`);
        expect(desktopWatch.ground).toBe("rgb(34, 34, 37)");
        expect(desktopWatch.dockBg).toBe("rgb(53, 53, 56)");
        expect(desktopWatch.overflow).toBe(false);
        expect(desktopWatch.canvasClear).toBe(true);
        expect(desktopWatch.targetsOk).toBe(true);
        expect(desktopWatch.cursorsOk).toBe(true);
        expect(desktopWatch.meta).toContain("Assistindo");

        // Switch to Control mode and check stationary labels + unambiguous mode + click mapping.
        await evalJs(`document.getElementById("btn-mode-control").click()`);
        await waitForJs(`document.body.dataset.mode === "control"`);
        const controlState = await evalJs<{
          meta: string;
          watchW: number;
          controlW: number;
          toolsVisible: boolean;
          targetsOk: boolean;
          center: { x: number; y: number };
        }>(`(() => {
          const wRect = document.getElementById("btn-mode-watch").getBoundingClientRect();
          const cRect = document.getElementById("btn-mode-control").getBoundingClientRect();
          const sRect = document.getElementById("screen").getBoundingClientRect();
          const visibleBtns = [...document.querySelectorAll("button")].filter((b) => {
            const r = b.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          return {
            meta: document.getElementById("session-meta").textContent || "",
            watchW: Math.round(wRect.width),
            controlW: Math.round(cRect.width),
            toolsVisible: !document.getElementById("dock-tools").hidden,
            targetsOk: visibleBtns.every((b) => { const r = b.getBoundingClientRect(); return r.width >= 48 && r.height >= 48; }),
            center: { x: sRect.left + sRect.width / 2, y: sRect.top + sRect.height / 2 },
          };
        })()`);
        expect(controlState.meta).toContain("Em controle");
        expect(controlState.watchW).toBe(desktopWatch.watchRect.w);
        expect(controlState.controlW).toBe(desktopWatch.controlRect.w);
        expect(controlState.toolsVisible).toBe(true);
        expect(controlState.targetsOk).toBe(true);

        // Verify desktop canvas press/release maps to real mouseDown + mouseUp at (640, 400).
        daemonCalls.length = 0;
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x: controlState.center.x, y: controlState.center.y, button: "left", clickCount: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: controlState.center.x, y: controlState.center.y, button: "left", clickCount: 1 });
        await waitForJs(`true`);
        await new Promise((r) => setTimeout(r, 120));
        expect(daemonCalls.some((c) => c.op === "mouseDown" && Math.abs(Number(c.x) - 640) <= 2 && Math.abs(Number(c.y) - 400) <= 2)).toBe(true);
        expect(daemonCalls.some((c) => c.op === "mouseUp" && Math.abs(Number(c.x) - 640) <= 2 && Math.abs(Number(c.y) - 400) <= 2)).toBe(true);

        // Verify CDP Input.insertText (T3 ServerBrowser paste & Portuguese accents) flows through #ime-sink,
        // and plain "+" keydown sends typeText "+" (never pressKey "plus").
        daemonCalls.length = 0;
        await send("Input.insertText", { text: "olá ação" });
        await send("Input.dispatchKeyEvent", { type: "keyDown", key: "+", code: "Equal", modifiers: 8 });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key: "+", code: "Equal" });
        await new Promise((r) => setTimeout(r, 120));
        expect(daemonCalls.some((c) => c.op === "typeText" && c.text === "olá ação")).toBe(true);
        expect(daemonCalls.some((c) => c.op === "typeText" && c.text === "+")).toBe(true);

        // Keyboard sheet: open, verify canvas stays clear, send text & Escape restores focus.
        await evalJs(`document.getElementById("btn-keyboard").click()`);
        await waitForJs(`!document.getElementById("kbd-bar").hidden && document.activeElement?.id === "compose-input"`);
        const kbdCheck = await evalJs<{ canvasClear: boolean; quickKeysOk: boolean }>(`(() => {
          const screen = document.getElementById("screen").getBoundingClientRect();
          const kbd = document.getElementById("kbd-bar").getBoundingClientRect();
          const qk = [...document.querySelectorAll("#quick-keys button")];
          return {
            canvasClear: kbd.top >= screen.bottom - 1,
            quickKeysOk: qk.every((b) => { const r = b.getBoundingClientRect(); return r.width >= 48 && r.height >= 48; }),
          };
        })()`);
        expect(kbdCheck.canvasClear).toBe(true);
        expect(kbdCheck.quickKeysOk).toBe(true);

        daemonCalls.length = 0;
        await evalJs(`(() => {
          const input = document.getElementById("compose-input");
          input.value = "ola";
          document.getElementById("compose-form").requestSubmit();
        })()`);
        await new Promise((r) => setTimeout(r, 120));
        expect(daemonCalls.some((c) => c.op === "typeText" && c.text === "ola")).toBe(true);

        // Escape closes keyboard sheet even when focus moved back to stage (S2).
        await evalJs(`document.getElementById("stage").focus()`);
        await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" });
        await waitForJs(`document.getElementById("kbd-bar").hidden && document.activeElement?.id === "btn-keyboard"`);

        // Drawer: open, verify active badge and background inertness (S6), Escape closes & restores focus without leaking Escape.
        daemonCalls.length = 0;
        await evalJs(`document.getElementById("btn-sessions").click()`);
        await waitForJs(`!document.getElementById("drawer").hidden && document.activeElement?.id === "btn-drawer-close"`);
        const drawerState = await evalJs<{ activeCount: number; stageInert: boolean; dockInert: boolean }>(`({
          activeCount: document.querySelectorAll("#session-list .session-select[aria-current='true']").length,
          stageInert: Boolean(document.getElementById("stage").inert),
          dockInert: Boolean(document.getElementById("dock-gutter").inert),
        })`);
        expect(drawerState).toEqual({ activeCount: 1, stageInert: true, dockInert: true });
        await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
        await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape" });
        await waitForJs(`document.getElementById("drawer").hidden && document.activeElement?.id === "btn-sessions" && !document.getElementById("dock-gutter").inert`);
        expect(daemonCalls.some((c) => c.op === "pressKey" && c.key === "Escape")).toBe(false);

        // Mobile 360px, 390px and 740x360 landscape in both control and watch modes + reduced motion (S8).
        await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
        for (const mode of ["control", "watch"] as const) {
          if (mode === "watch") {
            await evalJs(`document.getElementById("btn-mode-watch").click()`);
            await waitForJs(`document.body.dataset.mode === "watch"`);
          }
          for (const vp of [
            { width: 360, height: 740, mobile: true },
            { width: 390, height: 844, mobile: true },
            { width: 740, height: 360, mobile: true },
          ]) {
            await send("Emulation.setDeviceMetricsOverride", { ...vp, deviceScaleFactor: 2 });
            await new Promise((r) => setTimeout(r, 80));
            const check = await evalJs<{
              overflow: boolean;
              canvasClear: boolean;
              targetsOk: boolean;
              reducedDur: string;
            }>(`(() => {
              const screen = document.getElementById("screen").getBoundingClientRect();
              const dock = document.getElementById("control-dock").getBoundingClientRect();
              const visibleBtns = [...document.querySelectorAll("button")].filter((b) => {
                const r = b.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              return {
                overflow: document.documentElement.scrollWidth > window.innerWidth,
                canvasClear: dock.top >= screen.bottom - 1,
                targetsOk: visibleBtns.every((b) => { const r = b.getBoundingClientRect(); return r.width >= 48 && r.height >= 48; }),
                reducedDur: getComputedStyle(document.getElementById("mode-indicator")).transitionDuration,
              };
            })()`);
            expect(check.overflow).toBe(false);
            expect(check.canvasClear).toBe(true);
            expect(check.targetsOk).toBe(true);
            expect(check.reducedDur).toBe("0s");
          }
        }

        // Switch to untitled session (fallback) and project-named session (S5) from drawer.
        expect(desktopWatch.meta).toBe("Assistindo");
        await evalJs(`document.getElementById("btn-sessions").click()`);
        await waitForJs(`!document.getElementById("drawer").hidden`);
        const secondRowText = await evalJs<string>(`document.querySelectorAll("#session-list .session-select")[1].textContent || ""`);
        expect(secondRowText).toContain("Navegador sem título");
        expect(secondRowText).toContain("brow-d4e5f6");
        await evalJs(`document.querySelectorAll("#session-list .session-select")[2].click()`);
        await waitForJs(`document.getElementById("drawer").hidden && document.getElementById("session-label").textContent === "Checkout"`);

        // Verify pinch-zoom activates the top reset chip without overlapping canvas (S1) and clicking it restores 100%.
        await evalJs(`(() => {
          const stage = document.getElementById("stage");
          const mk = (id, x, y) => new Touch({ identifier: id, target: stage, clientX: x, clientY: y, pageX: x, pageY: y });
          const t1a = mk(1, 120, 180), t2a = mk(2, 220, 180);
          stage.dispatchEvent(new TouchEvent("touchstart", { touches: [t1a, t2a], changedTouches: [t1a, t2a], targetTouches: [t1a, t2a], cancelable: true }));
          const t1b = mk(1, 70, 180), t2b = mk(2, 270, 180);
          stage.dispatchEvent(new TouchEvent("touchmove", { touches: [t1b, t2b], changedTouches: [t1b, t2b], targetTouches: [t1b, t2b], cancelable: true }));
          stage.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: [t1b, t2b], targetTouches: [], cancelable: true }));
        })()`);
        await waitForJs(`!document.getElementById("btn-zoom-reset").hidden && document.getElementById("zoom-label").textContent === "200%"`);
        const zoomClear = await evalJs<boolean>(`(() => {
          const z = document.getElementById("btn-zoom-reset").getBoundingClientRect();
          const st = document.getElementById("stage").getBoundingClientRect();
          return z.bottom <= st.top + 1;
        })()`);
        expect(zoomClear).toBe(true);
        await evalJs(`document.getElementById("btn-zoom-reset").click()`);
        await waitForJs(`document.getElementById("btn-zoom-reset").hidden`);

        // Verify T3 embed mode (#embed=t3): zero CSS transitions, hidden pulse-ring, and 1-click auto-control.
        const t3Launch = hub.mintLaunchCode();
        await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] });
        await send("Emulation.setDeviceMetricsOverride", { width: 460, height: 820, deviceScaleFactor: 2, mobile: false });
        await send("Page.navigate", { url: `http://127.0.0.1:${hub.port}/#code=${t3Launch.code}&embed=t3` });
        await waitForJs(`document.body.dataset.render === "screencast" && !document.getElementById("btn-mode-control")?.disabled && document.getElementById("empty-state")?.hidden`);
        const t3Diag = await evalJs<{ transition: string; pulseDisplay: string; center: { x: number; y: number } }>(`(() => {
          const s = document.getElementById("screen").getBoundingClientRect();
          return {
            transition: getComputedStyle(document.getElementById("mode-indicator")).transitionDuration,
            pulseDisplay: getComputedStyle(document.getElementById("pulse-ring")).display,
            center: { x: s.left + s.width / 2, y: s.top + s.height / 2 },
          };
        })()`);
        expect(t3Diag.transition).toBe("0s");
        expect(t3Diag.pulseDisplay).toBe("none");
        daemonCalls.length = 0;
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x: t3Diag.center.x, y: t3Diag.center.y, button: "left", clickCount: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: t3Diag.center.x, y: t3Diag.center.y, button: "left", clickCount: 1 });
        await waitForJs(`document.body.dataset.mode === "control"`);
        await new Promise((r) => setTimeout(r, 120));
        expect(daemonCalls.some((c) => c.op === "click" && Math.abs(Number(c.x) - 640) <= 4 && Math.abs(Number(c.y) - 400) <= 4)).toBe(true);

        // T3's phone viewer can deliver the composed word after the tap on Enviar; text typed later must wait.
        const typed = () => daemonCalls.filter((c) => c.op === "typeText").map((c) => c.text);
        const press = async (sel: string) => {
          const at = await evalJs<{ x: number; y: number }>(`(() => {
            const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          })()`);
          for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
        };
        const key = (k: string, code: number, text?: string) =>
          send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key: k, code: k, windowsVirtualKeyCode: code, text });
        const enviar = "#compose-form button[type=submit]";
        await press("#btn-keyboard");
        await press("#compose-input");
        daemonCalls.length = 0;
        await press(enviar);
        await send("Input.insertText", { text: "ação" });
        await vi.waitFor(() => expect(typed()).toEqual(["ação"]));
        await press(enviar);
        await press("#compose-input");
        await send("Input.insertText", { text: "depois" });
        await key("Enter", 13, "\r");
        await vi.waitFor(() => expect(typed()).toEqual(["ação", "depois"]));
        // A quick key can move the remote focus, so a word that lands after it stays in the bar.
        await press(enviar);
        await press('[data-key="Tab"]');
        await send("Input.insertText", { text: "no" });
        expect(await evalJs(`document.getElementById("compose-input").value`)).toBe("no");
        await press(enviar);
        await key("Shift", 16);
        await send("Input.insertText", { text: "vo" });
        await vi.waitFor(() => expect(typed()).toEqual(["ação", "depois", "no"]));
        expect(await evalJs(`document.getElementById("compose-input").value`)).toBe("vo");
      } finally {
        cdp.close();
      }
    } finally {
      if (identity) {
        await stopProcessGroupVerified(identity, { timeoutMs: 2_000 });
      }
    }
  }, 75_000);
});

