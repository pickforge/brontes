import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireHumanLease,
  getSession,
  isPidAlive,
  isProcessGroupAlive,
  listProcessGroupMembers,
  readPickforgeEnv,
  releaseHumanLease,
  type EnvLike,
} from "@pickforge/lab-core";
import { findOnPath } from "@pickforge/lab-desktop-linux";
import {
  browserRuntimeLayout,
  createBrowserSession,
  destroyBrowserSession,
  detectChromeBinary,
  getBrowserSessionStatus,
  type BrowserSessionHandle,
} from "../src/index.js";
import { extensionRequest, pageRequest } from "../src/extension-client.js";

const hasXvfb = findOnPath("Xvfb") !== null;
const hasChrome = detectChromeBinary() !== null;
const ready = hasXvfb && hasChrome;
const TEST_TIMEOUT_MS = 60_000;
// The first Chrome launch on a fresh CI runner has taken up to 39 s, and three
// times it passed the 45 s product budget. In those failures Chrome published
// its DevTools port, but the HTTP endpoint did not answer. Every later launch
// took about 1 s. The cause is not confirmed. Pay that cost once, with room to
// spare, so each test's startup budget measures a warm start.
const WARM_UP_TIMEOUT_MS = 120_000;
const WARM_UP_HOOK_TIMEOUT_MS = 150_000;
const SECRET = "pickforge-lab-integration-secret-should-not-leak";

let tmp: string;
let home: string;
let projectDir: string;
let registryEnv: EnvLike;
let spawnEnv: EnvLike;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-browser-int-"));
  home = path.join(tmp, "home");
  projectDir = path.join(tmp, "project");
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(projectDir, { recursive: true });
  registryEnv = { PICKFORGE_HOME: home };
  // Carry the real environment (so PICKFORGE_CHROME_NO_SANDBOX from constrained CI
  // is honored) plus a planted secret that must never reach the browser.
  spawnEnv = { ...process.env, SECRET_TOKEN: SECRET };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function groupSocketInodes(pgid: number): Set<string> {
  const inodes = new Set<string>();
  for (const pid of listProcessGroupMembers(pgid)) {
    let fds: string[];
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const match = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`));
        if (match?.[1] !== undefined) inodes.add(match[1]);
      } catch {
        // The fd closed while we listed it.
      }
    }
  }
  return inodes;
}

/** Loopback and wildcard TCP ports that any process of the group listens on. */
function listeningTcpPorts(pgid: number): number[] {
  const inodes = groupSocketInodes(pgid);
  const ports: number[] = [];
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    for (const line of fs.readFileSync(table, "utf8").split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      // fields: sl, local address, remote address, state, ..., inode at 9.
      if (fields[3] !== "0A" || fields[9] === undefined || !inodes.has(fields[9])) continue;
      ports.push(Number.parseInt(fields[1]!.split(":")[1]!, 16));
    }
  }
  return ports;
}

/** The Chrome browser process of a session: the group member without --type. */
function chromeBrowserProcess(session: BrowserSessionHandle): { pid: number; argv: string[] } | undefined {
  for (const pid of listProcessGroupMembers(session.browserPid)) {
    if (pid === session.browserPid) continue;
    let argv: string[];
    try {
      argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    } catch {
      continue;
    }
    if (argv.includes(`--user-data-dir=${session.profileDir}`) && !argv.some((arg) => arg.startsWith("--type="))) {
      return { pid, argv };
    }
  }
  return undefined;
}

async function fixture() {
  let loads = 0;
  let connected = 0;
  let restored = false;
  const server = http.createServer((req, res) => {
    if (req.url === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": ready\n\n");
      connected++;
      res.on("close", () => connected--);
      return;
    }
    if (req.url !== "/") { res.writeHead(404).end(); return; }
    loads++;
    restored = req.headers.cookie?.includes("sample=kept") ?? false;
    res.setHeader("Set-Cookie", "sample=kept; Max-Age=900; HttpOnly; SameSite=Strict");
    res.end(`<!doctype html><title>Ready</title><input autofocus oninput="document.title=this.value">
      <script>window.events=new EventSource('/events')</script>`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("No HTTP fixture");
  return {
    url: `http://127.0.0.1:${addr.port}/`,
    state: () => ({ loads, connected, restored }),
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

async function answersJsonVersion(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2_000) });
    await response.body?.cancel();
    return response.status === 200;
  } catch {
    return false;
  }
}

