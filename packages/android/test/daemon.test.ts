import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createSession, HumanControlActiveError, updateSession, type EnvLike } from "@pickforge/lab-core";
import {
  callAndroidDaemonSocket,
  endAndroidHumanTakeover,
  normalizeSerialIdentity,
  sameAndroidDeviceSerial,
  startAndroidDaemonServer,
  startAndroidHumanTakeover,
  withAndroidAgentPermit,
} from "../src/index.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-android-daemon-"));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeFakeAdbBin(logPath: string): string {
  const binDir = path.join(tmpRoot, `bin-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(binDir, { recursive: true });
  const adbPath = path.join(binDir, "adb");
  fs.writeFileSync(
    adbPath,
    [
      "#!/bin/sh",
      `echo "$*" >> ${JSON.stringify(logPath)}`,
      'case "$*" in',
      '  *"wm size"*) echo "Physical size: 1080x2400" ;;',
      '  *"dumpsys display"*) echo "mDisplayId=0" ;;',
      '  *"dumpsys window displays"*) echo "Display: mDisplayId=0 init=1080x2400 420dpi cur=1080x2400 app=1080x2400 rng=1080x1080-2400x2400" ;;',
      "esac",
      "exit 0",
    ].join("\n"),
    { mode: 0o755 },
  );
  return binDir;
}

describe("Android canonical device identity and HumanLease takeover (#657)", () => {
  it("links USB and wireless TLS ADB serials to the same hardware identity", () => {
    const usb = "RQCX701G0JP";
    const tls = "adb-RQCX701G0JP-T0xOR5._adb-tls-connect._tcp";
    expect(normalizeSerialIdentity(usb)).toBe("hw:RQCX701G0JP");
    expect(normalizeSerialIdentity(tls)).toBe("hw:RQCX701G0JP");
    expect(sameAndroidDeviceSerial(usb, tls)).toBe(true);
    expect(sameAndroidDeviceSerial("emulator-5554", "emulator-5556")).toBe(false);
  });

  it("blocks raw serial mutations while an owned session holds an active HumanLease across aliases", async () => {
    const home = path.join(tmpRoot, "home-lease");
    const env: EnvLike = { PICKFORGE_HOME: home };
    const session = await createSession(
      {
        type: "android",
        projectDir: tmpRoot,
        android: {
          avdName: "physical-fold",
          serial: "adb-RQCX701G0JP-T0xOR5._adb-tls-connect._tcp",
          consolePort: 0,
          emulatorPid: process.pid,
        },
      },
      env,
    );
    await updateSession(session.id, { status: "running" }, env);
    const handle = await startAndroidHumanTakeover(session.id, env, {
      inputTransport: "viewer",
    });
    try {
      await expect(
        withAndroidAgentPermit({ serial: "RQCX701G0JP" }, env, async () => "ran"),
      ).rejects.toThrow(HumanControlActiveError);
      await expect(
        withAndroidAgentPermit(
          { serial: session.android!.serial!, sessionId: session.id },
          env,
          async () => "ran",
        ),
      ).rejects.toThrow(HumanControlActiveError);
    } finally {
      await endAndroidHumanTakeover(handle, env);
    }
    const afterRelease = await withAndroidAgentPermit({ serial: "RQCX701G0JP" }, env, async () => "ok");
    expect(afterRelease).toBe("ok");
  });
});

describe("Android resident daemon protocol (#657)", () => {
  it("tracks viewer-only gestures, enforces displayEpoch, and executes atomic sequences", async () => {
    const socketDir = path.join(tmpRoot, "sock-1");
    const adbLog = path.join(tmpRoot, "adb.log");
    const binDir = makeFakeAdbBin(adbLog);
    const env: EnvLike = { PATH: binDir };
    const server = await startAndroidDaemonServer({
      serial: "emulator-5554",
      socketDir,
      env,
      sdk: null,
    });
    try {
      const stat = fs.lstatSync(server.socketPath);
      expect(stat.mode & 0o777).toBe(0o600);

      const ping = await callAndroidDaemonSocket(socketDir, { op: "ping" });
      expect(ping.status).toBe("ok");
      if (ping.status !== "ok") return;
      expect(ping.response.ok).toBe(true);

      const epochRes = await callAndroidDaemonSocket(socketDir, { op: "displayEpoch" });
      expect(epochRes.status).toBe("ok");
      const liveEpoch = epochRes.status === "ok" ? epochRes.response.displayEpoch?.epoch : undefined;
      expect(liveEpoch).toBeGreaterThanOrEqual(1);

      const mismatch = await callAndroidDaemonSocket(socketDir, {
        op: "tap",
        x: 100,
        y: 200,
        expectedDisplayEpoch: (liveEpoch ?? 1) + 99,
      });
      expect(mismatch.status).toBe("ok");
      if (mismatch.status === "ok") {
        expect(mismatch.response.ok).toBe(false);
        expect(mismatch.response.code).toBe("DISPLAY_EPOCH_MISMATCH");
      }

      const seq = await callAndroidDaemonSocket(socketDir, {
        op: "sequence",
        expectedDisplayEpoch: liveEpoch,
        steps: [
          { kind: "tap", x: 120, y: 240, sourceChip: "Salvar · lib/save.dart:42" },
          { kind: "swipe", fromX: 100, fromY: 500, toX: 100, toY: 200, durationMs: 250 },
        ],
      });
      expect(seq.status).toBe("ok");
      if (seq.status === "ok") {
        expect(seq.response.ok).toBe(true);
        expect(seq.response.stepsCompleted).toBe(2);
        expect(seq.response.gesture?.kind).toBe("swipe");
      }
    } finally {
      await server.close();
    }
  });
});
