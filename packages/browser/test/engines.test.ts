import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireHumanLease,
  createSession,
  detectSandboxBinaries,
  prepareSandboxResolvConf,
  releaseHumanLease,
  stopProcessGroupVerified,
} from "@pickforge/lab-core";
import { startXvfb } from "@pickforge/lab-desktop-linux";
import {
  buildCamoufoxSandboxCommand,
  chunkCamoufoxConfigEnv,
  createChromiumCdpDriver,
  detectCamoufoxBinary,
  requireCamoufoxBinary,
} from "../src/engines.js";
import {
  createDevtoolsPermitGate,
  type TakeoverQuiescenceState,
} from "../src/devtools-permits.js";
import { TAKEOVER_BUSY_ERROR_CODE } from "../src/devtools-errors.js";

describe("browser engines and takeover quiescence", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-engines-"));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("chunks CAMOU_CONFIG_* into 2047-char slices that round-trip losslessly", () => {
    const big = {
      "screen.width": 1280,
      "screen.height": 800,
      padding: "x".repeat(4500),
    };
    const env = chunkCamoufoxConfigEnv(big);
    const keys = Object.keys(env);
    expect(keys).toEqual(["CAMOU_CONFIG_1", "CAMOU_CONFIG_2", "CAMOU_CONFIG_3"]);
    for (const val of Object.values(env)) {
      expect(val.length).toBeLessThanOrEqual(2047);
    }
    const joined = keys.map((k) => env[k]).join("");
    expect(JSON.parse(joined)).toEqual(big);
  });

  it("detects shared RO Camoufox from cache config and rejects traversal", () => {
    const fakeHome = path.join(tmp, "home");
    const bundle = path.join(fakeHome, ".cache", "camoufox", "browsers", "v1");
    fs.mkdirSync(bundle, { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".cache", "camoufox", "fontconfig"), { recursive: true });
    const bin = path.join(bundle, "camoufox-bin");
    const fc = path.join(fakeHome, ".cache", "camoufox", "fontconfig", "fonts.conf");
    fs.writeFileSync(bin, "#!/bin/sh\n");
    fs.writeFileSync(fc, "<fontconfig/>");
    fs.writeFileSync(
      path.join(fakeHome, ".cache", "camoufox", "config.json"),
      JSON.stringify({ active_version: "browsers/v1" }),
    );

    expect(detectCamoufoxBinary({}, fakeHome)).toEqual({
      binaryPath: bin,
      bundleDir: bundle,
      fontconfigFile: fc,
    });

    fs.writeFileSync(
      path.join(fakeHome, ".cache", "camoufox", "config.json"),
      JSON.stringify({ active_version: "../../../etc" }),
    );
    expect(detectCamoufoxBinary({}, fakeHome)).toBeNull();
    expect(() => requireCamoufoxBinary({}, fakeHome)).toThrow("Camoufox is not installed yet");
  });

  it("builds a read-only bwrap+pasta sandbox command for Camoufox", () => {
    const bundleDir = path.join(tmp, "camoufox");
    fs.mkdirSync(bundleDir, { recursive: true });
    const bin = path.join(bundleDir, "camoufox-bin");
    const fc = path.join(tmp, "fonts.conf");
    const profileDir = path.join(tmp, "profile");
    const homeDir = path.join(tmp, "lab-home");
    const resolv = path.join(tmp, "resolv.conf");
    fs.writeFileSync(bin, "");
    fs.writeFileSync(fc, "");
    fs.writeFileSync(resolv, "nameserver 169.254.1.1\n");
    fs.mkdirSync(profileDir);
    fs.mkdirSync(homeDir);

    const built = buildCamoufoxSandboxCommand({
      binaries: { bwrap: "/usr/bin/bwrap", pasta: "/usr/bin/pasta" },
      camoufox: { binaryPath: bin, bundleDir, fontconfigFile: fc },
      sessionId: "browser-1",
      display: ":210",
      homeDir,
      profileDir,
      camouConfig: { "screen.width": 1280, timezone: "UTC" },
      resolvConf: { hostPath: resolv },
      startUrl: "https://example.com",
    });

    expect(built.command).toBe("/usr/bin/pasta");
    expect(built.args).toContain("--ro-bind");
    expect(built.args).toContain(fc);
    expect(built.args).toContain("FONTCONFIG_FILE");
    expect(built.args).toContain("CAMOU_CONFIG_1");
    expect(built.args).toContain("MOZ_DISABLE_CONTENT_SANDBOX");
    expect(built.args).toContain("--profile");
    expect(built.args).toContain("/home/lab-profile");
    expect(built.args.at(-1)).toBe("https://example.com");
  });

  it("drives a protocol-neutral Chromium CDP session over Unix socket", async () => {
    const socketPath = path.join(tmp, "cdp.sock");
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    let navigatedUrl = "";
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id: number; method: string; params?: Record<string, unknown> };
        if (msg.method === "Target.getTargets") {
          ws.send(JSON.stringify({ id: msg.id, result: { targetInfos: [{ type: "page", targetId: "p1" }] } }));
        } else if (msg.method === "Target.attachToTarget") {
          ws.send(JSON.stringify({ id: msg.id, result: { sessionId: "s1" } }));
        } else if (msg.method === "Page.navigate") {
          navigatedUrl = String(msg.params?.url ?? "");
          ws.send(JSON.stringify({ id: msg.id, result: { frameId: "f1" } }));
        } else if (msg.method === "Runtime.evaluate") {
          const expr = String(msg.params?.expression ?? "");
          ws.send(JSON.stringify({ id: msg.id, result: { result: { value: expr === "document.title" ? "Example" : 42 } } }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const driver = await createChromiumCdpDriver(socketPath, "/devtools/browser/test");
      expect(driver.engine).toBe("chromium");
      expect(driver.protocol).toBe("cdp");
      await driver.navigate("https://example.com");
      expect(navigatedUrl).toBe("https://example.com");
      expect(await driver.title()).toBe("Example");
      expect(await driver.evaluate<number>("40 + 2")).toBe(42);
      await driver.close();
    } finally {
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("tracks AGENT -> DRAINING -> HUMAN -> RELEASING -> AGENT takeover quiescence", async () => {
    const env = { PICKFORGE_HOME: path.join(tmp, "pf") };
    const record = await createSession(
      { type: "browser", status: "running", projectDir: tmp },
      env,
    );
    const transitions: string[] = [];
    const gate = createDevtoolsPermitGate(record.id, env, {
      watchMs: 15,
      onStateChange: (next: TakeoverQuiescenceState, prev: TakeoverQuiescenceState) => {
        transitions.push(`${prev}->${next}`);
      },
    });
    try {
      expect(gate.state).toBe("AGENT");
      // Admit one in-flight tool call while in AGENT state.
      const admitted = await gate.intercept({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} });
      expect(admitted).toBeUndefined();

      // Human lease arrives: watcher drains held permit AGENT -> DRAINING -> HUMAN.
      const lease = await acquireHumanLease(record.id, env);
      const deadline = Date.now() + 2_000;
      while (gate.state !== "HUMAN" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(gate.state).toBe("HUMAN");
      expect(transitions).toEqual(["AGENT->DRAINING", "DRAINING->HUMAN"]);

      // While human holds the lease, new calls fail closed and stay in HUMAN.
      const blocked = await gate.intercept({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {} });
      expect((blocked as { error?: { code?: number } })?.error?.code).toBe(TAKEOVER_BUSY_ERROR_CODE);
      expect(gate.state).toBe("HUMAN");

      // Release lease: next call transitions HUMAN -> RELEASING -> AGENT.
      await releaseHumanLease(record.id, lease.leaseId, env);
      const resumed = await gate.intercept({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {} });
      expect(resumed).toBeUndefined();
      expect(gate.state).toBe("AGENT");
      expect(transitions).toEqual([
        "AGENT->DRAINING",
        "DRAINING->HUMAN",
        "HUMAN->RELEASING",
        "RELEASING->AGENT",
      ]);
      await gate.release({ jsonrpc: "2.0", id: 3, result: {} });
    } finally {
      await gate.close();
    }
  });

  const liveCamoufox = detectCamoufoxBinary();
  const liveSandbox = detectSandboxBinaries();
  const canRunLiveCamoufox = liveCamoufox !== null && liveSandbox.bwrap !== null && liveSandbox.pasta !== null;

  it.skipIf(!canRunLiveCamoufox)("runs shared RO Camoufox headless inside bwrap+pasta with CAMOU_CONFIG_*", async () => {
    const profileDir = path.join(tmp, "camou-profile");
    const homeDir = path.join(tmp, "camou-home");
    const resolvPath = prepareSandboxResolvConf(path.join(tmp, "resolv.conf"));
    fs.mkdirSync(profileDir, { mode: 0o700 });
    fs.mkdirSync(homeDir, { mode: 0o700 });
    const xvfb = await startXvfb({ displayStart: 390, logDir: tmp });
    try {
      const cmd = buildCamoufoxSandboxCommand({
        binaries: { bwrap: liveSandbox.bwrap!, pasta: liveSandbox.pasta! },
        camoufox: liveCamoufox!,
        sessionId: "camou-live-test",
        display: xvfb.display,
        homeDir,
        profileDir,
        camouConfig: { "screen.width": 1280, "screen.height": 800, timezone: "UTC" },
        network: "none",
        resolvConf: { hostPath: resolvPath },
        extraArgs: ["--headless", "--screenshot", "/home/lab/shot.png"],
        startUrl: "data:text/html,<title>BrontesCamou</title><h1>OK</h1>",
      });

      const result = spawnSync(cmd.command, cmd.args, { timeout: 25_000, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      const shotPath = path.join(homeDir, "shot.png");
      expect(fs.existsSync(shotPath)).toBe(true);
      expect(fs.statSync(shotPath).size).toBeGreaterThan(500);
    } finally {
      await stopProcessGroupVerified({ pid: xvfb.pid, startTicks: xvfb.startTimeTicks });
    }
  }, 30_000);
});
