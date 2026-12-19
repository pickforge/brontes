import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildGenymotionCloneArgs,
  buildRedroidRunArgs,
  computeSafePoolCapacity,
  recycleAndroidSlot,
  selectAndroidPoolTier,
} from "../src/index.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-android-pool-"));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("Redroid Tier 1 & Hybrid Android Pool (#659)", () => {
  it("builds loopback-only Redroid docker args with resource caps and GPU mode", () => {
    const args = buildRedroidRunArgs({ slot: 2, gpuMode: "host" });
    expect(args).toContain("127.0.0.1:15556:5555");
    expect(args).toContain("--cpus=2.0");
    expect(args).toContain("--memory=2g");
    expect(args).toContain("--label");
    expect(args).toContain("brontes.pool=1");
    expect(args).toContain("androidboot.redroid_gpu_mode=host");
    expect(args).toContain("/dev/dri/renderD128:/dev/dri/renderD128");

    expect(() => buildRedroidRunArgs({ slot: 0 })).toThrow(/Invalid Redroid slot/);
    expect(() => buildRedroidRunArgs({ slot: 1, image: "-evil" })).toThrow(/Invalid Redroid image/);
  });

  it("routes auto selection to Redroid Tier 1 when ready, and AVD Tier 2 for GApps/foldables or fallback", async () => {
    const readyRedroid = { docker: "/usr/bin/docker", hasBinderfs: true, hasHostGpu: true, ready: true };
    const noRedroid = { docker: "/usr/bin/docker", hasBinderfs: false, hasHostGpu: true, ready: false, reason: "no binderfs" };

    const dense = await selectAndroidPoolTier({ backend: "auto", redroidEnv: readyRedroid, env: {} });
    expect(dense.tier).toBe("redroid");

    const gapps = await selectAndroidPoolTier({ backend: "auto", requiresGapps: true, redroidEnv: readyRedroid, env: {} });
    expect(gapps.tier).toBe("avd");

    const fold = await selectAndroidPoolTier({ backend: "auto", requiresFoldable: true, redroidEnv: readyRedroid, env: {} });
    expect(fold.tier).toBe("avd");

    const fallback = await selectAndroidPoolTier({ backend: "auto", redroidEnv: noRedroid, env: {} });
    expect(fallback.tier).toBe("avd");
  });

  it("computes host-safe pool capacity, Genymotion clone args, and recycles slots", async () => {
    expect(computeSafePoolCapacity("redroid", 16 * 1024 * 1024 * 1024)).toBeGreaterThanOrEqual(4);
    expect(computeSafePoolCapacity("avd", 8 * 1024 * 1024 * 1024)).toBe(2);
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
