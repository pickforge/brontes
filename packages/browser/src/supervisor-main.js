// @ts-check
/**
 * Lead the browser process group for a single launch. The session sends
 * SIGTERM here first so Chrome can flush its profile before group teardown.
 * argv: <browser binary> [browser args...]
 */
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";

/** @typedef {import("node:stream").Readable} Readable */

const [binary, ...args] = process.argv.slice(2);
if (!binary) process.exit(127);

// A separate member holds the group ID until the supervisor exits. A crash
// closes their private IPC channel even on SIGKILL. Chrome never gets it.
if (binary === "--guard") {
  const leader = Number(args[0]);
  if (!process.send || readProcStat(process.pid)?.pgrp !== leader) process.exit(127);
  const stopGroup = () => process.kill(-leader, "SIGKILL");
  process.once("disconnect", stopGroup);
  if (!process.connected || process.ppid !== leader) stopGroup();
  process.once("message", () => process.exit(0));
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => {});
  await new Promise(() => {});
}

/**
 * @returns {{ namePrefix: string, label: string, profileDir: string, runArgs: string[] } | undefined}
 */
function readContainerSpec() {
  const raw = process.env.PICKFORGE_BROWSER_CONTAINER;
  delete process.env.PICKFORGE_BROWSER_CONTAINER;
  if (raw === undefined || raw === "") return undefined;
  const spec = JSON.parse(raw);
  if (!isNonEmptyString(spec?.namePrefix)) throw new Error("Invalid browser container name prefix");
  if (!isNonEmptyString(spec.label) || !spec.label.includes("=")) throw new Error("Invalid browser container label");
  if (!isNonEmptyString(spec.profileDir) || !path.isAbsolute(spec.profileDir)) {
    throw new Error("Invalid browser container profile directory");
  }
  if (!Array.isArray(spec.runArgs) || !spec.runArgs.every(isString)) throw new Error("Invalid browser container run args");
  return spec;
}

/** @returns {{ plainArgs: string[] } | undefined} */
function readSandboxSpec() {
  const raw = process.env.PICKFORGE_BROWSER_SANDBOX;
  delete process.env.PICKFORGE_BROWSER_SANDBOX;
  if (raw === undefined || raw === "") return undefined;
  const spec = JSON.parse(raw);
  if (!Array.isArray(spec.plainArgs) || !spec.plainArgs.every(isString)) {
    throw new Error("Invalid browser sandbox plain args");
  }
  return spec;
}

/** @param {unknown} value */
function isString(value) {
  return typeof value === "string";
}

/** @param {unknown} value */
function isNonEmptyString(value) {
  return typeof value === "string" && value !== "";
}

/**
 * Proxy egress (#631): the identity of the session's egress bridge. Pasta
 * splices the sandbox's proxy port to the bridge's host port; if the bridge
 * dies, that port is free for anyone to bind. So the supervisor kills its
 * whole group, the browser and pasta included, once the bridge is gone.
 * @returns {{ pid: number, startTicks: number } | undefined}
 */
function readEgressBridge() {
  const raw = process.env.PICKFORGE_EGRESS_BRIDGE;
  delete process.env.PICKFORGE_EGRESS_BRIDGE;
  if (raw === undefined || raw === "") return undefined;
  const bridge = JSON.parse(raw);
  if (!Number.isInteger(bridge?.pid) || bridge.pid <= 0 || !Number.isInteger(bridge.startTicks)) {
    throw new Error("Invalid egress bridge identity");
  }
  return bridge;
}

/**
 * Treat unreadable process identities as dead to fail closed on PID reuse.
 * @param {{ pid: number, startTicks: number }} bridge
 */
function egressBridgeAlive(bridge) {
  const stat = readProcStat(bridge.pid);
  return stat !== undefined && stat.state !== "Z" && stat.startTicks === bridge.startTicks;
}

const container = readContainerSpec();
const sandbox = readSandboxSpec();
const egressBridge = readEgressBridge();
const MAX_STDERR_BUFFER_BYTES = 64 * 1024;
/** How often proxy egress checks its bridge; bounds the window after a bridge death. */
const EGRESS_BRIDGE_POLL_MS = 200;

