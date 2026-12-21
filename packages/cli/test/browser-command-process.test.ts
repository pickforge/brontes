import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  createBrowserSession,
  destroyBrowserSession,
} from "@pickforge/lab-browser";
import { findOnPath } from "@pickforge/lab-desktop-linux";
import { fakePath, writeFakeChrome } from "../../browser/test/fakes.js";
import { ensureCliBuilt } from "./build-once.js";

const cliPath = fileURLToPath(new URL("../dist/pickforge-lab.js", import.meta.url));
const hasXvfb = findOnPath("Xvfb") !== null;
const cleanupPaths: string[] = [];

beforeAll(async () => {
  await ensureCliBuilt();
}, 300_000);

afterEach(() => {
  for (const target of cleanupPaths.splice(0)) {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

describe.skipIf(!hasXvfb)("built browser relay command exit", () => {
  it(
    "serves the built-in browser tools and exits on EOF",
    { timeout: 15_000 },
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-lab-cli-exit-"));
      cleanupPaths.push(root);
      const projectDir = path.join(root, "project");
      const home = path.join(root, "home");
      const binDir = path.join(root, "bin");
      fs.mkdirSync(projectDir, { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      writeFakeChrome(binDir, "ready");

      const session = await createBrowserSession({
        projectDir,
        registryEnv: { PICKFORGE_HOME: home },
        env: { ...process.env, PATH: fakePath(binDir) },
      });

      const child = spawn(
        process.execPath,
        [cliPath, "browser", "devtools-mcp"],
        {
          cwd: projectDir,
          env: {
            ...process.env,
            PICKFORGE_HOME: home,
            PATH: fakePath(binDir),
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const closed = once(child, "close");
      try {
        let stdout = "";
        child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
        child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
        const [code, signal] = await closed;
        expect({ code, signal, stderr }).toEqual({ code: 0, signal: null, stderr: "" });
        const response = JSON.parse(stdout);
        expect(response.result.tools).toContainEqual(expect.objectContaining({ name: "take_snapshot" }));
      } finally {
        child.kill("SIGKILL");
        await destroyBrowserSession(session.id, { PICKFORGE_HOME: home }).catch(
          () => {},
        );
      }
    },
  );
});
