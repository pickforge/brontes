import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DirHandle, getSession, processIdentityMatches, redactSecrets, sessionDataDir,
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
  "extension/background.js": "5baf53265b8a18c9e4584bb908a112c0da27291224fb6d20c5051909b4c37fca",
  "extension/console-main.js": "271d3427ef72e14b728c271d304b736a7109e633bca0ae75f55da8c241b751d5",
  "extension/console.js": "eea899658249bb2b5cc4fb1edf1269e3f0e73826999007662ee984b3668fa725",
  "extension/learn-page.js": "08f811759a99441d38d53c04405547bf18d1e4e043561a3ea98c9f3a4bd2d59b",
  "extension/learn.js": "7f4795629158024a61033fece1100bb0832a2222400e95e350ea8206dd14c117",
  "extension/manifest.json": "8bad5af5b73a178efbee6479ca04ea882ffd17b163d380d970b5ec6c65850d33",
  "extension/tools.js": "5bdd1a78448aebd374de5fac96ebab55166c93bfd74889a87459c4b63d7e4dc8",
};

export async function installBridge(source: string, dir: string, target: string, isolated: boolean) {
  await fs.promises.mkdir(path.join(dir, "extension"), { mode: 0o700 });
  for (const [name, digest] of Object.entries(assets)) {
    const content = await fs.promises.readFile(path.join(source, name));
    if (createHash("sha256").update(content).digest("hex") !== digest) {
      throw new Error(`Brontes browser asset mismatch: ${name}. Reinstall the complete bundle.`);
    }
    const file = path.join(dir, name);
    if (name === "native.cjs") {
      // The short runtime alias works even when the standalone package path contains spaces.
      if (!isolated) await fs.promises.symlink(process.execPath, path.join(dir, "node"));
      const node = isolated ? "/usr/bin/node" : path.join(target, "node");
      await fs.promises.writeFile(file, content.toString().replace("#!/usr/bin/node", "#!" + node), { mode: 0o700, flag: "wx" });
    } else {
      await fs.promises.writeFile(file, content, { mode: 0o400, flag: "wx" });
    }
  }
}

/** The browser sees the package and native socket, never the controller socket. */
export async function prepareExtension(layout: BrowserRuntimeLayout, profile: string, isolated: boolean) {
  const source = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.join(layout.tmpDir, "bridge");
  const target = isolated ? "/home/lab-bridge" : path.join(layout.chromeTmpDir, "bridge");
  await fs.promises.mkdir(dir, { mode: 0o700 });
  await installBridge(source, dir, target, isolated);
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
  return { extensionDir: path.join(target, "extension"), extraBinds: [{source: dir, target}] };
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

export async function extensionRequest(sessionId: string, env: EnvLike, method: string, params?: Record<string, unknown>): Promise<any> {
  return withAgentPermit(sessionId, env, async () => {
    const browser = (await getSession(sessionId, env))?.browser;
    if (browser?.transport !== "extension" || !processIdentityMatches({
      pid: browser.browserPid, startTicks: browser.browserStartTimeTicks,
    })) throw new Error("Open a new Chromium lab session with the Brontes extension");
    const layout = browserRuntimeLayout(sessionDataDir(sessionId, env));
    return pageRequest(layout.chromeTmpDir, method, params);
  });
}