/**
 * The state, process group and start ticks (fields 3, 5 and 22) of
 * `/proc/<pid>/stat`, or undefined when it cannot be read or parsed.
 * @param {number} pid
 * @returns {{ state: string, pgrp: number, startTicks: number } | undefined}
 */
function readProcStat(pid) {
  let content;
  try {
    content = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
  // The command name may hold spaces and parentheses; fields follow the last ")".
  const close = content.lastIndexOf(")");
  if (close === -1) return undefined;
  const fields = content.slice(close + 1).trim().split(/\s+/);
  const state = fields[0];
  const pgrp = Number(fields[2]);
  const startTicks = Number(fields[19]);
  if (state === undefined || !Number.isFinite(pgrp) || !Number.isFinite(startTicks)) return undefined;
  return { state, pgrp, startTicks };
}

function hasLiveGroupMembers() {
  let entries;
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || pid === guard.pid) continue;
    const stat = readProcStat(pid);
    if (stat !== undefined && stat.state !== "Z" && stat.pgrp === process.pid) return true;
  }
  return false;
}

/**
 * Forward a browser's stderr line by line with DevTools capability URLs
 * redacted.
 * @param {Readable} stream
 */
function forwardBrowserStderr(stream) {
  let buffered = "";
  /** @param {string} line */
  const forward = (line) => {
    process.stderr.write(
      line.replace(
        /ws:\/\/[^\s]+\/devtools\/browser\/[^\s]+/g,
        "[redacted DevTools capability URL]",
      ),
    );
  };
  const flush = (final = false) => {
    let newline = buffered.indexOf("\n");
    while (newline !== -1) {
      forward(buffered.slice(0, newline + 1));
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
    if (final && buffered !== "") {
      forward(buffered);
      buffered = "";
    }
  };
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffered += chunk;
    flush();
    // No newline arrived to flush a complete line; bound the buffer so an
    // unbounded stream of newline-free stderr can never grow it forever.
    if (buffered.length > MAX_STDERR_BUFFER_BYTES) {
      buffered = buffered.slice(-MAX_STDERR_BUFFER_BYTES);
    }
  });
  stream.once("end", () => flush(true));
}

/**
 * Direct child PIDs of `pid` from `/proc/<pid>/task/<tid>/children`.
 * @param {number} pid
 * @returns {number[]}
 */
function readDirectChildren(pid) {
  /** @type {Set<number>} */
  const found = new Set();
  let tasks;
  try {
    tasks = fs.readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  for (const tid of tasks) {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").trim();
      if (raw === "") continue;
      for (const token of raw.split(/\s+/)) {
        const child = Number(token);
        if (Number.isSafeInteger(child) && child > 0) found.add(child);
      }
    } catch {
      // A task may exit between readdir and readFile.
    }
  }
  return [...found];
}

/**
 * Find the inner sandboxed Chrome host PID below `pasta` / `bwrap` so SIGTERM
 * reaches Chromium directly instead of terminating `pasta` and triggering
 * `--die-with-parent` SIGKILL before Chrome flushes cookies and tabs.
 * @param {number} rootPid
 * @returns {number | undefined}
 */
function findSandboxedChromePid(rootPid) {
  /** @type {(pid: number, depth: number) => number | undefined} */
  const walk = (pid, depth) => {
    if (depth > 8) return undefined;
    if (depth > 0) {
      let comm = "";
      try {
        comm = fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
      } catch {
        return undefined;
      }
      if (comm !== "bwrap") return pid;
    }
    for (const child of readDirectChildren(pid)) {
      const target = walk(child, depth + 1);
      if (target !== undefined) return target;
    }
    return undefined;
  };
  return walk(rootPid, 0);
}

function signalBrowserGracefulStop() {
  if (browser.exitCode !== null || browser.signalCode !== null) return;
  if (sandbox !== undefined && browser.pid !== undefined) {
    const innerPid = findSandboxedChromePid(browser.pid);
    if (innerPid !== undefined) {
      try {
        process.kill(innerPid, "SIGTERM");
        return;
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code === "ESRCH") return;
      }
    }
  }

  browser.kill("SIGTERM");
}

