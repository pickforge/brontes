import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSandboxCommand,
  detectSandboxBinaries,
  requireSandboxBinaries,
  runCommand,
  SANDBOX_DISPLAY,
  SANDBOX_HOME_DIR,
  SANDBOX_RUNTIME_DIR,
  SANDBOX_WAYLAND_UNAVAILABLE,
  sandboxXDisplaySocket,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("buildSandboxCommand", () => {
  it("builds a hardened pasta + bwrap argv with host-loopback blocked and private mounts", () => {
    const built = buildSandboxCommand({
      binaries: { bwrap: "/usr/bin/bwrap", pasta: "/usr/bin/pasta" },
      sessionId: "brow-1234abcd",
      display: ":205",
      homeDir: "/tmp/lab-home",
      binds: [{ source: "/tmp/lab-profile", target: "/home/lab-profile", mode: "rw" }],
      uid: 1000,
      gid: 1000,
      command: "/usr/bin/chromium",
      args: ["--user-data-dir=/home/lab-profile"],
    });

    expect(built.command).toBe("/usr/bin/pasta");
    expect(built.args.slice(0, 7)).toEqual([
      "--config-net",
      "--quiet",
      "--no-map-gw",
      "--map-host-loopback",
      "none",
      "--",
      "/usr/bin/bwrap",
    ]);
    expect(built.args).toContain("--unshare-user");
    expect(built.args).toContain("--unshare-ipc");
    expect(built.args).toContain("--unshare-pid");
    expect(built.args).toContain("--unshare-uts");
    expect(built.args).toContain("--die-with-parent");
    expect(built.args).not.toContain("--unshare-net");
    expect(built.args.join(" ")).toContain("--cap-drop ALL");
    expect(built.args.join(" ")).toContain("--tmpfs /dev/shm");
    expect(built.args.join(" ")).toContain("--tmpfs /run");
    expect(built.args.join(" ")).toContain("--tmpfs /home");
    expect(built.args.join(" ")).toContain("--ro-bind /tmp/.X11-unix/X205 /tmp/.X11-unix/X0");
    expect(built.args.join(" ")).toContain(`--setenv DISPLAY ${SANDBOX_DISPLAY}`);
    expect(built.args.join(" ")).toContain(`--setenv HOME ${SANDBOX_HOME_DIR}`);
    expect(built.args.join(" ")).toContain(`--setenv WAYLAND_DISPLAY ${SANDBOX_WAYLAND_UNAVAILABLE}`);
    expect(built.args.join(" ")).toContain(`--setenv XDG_RUNTIME_DIR ${SANDBOX_RUNTIME_DIR}`);
    expect(built.args.slice(-2)).toEqual(["/usr/bin/chromium", "--user-data-dir=/home/lab-profile"]);
  });

  it("uses bwrap directly with --unshare-net in offline mode", () => {
    const built = buildSandboxCommand({
      binaries: { bwrap: "/usr/bin/bwrap" },
      sessionId: "desk-offline1",
      display: ":95",
      homeDir: "/tmp/lab-home",
      network: "none",
      command: "/usr/bin/true",
    });

    expect(built.command).toBe("/usr/bin/bwrap");
    expect(built.args).toContain("--unshare-net");
  });

  it("rejects unsafe displays, session ids, reserved bind targets, and NUL bytes", () => {
    const base = {
      binaries: { bwrap: "/usr/bin/bwrap" },
      sessionId: "desk-ok1",
      display: ":91",
      homeDir: "/tmp/lab-home",
      network: "none" as const,
      command: "/usr/bin/true",
    };

    expect(() => sandboxXDisplaySocket("localhost:10")).toThrow(/local display/);
    expect(() => buildSandboxCommand({ ...base, sessionId: "../bad" })).toThrow(/Invalid session id/);
    expect(() =>
      buildSandboxCommand({
        ...base,
        binds: [{ source: "/tmp/x", target: "/dev/shm", mode: "rw" }],
      }),
    ).toThrow(/reserved/);
    expect(() => buildSandboxCommand({ ...base, args: ["bad\0arg"] })).toThrow(/NUL/);
    expect(() => requireSandboxBinaries({ PATH: "" }, "pasta")).toThrow(/bwrap/);
  });

  it("hides host HOME and host /run when bwrap is available on Linux", async () => {
    const found = detectSandboxBinaries(process.env);
    if (found.bwrap === null) return;

    const root = makeTempDir("pickforge-sandbox-live-");
    const homeDir = path.join(root, "home");
    const fakeSocket = path.join(root, "fake-x-socket");
    fs.mkdirSync(homeDir, { mode: 0o700 });
    fs.writeFileSync(fakeSocket, "");

    const built = buildSandboxCommand({
      binaries: { bwrap: found.bwrap },
      sessionId: "desk-live1",
      display: ":999",
      homeDir,
      network: "none",
      command: "/bin/sh",
      args: [
        "-c",
        'printf "%s|%s|%s|%s|%s|%s\\n" "$HOME" "$DISPLAY" "$WAYLAND_DISPLAY" "$(id -u)" "$(test -e "$1" && echo yes || echo no)" "$(test -e /run/user && echo yes || echo no)"',
        "sh",
        os.homedir(),
      ],
    });
    // Swap the fake X socket path for this live check without starting an X server.
    const xIdx = built.args.indexOf("/tmp/.X11-unix/X999");
    built.args[xIdx] = fakeSocket;

    const result = await runCommand(built.command, built.args, { timeoutMs: 10_000 });
    expect(result.ok, result.stderr).toBe(true);
    const [home, display, wayland, uid, hostHomeExists, runUserExists] = result.stdout.trim().split("|");
    expect(home).toBe(SANDBOX_HOME_DIR);
    expect(display).toBe(SANDBOX_DISPLAY);
    expect(wayland).toBe(SANDBOX_WAYLAND_UNAVAILABLE);
    expect(Number(uid)).toBe(os.userInfo().uid);
    expect(hostHomeExists).toBe("no");
    expect(runUserExists).toBe("no");
  });
});
