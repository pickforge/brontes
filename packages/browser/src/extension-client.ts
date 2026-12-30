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
  "extension/background.js": "b75e263abf0b0e77adf21f0eb141a496c61fdd144087a571ab716f8021407f27",
  "extension/cancel.js": "1cf26be016c1a11cf7ebed2f4e7c48ceb37c91ec55cc661871444593385f4d6b",
  "extension/console-main.js": "271d3427ef72e14b728c271d304b736a7109e633bca0ae75f55da8c241b751d5",
  "extension/console.js": "eea899658249bb2b5cc4fb1edf1269e3f0e73826999007662ee984b3668fa725",
  "extension/learn-page.js": "7c909a51a2eab02f44a165218d7bec078aedf3bcd29bb3cb998a9fcfe2df95cc",
  "extension/learn.js": "c57b166f3a9e364cd43979ee8e963f999031a9f36e76e94a5ed7face218379f3",
  "extension/manifest.json": "5cdb14bab7f56e4621cba51bc58fecf5a226701c026215703896769cf011498d",
  "extension/fill-page.js": "2c01731f137d33db3293a8892af4a5b7aca7ca1d20a2604378c056c38a726a45",
  "extension/fill.js": "14146736b27c4fd4f324b55b3ecc511686cb70c76caf2067102d752ee7e1f86d",
  "extension/fill-send.js": "695d66aa7e08716c15db2bcb67644a8d77afc59574c4de7cca831f8c0569d145",
  "extension/form-button.js": "5b270172853cfda1320790db7fe250c4c7e04404a5ff2875e360a5f50963e592",
  "extension/form-dom.js": "8714003118c6bf1a3b8cd40fb2b721ee6b2154efab29f7ee46a9775487832119",
  "extension/form-page.js": "5f5cdbec689324e83f5ffc820cf13d3897eda83c4d632e394a4951e405ea7d9e",
  "extension/form-person.js": "6fa3eabccf8e7fe7233626bc337f77c90b857653724d502ee1a87a595ad00dcc",
  "extension/form-quiet.js": "0911aae5591bb82a04b3bad066554a70fd2147e03c255d2423163a870c765554",
  "extension/form-read.js": "8668c7f2335a0f6bf107a00df01216ce7de542ab7dd2d0d77d7530c6b53026bc",
  "extension/form.js": "28924b2af6136c23633a0111562909405523649d469278ee188c34e0a0d4bcb0",
  "extension/tools.js": "c541afe5af89a6938c066c3febe8c0bda916cef39fcc902643d585e89443eba8",
};

/**
 * Chrome keeps the scripts of an extension in the profile. With the same version it does not register them again, and with another version
 * but the same name of the background script it goes on with what it had. So each set of assets gets both of its own, or a profile from
 * before an update keeps the old scripts for good.
 */
export function extensionIdentity(digests: Record<string, string> = assets) {
  const all = createHash("sha256").update(JSON.stringify(Object.keys(digests).sort().map((name) => [name, digests[name]]))).digest();
  return {
    version: [1, all.readUInt16BE(0), all.readUInt16BE(2), all.readUInt16BE(4)].join("."),
    background: `background-${all.toString("hex", 0, 6)}.js`,
  };
}

type Isolation = "host" | "sandbox" | "container";

export async function installBridge(source: string, dir: string, target: string, isolation: Isolation, passkeys = true) {
  await fs.promises.mkdir(path.join(dir, "extension"), { mode: 0o700 });
  // Another permission is another extension for a profile that is used both ways.
  const { version, background } = extensionIdentity(passkeys ? assets : { ...assets, passkeys: "refused" });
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
    } else if (name === "extension/manifest.json") {
      const manifest = { ...JSON.parse(content.toString()), version, background: { service_worker: background } };
      if (!passkeys) manifest.permissions.push("webAuthenticationProxy");
      await fs.promises.writeFile(file, JSON.stringify(manifest), { mode: 0o400, flag: "wx" });
    } else if (name === "extension/background.js") {
      await fs.promises.writeFile(path.join(dir, "extension", background), content, { mode: 0o400, flag: "wx" });
    } else {
      await fs.promises.writeFile(file, content, { mode: 0o400, flag: "wx" });
    }
  }
}

/** The browser sees the package and native socket, never the controller socket. */
export async function prepareExtension(layout: BrowserRuntimeLayout, profile: string, isolation: Isolation, passkeys = true) {
  const source = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.join(layout.tmpDir, "bridge");
  const target = isolation !== "host" ? "/home/lab-bridge" : path.join(layout.chromeTmpDir, "bridge");
  await fs.promises.mkdir(dir, { mode: 0o700 });
  await installBridge(source, dir, target, isolation, passkeys);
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
