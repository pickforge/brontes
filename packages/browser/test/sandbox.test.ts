import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  argvUsesBrowserProfile,
  buildBrowserSandboxSpec,
  buildCamoufoxSandboxCommand,
  createBrowserIdentity,
  createBrowserSession,
  SANDBOX_PROFILE_DIR,
} from "../src/index.js";
import { writeExecutable } from "./fakes.js";
import { resolveBrowserSessionConfig } from "../src/session.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("browser sandbox spec", () => {
  it("binds Chrome and the native bridge read-only alongside the writable profile", () => {
    const { binaryPath, spec } = buildBrowserSandboxSpec({
      binaries: { bwrap: "/usr/bin/bwrap", pasta: "/usr/bin/pasta" },
      sessionId: "brow-abcd1234",
      display: ":201",
      homeDir: "/tmp/s-home",
      profileDir: "/tmp/s-profile",
      chromeBinary: "/home/alice/.local/bin/chromium",
      extraBinds: [{ source: "/tmp/session-bridge", target: "/home/lab-bridge" }],
      resolvConf: { hostPath: "/tmp/s-resolv.conf", targetPath: "/etc/resolv.conf" },
      uid: 1000,
      gid: 1000,
    });

    expect(binaryPath).toBe("/usr/bin/pasta");
    expect(spec.plainArgs.slice(-1)).toEqual(["/home/alice/.local/bin/chromium"]);
    expect(spec.plainArgs.join(" ")).toContain(`--bind /tmp/s-profile ${SANDBOX_PROFILE_DIR}`);
    expect(spec.plainArgs.join(" ")).toContain("--ro-bind /tmp/session-bridge /home/lab-bridge");
    expect(spec.plainArgs.join(" ")).toContain("--ro-bind /home/alice/.local/bin /home/alice/.local/bin");
    expect(argvUsesBrowserProfile(spec.plainArgs, "/tmp/s-profile")).toBe(true);
    expect(argvUsesBrowserProfile(spec.plainArgs, "/tmp/other-profile")).toBe(false);
    expect(argvUsesBrowserProfile(["chromium", "--user-data-dir=/tmp/s-profile"], "/tmp/s-profile")).toBe(true);
  });

  it("splices the egress bridge port into the sandbox command for forward networking", () => {
    const { binaryPath, spec } = buildBrowserSandboxSpec({
      binaries: { bwrap: "/usr/bin/bwrap", pasta: "/usr/bin/pasta" },
      sessionId: "brow-proxy1",
      display: ":202",
      homeDir: "/tmp/s-home",
      profileDir: "/tmp/s-profile",
      chromeBinary: "/usr/bin/chromium",
      network: "forward",
      forwardPort: 40123,
      maskFiles: ["/opt/secrets/proxy.auth"],
    });
    expect(binaryPath).toBe("/usr/bin/pasta");
    const args = spec.plainArgs;
    expect(args.slice(0, 1)).toEqual(["--splice-only"]);
    expect(args.join(" ")).toContain("-T 1080:40123");
    expect(args).not.toContain("--dns-forward");
    // The credentials file is covered after the profile bind, so it stays hidden.
    expect(args.join(" ")).toContain("--ro-bind /dev/null /opt/secrets/proxy.auth");
    expect(args.indexOf("/dev/null")).toBeGreaterThan(args.indexOf("/tmp/s-profile"));
    const camoufox = buildCamoufoxSandboxCommand({
      binaries: { bwrap: "/usr/bin/bwrap", pasta: "/usr/bin/pasta" },
      camoufox: { binaryPath: "/opt/camoufox/camoufox-bin", bundleDir: "/opt/camoufox" },
      sessionId: "brow-proxy1",
      display: ":202",
      homeDir: "/tmp/s-home",
      profileDir: "/tmp/s-profile",
      camouConfig: {},
      network: "forward",
      forwardPort: 40123,
      maskFiles: ["/opt/secrets/proxy.auth"],
    }).args;
    expect(camoufox.join(" ")).toContain("--ro-bind /dev/null /opt/secrets/proxy.auth");
    expect(camoufox.indexOf("/dev/null")).toBeGreaterThan(camoufox.indexOf("/tmp/s-profile"));
  });

  it("refuses proxy egress outside sandbox isolation and unsafe auth files before starting", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-browser-proxy-"));
    tempDirs.push(dir);
    const registryEnv = { PICKFORGE_HOME: path.join(dir, "home") };
    const egress = { mode: "proxy" as const, scheme: "socks5" as const, host: "127.0.0.1", port: 1080 };
    for (const isolation of ["host", "container"] as const) {
      await expect(createBrowserSession({ projectDir: dir, isolation, egress, registryEnv })).rejects.toThrow(
        /"proxy" requires --isolation sandbox/,
      );
    }
    const authFile = path.join(dir, "auth");
    fs.writeFileSync(authFile, "alice:Pa55w0rdCanary\n", { mode: 0o644 });
    fs.chmodSync(authFile, 0o644);
    const failure = createBrowserSession({ projectDir: dir, egress: { ...egress, authFile }, registryEnv });
    await expect(failure).rejects.toThrow(/unsafe proxy auth file/);
    await expect(failure).rejects.not.toThrow(/Pa55w0rdCanary/);

    // An explicit offline request wins over an identity's saved proxy egress.
    await createBrowserIdentity({ name: "proxied", egress }, registryEnv);
    const offline = await resolveBrowserSessionConfig(
      { projectDir: dir, identity: "proxied", isolation: "sandbox", sandboxNetwork: "none" },
      registryEnv,
    );
    expect(offline.egress).toEqual({ mode: "offline" });
    expect(offline.opts.sandboxNetwork).toBe("none");
    await expect(
      resolveBrowserSessionConfig({ projectDir: dir, egress, sandboxNetwork: "none" }, registryEnv),
    ).rejects.toThrow(/cannot be combined with egress mode "proxy"/);
  });

  it("refuses to expose the session bridge to a container network that allows peer traffic", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brontes-container-"));
    tempDirs.push(dir);
    const env = { HOME: dir, PATH: dir, PICKFORGE_HOME: path.join(dir, "home") };
    writeExecutable(path.join(dir, "docker"), `#!/bin/sh
case "$1 $2" in
  "context show") echo local ;;
  "context inspect") echo unix:///local.sock ;;
  "image inspect") echo ready ;;
  "network inspect")
    [ "$DOCKER_HOST" = unix:///local.sock ] || exit 1
    echo "bridge true" ;;
  *) echo unexpected > "$HOME/unexpected"; exit 1 ;;
esac
`);
    await expect(createBrowserSession({
      projectDir: dir, isolation: "container", env, registryEnv: env,
    })).rejects.toThrow(/inter-container traffic off/);
    expect(fs.existsSync(path.join(dir, "unexpected"))).toBe(false);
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
