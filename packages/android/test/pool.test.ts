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
  selectAndroidPoolTier,
  stopAndroidPool,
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
});
