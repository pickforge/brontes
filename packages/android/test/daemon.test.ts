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
  typeText,
  withAndroidAgentPermit,
} from "../src/index.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-android-daemon-"));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeFakeAdbBin(logPath: string, opts: { failDisplay?: boolean; failText?: boolean } = {}): string {
  const binDir = path.join(tmpRoot, `bin-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(binDir, { recursive: true });
  const adbPath = path.join(binDir, "adb");
  fs.writeFileSync(
    adbPath,
    [
      "#!/bin/sh",
      `echo "$*" >> ${JSON.stringify(logPath)}`,
      'case "$*" in',
      ...(opts.failDisplay
        ? ['  *"dumpsys window displays"*|*"dumpsys display"*|*"wm size"*) exit 1 ;;']
        : [
            '  *"wm size"*) echo "Physical size: 1080x2400" ;;',
            `  *"dumpsys window displays"*) cat <<'EOF'
WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)
  Display: mDisplayId=0 (organized)
    init=1080x2400 420dpi mMinSizeOfResizeableTaskDp=220 cur=1080x2400 app=1080x2400 rng=1080x1080-2400x2400
    mDisplayInfo=DisplayInfo{"Built-in Screen", displayId 0, real 1080 x 2400, rotation 0, type INTERNAL, uniqueId "local:123"}
    mCurrentRotation=ROTATION_0
EOF
    ;;`,
            `  *"dumpsys display"*) cat <<'EOF'
DISPLAY MANAGER (dumpsys display)
  Display Devices: size=1
    DisplayDeviceInfo{"Built-in Screen": uniqueId="local:123", 1080 x 2400, modeId 1, density 420, type INTERNAL, address {port=0}, state ON}
      mAdapter=LocalDisplayAdapter
      mUniqueId=local:123
  Logical Displays: size=1
  Display 0:
    mDisplayId=0
    mIsEnabled=true
    mBaseDisplayInfo=DisplayInfo{"Built-in Screen", displayId 0, real 1080 x 2400, rotation 0, type INTERNAL, uniqueId "local:123"}
    mOverrideDisplayInfo=DisplayInfo{"Built-in Screen", displayId 0, real 1080 x 2400, rotation 0, type INTERNAL, uniqueId "local:123"}
  DeviceStateToLayoutMap:
    mIsPortInDisplayLayoutEnabled=true
EOF
    ;;`,
          ]),
      ...(opts.failText ? ['  *"input text"*) echo "FAILED typing $*" >&2; exit 1 ;;'] : []),
      '  *"getprop ro.serialno"*) echo "RQCX701G0JP" ;;',
      "esac",
      "exit 0",
    ].join("\n"),
    { mode: 0o755 },
  );
  return binDir;
}

describe("Android canonical device identity and HumanLease takeover (#657)", () => {
  it("links USB and wireless TLS ADB serials (including hyphenated serials) to the same identity", () => {
    const usb = "RQCX701G0JP";
    const tls = "adb-RQCX701G0JP-T0xOR5._adb-tls-connect._tcp";
    expect(normalizeSerialIdentity(usb)).toBe("hw:RQCX701G0JP");
    expect(normalizeSerialIdentity(tls)).toBe("hw:RQCX701G0JP");
    expect(sameAndroidDeviceSerial(usb, tls)).toBe(true);
    expect(normalizeSerialIdentity("adb-MY-DEV-123-xyz9._adb-tls-connect._tcp")).toBe("hw:MY-DEV-123");
    expect(sameAndroidDeviceSerial("MY-DEV-123", "adb-MY-DEV-123-xyz9._adb-tls-connect._tcp")).toBe(true);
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

  it("blocks USB calls when a running session owns the same device via TCP serial", async () => {
    const home = path.join(tmpRoot, "home-tcp-usb");
    const adbLog = path.join(tmpRoot, "adb-tcp-usb.log");
    const binDir = makeFakeAdbBin(adbLog);
    const env: EnvLike = { PICKFORGE_HOME: home, PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}` };
    const session = await createSession(
      {
        type: "android",
        projectDir: tmpRoot,
        android: {
          avdName: "physical-tcp",
          serial: "192.168.1.5:5555",
          consolePort: 5555,
          emulatorPid: process.pid,
        },
      },
      env,
    );
    await updateSession(session.id, { status: "running" }, env);
    const handle = await startAndroidHumanTakeover(session.id, env, { inputTransport: "viewer" });
    try {
      await expect(
        withAndroidAgentPermit({ serial: "RQCX701G0JP" }, env, async () => "ran"),
      ).rejects.toThrow(HumanControlActiveError);
    } finally {
      await endAndroidHumanTakeover(handle, env);
    }
  });
});

