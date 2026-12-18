import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireHumanLease,
  createSession,
  detectSandboxBinaries,
  releaseHumanLease,
} from "@pickforge/lab-core";
import {
  buildCamoufoxSandboxCommand,
  chunkCamoufoxConfigEnv,
  createChromiumCdpDriver,
  detectCamoufoxBinary,
  requireCamoufoxBinary,
  writeCamoufoxEgressPrefs,
} from "../src/engines.js";
import { createBrowserSession, destroyBrowserSession, getBrowserSessionStatus } from "../src/session.js";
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
    expect(detectCamoufoxBinary({ PICKFORGE_CAMOUFOX_BIN: bundle }, fakeHome)).toBeNull();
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
    expect(built.args).not.toContain("MOZ_DISABLE_CONTENT_SANDBOX");
    expect(built.args).toContain("--profile");
    expect(built.args).toContain("/home/lab-profile");
    expect(built.args.at(-1)).toBe("https://example.com");
    for (const startUrl of ["file:///etc/passwd", "--profile=/tmp/other"]) {
      expect(() =>
        buildCamoufoxSandboxCommand({
          binaries: { bwrap: "/usr/bin/bwrap", pasta: "/usr/bin/pasta" },
          camoufox: { binaryPath: bin, bundleDir },
          sessionId: "browser-1",
          display: ":210",
          homeDir,
          profileDir,
          camouConfig: {},
          resolvConf: { hostPath: resolv },
          startUrl,
        }),
      ).toThrow(/start URL/);
    }
  });

  it("routes Camoufox through the sandbox SOCKS5 port and clears the prefs on a later direct launch", () => {
    const profileDir = path.join(tmp, "camou-profile");
    fs.mkdirSync(profileDir);
    const userJs = path.join(profileDir, "user.js");
    writeCamoufoxEgressPrefs(profileDir, undefined);
    expect(fs.existsSync(userJs)).toBe(false);

    // The profile's own proxy and WebRTC prefs are saved before the first proxy launch.
    const prefsJs = path.join(profileDir, "prefs.js");
    fs.writeFileSync(
      prefsJs,
      'user_pref("browser.startup.page", 3);\nuser_pref("network.proxy.http", "corp.example");\nuser_pref("media.peerconnection.ice.no_host", false);\n',
    );
    writeCamoufoxEgressPrefs(profileDir, 1080);
    const prefs = fs.readFileSync(userJs, "utf8");
    for (const line of [
      'user_pref("network.proxy.type", 1);',
      'user_pref("network.proxy.socks", "127.0.0.1");',
      'user_pref("network.proxy.socks_port", 1080);',
      'user_pref("network.proxy.socks_remote_dns", true);',
      'user_pref("network.proxy.share_proxy_settings", false);',
      'user_pref("network.proxy.http", "");',
      'user_pref("network.proxy.ssl_port", 0);',
      'user_pref("network.trr.mode", 5);',
      'user_pref("media.peerconnection.ice.proxy_only", true);',
    ]) {
      expect(prefs).toContain(line);
    }
    // Firefox copies user.js values into prefs.js; the next proxy launch keeps the first snapshot.
    fs.writeFileSync(
      prefsJs,
      'user_pref("browser.startup.page", 3);\nuser_pref("network.proxy.http", "");\nuser_pref("network.proxy.type", 1);\n',
    );
    writeCamoufoxEgressPrefs(profileDir, 1080);
    // A direct launch restores the profile's own values and drops the rest.
    writeCamoufoxEgressPrefs(profileDir, undefined);
    expect(fs.existsSync(userJs)).toBe(false);
    expect(fs.readFileSync(prefsJs, "utf8")).toBe(
      'user_pref("browser.startup.page", 3);\nuser_pref("network.proxy.http", "corp.example");\nuser_pref("media.peerconnection.ice.no_host", false);\n',
    );

    // The sandbox can write the profile; planted symlinks are never followed.
    const hostFile = path.join(tmp, "authorized_keys");
    fs.writeFileSync(hostFile, "ssh-ed25519 KEEP\n");
    writeCamoufoxEgressPrefs(profileDir, 1080);
    fs.rmSync(path.join(profileDir, "prefs.js"));
    fs.symlinkSync(hostFile, path.join(profileDir, "prefs.js"));
    expect(() => writeCamoufoxEgressPrefs(profileDir, undefined)).toThrow(/symlinked profile file/);
    fs.rmSync(userJs);
    fs.symlinkSync(hostFile, userJs);
    expect(() => writeCamoufoxEgressPrefs(profileDir, 1080)).toThrow(/symlinked profile file/);
    expect(fs.readFileSync(hostFile, "utf8")).toBe("ssh-ed25519 KEEP\n");
    fs.rmSync(userJs);

    fs.writeFileSync(userJs, 'user_pref("custom", true);\n');
    expect(() => writeCamoufoxEgressPrefs(profileDir, 1080)).toThrow(/has its own user.js/);
    writeCamoufoxEgressPrefs(profileDir, undefined);
    expect(fs.readFileSync(userJs, "utf8")).toBe('user_pref("custom", true);\n');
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
          ws.send("not-valid-json");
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

      // Release lease: parallel calls both succeed (no false busy during RELEASING).
      await releaseHumanLease(record.id, lease.leaseId, env);
      const [resumedA, resumedB] = await Promise.all([
        gate.intercept({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {} }),
        gate.intercept({ jsonrpc: "2.0", id: 4, method: "tools/call", params: {} }),
      ]);
      expect(resumedA).toBeUndefined();
      expect(resumedB).toBeUndefined();
      expect(gate.state).toBe("AGENT");
      expect(transitions).toEqual([
        "AGENT->DRAINING",
        "DRAINING->HUMAN",
        "HUMAN->RELEASING",
        "RELEASING->AGENT",
      ]);
      await gate.release({ jsonrpc: "2.0", id: 3, result: {} });
      await gate.release({ jsonrpc: "2.0", id: 4, result: {} });

      // syncState reflects an idle human lease without waiting for a tool call.
      const idleLease = await acquireHumanLease(record.id, env);
      expect(await gate.syncState()).toBe("HUMAN");
      await releaseHumanLease(record.id, idleLease.leaseId, env);
      expect(await gate.syncState()).toBe("AGENT");
    } finally {
      await gate.close();
    }
  });

  const liveCamoufox = detectCamoufoxBinary();
  const liveSandbox = detectSandboxBinaries();
  const canRunLiveCamoufox = liveCamoufox !== null && liveSandbox.bwrap !== null && liveSandbox.pasta !== null;

  it.skipIf(!canRunLiveCamoufox)("creates and destroys a live sandboxed Camoufox session and enforces profile engine affinity", async () => {
    const pfHome = path.join(tmp, "pf-camou");
    const env = { PICKFORGE_HOME: pfHome };
    const handle = await createBrowserSession({
      projectDir: tmp,
      registryEnv: env,
      profile: "camou-shared",
      engine: "camoufox",
      egress: { mode: "offline" },
      isolation: "sandbox",
    });
    try {
      const status = await getBrowserSessionStatus(handle.id, env);
      expect(status.alive).toBe(true);
      expect(status.record.browser?.engine).toBe("camoufox");
      expect(status.record.browser?.egressMode).toBe("offline");
    } finally {
      await destroyBrowserSession(handle.id, env);
    }
    // Opening the same profile with chromium must fail closed.
    await expect(
      createBrowserSession({
        projectDir: tmp,
        registryEnv: env,
        profile: "camou-shared",
        engine: "chromium",
      }),
    ).rejects.toThrow(/belongs to engine "camoufox"/);
  }, 30_000);
});
