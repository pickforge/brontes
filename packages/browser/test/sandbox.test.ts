import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  argvUsesBrowserProfile,
  buildBrowserSandboxSpec,
  createBrowserSession,
  resolveBrowserPipeShim,
  SANDBOX_PIPE_SHIM_TARGET,
  SANDBOX_PROFILE_DIR,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("browser sandbox spec", () => {
  it("builds matching CDP (via pipe shim) and plain commands, binds /home Chrome, and detects profile binds", () => {
    const shim = resolveBrowserPipeShim();
    const { binaryPath, spec } = buildBrowserSandboxSpec({
      binaries: { bwrap: "/usr/bin/bwrap", pasta: "/usr/bin/pasta" },
      sessionId: "brow-abcd1234",
      display: ":201",
      homeDir: "/tmp/s-home",
      profileDir: "/tmp/s-profile",
      chromeBinary: "/home/alice/.local/bin/chromium",
      pipeShimPath: shim,
      resolvConf: { hostPath: "/tmp/s-resolv.conf", targetPath: "/etc/resolv.conf" },
      uid: 1000,
      gid: 1000,
    });

    expect(binaryPath).toBe("/usr/bin/pasta");
    expect(spec.cdpArgs.slice(-2)).toEqual([SANDBOX_PIPE_SHIM_TARGET, "/home/alice/.local/bin/chromium"]);
    expect(spec.plainArgs.slice(-1)).toEqual(["/home/alice/.local/bin/chromium"]);
    expect(spec.cdpArgs.join(" ")).toContain(`--bind /tmp/s-profile ${SANDBOX_PROFILE_DIR}`);
    expect(spec.cdpArgs.join(" ")).toContain(`--ro-bind ${shim} ${SANDBOX_PIPE_SHIM_TARGET}`);
    expect(spec.cdpArgs.join(" ")).toContain("--ro-bind /home/alice/.local/bin /home/alice/.local/bin");
    expect(argvUsesBrowserProfile(spec.cdpArgs, "/tmp/s-profile")).toBe(true);
    expect(argvUsesBrowserProfile(spec.cdpArgs, "/tmp/other-profile")).toBe(false);
    expect(argvUsesBrowserProfile(["chromium", "--user-data-dir=/tmp/s-profile"], "/tmp/s-profile")).toBe(true);

    const cdpHostIdx = spec.cdpArgs.indexOf("--hostname");
    const plainHostIdx = spec.plainArgs.indexOf("--hostname");
    expect(cdpHostIdx).toBeGreaterThan(-1);
    expect(spec.cdpArgs[cdpHostIdx + 1]).toBe(spec.plainArgs[plainHostIdx + 1]);
  });

  it("refuses --no-sandbox switches in sandbox isolation", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-browser-sbx-"));
    tempDirs.push(dir);
    await expect(
      createBrowserSession({
        projectDir: dir,
        isolation: "sandbox",
        extraArgs: ["--no-sandbox"],
        registryEnv: { PICKFORGE_HOME: path.join(dir, "home") },
      }),
    ).rejects.toThrow(/sandbox on/i);
  });
});
