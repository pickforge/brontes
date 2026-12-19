import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isPidAlive } from "@pickforge/lab-core";
import {
  callX11DaemonSocket,
  captureX11RgbDigest,
  click,
  createDesktopSession,
  DesktopPointerOutOfBoundsError,
  desktopWait,
  destroyDesktopSession,
  doubleClick,
  ensureSessionX11Daemon,
  drag,
  move,
  pressKey,
  requestSessionX11Daemon,
  screenshot,
  scroll,
  typeText,
  X11_DAEMON_SOCKET_NAME,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function findBuiltViewerBinary(): string | undefined {
  const root = path.resolve(import.meta.dirname, "../../..");
  for (const profile of ["release", "debug"]) {
    const candidate = path.join(root, "target", profile, "brontes-viewer");
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

describe("persistent Rust X11 session daemon", () => {
  it("serves SHM screenshots, matching digests, XTEST input, and event-driven settle over a 0600 socket", async () => {
    const bin = findBuiltViewerBinary();
    if (bin === undefined || process.platform !== "linux") return;

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pf-x11-daemon-test-"));
    tempDirs.push(root);
    const env = {
      ...process.env,
      PICKFORGE_HOME: path.join(root, "home"),
      PICKFORGE_X11_DAEMON_BIN: bin,
    };
    const projectDir = path.join(root, "project");
    fs.mkdirSync(projectDir, { recursive: true });

    const session = await createDesktopSession({
      projectDir,
      registryEnv: env,
      env,
      width: 640,
      height: 480,
    });
    try {
      const sockPath = path.join(session.runtimeDir, X11_DAEMON_SOCKET_NAME);
      const sockStat = fs.lstatSync(sockPath);
      expect(sockStat.isSocket()).toBe(true);
      expect(sockStat.mode & 0o777).toBe(0o600);

      const ping = await requestSessionX11Daemon(session.id, env, { op: "ping" });
      expect(ping?.ok).toBe(true);
      expect(ping?.width).toBe(640);
      expect(ping?.height).toBe(480);

      const daemonDigest = await requestSessionX11Daemon(session.id, env, { op: "digest" });
      const directDigest = await captureX11RgbDigest(session.display, { timeoutMs: 5_000 });
      expect(daemonDigest?.ok).toBe(true);
      expect(daemonDigest?.digest).toBe(directDigest);

      const shotPath = path.join(root, "shot.png");
      const shot = await screenshot({
        display: session.display,
        outPath: shotPath,
        sessionId: session.id,
        env,
      });
      expect(shot.tool).toBe("x11-daemon");
      expect(shot.imageSize).toEqual({ width: 640, height: 480 });
      expect(shot.windowCount).toBe(0);

      const unchanged = await desktopWait({
        display: session.display, sessionId: session.id, env,
        mode: { type: "changed", baseline: fs.readFileSync(shotPath) },
        timeoutMs: 250,
      });
      expect(unchanged.reason).toBe("timeout");
      expect(unchanged.samples).toBeGreaterThan(0);

      await move({ display: session.display, sessionId: session.id, x: 50, y: 60, env });
      await click({ display: session.display, sessionId: session.id, x: 50, y: 60, env });
      await doubleClick({ display: session.display, sessionId: session.id, x: 50, y: 60, intervalMs: 20, env });
      await scroll({ display: session.display, sessionId: session.id, deltaX: 0, deltaY: 1, x: 50, y: 60, env });
      await typeText({ display: session.display, sessionId: session.id, text: "hi", env });
      await pressKey({ display: session.display, sessionId: session.id, key: "Return", env });

      await expect(
        click({ display: session.display, sessionId: session.id, x: 999, y: 10, env }),
      ).rejects.toThrow(DesktopPointerOutOfBoundsError);

      const stable = await desktopWait({
        display: session.display,
        sessionId: session.id,
        mode: { type: "stable", stableMs: 120 },
        timeoutMs: 3_000,
        env,
      });
      expect(stable.reason).toBe("stable");
      expect(stable.elapsedMs).toBeLessThan(1_000);

      // An aborted long drag must stop promptly on client HUP without running for durationMs.
      const abort = new AbortController();
      setTimeout(() => abort.abort(), 120);
      const tDrag = Date.now();
      await expect(
        drag({
          display: session.display,
          sessionId: session.id,
          fromX: 40,
          fromY: 40,
          toX: 300,
          toY: 300,
          durationMs: 6_000,
          signal: abort.signal,
          env,
        }),
      ).rejects.toThrow(/Desktop drag/);
      expect(Date.now() - tDrag).toBeLessThan(2_000);
      expect((await requestSessionX11Daemon(session.id, env, { op: "ping" }))?.ok).toBe(true);
    } finally {
      await destroyDesktopSession(session.id, env);
    }

    expect(fs.existsSync(path.join(session.runtimeDir, X11_DAEMON_SOCKET_NAME))).toBe(false);
    expect(isPidAlive(session.xvfbPid)).toBe(false);
  }, 30_000);

  it("reports unknown outcome instead of unavailable when socket closes after request write", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-x11-unknown-"));
    tempDirs.push(dir);
    fs.chmodSync(dir, 0o700);
    const sock = path.join(dir, X11_DAEMON_SOCKET_NAME);
    const server = net.createServer((conn) => {
      conn.once("data", () => conn.destroy());
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    fs.chmodSync(sock, 0o600);
    try {
      const res = await callX11DaemonSocket(dir, { op: "click", x: 10, y: 10 }, { timeoutMs: 2_000 });
      expect(res.status).toBe("unknown");
    } finally {
      server.close();
    }
  });

  describe("ensureSessionX11Daemon", () => {
    function homeWithSession(desktop: Record<string, unknown> | undefined): Record<string, string> {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "pf-x11-ensure-"));
      tempDirs.push(home);
      fs.mkdirSync(path.join(home, "sessions"), { recursive: true });
      fs.writeFileSync(
        path.join(home, "sessions", "desk-abc123.json"),
        JSON.stringify({ id: "desk-abc123", type: "desktop", status: "running", projectDir: home, createdAt: new Date().toISOString(), desktop }),
      );
      return { PATH: "", PICKFORGE_HOME: home };
    }

    it("returns undefined when the daemon is disabled or the session is unknown", async () => {
      const env = { ...homeWithSession(undefined), PICKFORGE_DISABLE_X11_DAEMON: "1" };
      expect(await ensureSessionX11Daemon("desk-abc123", env)).toBeUndefined();
      const missing = homeWithSession(undefined);
      expect(await ensureSessionX11Daemon("desk-def456", missing)).toBeUndefined();
    });

    it("returns undefined when the session has no complete X server identity", async () => {
      expect(await ensureSessionX11Daemon("desk-abc123", homeWithSession(undefined))).toBeUndefined();
      expect(await ensureSessionX11Daemon("desk-abc123", homeWithSession({ display: ":99", xvfbPid: 1 }))).toBeUndefined();
    });

    it("shares one start attempt and returns undefined when no daemon binary exists", async () => {
      const env = homeWithSession({ display: ":99", xvfbPid: 1, xvfbStartTimeTicks: 2, width: 10, height: 10 });
      const [a, b] = await Promise.all([ensureSessionX11Daemon("desk-abc123", env), ensureSessionX11Daemon("desk-abc123", env)]);
      expect(a).toBeUndefined();
      expect(b).toBeUndefined();
    });
  });
});

