import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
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
  it("builds matching CDP (via pipe shim) and plain commands with one deterministic hostname", () => {
    const shim = resolveBrowserPipeShim();
    const { binaryPath, spec } = buildBrowserSandboxSpec({
      binaries: { bwrap: "/usr/bin/bwrap", pasta: "/usr/bin/pasta" },
      sessionId: "brow-abcd1234",
      display: ":201",
      homeDir: "/tmp/s-home",
      profileDir: "/tmp/s-profile",
      chromeBinary: "/usr/bin/chromium",
      pipeShimPath: shim,
      uid: 1000,
      gid: 1000,
    });

    expect(binaryPath).toBe("/usr/bin/pasta");
    expect(spec.cdpArgs.slice(-2)).toEqual([SANDBOX_PIPE_SHIM_TARGET, "/usr/bin/chromium"]);
    expect(spec.plainArgs.slice(-1)).toEqual(["/usr/bin/chromium"]);
    expect(spec.cdpArgs.join(" ")).toContain(`--bind /tmp/s-profile ${SANDBOX_PROFILE_DIR}`);
    expect(spec.cdpArgs.join(" ")).toContain(`--ro-bind ${shim} ${SANDBOX_PIPE_SHIM_TARGET}`);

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
