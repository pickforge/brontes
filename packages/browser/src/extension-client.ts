import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DirHandle, getSession, isSessionInputClosed, processIdentityMatches, redactSecrets, sessionDataDir,
  withAgentPermit, type EnvLike,
} from "@pickforge/lab-core";
import { browserRuntimeLayout, type BrowserRuntimeLayout } from "./env.js";
import { writeProfileFile } from "./util.js";

const HOST = "com.pickforge.brontes";
const EXTENSION_ORIGIN = "chrome-extension://pacaciphgbleednnalfohhpndoemdndn/";

// Review these pins with the assets. They ship inside the CLI bundle so a
// changed or extra file alongside the executable cannot become extension code.
// Regenerate with sha256sum native.cjs extension/* in packages/browser/src.
const assets = {
  "native.cjs": "110b721e4d5504c0b29d10d8a81bcc43fac47618d3d176d5432c967573e9c149",
  "extension/background.js": "28ef27b76c753c6efe84a35b08e2e1f16119ab99223b163f87dff605303358ea",
  "extension/console-main.js": "271d3427ef72e14b728c271d304b736a7109e633bca0ae75f55da8c241b751d5",
  "extension/console.js": "eea899658249bb2b5cc4fb1edf1269e3f0e73826999007662ee984b3668fa725",
  "extension/learn-page.js": "7c909a51a2eab02f44a165218d7bec078aedf3bcd29bb3cb998a9fcfe2df95cc",
  "extension/learn.js": "c57b166f3a9e364cd43979ee8e963f999031a9f36e76e94a5ed7face218379f3",
  "extension/manifest.json": "5cdb14bab7f56e4621cba51bc58fecf5a226701c026215703896769cf011498d",
  "extension/fill-page.js": "13960d42fb254b9a5b7d6d8df8b96a0378a493ac1eb3833d7622ce7531dd2897",
  "extension/fill.js": "5e647206f54654d3e8f09f7ad942f5933fe90ad9be9a7eeeb39a8c4714233e00",
  "extension/form-dom.js": "c4d725c96bb05f0126f5aca31c88711c4fab1481e49f869b86f29dcd12849a49",
  "extension/form-page.js": "240480b8d82e09871f2cd5b9c9b98e58dac1c645f9ddc32179abc80f33b746f8",
  "extension/form-person.js": "4ec27db8bca4536e8ff5d587598e573d9e5fde95ce3d668f462b457c65a55d9f",
  "extension/form-quiet.js": "3e77f3b9a9a4a68088ed2fb675abe87cd44186e136c57d25dd9afc3289598e6c",
  "extension/form-read.js": "2ce692ae6d1d77f8c7fe6eeee20ad0f4452873ecf245c29d173d05b0a04096c6",
  "extension/form.js": "123b0ec85aaffbd52ebe5f6df53d7ab510bf025cdc90f6ee2e96f90529a16e25",
  "extension/tools.js": "8f9fae6aaf3a3e8e8fbbe9af04a526ec63339377bc57bb119b87f7e765012170",
};

type Isolation = "host" | "sandbox" | "container";

export async function installBridge(source: string, dir: string, target: string, isolation: Isolation) {
  await fs.promises.mkdir(path.join(dir, "extension"), { mode: 0o700 });
  const runtime = { host: path.join(target, "node"), sandbox: "/home/lab-node", container: "/usr/bin/node" };
  for (const [name, digest] of Object.entries(assets)) {
    const content = await fs.promises.readFile(path.join(source, name));
    if (createHash("sha256").update(content).digest("hex") !== digest) {
      throw new Error(`Brontes browser asset mismatch: ${name}. Reinstall the complete bundle.`);
    }
    const file = path.join(dir, name);
    if (name === "native.cjs") {
      // The short runtime alias works even when the standalone package path contains spaces.
      if (isolation === "host") await fs.promises.symlink(process.execPath, path.join(dir, "node"));
      const node = runtime[isolation];
      await fs.promises.writeFile(file, content.toString().replace("#!/usr/bin/node", "#!" + node), { mode: 0o700, flag: "wx" });
    } else {
      await fs.promises.writeFile(file, content, { mode: 0o400, flag: "wx" });
    }
  }
}