// The "no silent skip" guard: in CI (PICKFORGE_REQUIRE_BROWSER=1) the browser and
// Xvfb prerequisites must actually be present, so this suite cannot pass by
// silently skipping. Always runs.
describe("browser integration prerequisites", () => {
  it("has the browser prerequisites when they are required", () => {
    if (readPickforgeEnv(process.env, "REQUIRE_BROWSER") === "1") {
      expect({ hasXvfb, hasChrome }).toEqual({ hasXvfb: true, hasChrome: true });
    } else {
      expect(true).toBe(true);
    }
  });
});

describe.skipIf(!ready)("real headed Chrome under Xvfb", () => {
  beforeAll(async () => {
    const warmTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-browser-warm-"));
    const warmHome = path.join(warmTmp, "home");
    const warmProject = path.join(warmTmp, "project");
    fs.mkdirSync(warmHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(warmProject, { recursive: true });
    const warmEnv = { PICKFORGE_HOME: warmHome };
    try {
      const session = await createBrowserSession({
        projectDir: warmProject,
        registryEnv: warmEnv,
        env: { ...process.env },
        readyTimeoutMs: WARM_UP_TIMEOUT_MS,
      });
      await destroyBrowserSession(session.id, warmEnv);
    } catch (error) {
      // Chrome or Xvfb may still be alive, and a record can be unreadable, so
      // keep the temporary home for inspection and a manual teardown.
      throw new Error(`Chrome warm-up failed; kept ${warmTmp} for inspection`, {
        cause: error,
      });
    }
    fs.rmSync(warmTmp, { recursive: true, force: true });
  }, WARM_UP_HOOK_TIMEOUT_MS);

  it("persists a real Chrome login cookie across teardown and recovers after a crash", { timeout: 120_000 }, async () => {
    const site = await fixture();
    const opts = { projectDir, registryEnv, env: spawnEnv, profile: "ops", startUrl: site.url };
    const sessions: BrowserSessionHandle[] = [];
    try {
      const first = await createBrowserSession(opts);
      sessions.push(first);
      await vi.waitFor(() => expect(site.state().connected).toBe(1), {timeout: 10000});
      await destroyBrowserSession(first.id, registryEnv);
      expect(fs.existsSync(first.profileDir)).toBe(true);
      const second = await createBrowserSession(opts);
      sessions.push(second);
      await vi.waitFor(() => expect(site.state()).toMatchObject({loads: 2, restored: true}), {timeout: 10000});
      await expect(createBrowserSession(opts)).rejects.toThrow(second.id);
      process.kill(-second.browserPid, "SIGKILL");
      // The profile claim counts the whole process group, which can outlive its leader under load.
      await vi.waitFor(() => expect(isProcessGroupAlive(second.browserPid)).toBe(false), { timeout: 10_000 });
      expect(fs.lstatSync(path.join(second.profileDir, "SingletonLock")).isSymbolicLink()).toBe(true);
      const third = await createBrowserSession(opts);
      sessions.push(third);
      expect(third.profileDir).toBe(first.profileDir);
      await vi.waitFor(() => expect(site.state()).toMatchObject({loads: 3, restored: true}), {timeout: 10000});
    } finally {
      site.close();
      for (const session of sessions) await destroyBrowserSession(session.id, registryEnv).catch(() => {});
    }
  });

  it("ends a passkey request as cancelled, with no native dialog, when asked to", {timeout: TEST_TIMEOUT_MS}, async () => {
    // The page asks again until the extension is there: the first requests of a new browser may come before it.
    const server = http.createServer((_req, res) => res.end(`<!doctype html><title>asking</title><script>
      const asks = (what) => navigator.credentials[what]({ signal: AbortSignal.timeout(500), publicKey: { challenge: new Uint8Array(16), rp: { name: "Test" },
        user: { id: new Uint8Array(1), name: "ana", displayName: "Ana" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }] } }).then(() => "given", (error) => error.name);
      (async () => { do document.title = [await asks("get"), await asks("create")].join(" "); while (document.title.includes("TimeoutError")); })();
    </script>`));
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const url = `http://localhost:${(server.address() as { port: number }).port}/`;
    let session: BrowserSessionHandle | undefined;
    try {
      session = await createBrowserSession({ projectDir, registryEnv, env: spawnEnv, passkeys: false, startUrl: url });
      const { id } = session;
      await vi.waitFor(async () => expect(await extensionRequest(id, registryEnv, "tabs.list")).toMatchObject([{ title: "NotAllowedError NotAllowedError" }]), { timeout: 10_000, interval: 200 });
    } finally {
      server.closeAllConnections();
      server.close();
      if (session) await destroyBrowserSession(session.id, registryEnv);
    }
  });

  it("keeps the process, draft and connection while both extension gates block human control", {timeout: TEST_TIMEOUT_MS}, async () => {
    const site = await fixture();
    const session = await createBrowserSession({ projectDir, registryEnv, env: spawnEnv, profile: "ops", startUrl: site.url });
    const list = () => extensionRequest(session.id, registryEnv, "tabs.list");
    try {
      const chrome = chromeBrowserProcess(session);
      expect(chrome).toBeDefined();
      expect(chrome!.argv.some(arg => /^--(remote-debugging|enable-automation)/.test(arg))).toBe(false);
      await vi.waitFor(() => expect(site.state().connected).toBe(1), {timeout: 10000});
      const snapshot = await extensionRequest(session.id, registryEnv, "tool.take_snapshot");
      const uid = /uid=(\d+_\d+) text/.exec(snapshot.snapshot)?.[1];
      expect(uid).toBeDefined();
      await extensionRequest(session.id, registryEnv, "tool.fill", { uid, value: "draft" });
      await vi.waitFor(async () => expect(await list()).toContainEqual(expect.objectContaining({title: "draft"})), {timeout: 5000});
      const tabs = await list();
      for (let i = 0; i < 3; i++) {
        const lease = await acquireHumanLease(session.id, registryEnv);
        try {
          await expect(list()).rejects.toThrow();
          await expect(pageRequest(browserRuntimeLayout(session.logDir).chromeTmpDir, "tabs.list")).rejects.toThrow(/Human control/);
          expect(chromeBrowserProcess(session)?.pid).toBe(chrome!.pid);
        } finally { await releaseHumanLease(session.id, lease.leaseId, registryEnv); }
        expect(await list()).toEqual(tabs);
        expect(chromeBrowserProcess(session)?.pid).toBe(chrome!.pid);
        expect(site.state()).toMatchObject({loads: 1, connected: 1});
      }
    } finally {
      site.close();
      await destroyBrowserSession(session.id, registryEnv);
    }
  });

  it(
    "launches an isolated session from a deeply nested home, keeps the page bridge private, and scrubs secrets",
    // Real Xvfb + real Chrome startup is timing-sensitive on a saturated host;
    // retry absorbs transient display/startup nondeterminism.
    { timeout: TEST_TIMEOUT_MS, retry: 2 },
    async () => {
      const longHome = path.join(
        tmp,
        "nested-pickforge-home-aaaaaaaaaaaa",
        "nested-release-evidence-bbbbbbbbbbbb",
        "nested-browser-runtime-cccccccccccc",
      );
      fs.mkdirSync(longHome, { recursive: true, mode: 0o700 });
      const longEnv = { PICKFORGE_HOME: longHome };
      const session = await createBrowserSession({
        projectDir,
        registryEnv: longEnv,
        env: spawnEnv,
        width: 1024,
        height: 768,
      });
      const layout = browserRuntimeLayout(session.logDir);
      try {
        const status = await getBrowserSessionStatus(session.id, longEnv);
        expect(status.xvfbAlive).toBe(true);
        expect(status.displayAlive).toBe(true);
        expect(status.browserAlive).toBe(true);
        expect(status.alive).toBe(true);

        expect(fs.statSync(path.join(layout.chromeTmpDir, "page.sock")).mode & 0o777).toBe(0o600);
        expect(fs.statSync(layout.tmpDir).mode & 0o777).toBe(0o700);
        expect(fs.existsSync(path.join(session.logDir, "cdp-endpoint"))).toBe(false);
        const ports = listeningTcpPorts(session.browserPid);
        for (const port of ports) expect(await answersJsonVersion(port), `port ${port}`).toBe(false);
        const argv = fs.readFileSync(`/proc/${session.browserPid}/cmdline`, "utf8").split("\0");
        expect(argv.some((arg) => arg.startsWith("--remote-debugging-port"))).toBe(false);
        expect(argv).not.toContain("--remote-debugging-pipe");

        // The capability websocket URL must never be persisted.
        const raw = fs.readFileSync(
          path.join(longHome, "sessions", `${session.id}.json`),
          "utf8",
        );
        expect(raw).not.toContain("/devtools/browser/");
        expect(raw).not.toContain("webSocketDebuggerUrl");

        // The browser build is captured once at startup so evidence runs can
        // record it without touching the network.
        const record = await getSession(session.id, longEnv);
        expect(record?.browser?.browserVersion).toMatch(/^[\w.]+\/[\d.]+$/);

        // The planted secret must not be in the browser's own environment,
        // while the isolated display, HOME, and Chrome TMPDIR alias must be.
        const environ = fs.readFileSync(
          `/proc/${session.browserPid}/environ`,
          "utf8",
        );
        const vars = environ.split("\0").filter((v) => v !== "");
        expect(vars.some((v) => v.includes(SECRET))).toBe(false);
        expect(vars).toContain(`DISPLAY=${session.display}`);
        expect(vars).toContain(`HOME=${path.join(session.logDir, "home")}`);
        expect(vars).toContain(`TMPDIR=${layout.chromeTmpDir}`);
        expect(fs.realpathSync(layout.chromeTmpDir)).toBe(layout.tmpDir);
        // Chrome's process singleton directory (com.google.Chrome.* or
        // org.chromium.Chromium.*) must land physically inside the session's
        // own temp directory, not loose under /tmp.
        expect(
          fs.readdirSync(layout.tmpDir).filter((name) => /Chrom/i.test(name)),
        ).not.toHaveLength(0);

        expect(fs.existsSync(session.profileDir)).toBe(true);
      } finally {
        await destroyBrowserSession(session.id, longEnv).catch(() => {});
      }

      // Destroy left nothing behind, while retaining logs and stopped marker.
      expect(listProcessGroupMembers(session.browserPid)).toEqual([]);
      expect(isPidAlive(session.browserPid)).toBe(false);
      expect(isPidAlive(session.xvfbPid)).toBe(false);
      expect(fs.existsSync(session.profileDir)).toBe(false);
      expect(fs.existsSync(layout.chromeTmpDir)).toBe(false);
      expect(fs.existsSync(path.join(session.logDir, "chrome.log"))).toBe(true);
      expect(fs.existsSync(path.join(session.logDir, "stopped.json"))).toBe(true);
      expect(await getSession(session.id, longEnv)).toBeUndefined();
    },
  );

  it(
    "ends Chrome when its supervisor is killed, without relying on a debugging pipe",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const session = await createBrowserSession({ projectDir, registryEnv, env: spawnEnv });
      const layout = browserRuntimeLayout(session.logDir);
      try {
        const chrome = listProcessGroupMembers(session.browserPid).filter((pid) => pid !== session.browserPid);
        expect(chrome.length).toBeGreaterThan(0);
        // The supervisor alone dies. The independent guard must clean up.
        process.kill(session.browserPid, "SIGKILL");
        await vi.waitFor(() => expect(listProcessGroupMembers(session.browserPid)).toEqual([]), {
          timeout: 15_000,
          interval: 100,
        });
        for (const pid of chrome) expect(isPidAlive(pid)).toBe(false);
        expect((await getBrowserSessionStatus(session.id, registryEnv)).browserAlive).toBe(false);
      } finally {
        await destroyBrowserSession(session.id, registryEnv).catch(() => {});
      }
      expect(await getSession(session.id, registryEnv)).toBeUndefined();
      expect(fs.existsSync(layout.tmpDir)).toBe(false);
      expect(isPidAlive(session.xvfbPid)).toBe(false);
    },
  );
});
