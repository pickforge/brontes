import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  assertPoolStartCapacity,
  buildGenymotionCloneArgs,
  buildRedroidRunArgs,
  computeSafePoolCapacity,
  detectRedroidEnvironment,
  listAndroidPoolSlots,
  probeRedroidEnvironment,
  recycleAndroidSlot,
  releaseRedroidSlotLock,
  resolveContextLocalEndpoint,
  resolveLocalDockerHost,
  resolveRedroidImage,
  selectAndroidPoolTier,
  startAndroidPool,
  startRedroidSlot,
  stopAndroidPool,
  stopRedroidSlot,
  tryReserveRedroidSlot,
  type AndroidPoolSlotRecord,
} from "../src/index.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-android-pool-"));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("Redroid Tier 1 & Hybrid Android Pool (#659)", () => {
  it("builds loopback-only owner-labeled Redroid args and rejects unsafe overrides", () => {
    const args = buildRedroidRunArgs({ slot: 2, instanceId: "abc12345-test", gpuMode: "host" });
    expect(args).toContain("--pull=never");
    expect(args).toContain("127.0.0.1:15556:5555");
    expect(args).toContain("--cpus=2");
    expect(args).toContain("--memory=1536m");
    expect(args).toContain("brontes.pool=1");
    expect(args).toContain("brontes.instance=abc12345-test");
    expect(args).toContain("androidboot.redroid_gpu_mode=host");
    expect(args).toContain("/dev/dri/renderD128:/dev/dri/renderD128");

    expect(() => buildRedroidRunArgs({ slot: 0 })).toThrow(/Invalid Redroid slot/);
    expect(() => buildRedroidRunArgs({ slot: 1, image: "-evil" })).toThrow(/Invalid Redroid image/);
    expect(() => buildRedroidRunArgs({ slot: 1, cpus: 0 })).toThrow(/Invalid Redroid cpus/);
    expect(() => buildRedroidRunArgs({ slot: 1, memoryMb: 0 })).toThrow(/Invalid Redroid memoryMb/);
    expect(() => buildRedroidRunArgs({ slot: 1, binderfsDir: "/" })).toThrow(/Invalid binderfsDir/);
    expect(() => buildRedroidRunArgs({ slot: 1, renderNode: "/etc/passwd" })).toThrow(/Invalid renderNode/);
    expect(() => resolveLocalDockerHost({ DOCKER_HOST: "tcp://10.0.0.5:2375" })).toThrow(/Refusing remote DOCKER_HOST/);
    expect(detectRedroidEnvironment({ DOCKER_HOST: "tcp://10.0.0.5:2375" }).ready).toBe(false);
  });

  it("enforces owner-tagged locks, remote context rejection, and cross-tier memory admission", async () => {
    const lockEnv = { PICKFORGE_HOME: path.join(tmpRoot, "locks") };
    expect(tryReserveRedroidSlot(1, lockEnv, process.pid, "inst-a")).toBe(true);
    expect(tryReserveRedroidSlot(1, lockEnv, process.pid, "inst-b")).toBe(false);
    // Wrong instanceId must not release another owner's lock.
    releaseRedroidSlotLock(1, lockEnv, "inst-b");
    expect(tryReserveRedroidSlot(1, lockEnv, process.pid, "inst-b")).toBe(false);
    releaseRedroidSlotLock(1, lockEnv, "inst-a");
    expect(tryReserveRedroidSlot(1, lockEnv, process.pid, "inst-b")).toBe(true);
    releaseRedroidSlotLock(1, lockEnv, "inst-b");

    // Cross-tier admission on a 16 GiB host: 4 active AVDs (8 GiB) + 4 Redroid (6 GiB) exceeds 12 GiB usable.
    const existingAvds: AndroidPoolSlotRecord[] = [1, 2, 3, 4].map((slot) => ({
      slot,
      tier: "avd",
      serial: `emulator-${5554 + slot * 2}`,
      startedAt: new Date().toISOString(),
    }));
    const redroidDecision = { tier: "redroid" as const, reason: "test", hostGpuAvailable: true, recommendedMaxSlots: 8 };
    expect(() => assertPoolStartCapacity(4, existingAvds, redroidDecision, 16 * 1024 * 1024 * 1024)).toThrow(
      /exceeds host-safe budget/,
    );
    expect(assertPoolStartCapacity(2, existingAvds, redroidDecision, 16 * 1024 * 1024 * 1024)).toBe("redroid");

    // Remote Docker context endpoint (ssh://) must be rejected without DOCKER_HOST set.
    const fakeDockerDir = path.join(tmpRoot, "remote-docker-bin");
    fs.mkdirSync(fakeDockerDir, { recursive: true });
    const fakeDocker = path.join(fakeDockerDir, "docker");
    fs.writeFileSync(
      fakeDocker,
      `#!/bin/sh\nif [ "$1" = "context" ]; then echo "ssh://remote-host"; exit 0; fi\necho "27.0.0"\n`,
      { mode: 0o755 },
    );
    const ctxRes = await resolveContextLocalEndpoint(fakeDocker, { PATH: fakeDockerDir });
    expect(ctxRes.error).toMatch(/Refusing remote Docker context/);
    const failDocker = path.join(fakeDockerDir, "docker-fail");
    fs.writeFileSync(failDocker, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const failCtxRes = await resolveContextLocalEndpoint(failDocker, { PATH: fakeDockerDir });
    expect(failCtxRes.error).toMatch(/Unable to resolve local Docker endpoint/);

    const readyRedroid = { docker: "/usr/bin/docker", hasBinderfs: true, hasHostGpu: true, ready: true };
    expect((await selectAndroidPoolTier({ backend: "auto", redroidEnv: readyRedroid, env: {} })).tier).toBe("redroid");
    expect((await selectAndroidPoolTier({ backend: "auto", requiresGapps: true, redroidEnv: readyRedroid, env: {} })).tier).toBe("avd");
    await expect(
      selectAndroidPoolTier({ backend: "redroid", requiresFoldable: true, redroidEnv: readyRedroid, env: {} }),
    ).rejects.toThrow(/does not support foldable/);
    expect(await probeRedroidEnvironment({ PATH: fakeDockerDir, DOCKER_HOST: "tcp://1.2.3.4:2375" })).toMatchObject({
      ready: false,
    });
  });

  it("retains records when stop fails, honors 4 GiB reserve, builds Genymotion clones, and recycles slots", async () => {
    expect(computeSafePoolCapacity("avd", 4 * 1024 * 1024 * 1024)).toBe(0);
    expect(computeSafePoolCapacity("redroid", 8 * 1024 * 1024 * 1024)).toBe(2);
    expect(buildGenymotionCloneArgs("base-a15", "worker-1")).toEqual(["admin", "clone", "base-a15", "worker-1"]);

    // stopAndroidPool keeps a Redroid record if docker rm fails so the user can retry cleanup.
    const homeDir = path.join(tmpRoot, "pool-stop-fail");
    const binDir = path.join(tmpRoot, "bin");
    const logPath = path.join(tmpRoot, "adb.log");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    const failDocker = path.join(binDir, "fail-docker");
    fs.writeFileSync(failDocker, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    fs.writeFileSync(
      path.join(binDir, "adb"),
      `#!/bin/sh\necho "$*" >> ${JSON.stringify(logPath)}\nexit 0\n`,
      { mode: 0o755 },
    );
    const poolRecord: AndroidPoolSlotRecord = {
      slot: 1,
      tier: "redroid",
      serial: "127.0.0.1:15555",
      startedAt: new Date().toISOString(),
      redroid: {
        slot: 1,
        instanceId: "inst-fail-rm",
        containerId: "cid-1",
        containerName: "brontes-redroid-slot-1-instfail",
        serial: "127.0.0.1:15555",
        port: 15555,
        gpuMode: "guest",
        dockerBin: failDocker,
      },
    };
    fs.writeFileSync(path.join(homeDir, "android-pool.json"), JSON.stringify([poolRecord]));
    const stopRes = await stopAndroidPool({ env: { PICKFORGE_HOME: homeDir, PATH: binDir }, sdk: null });
    expect(stopRes.stopped).toBe(0);
    expect(listAndroidPoolSlots({ PICKFORGE_HOME: homeDir }).length).toBe(1);

    const res = await recycleAndroidSlot({
      serial: "127.0.0.1:15555",
      packageName: "com.example.app",
      sdk: null,
      env: { PATH: binDir },
    });
    expect(res.ok).toBe(true);
    const calls = fs.readFileSync(logPath, "utf8");
    expect(calls).toContain("am force-stop com.example.app");
    expect(calls).toContain("pm clear com.example.app");
  });

  it("covers tier selection, endpoint resolution, slot teardown, and recycle error paths", async () => {
    const binDir = path.join(tmpRoot, "extra-bin");
    fs.mkdirSync(binDir, { recursive: true });
    const okDocker = path.join(binDir, "docker");
    fs.writeFileSync(
      okDocker,
      `#!/bin/sh
case "$1" in
  context) echo "unix:///var/run/docker.sock"; exit 0 ;;
  ps) echo "cid-ok"; exit 0 ;;
  rm) exit 0 ;;
  info) echo "27.0.0"; exit 0 ;;
esac
exit 0
`,
      { mode: 0o755 },
    );
    const emptyCtxDocker = path.join(binDir, "docker-empty");
    fs.writeFileSync(emptyCtxDocker, "#!/bin/sh\necho ''\nexit 0\n", { mode: 0o755 });
    const okAdb = path.join(binDir, "adb");
    fs.writeFileSync(okAdb, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    expect(resolveRedroidImage({})).toContain("redroid");
    expect(resolveRedroidImage({ BRONTES_REDROID_IMAGE: "custom/redroid:15" })).toBe("custom/redroid:15");
    expect(() => resolveRedroidImage({ BRONTES_REDROID_IMAGE: "-bad" })).toThrow(/Invalid Redroid image/);
    expect(resolveLocalDockerHost({ DOCKER_HOST: "unix:///var/run/docker.sock" })).toBe("unix:///var/run/docker.sock");
    expect(detectRedroidEnvironment({ PATH: path.join(tmpRoot, "empty") }).reason).toMatch(/docker not found/);
    expect(() => detectRedroidEnvironment({}, { binderfsDir: "relative/path" })).toThrow(/absolute path/);
    expect(await resolveContextLocalEndpoint(okDocker, { PATH: binDir })).toEqual({
      host: "unix:///var/run/docker.sock",
    });
    expect((await resolveContextLocalEndpoint(emptyCtxDocker, { PATH: binDir })).error).toMatch(/empty daemon/);

    const readyRedroid = { docker: okDocker, hasBinderfs: true, hasHostGpu: true, ready: true };
    const unreadyRedroid = { docker: null, hasBinderfs: false, hasHostGpu: false, ready: false, reason: "no docker" };
    expect((await selectAndroidPoolTier({ backend: "redroid", redroidEnv: readyRedroid, env: {} })).tier).toBe("redroid");
    expect((await selectAndroidPoolTier({ backend: "avd", redroidEnv: unreadyRedroid, env: {} })).tier).toBe("avd");
    expect((await selectAndroidPoolTier({ backend: "auto", redroidEnv: unreadyRedroid, env: {} })).tier).toBe("avd");
    expect((await selectAndroidPoolTier({ backend: "auto", requiresFoldable: true, redroidEnv: readyRedroid, env: {} })).tier).toBe("avd");
    await expect(selectAndroidPoolTier({ backend: "redroid", requiresGapps: true, redroidEnv: readyRedroid, env: {} })).rejects.toThrow(/Google Play/);
    await expect(selectAndroidPoolTier({ backend: "redroid", redroidEnv: unreadyRedroid, env: {} })).rejects.toThrow(/unavailable/);
    await expect(selectAndroidPoolTier({ backend: "genymotion", env: { PATH: path.join(tmpRoot, "empty") } })).rejects.toThrow(/Genymotion/);

    const zeroDecision = { tier: "avd" as const, reason: "low", hostGpuAvailable: false, recommendedMaxSlots: 0 };
    expect(() => assertPoolStartCapacity(0, [], zeroDecision)).toThrow(/Invalid pool count/);
    expect(() => assertPoolStartCapacity(1, [], zeroDecision)).toThrow(/Insufficient host memory/);
    await expect(startRedroidSlot({ slot: 1, env: { PATH: path.join(tmpRoot, "empty") } })).rejects.toThrow(/Redroid unavailable/);
    await expect(
      startAndroidPool({ count: 1, backend: "avd", totalMemBytes: 4 * 1024 * 1024 * 1024, env: { PICKFORGE_HOME: path.join(tmpRoot, "low-mem") } }),
    ).rejects.toThrow(/Insufficient host memory/);

    // Successful stopRedroidSlot + slot-filtered stopAndroidPool (Redroid + dead AVD + unverified AVD).
    const poolHome = path.join(tmpRoot, "pool-stop-ok");
    fs.mkdirSync(poolHome, { recursive: true });
    expect(
      await stopRedroidSlot(
        {
          slot: 1,
          instanceId: "inst-ok",
          containerId: "cid-ok",
          serial: "127.0.0.1:15555",
          dockerBin: okDocker,
          dockerHost: "unix:///var/run/docker.sock",
        },
        { env: { PATH: binDir }, registryEnv: { PICKFORGE_HOME: poolHome }, sdk: null },
      ),
    ).toBe(true);

    const records: AndroidPoolSlotRecord[] = [
      {
        slot: 1,
        tier: "redroid",
        serial: "127.0.0.1:15555",
        startedAt: new Date().toISOString(),
        redroid: {
          slot: 1,
          instanceId: "inst-s1",
          containerId: "cid-ok",
          containerName: "brontes-redroid-slot-1-insts1",
          serial: "127.0.0.1:15555",
          port: 15555,
          gpuMode: "guest",
          dockerBin: okDocker,
        },
      },
      {
        slot: 2,
        tier: "avd",
        serial: "emulator-5556",
        startedAt: new Date().toISOString(),
        avd: { avdName: "test-avd", pid: 999_999_999, startTicks: 1, consolePort: 5556 },
      },
      {
        slot: 3,
        tier: "avd",
        serial: "emulator-5558",
        startedAt: new Date().toISOString(),
      },
    ];
    fs.writeFileSync(path.join(poolHome, "android-pool.json"), JSON.stringify(records));
    const single = await stopAndroidPool({ slot: 1, env: { PICKFORGE_HOME: poolHome, PATH: binDir }, sdk: null });
    expect(single.stopped).toBe(1);
    expect(single.remaining.length).toBe(2);
    const rest = await stopAndroidPool({ env: { PICKFORGE_HOME: poolHome, PATH: binDir }, sdk: null });
    expect(rest.stopped).toBe(2);
    expect(rest.remaining.length).toBe(0);

    const failBinDir = path.join(tmpRoot, "fail-adb-bin");
    fs.mkdirSync(failBinDir, { recursive: true });
    fs.writeFileSync(path.join(failBinDir, "adb"), "#!/bin/sh\necho fail >&2\nexit 1\n", { mode: 0o755 });
    const badRecycle = await recycleAndroidSlot({
      serial: "127.0.0.1:15555",
      packageName: "com.example.app",
      sdk: null,
      env: { PATH: failBinDir },
    });
    expect(badRecycle.ok).toBe(false);
  });
});