/** The browser sees the package and native socket, never the controller socket. */
export async function prepareExtension(layout: BrowserRuntimeLayout, profile: string, isolation: Isolation) {
  const source = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.join(layout.tmpDir, "bridge");
  const target = isolation !== "host" ? "/home/lab-bridge" : path.join(layout.chromeTmpDir, "bridge");
  await fs.promises.mkdir(dir, { mode: 0o700 });
  await installBridge(source, dir, target, isolation);
  const root = await DirHandle.open(profile);
  try {
    await fs.promises.mkdir(root.resolve("NativeMessagingHosts"), { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    const registry = await root.openChild("NativeMessagingHosts");
    try {
      writeProfileFile(registry.resolve(), HOST + ".json", JSON.stringify({
        name: HOST, description: "Brontes Lab", type: "stdio",
        path: path.join(target, "native.cjs"), allowed_origins: [EXTENSION_ORIGIN],
      }));
    } finally { await registry.close(); }
  } finally { await root.close(); }
  const extraBinds = [{source: dir, target}];
  // Mount only the runtime, even when it lives inside the masked home.
  if (isolation === "sandbox") extraBinds.push({source: process.execPath, target: "/home/lab-node"});
  return { extensionDir: path.join(target, "extension"), extraBinds };
}

export function pageRequest(tmp: string, method: string, params: Record<string, unknown> = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({method, params}) + "\n";
    if (Buffer.byteLength(data) > 921600) throw new Error("Page request too large");
    const client = net.connect(path.join(tmp, "page.sock"));
    let response = "";
    const fail = (reason: string) => { client.destroy(); reject(new Error(reason)); };
    client.setEncoding("utf8").setTimeout(25000, () => fail("Page operation timed out"));
    client.once("connect", () => client.write(data));
    client.once("error", () => fail("Brontes extension disconnected"));
    client.on("data", (part: string) => {
      response += part;
      if (response.length > 8 * 1024 * 1024) fail("Page response too large");
    });
    client.once("end", () => {
      try {
        const reply = JSON.parse(response);
        if (typeof reply.error === "string") fail(redactSecrets(reply.error));
        else resolve(reply.result);
      } catch { fail("Invalid Brontes extension response"); }
    });
  });
}

async function requestWhenConnected(tmp: string, method: string, params?: Record<string, unknown>) {
  const deadline = Date.now() + 2500;
  for (;;) {
    try { return await pageRequest(tmp, method, params); }
    catch (error) {
      // This precise broker refusal occurs before dispatch. Never repeat a sent action.
      if (!(error instanceof Error) || error.message !== "Extension unavailable" || Date.now() >= deadline) throw error;
      await delay(100);
    }
  }
}

export async function extensionRequest(sessionId: string, env: EnvLike, method: string, params?: Record<string, unknown>): Promise<any> {
  return withAgentPermit(sessionId, env, async () => {
    const browser = (await getSession(sessionId, env))?.browser;
    if (browser?.transport !== "extension" || !processIdentityMatches({
      pid: browser.browserPid, startTicks: browser.browserStartTimeTicks,
    })) throw new Error("Open a new Chromium lab session with the Brontes extension");
    const layout = browserRuntimeLayout(sessionDataDir(sessionId, env));
    const tmp = layout.chromeTmpDir;
    let reply = await requestWhenConnected(tmp, method, params);
    // The broker checks control before each read. A slow load must never
    // hold up the human or prevent session teardown for the navigation timeout.
    const deadline = Date.now() + 20_000;
    while (Number.isSafeInteger(reply?.loadingPage)) {
      if (Date.now() >= deadline) throw new Error("Page load timed out");
      await delay(75);
      if (await isSessionInputClosed(sessionId, env)) throw new Error("Session ended during navigation");
      reply = await pageRequest(tmp, "tool.loading", { pageId: reply.loadingPage, since: reply.since });
    }
    if (method === "tabs.navigate" && reply?.error) throw new Error("Browser navigation failed");
    return reply;
  });
}
