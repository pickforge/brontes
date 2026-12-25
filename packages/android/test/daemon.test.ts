import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createSession, HumanControlActiveError, updateSession, type EnvLike } from "@pickforge/lab-core";
import {
  ANDROID_DAEMON_STATE_NAME,
  assertNoRunningAndroidHumanLease,
  callAndroidDaemonSocket,
  callSessionAndroidDaemon,
  clearDeviceIdentityCache,
  endAndroidHumanTakeover,
  findOwnedAndroidSessionForSerial,
  isAndroidDaemonDisabled,
  normalizeSerialIdentity,
  resolveCanonicalDeviceId,
  sameAndroidDeviceSerial,
  startAndroidDaemonServer,
  startAndroidHumanTakeover,
  startSessionAndroidDaemon,
  stopSessionAndroidDaemon,
  stopSessionAndroidDaemonProcess,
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
  const miniPngPath = path.join(binDir, "mini.png");
  fs.writeFileSync(
    miniPngPath,
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
      "base64",
    ),
  );
  fs.writeFileSync(
    path.join(binDir, "convert"),
    `#!/bin/sh\nprintf '\\377\\330\\377\\340\\000\\020JFIF\\377\\331'\nexit 0\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    adbPath,
    [
      "#!/bin/sh",
      `echo "$*" >> ${JSON.stringify(logPath)}`,
      'case "$*" in',
      `  *"screencap -p"*) cat ${JSON.stringify(miniPngPath)}; exit 0 ;;`,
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
    await expect(assertNoRunningAndroidHumanLease(env)).resolves.toBeUndefined();
  });

  it("blocks targetless raw ADB via assertNoRunningAndroidHumanLease while a lease is held", async () => {
    const home = path.join(tmpRoot, "home-targetless");
    const env: EnvLike = { PICKFORGE_HOME: home };
    const session = await createSession(
      {
        type: "android",
        projectDir: tmpRoot,
        android: { avdName: "pixel", serial: "emulator-5554", consolePort: 5554, emulatorPid: process.pid },
      },
      env,
    );
    await updateSession(session.id, { status: "running" }, env);
    const handle = await startAndroidHumanTakeover(session.id, env, { inputTransport: "viewer" });
    try {
      await expect(assertNoRunningAndroidHumanLease(env)).rejects.toThrow(HumanControlActiveError);
    } finally {
      await endAndroidHumanTakeover(handle, env);
    }
    await expect(assertNoRunningAndroidHumanLease(env)).resolves.toBeUndefined();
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
      // Unverifiable TCP alias fails closed when a running session holds a HumanLease.
      const emptyEnv: EnvLike = { PICKFORGE_HOME: home, PATH: path.join(tmpRoot, "empty") };
      clearDeviceIdentityCache();
      await expect(findOwnedAndroidSessionForSerial("10.0.0.9:5555", emptyEnv)).rejects.toThrow(
        HumanControlActiveError,
      );
      expect(await resolveCanonicalDeviceId({ serial: "10.0.0.9:5555", env: emptyEnv, probeHardware: true })).toBe(
        "tcp:10.0.0.9:5555",
      );
    } finally {
      await endAndroidHumanTakeover(handle, env);
    }
    expect(await findOwnedAndroidSessionForSerial("10.0.0.9:5555", { PICKFORGE_HOME: home, PATH: path.join(tmpRoot, "empty") })).toBeUndefined();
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
    let firstDaemonToken = "";
    try {
      const stat = fs.lstatSync(server.socketPath);
      expect(stat.mode & 0o777).toBe(0o600);

      const epochRes = await callAndroidDaemonSocket(socketDir, { op: "displayEpoch" });
      expect(epochRes.status).toBe("ok");
      if (epochRes.status !== "ok") throw new Error("expected ok displayEpoch");
      const liveToken = epochRes.response.displayEpoch?.token ?? "";
      expect(liveToken).toBe(`${epochRes.response.displayEpoch?.instanceId}:1`);
      firstDaemonToken = liveToken;

      const mismatch = await callAndroidDaemonSocket(socketDir, {
        op: "tap",
        x: 100,
        y: 200,
        expectedDisplayEpoch: "stale-instance:1",
      });
      expect(mismatch).toMatchObject({ status: "ok", response: { ok: false, code: "DISPLAY_EPOCH_MISMATCH" } });

      const overBudget = await callAndroidDaemonSocket(socketDir, {
        op: "sequence",
        steps: [
          { kind: "wait", ms: 6000 },
          { kind: "wait", ms: 6000 },
        ],
      });
      expect(overBudget).toMatchObject({ status: "ok", response: { ok: false, code: "WAIT_BUDGET_EXCEEDED" } });

      const partial = await callAndroidDaemonSocket(socketDir, {
        op: "sequence",
        expectedDisplayEpoch: liveToken,
        steps: [
          { kind: "tap", x: 120, y: 240, sourceChip: "Salvar · lib/save.dart:42" },
          { kind: "type", text: "my-secret-passphrase-123" },
        ],
      });
      expect(partial).toMatchObject({ status: "ok", response: { ok: false, code: "PARTIAL", stepsCompleted: 1 } });
      expect(JSON.stringify(partial)).not.toContain("my-secret-passphrase-123");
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
      if (firstEpoch.status !== "ok") throw new Error("expected ok restarted displayEpoch");
      const newToken = firstEpoch.response.displayEpoch?.token ?? "";
      const stale = await callAndroidDaemonSocket(socketDir, {
        op: "tap",
        x: 10,
        y: 20,
        expectedDisplayEpoch: firstDaemonToken,
      });
      expect(stale).toMatchObject({
        status: "ok",
        response: { ok: false, code: "DISPLAY_EPOCH_MISMATCH", displayEpoch: { token: newToken } },
      });
      expect(newToken).not.toBe(firstDaemonToken);
    } finally {
      await restarted.close();
    }
  });

  it("keeps a multi-byte character that is split across socket chunks", async () => {
    const socketDir = path.join(tmpRoot, "sock-utf8");
    const server = await startAndroidDaemonServer({ serial: "emulator-5554", socketDir, env: {}, sdk: null });
    const socket = net.connect(server.socketPath);
    try {
      await once(socket, "connect");
      const sourceChip = "Seleção";
      const request = Buffer.from(`${JSON.stringify({ op: "setIntent", x: 1, y: 2, sourceChip })}\n`);
      const split = request.indexOf(Buffer.from("ç")) + 1;
      const reply = once(socket, "data");
      socket.write(request.subarray(0, split));
      // Let the server read the first part on its own.
      await new Promise((resolve) => setTimeout(resolve, 50));
      socket.write(request.subarray(split));
      const [data] = await reply;
      expect(JSON.parse(String(data))).toMatchObject({ ok: true, gesture: { sourceChip } });
    } finally {
      socket.destroy();
      await server.close();
    }
  });

  it("limits a request by bytes, not characters", async () => {
    const socketDir = path.join(tmpRoot, "sock-limit");
    const server = await startAndroidDaemonServer({ serial: "emulator-5554", socketDir, env: {}, sdk: null });
    const socket = net.connect(server.socketPath);
    // The server may close while the request is still being written.
    socket.on("error", () => {});
    try {
      const reply = once(socket, "data");
      socket.write("é".repeat(1024 * 1024 + 1));
      const [data] = await reply;
      expect(JSON.parse(String(data))).toEqual({ ok: false, error: "Request too large" });
    } finally {
      socket.destroy();
      await server.close();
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
    ).rejects.toThrow(/timed out/);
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

  it("exercises all daemon ops, framePng/frameJpeg deduplication, session routing, and process lifecycle", async () => {
    const home = path.join(tmpRoot, "home-full-ops");
    const adbLog = path.join(tmpRoot, "adb-full-ops.log");
    const binDir = makeFakeAdbBin(adbLog);
    const env: EnvLike = { PICKFORGE_HOME: home, PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}` };
    expect(isAndroidDaemonDisabled({ BRONTES_DISABLE_ANDROID_DAEMON: "1" })).toBe(true);
    expect(isAndroidDaemonDisabled(env)).toBe(false);
    expect(
      await callSessionAndroidDaemon("missing-id", { ...env, BRONTES_DISABLE_ANDROID_DAEMON: "1" }, { op: "ping" }),
    ).toEqual({ status: "unavailable" });
    expect(await callSessionAndroidDaemon("missing-id", env, { op: "ping" })).toEqual({ status: "unavailable" });
    expect(
      await startSessionAndroidDaemon({
        sessionId: "s-disabled",
        serial: "emulator-5554",
        env: { BRONTES_DISABLE_ANDROID_DAEMON: "1" },
      }),
    ).toBeUndefined();
    expect(
      await startSessionAndroidDaemon({
        sessionId: "s-nocli",
        serial: "emulator-5554",
        env: { PATH: path.join(tmpRoot, "empty") },
        registryEnv: env,
      }),
    ).toBeUndefined();

    const session = await createSession(
      {
        type: "android",
        projectDir: tmpRoot,
        android: { avdName: "pixel", serial: "emulator-5554", consolePort: 5554, emulatorPid: process.pid },
      },
      env,
    );
    await updateSession(session.id, { status: "running" }, env);
    const socketDir = path.join(home, "sessions", session.id);
    const server = await startAndroidDaemonServer({
      sessionId: session.id,
      serial: "emulator-5554",
      socketDir,
      env,
      sdk: null,
    });
    try {
      expect((await callSessionAndroidDaemon(session.id, env, { op: "ping" })).status).toBe("ok");
      expect(
        (await callSessionAndroidDaemon(session.id, env, { op: "setIntent", x: 10, y: 20, sourceChip: "Save" })).status,
      ).toBe("ok");
      expect((await callSessionAndroidDaemon(session.id, env, { op: "gesture" })).status).toBe("ok");
      expect((await callSessionAndroidDaemon(session.id, env, { op: "tap", x: 10, y: 20 })).status).toBe("ok");
      expect((await callSessionAndroidDaemon(session.id, env, { op: "longPress", x: 10, y: 20, durationMs: 500 })).status).toBe("ok");
      expect((await callSessionAndroidDaemon(session.id, env, { op: "swipe", fromX: 1, fromY: 2, toX: 3, toY: 4 })).status).toBe("ok");
      expect((await callSessionAndroidDaemon(session.id, env, { op: "typeText", text: "hello" })).status).toBe("ok");
      expect((await callSessionAndroidDaemon(session.id, env, { op: "pressKey", key: "KEYCODE_ENTER" })).status).toBe("ok");
      expect((await callSessionAndroidDaemon(session.id, env, { op: "back" })).status).toBe("ok");
      expect((await callSessionAndroidDaemon(session.id, env, { op: "home" })).status).toBe("ok");
      expect(
        (
          await callSessionAndroidDaemon(session.id, env, {
            op: "sequence",
            steps: [
              { kind: "longPress", x: 1, y: 2, durationMs: 400 },
              { kind: "swipe", fromX: 1, fromY: 2, toX: 3, toY: 4 },
              { kind: "key", key: "KEYCODE_TAB" },
              { kind: "back" },
              { kind: "home" },
              { kind: "wait", ms: 5 },
            ],
          })
        ).status,
      ).toBe("ok");

      const png1 = await callSessionAndroidDaemon(session.id, env, { op: "framePng" });
      expect(png1).toMatchObject({ status: "ok", response: { ok: true, unchanged: false } });
      const seq1 = png1.status === "ok" ? png1.response.frameSeq : 0;
      const png2 = await callSessionAndroidDaemon(session.id, env, { op: "framePng", sinceFrameSeq: seq1 });
      expect(png2).toMatchObject({ status: "ok", response: { ok: true, unchanged: true } });

      const jpg1 = await callSessionAndroidDaemon(session.id, env, { op: "frameJpeg", quality: 65, maxWidth: 480 });
      expect(jpg1).toMatchObject({ status: "ok", response: { ok: true } });

      // State file with dead PID is cleaned cleanly during process stop.
      fs.writeFileSync(
        path.join(socketDir, ANDROID_DAEMON_STATE_NAME),
        JSON.stringify({ pid: 999_999_999, startTicks: 1, socketPath: server.socketPath }),
      );
      await stopSessionAndroidDaemon(session.id, env);
      await stopSessionAndroidDaemonProcess(session.id, env);
      expect(fs.existsSync(path.join(socketDir, ANDROID_DAEMON_STATE_NAME))).toBe(false);
    } finally {
      await server.close();
    }

    // Exercise detached startSessionAndroidDaemon + stopSessionAndroidDaemonProcess with a tiny fake CLI entry.
    const fakeCli = path.join(tmpRoot, "fake-cli-daemon.mjs");
    fs.writeFileSync(
      fakeCli,
      [
        'import fs from "node:fs";',
        'import net from "node:net";',
        'import path from "node:path";',
        'const home = process.env.PICKFORGE_HOME;',
        'const sid = process.argv[process.argv.indexOf("--session") + 1];',
        'const dir = path.join(home, "sessions", sid);',
        'fs.mkdirSync(dir, { recursive: true, mode: 0o700 });',
        'const sock = path.join(dir, "android-daemon.sock");',
        'fs.rmSync(sock, { force: true });',
        'const srv = net.createServer((c) => {',
        '  c.on("data", (buf) => {',
        '    const req = JSON.parse(buf.toString().trim());',
        '    c.end(JSON.stringify({ ok: true }) + "\\n");',
        '    if (req.op === "shutdown") srv.close(() => process.exit(0));',
        '  });',
        '});',
        'srv.listen(sock, () => fs.chmodSync(sock, 0o600));',
      ].join("\n"),
    );
    const spawned = await startSessionAndroidDaemon({
      sessionId: session.id,
      serial: "emulator-5554",
      env,
      registryEnv: env,
      sdk: "/tmp/fake-sdk",
      ownerPid: process.pid,
      ownerStartTicks: 1,
      cliEntry: fakeCli,
    });
    expect(spawned).toBeDefined();
    expect(fs.existsSync(path.join(socketDir, ANDROID_DAEMON_STATE_NAME))).toBe(true);
    await stopSessionAndroidDaemonProcess(session.id, env);
    expect(fs.existsSync(path.join(socketDir, ANDROID_DAEMON_STATE_NAME))).toBe(false);
  });
});
