import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildGenymotionCloneArgs,
  buildRedroidRunArgs,
  computeSafePoolCapacity,
  detectRedroidEnvironment,
  recycleAndroidSlot,
  releaseRedroidSlotLock,
  resolveLocalDockerHost,
  selectAndroidPoolTier,
  tryReserveRedroidSlot,
} from "../src/index.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-android-pool-"));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("Redroid Tier 1 & Hybrid Android Pool (#659)", () => {
  it("builds loopback-only owner-labeled Redroid args and rejects unsafe overrides", () => {
    const args = buildRedroidRunArgs({ slot: 2, instanceId: "abc12345-test", gpuMode: "host" });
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

  it("enforces cross-process slot locks and capability-aware hybrid tier selection", async () => {
    const lockEnv = { PICKFORGE_HOME: path.join(tmpRoot, "locks") };
    expect(tryReserveRedroidSlot(1, lockEnv)).toBe(true);
    expect(tryReserveRedroidSlot(1, lockEnv)).toBe(false);
    releaseRedroidSlotLock(1, lockEnv);
    expect(tryReserveRedroidSlot(1, lockEnv)).toBe(true);
    releaseRedroidSlotLock(1, lockEnv);

    const readyRedroid = { docker: "/usr/bin/docker", hasBinderfs: true, hasHostGpu: true, ready: true };
    const noRedroid = { docker: "/usr/bin/docker", hasBinderfs: false, hasHostGpu: true, ready: false, reason: "no binderfs" };

    expect((await selectAndroidPoolTier({ backend: "auto", redroidEnv: readyRedroid, env: {} })).tier).toBe("redroid");
    expect((await selectAndroidPoolTier({ backend: "auto", requiresGapps: true, redroidEnv: readyRedroid, env: {} })).tier).toBe("avd");
    expect((await selectAndroidPoolTier({ backend: "auto", requiresFoldable: true, redroidEnv: readyRedroid, env: {} })).tier).toBe("avd");
    expect((await selectAndroidPoolTier({ backend: "auto", redroidEnv: noRedroid, env: {} })).tier).toBe("avd");
    await expect(
      selectAndroidPoolTier({ backend: "redroid", requiresFoldable: true, redroidEnv: readyRedroid, env: {} }),
    ).rejects.toThrow(/does not support foldable/);
    await expect(
      selectAndroidPoolTier({ backend: "redroid", requiresGapps: true, redroidEnv: readyRedroid, env: {} }),
    ).rejects.toThrow(/does not support Google Play/);
  });

  it("honors 4 GiB host reserve (returns 0 on 4 GiB hosts), builds Genymotion clones, and recycles slots", async () => {
    expect(computeSafePoolCapacity("avd", 4 * 1024 * 1024 * 1024)).toBe(0);
    expect(computeSafePoolCapacity("redroid", 8 * 1024 * 1024 * 1024)).toBe(2);
    expect(computeSafePoolCapacity("redroid", 16 * 1024 * 1024 * 1024)).toBe(8);
    expect(buildGenymotionCloneArgs("base-a15", "worker-1")).toEqual(["admin", "clone", "base-a15", "worker-1"]);

    const binDir = path.join(tmpRoot, "bin");
    const logPath = path.join(tmpRoot, "adb.log");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      path.join(binDir, "adb"),
      `#!/bin/sh\necho "$*" >> ${JSON.stringify(logPath)}\nexit 0\n`,
      { mode: 0o755 },
    );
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
