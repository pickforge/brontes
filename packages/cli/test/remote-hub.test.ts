import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { SessionRecord } from "@pickforge/lab-core";
import type { HumanTakeoverHandle, startHumanTakeover, StartHumanTakeoverOptions, X11DaemonRequest } from "@pickforge/lab-desktop-linux";
import { startRemoteHub, type RemoteHub } from "../src/remote/hub.js";
import { packBinaryJpegFrame, unpackBinaryJpegFrame, validateRemoteText } from "../src/remote/contract.js";
import { RemoteControlManager } from "../src/remote/control.js";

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
      enterPlain: async () => ({}) as never,
      restoreCdp: async () => ({}) as never,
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
  });

  it("retains the recovery watchdog when CDP restoration fails on release", async () => {
    const watchdogKill = vi.fn();
    let passedKeepLease = false;
    const mgr = new RemoteControlManager({
      ensureDaemon: async () => "/tmp/fake-daemon",
      startTakeover: (async (sid: string) => fakeTakeoverHandle(sid, 20_000)) as unknown as typeof startHumanTakeover,
      endTakeover: async (h, opts) => {
        passedKeepLease = opts?.keepLeaseOnHookFailure === true;
        await opts?.beforeRelease?.(h);
        return { leaseId: "x", sessionId: "brw-fail", vncState: "none", evidence: {} } as never;
      },
      enterPlain: async () => ({}) as never,
      restoreCdp: async () => {
        throw new Error("cdp failed");
      },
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
    expect(passedKeepLease).toBe(true);
    expect(watchdogKill).not.toHaveBeenCalled();
  });
});
