import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSandboxCommand,
  CONTAINMENT_TOKEN_ENV,
  detectSandboxBinaries,
  prepareSandboxResolvConf,
  requireSandboxBinaries,
  runCommand,
  SANDBOX_DISPLAY,
  SANDBOX_DNS_FORWARD_ADDR,
  SANDBOX_HOME_DIR,
  SANDBOX_PROXY_PORT,
  SANDBOX_RUNTIME_DIR,
  SANDBOX_WAYLAND_UNAVAILABLE,
  sandboxCwdBind,
  sandboxExecutableBinds,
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

async function canRunUsernsBwrap(bwrap: string): Promise<boolean> {
  const probe = await runCommand(bwrap, ["--unshare-user", "--ro-bind", "/", "/", "/bin/true"], {
    timeoutMs: 5_000,
  });
  return probe.ok;
}

describe("buildSandboxCommand", () => {
  it("builds a hardened pasta + bwrap argv with DNS forwarder, clearenv allowlist, and private mounts", () => {
    const built = buildSandboxCommand({
      binaries: { bwrap: "/usr/bin/bwrap", pasta: "/usr/bin/pasta" },
      sessionId: "brow-1234abcd",
      display: ":205",
      homeDir: "/tmp/lab-home",
      resolvConf: { hostPath: "/tmp/lab-resolv.conf", targetPath: "/etc/resolv.conf" },
      sourceEnv: {
        PATH: "/usr/bin",
        LANG: "en_US.UTF-8",
        [CONTAINMENT_TOKEN_ENV]: "tok-123",
        GITHUB_TOKEN: "ghp_secret",
      },
      binds: [{ source: "/tmp/lab-profile", target: "/home/lab-profile", mode: "rw" }],
      uid: 1000,
      gid: 1000,
      command: "/usr/bin/chromium",
      args: ["--user-data-dir=/home/lab-profile"],
    });

    expect(built.command).toBe("/usr/bin/pasta");
    expect(built.args.slice(0, 9)).toEqual([
      "--config-net",
      "--quiet",
      "--no-map-gw",
      "--map-host-loopback",
      "none",
      "--dns-forward",
      SANDBOX_DNS_FORWARD_ADDR,
      "--",
      "/usr/bin/bwrap",
    ]);
    expect(built.args).toContain("--clearenv");
    expect(built.args).toContain("--unshare-user");
    expect(built.args).toContain("--die-with-parent");
    expect(built.args).not.toContain("--unshare-net");
    const joined = built.args.join(" ");
    expect(joined).toContain("--ro-bind /tmp/lab-resolv.conf /etc/resolv.conf");
    expect(joined).toContain("--ro-bind /tmp/.X11-unix/X205 /tmp/.X11-unix/X0");
    expect(joined).toContain(`--setenv DISPLAY ${SANDBOX_DISPLAY}`);
    expect(joined).toContain(`--setenv HOME ${SANDBOX_HOME_DIR}`);
    expect(joined).toContain(`--setenv WAYLAND_DISPLAY ${SANDBOX_WAYLAND_UNAVAILABLE}`);
    expect(joined).toContain(`--setenv XDG_RUNTIME_DIR ${SANDBOX_RUNTIME_DIR}`);
    expect(joined).toContain(`--setenv ${CONTAINMENT_TOKEN_ENV} tok-123`);
    expect(joined).not.toContain("GITHUB_TOKEN");
    expect(built.args.slice(-2)).toEqual(["/usr/bin/chromium", "--user-data-dir=/home/lab-profile"]);
  });

  it("uses bwrap directly with --unshare-net in offline mode and validates cwd/executable binds", () => {
    const built = buildSandboxCommand({
      binaries: { bwrap: "/usr/bin/bwrap" },
      sessionId: "desk-offline1",
      display: ":95",
      homeDir: "/tmp/lab-home",
      network: "none",
      chdir: "/home/alice/project",
      command: "/usr/bin/true",
    });

    expect(built.command).toBe("/usr/bin/bwrap");
    expect(built.args).toContain("--unshare-net");
    expect(built.args.join(" ")).toContain("--chdir /home/alice/project");

    expect(sandboxCwdBind("/home/alice/project", "/home/alice")).toEqual({
      chdir: "/home/alice/project",
      bind: { source: "/home/alice/project", target: "/home/alice/project", mode: "ro" },
    });
    expect(() => sandboxCwdBind("/home/alice", "/home/alice")).toThrow(/broad directory/);
    expect(sandboxExecutableBinds("/home/alice/app", "/home/alice")).toEqual([
      { source: "/home/alice/app", target: "/home/alice/app", mode: "ro" },
    ]);
    expect(sandboxExecutableBinds("/home/alice/project/bundle/app", "/home/alice")).toEqual([
      { source: "/home/alice/project/bundle", target: "/home/alice/project/bundle", mode: "ro" },
    ]);
    expect(sandboxExecutableBinds("/usr/bin/xterm", "/home/alice")).toEqual([]);
  });

  it("builds a loopback-only forward netns with one spliced TCP port and no DNS", () => {
    const built = buildSandboxCommand({
      binaries: { bwrap: "/usr/bin/bwrap", pasta: "/usr/bin/pasta" },
      sessionId: "brow-proxy1",
      display: ":206",
      homeDir: "/tmp/lab-home",
      network: "forward",
      forwardPort: 41234,
      resolvConf: { hostPath: "/tmp/ignored-resolv.conf" },
      command: "/usr/bin/chromium",
    });
    expect(built.command).toBe("/usr/bin/pasta");
    const separator = built.args.indexOf("--");
    expect(built.args.slice(0, separator)).toEqual([
      "--splice-only", "--quiet", "--no-map-gw", "--map-host-loopback", "none",
      "-t", "none", "-u", "none", "-U", "none", "-T", `${SANDBOX_PROXY_PORT}:41234`,
    ]);
    expect(built.args).not.toContain("--dns-forward");
    expect(built.args).not.toContain("--config-net");
    expect(built.args).not.toContain("--unshare-net");
    expect(built.args).not.toContain("/tmp/ignored-resolv.conf");
    for (const forwardPort of [undefined, 0, 70000]) {
      expect(() =>
        buildSandboxCommand({
          binaries: { bwrap: "/usr/bin/bwrap", pasta: "/usr/bin/pasta" },
          sessionId: "brow-proxy1",
          display: ":206",
          homeDir: "/tmp/lab-home",
          network: "forward",
          command: "/usr/bin/true",
          ...(forwardPort === undefined ? {} : { forwardPort }),
        }),
      ).toThrow(/forwardPort/);
    }
  });

  it("masks secret files with /dev/null after every bind and refuses writable locations", () => {
    const root = makeTempDir("pickforge-sandbox-mask-");
    const realDir = path.join(root, "real");
    fs.mkdirSync(realDir);
    fs.writeFileSync(path.join(realDir, "proxy.auth"), "u:p\n");
    fs.symlinkSync(realDir, path.join(root, "link"));
    const base = {
      binaries: { bwrap: "/usr/bin/bwrap" },
      sessionId: "brow-mask1",
      display: ":207",
      homeDir: path.join(root, "home"),
      network: "none" as const,
      command: "/usr/bin/true",
    };
    const masksOf = (args: string[]) =>
      args.flatMap((arg, i) => (arg === "--ro-bind" && args[i + 1] === "/dev/null" ? [args[i + 2]] : []));
    // Under tmpfs-masked /tmp the host path is already hidden; only the bind that re-exposes it is masked.
    const built = buildSandboxCommand({
      ...base,
      binds: [{ source: `${realDir}/`, target: "/opt/bundle", mode: "ro" }],
      maskFiles: [path.join(root, "link", "proxy.auth"), "/opt/secrets/proxy.auth"],
    });
    expect(masksOf(built.args)).toEqual(["/opt/bundle/proxy.auth", "/opt/secrets/proxy.auth"]);
    expect(built.args.lastIndexOf("/opt/bundle")).toBeLessThan(built.args.indexOf("/dev/null"));
    expect(built.args.indexOf("/dev/null")).toBeLessThan(built.args.indexOf("--clearenv"));
    expect(masksOf(buildSandboxCommand({ ...base, maskFiles: ["/home/alice/.config/proxy.auth"] }).args)).toEqual([]);
    expect(() =>
      buildSandboxCommand({ ...base, maskFiles: [path.join(root, "home", "proxy.auth")] }),
    ).toThrow(/inside a directory the sandbox can write/);
    expect(() =>
      buildSandboxCommand({
        ...base,
        binds: [{ source: realDir, target: "/home/lab-profile", mode: "rw" }],
        maskFiles: [path.join(realDir, "proxy.auth")],
      }),
    ).toThrow(/inside a directory the sandbox can write/);
  });

  it("rejects unsafe displays, session ids, missing resolvConf, reserved binds, and NUL bytes", () => {
    const base = {
      binaries: { bwrap: "/usr/bin/bwrap", pasta: "/usr/bin/pasta" },
      sessionId: "desk-ok1",
      display: ":91",
      homeDir: "/tmp/lab-home",
      network: "none" as const,
      command: "/usr/bin/true",
    };

    expect(() => sandboxXDisplaySocket("localhost:10")).toThrow(/local display/);
    expect(() => buildSandboxCommand({ ...base, sessionId: "../bad" })).toThrow(/Invalid session id/);
    expect(() => buildSandboxCommand({ ...base, network: "pasta" })).toThrow(/resolvConf/);
    expect(() =>
      buildSandboxCommand({
        ...base,
        binds: [{ source: "/tmp/x", target: "/dev/shm", mode: "rw" }],
      }),
    ).toThrow(/reserved/);
    expect(() => buildSandboxCommand({ ...base, args: ["bad\0arg"] })).toThrow(/NUL/);
    expect(() => requireSandboxBinaries({ PATH: "" }, "pasta")).toThrow(/bwrap/);
  });

  it("hides host HOME, strips secret env, and resolves DNS over pasta when available", async () => {
    const found = detectSandboxBinaries(process.env);
    if (found.bwrap === null || !(await canRunUsernsBwrap(found.bwrap))) return;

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
      sourceEnv: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8", PICKFORGE_SECRET_CANARY: "leaked" },
      command: "/bin/sh",
      args: [
        "-c",
        'printf "%s|%s|%s|%s|%s|%s|%s\\n" "$HOME" "$DISPLAY" "$WAYLAND_DISPLAY" "$(id -u)" "${PICKFORGE_SECRET_CANARY:-clean}" "$(test -e "$1" && echo yes || echo no)" "$(test -e /run/user && echo yes || echo no)"',
        "sh",
        os.homedir(),
      ],
    });
    built.args[built.args.indexOf("/tmp/.X11-unix/X999")] = fakeSocket;

    const result = await runCommand(built.command, built.args, {
      timeoutMs: 10_000,
      env: { ...process.env, PICKFORGE_SECRET_CANARY: "leaked" },
    });
    expect(result.ok, result.stderr).toBe(true);
    const [home, display, wayland, uid, canary, hostHomeExists, runUserExists] =
      result.stdout.trim().split("|");
    expect(home).toBe(SANDBOX_HOME_DIR);
    expect(display).toBe(SANDBOX_DISPLAY);
    expect(wayland).toBe(SANDBOX_WAYLAND_UNAVAILABLE);
    expect(Number(uid)).toBe(os.userInfo().uid);
    expect(canary).toBe("clean");
    expect(hostHomeExists).toBe("no");
    expect(runUserExists).toBe("no");

    if (found.pasta === null) return;
    const resolvPath = prepareSandboxResolvConf(path.join(root, "resolv.conf"));
    const hostDns = await runCommand("getent", ["ahostsv4", "example.com"], { timeoutMs: 5_000 });
    const dnsBuilt = buildSandboxCommand({
      binaries: { bwrap: found.bwrap, pasta: found.pasta },
      sessionId: "desk-dns1",
      display: ":998",
      homeDir,
      network: "pasta",
      resolvConf: { hostPath: resolvPath },
      command: "/bin/sh",
      args: [
        "-c",
        hostDns.ok ? "cat /etc/resolv.conf && getent ahostsv4 example.com" : "cat /etc/resolv.conf",
      ],
    });
    dnsBuilt.args[dnsBuilt.args.indexOf("/tmp/.X11-unix/X998")] = fakeSocket;
    const dnsResult = await runCommand(dnsBuilt.command, dnsBuilt.args, { timeoutMs: 10_000 });
    expect(dnsResult.ok, dnsResult.stderr).toBe(true);
    expect(dnsResult.stdout).toContain(`nameserver ${SANDBOX_DNS_FORWARD_ADDR}`);
    if (hostDns.ok) expect(dnsResult.stdout).toMatch(/\d+\.\d+\.\d+\.\d+/);
  });

  it("reaches only the spliced host port from a live forward netns, with no DNS or route", async () => {
    const found = detectSandboxBinaries(process.env);
    if (found.bwrap === null || found.pasta === null || !fs.existsSync("/bin/bash")) return;
    if (!(await canRunUsernsBwrap(found.bwrap))) return;
    const server = net.createServer((socket) => socket.end("bridge-ok\n"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const root = makeTempDir("pickforge-sandbox-forward-");
      const homeDir = path.join(root, "home");
      const fakeSocket = path.join(root, "fake-x-socket");
      fs.mkdirSync(homeDir, { mode: 0o700 });
      fs.writeFileSync(fakeSocket, "");
      const built = buildSandboxCommand({
        binaries: { bwrap: found.bwrap, pasta: found.pasta },
        sessionId: "desk-fwd1",
        display: ":997",
        homeDir,
        network: "forward",
        forwardPort: (server.address() as net.AddressInfo).port,
        command: "/bin/bash",
        args: [
          "-c",
          `cat </dev/tcp/127.0.0.1/${SANDBOX_PROXY_PORT}; ` +
            "(getent ahosts example.com >/dev/null && echo dns-leak) || echo no-dns; " +
            "( exec 3<>/dev/tcp/1.1.1.1/80 ) 2>/dev/null && echo route-leak || echo no-route",
        ],
      });
      built.args[built.args.indexOf("/tmp/.X11-unix/X997")] = fakeSocket;
      const result = await runCommand(built.command, built.args, { timeoutMs: 15_000 });
      expect(result.ok, result.stderr).toBe(true);
      expect(result.stdout.trim().split("\n")).toEqual(["bridge-ok", "no-dns", "no-route"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
