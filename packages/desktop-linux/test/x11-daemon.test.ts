import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isPidAlive } from "@pickforge/lab-core";
import {
  captureX11RgbDigest,
  click,
  createDesktopSession,
  DesktopPointerOutOfBoundsError,
  desktopWait,
  destroyDesktopSession,
  doubleClick,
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
    } finally {
      await destroyDesktopSession(session.id, env);
    }

    expect(fs.existsSync(path.join(session.runtimeDir, X11_DAEMON_SOCKET_NAME))).toBe(false);
    expect(isPidAlive(session.xvfbPid)).toBe(false);
  }, 30_000);
});
