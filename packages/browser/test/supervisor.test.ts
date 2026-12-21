import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readProcessIdentity, runCommand } from "@pickforge/lab-core";
import { afterEach, describe, expect, it } from "vitest";
import { buildSupervisedBrowserCommand } from "../src/supervisor.js";
import { buildBrowserContainerSpec } from "../src/container.js";
import { buildChromeProxyArgs } from "../src/args.js";

const temporaryDirectories: string[] = [];
const supervisors: ChildProcess[] = [];

afterEach(() => {
  for (const child of supervisors.splice(0)) {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  for (const dir of temporaryDirectories.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function temporaryDirectory(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-supervisor-"));
  temporaryDirectories.push(dir);
  return dir;
}

describe("buildSupervisedBrowserCommand", () => {
  it("redacts split capability URLs while preserving stderr diagnostics and stdout", async () => {
    const tmp = temporaryDirectory();
    const browser = path.join(tmp, "browser.cjs");
    fs.writeFileSync(
      browser,
      [
        'process.stdout.write("browser stdout\\n");',
        'process.stderr.write("ordinary diagnostic\\nDevTools listening on ws://127.0.0.1:45123/devtools/browser/");',
        "setImmediate(() => {",
        '  process.stderr.write("secret-guid\\ntrailing diagnostic");',
        "});",
      ].join("\n"),
    );
    const command = buildSupervisedBrowserCommand(
      process.execPath,
      process.execPath,
      [browser],
    );
    const result = await runCommand(command.command, command.args);

    expect(result.ok).toBe(true);
    expect(result.stdout).toBe("browser stdout\n");
    expect(result.stderr).toContain("ordinary diagnostic");
    expect(result.stderr).toContain("[redacted DevTools capability URL]");
    expect(result.stderr).toContain("trailing diagnostic");
    expect(result.stderr).not.toContain("secret-guid");
    expect(result.stderr).not.toContain("/devtools/browser/");
  });

  it("bounds unbounded newline-free stderr instead of buffering it all", async () => {
    const tmp = temporaryDirectory();
    const browser = path.join(tmp, "browser.cjs");
    fs.writeFileSync(
      browser,
      [
        'const fs = require("fs");',
        'fs.writeSync(2, "HEAD_MARKER_ABC");',
        'fs.writeSync(2, "a".repeat(5 * 1024 * 1024));',
        'fs.writeSync(2, "TAIL_MARKER_XYZ");',
        "process.exit(0);",
      ].join("\n"),
    );
    const command = buildSupervisedBrowserCommand(
      process.execPath,
      process.execPath,
      [browser],
    );
    const result = await runCommand(command.command, command.args);

    expect(result.ok).toBe(true);
    expect(result.stderr).toContain("TAIL_MARKER_XYZ");
    expect(result.stderr).not.toContain("HEAD_MARKER_ABC");
    expect(result.stderr.length).toBeLessThan(200 * 1024);
  });
});

async function launchBrowser(env: NodeJS.ProcessEnv) {
  const dir = temporaryDirectory();
  const log = path.join(dir, "launch");
  const browser = path.join(dir, "browser.cjs");
  fs.writeFileSync(browser, [
    'const fs = require("node:fs");',
    'process.on("SIGTERM", () => process.exit(0));',
    'fs.appendFileSync(process.argv[2], JSON.stringify({ pid: process.pid, args: process.argv.slice(3) }));',
    'setInterval(() => {}, 1000);',
  ].join("\n"));
  const args = [...buildChromeProxyArgs(1080), "about:blank"];
  const command = buildSupervisedBrowserCommand(process.execPath, process.execPath, [browser, log, ...args]);
  const child = spawn(command.command, command.args, {
    detached: true,
    env: { ...process.env, ...env },
    stdio: ["ignore", "ignore", "inherit"],
  });
  supervisors.push(child);
  await expect.poll(() => fs.statSync(log, { throwIfNoEntry: false })?.size ?? 0).toBeGreaterThan(0);
  const launch = JSON.parse(fs.readFileSync(log, "utf8"));
  expect(launch.args).toEqual(args);
  return { child, browserPid: launch.pid as number, log };
}

describe("browser supervisor", { timeout: 20_000 }, () => {
  it("forwards shutdown to the original browser without relaunching", async () => {
    const tmp = temporaryDirectory();
    fs.mkdirSync(path.join(tmp, "bridge"));
    const { child, browserPid, log } = await launchBrowser({ PICKFORGE_PAGE_BRIDGE: tmp });
    expect(fs.statSync(path.join(tmp, "page.sock")).mode & 0o777).toBe(0o600);
    child.kill("SIGTERM");
    await expect.poll(() => child.exitCode).toBe(0);
    expect(readProcessIdentity(browserPid)).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(log, "utf8")).pid).toBe(browserPid);
  });

  it("stops the browser when only the supervisor receives SIGKILL", async () => {
    const { child, browserPid } = await launchBrowser({});
    const identity = readProcessIdentity(browserPid);
    expect(identity).toBeDefined();
    try {
      child.kill("SIGKILL");
      await expect.poll(() => child.signalCode).toBe("SIGKILL");
      await expect.poll(() => readProcessIdentity(browserPid), { timeout: 5_000 }).toBeUndefined();
    } finally {
      if (readProcessIdentity(browserPid)?.startTicks === identity!.startTicks) {
        process.kill(browserPid, "SIGKILL");
      }
    }
  });

  it("refuses to start when the egress bridge PID belongs to another process", async () => {
    const command = buildSupervisedBrowserCommand(process.execPath, process.execPath, ["-e", "console.log('started')"]);
    const result = await runCommand(command.command, command.args, {
      env: { PICKFORGE_EGRESS_BRIDGE: JSON.stringify({ pid: process.pid, startTicks: -1 }) },
    });
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain("Egress bridge is gone");
    expect(result.stdout).toBe("");
  });

  it("kills its whole group, browser included, once the egress bridge is gone", async () => {
    const fakeBridge = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      await expect.poll(() => readProcessIdentity(fakeBridge.pid!)).toBeDefined();
      const { child, browserPid } = await launchBrowser({
        PICKFORGE_EGRESS_BRIDGE: JSON.stringify(readProcessIdentity(fakeBridge.pid!)),
      });
      fakeBridge.kill("SIGKILL");
      await expect.poll(() => child.signalCode, { timeout: 5_000 }).toBe("SIGKILL");
      await expect.poll(() => readProcessIdentity(browserPid), { timeout: 5_000 }).toBeUndefined();
    } finally {
      fakeBridge.kill("SIGKILL");
    }
  });

  it("clears stale locks before starting one plain container with a read-only bridge", async () => {
    const dir = temporaryDirectory();
    const profileDir = path.join(dir, "profile");
    fs.mkdirSync(profileDir);
    const lock = path.join(profileDir, "SingletonLock");
    fs.symlinkSync("container-1-7", lock);
    const docker = path.join(dir, "docker");
    fs.writeFileSync(docker, [
      "#!/bin/sh",
      'case "$1" in ps) exit 0 ;; esac',
      '[ -L "$(dirname "$0")/profile/SingletonLock" ] && exit 21',
      'printf "%s\\n" "$@"',
    ].join("\n"), { mode: 0o755 });
    const spec = buildBrowserContainerSpec({
      sessionId: "s1",
      profileDir,
      display: ":201",
      contextDir: dir,
      image: "fake-image",
      network: "fake-network",
      extraBinds: [{ source: dir, target: "/home/lab-bridge" }],
    });
    const command = buildSupervisedBrowserCommand(process.execPath, docker, ["about:blank"]);
    const result = await runCommand(command.command, command.args, {
      env: { PICKFORGE_BROWSER_CONTAINER: JSON.stringify(spec) },
    });
    expect(result.ok).toBe(true);
    expect(spec.runArgs).toContain(`type=bind,source=${dir},target=/home/lab-bridge,readonly`);
    expect(result.stdout.trim().split("\n")).toEqual([
      "run", "--rm", "--name", "pickforge-s1", ...spec.runArgs, "about:blank",
    ]);
  });
});