describe("Android resident daemon protocol (#657)", () => {
  it("tracks viewer-only gestures, enforces displayEpoch, bounds waits, and sanitizes partial failures", async () => {
    const socketDir = path.join(tmpRoot, "sock-1");
    const adbLog = path.join(tmpRoot, "adb.log");
    const binDir = makeFakeAdbBin(adbLog, { failText: true });
    const env: EnvLike = { PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}` };
    const server = await startAndroidDaemonServer({
      serial: "emulator-5554",
      socketDir,
      env,
      sdk: null,
    });
    try {
      const stat = fs.lstatSync(server.socketPath);
      expect(stat.mode & 0o777).toBe(0o600);

      const epochRes = await callAndroidDaemonSocket(socketDir, { op: "displayEpoch" });
      expect(epochRes.status).toBe("ok");
      const liveToken = epochRes.status === "ok" ? epochRes.response.displayEpoch?.token : undefined;
      expect(liveToken).toBeTruthy();
      if (epochRes.status === "ok") {
        expect(epochRes.response.displayEpoch?.epoch).toBe(1);
        expect(epochRes.response.displayEpoch?.instanceId).toBeTruthy();
        expect(liveToken).toBe(`${epochRes.response.displayEpoch?.instanceId}:1`);
      }

      const mismatch = await callAndroidDaemonSocket(socketDir, {
        op: "tap",
        x: 100,
        y: 200,
        expectedDisplayEpoch: "stale-instance:1",
      });
      expect(mismatch.status).toBe("ok");
      if (mismatch.status === "ok") {
        expect(mismatch.response.ok).toBe(false);
        expect(mismatch.response.code).toBe("DISPLAY_EPOCH_MISMATCH");
      }

      const overBudget = await callAndroidDaemonSocket(socketDir, {
        op: "sequence",
        steps: [
          { kind: "wait", ms: 6000 },
          { kind: "wait", ms: 6000 },
        ],
      });
      expect(overBudget.status).toBe("ok");
      if (overBudget.status === "ok") {
        expect(overBudget.response.ok).toBe(false);
        expect(overBudget.response.code).toBe("WAIT_BUDGET_EXCEEDED");
      }

      const partial = await callAndroidDaemonSocket(socketDir, {
        op: "sequence",
        expectedDisplayEpoch: liveToken,
        steps: [
          { kind: "tap", x: 120, y: 240, sourceChip: "Salvar · lib/save.dart:42" },
          { kind: "type", text: "my-secret-passphrase-123" },
        ],
      });
      expect(partial.status).toBe("ok");
      if (partial.status === "ok") {
        expect(partial.response.ok).toBe(false);
        expect(partial.response.code).toBe("PARTIAL");
        expect(partial.response.stepsCompleted).toBe(1);
        expect(partial.response.error).not.toContain("my-secret-passphrase-123");
      }
    } finally {
      await server.close();
    }

    // Restarting the daemon produces a new instanceId so the old epoch-1 token is rejected.
    const restarted = await startAndroidDaemonServer({
      serial: "emulator-5554",
      socketDir,
      env,
      sdk: null,
    });
    try {
      const firstEpoch = await callAndroidDaemonSocket(socketDir, { op: "displayEpoch" });
      const newToken = firstEpoch.status === "ok" ? firstEpoch.response.displayEpoch?.token : "";
      const stale = await callAndroidDaemonSocket(socketDir, {
        op: "tap",
        x: 10,
        y: 20,
        expectedDisplayEpoch: "previous-instance:1",
      });
      expect(stale.status).toBe("ok");
      if (stale.status === "ok") {
        expect(stale.response.ok).toBe(false);
        expect(stale.response.code).toBe("DISPLAY_EPOCH_MISMATCH");
        expect(stale.response.displayEpoch?.token).toBe(newToken);
      }
    } finally {
      await restarted.close();
    }
  });

  it("enforces a single total timeout across split typeText chunks", async () => {
    const slowBin = path.join(tmpRoot, "slow-adb-bin");
    fs.mkdirSync(slowBin, { recursive: true });
    fs.writeFileSync(
      path.join(slowBin, "adb"),
      "#!/bin/sh\nsleep 0.08\nexit 0\n",
      { mode: 0o755 },
    );
    await expect(
      typeText({
        serial: "emulator-5554",
        text: "a%sb%sc%sd",
        sdk: null,
        env: { PATH: `${slowBin}:${process.env.PATH ?? "/usr/bin:/bin"}` },
        timeoutMs: 120,
      }),
    ).rejects.toThrow(/timed out|text input/);
  });

  it("fails closed with DISPLAY_UNVERIFIABLE when live display probe fails", async () => {
    const socketDir = path.join(tmpRoot, "sock-fail-display");
    const adbLog = path.join(tmpRoot, "adb-fail.log");
    const binDir = makeFakeAdbBin(adbLog, { failDisplay: true });
    const server = await startAndroidDaemonServer({
      serial: "emulator-5554",
      socketDir,
      env: { PATH: binDir },
      sdk: null,
    });
    try {
      const res = await callAndroidDaemonSocket(socketDir, {
        op: "tap",
        x: 50,
        y: 50,
        expectedDisplayEpoch: "any-instance:1",
      });
      expect(res.status).toBe("ok");
      if (res.status === "ok") {
        expect(res.response.ok).toBe(false);
        expect(res.response.code).toBe("DISPLAY_UNVERIFIABLE");
      }
    } finally {
      await server.close();
    }
  });
});
