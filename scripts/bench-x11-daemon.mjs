#!/usr/bin/env node
/**
 * Reproducible before/after latency benchmark comparing legacy subprocess
 * desktop automation (`xdotool`/`maim`) against the persistent Rust X11
 * session daemon (`brontes-viewer --daemon`, #631).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  click,
  createDesktopSession,
  desktopWait,
  destroyDesktopSession,
  execApp,
  move,
  pressKey,
  requestSessionX11Daemon,
  screenshot,
  typeText,
} from "../packages/desktop-linux/dist/index.js";

const bin = process.env.PICKFORGE_X11_DAEMON_BIN ?? path.resolve("target/release/brontes-viewer");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-bench-x11-daemon-"));

async function measure(iterations, fn) {
  await fn(-1);
  const times = [];
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now();
    await fn(i);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const avg = times.reduce((a, b) => a + b, 0) / times.length;
  return {
    avgMs: Number(avg.toFixed(2)),
    p50Ms: Number(times[Math.floor(times.length / 2)].toFixed(2)),
  };
}

async function runSuite(mode) {
  const home = path.join(tmp, `home-${mode}`);
  const proj = path.join(tmp, `proj-${mode}`);
  fs.mkdirSync(proj, { recursive: true });
  const env = {
    ...process.env,
    PICKFORGE_HOME: home,
    ...(mode === "daemon"
      ? { PICKFORGE_X11_DAEMON_BIN: bin, PICKFORGE_DISABLE_X11_DAEMON: "0" }
      : { PICKFORGE_DISABLE_X11_DAEMON: "1" }),
  };
  const session = await createDesktopSession({
    projectDir: proj,
    registryEnv: env,
    env,
    width: 1280,
    height: 800,
  });
  try {
    await execApp({
      display: session.display,
      command: "xterm",
      args: ["-T", "BenchTerm", "-xrm", "XTerm.vt100.allowTitleOps: false"],
      logDir: session.logDir,
      runtime: session.runtime,
      containment: session.containment,
      env,
      windowTimeoutMs: 10_000,
    });
    const out = path.join(tmp, `shot-${mode}.png`);
    const results = {
      move: await measure(15, (i) =>
        move({ display: session.display, sessionId: session.id, x: 100 + (i % 50), y: 100, env }),
      ),
      click: await measure(15, (i) =>
        click({ display: session.display, sessionId: session.id, x: 120 + (i % 30), y: 120, env }),
      ),
      pressKey: await measure(10, () =>
        pressKey({ display: session.display, sessionId: session.id, key: "Return", env }),
      ),
      typeText12: await measure(5, () =>
        typeText({ display: session.display, sessionId: session.id, text: "hello world!", env }),
      ),
      screenshotDirty: await measure(8, async (i) => {
        await click({ display: session.display, sessionId: session.id, x: 140 + (i % 20), y: 140, env });
        await screenshot({ display: session.display, outPath: out, sessionId: session.id, env });
      }),
      screenshotClean: await measure(10, () =>
        screenshot({ display: session.display, outPath: out, sessionId: session.id, env }),
      ),
    };
    if (mode === "daemon") {
      results.rawRpcMove = await measure(30, (i) =>
        requestSessionX11Daemon(session.id, env, { op: "move", x: 100 + (i % 50), y: 100 }),
      );
      results.rawRpcWindows = await measure(30, () =>
        requestSessionX11Daemon(session.id, env, { op: "windows" }),
      );
      results.rawRpcDigest = await measure(30, () =>
        requestSessionX11Daemon(session.id, env, { op: "digest" }),
      );
    }
    const tW0 = performance.now();
    const settled = await desktopWait({
      display: session.display,
      sessionId: session.id,
      mode: { type: "stable", stableMs: 150 },
      timeoutMs: 3_000,
      env,
    });
    results.waitStable150ms = {
      elapsedMs: Math.round(performance.now() - tW0),
      reason: settled.reason,
      samples: settled.samples,
    };
    return results;
  } finally {
    await destroyDesktopSession(session.id, env);
  }
}

try {
  const legacy = await runSuite("legacy");
  const daemon = await runSuite("daemon");
  console.log(JSON.stringify({ legacy, daemon }, null, 2));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