// Bound Docker calls so a hung daemon cannot stall startup indefinitely.
const DOCKER_SYNC_TIMEOUT_MS = 3_000;

/**
 * @param {string[]} dockerArgs
 * @returns {import("node:child_process").SpawnSyncReturns<string>}
 */
function dockerSync(dockerArgs) {
  return spawnSync(binary, dockerArgs, { env: process.env, encoding: "utf8", timeout: DOCKER_SYNC_TIMEOUT_MS });
}

/**
 * @param {string} label The session's `key=value` container label.
 * @returns {string[] | undefined} Ids of the session's containers in any state, or undefined when Docker fails.
 */
function sessionContainers(label) {
  const listed = dockerSync(["ps", "--all", "--quiet", "--filter", `label=${label}`]);
  return listed.status === 0 ? listed.stdout.split(/\s+/).filter((id) => id !== "") : undefined;
}

/**
 * Make the profile safe for the next container. A previous container is
 * removed first, and the launch fails if one may still run, so two browsers
 * never share the profile. Chrome's profile lock names the host and the pid,
 * and each container has its own hostname, so the next container would take
 * the last one's lock as held by another computer. Once no container runs,
 * the lock is stale and is removed.
 * @param {{ label: string, profileDir: string }} spec
 */
function claimContainerProfile(spec) {
  let ids = sessionContainers(spec.label);
  if (ids !== undefined && ids.length > 0) {
    // Recount only after a removal that Docker confirmed; a failed one refuses below.
    ids = dockerSync(["rm", "--force", ...ids]).status === 0 ? sessionContainers(spec.label) : undefined;
  }
  if (ids === undefined || ids.length > 0) {
    throw new Error("A previous browser container of this session may still run; refusing to share its profile");
  }
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie", "DevToolsActivePort"]) {
    // rmSync removes a symlink itself and never follows it.
    fs.rmSync(path.join(spec.profileDir, name), { force: true });
  }
}

const bridgePath = process.env.PICKFORGE_PAGE_BRIDGE;
delete process.env.PICKFORGE_PAGE_BRIDGE;
if (container !== undefined) claimContainerProfile(container);
if (bridgePath) await (await import("./extension-broker.mjs")).serve(bridgePath, readProcStat);
if (egressBridge !== undefined && !egressBridgeAlive(egressBridge)) {
  throw new Error("Egress bridge is gone; refusing to start the browser");
}
const launchArgs = container === undefined
  ? [...(sandbox?.plainArgs ?? []), ...args]
  : ["run", "--rm", "--name", container.namePrefix, ...container.runArgs, ...args];
if (readProcStat(process.pid)?.pgrp !== process.pid) throw new Error("Browser supervisor needs its own group");
const guard = spawn(process.execPath, [...process.execArgv, process.argv[1], "--guard", String(process.pid)], {
  stdio: ["ignore", "ignore", "inherit", "ipc"],
});
let drained = false;
guard.once("exit", () => {
  if (!drained) process.kill(-process.pid, "SIGKILL");
});
// A failed guard spawn must abort before Chrome can outlive the supervisor.
await once(guard, "spawn");
const browser = spawn(binary, launchArgs, {
  shell: false,
  stdio: ["ignore", "inherit", "pipe"],
});
forwardBrowserStderr(browser.stderr);
browser.once("error", (error) => {
  console.error("Failed to launch browser:", error.message);
  if (browser.pid === undefined) process.exit(127);
});
browser.once("exit", (code) => {
  // Stay identifiable until the last helper in our group releases the profile.
  const drain = setInterval(() => {
    if (hasLiveGroupMembers()) return;
    clearInterval(drain);
    drained = true;
    guard.once("exit", () => process.exit(code ?? 1));
    guard.send("done");
  }, 50);
});

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, signalBrowserGracefulStop);
}
if (egressBridge !== undefined) {
  setInterval(() => {
    if (egressBridgeAlive(egressBridge)) return;
    process.stderr.write("browser supervisor: egress bridge is gone; stopping the sandbox\n");
    process.kill(-process.pid, "SIGKILL");
  }, EGRESS_BRIDGE_POLL_MS).unref();
}
