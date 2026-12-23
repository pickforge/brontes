import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSession, readProcessIdentity, sessionDataDir } from "@pickforge/lab-core";
import { isDesktopSessionObserved } from "../src/session-observed.js";

let home: string;
let env: Record<string, string>;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-observed-"));
  env = { PICKFORGE_HOME: home };
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

it("sees a running recorder and a VNC client, and nothing on a plain session", async () => {
  const server = net.createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as net.AddressInfo;
  const record = await createSession({
    type: "desktop", projectDir: home, status: "running", desktop: { display: ":99", vncPort: port },
  }, env);
  try {
    expect(await isDesktopSessionObserved(record, env)).toBe(false);

    const client = net.connect(port, "127.0.0.1");
    await new Promise((resolve) => client.once("connect", resolve));
    expect(await isDesktopSessionObserved(record, env)).toBe(true);
    client.destroy();

    const recording = path.join(sessionDataDir(record.id, env), "recording");
    fs.mkdirSync(recording, { recursive: true });
    const { vncPort: _, ...desktop } = record.desktop!;
    const state = (startTicks: number) => fs.writeFileSync(
      path.join(recording, "recording.json"), JSON.stringify({ pid: process.pid, startTicks }),
    );
    state(readProcessIdentity(process.pid)!.startTicks);
    expect(await isDesktopSessionObserved({ ...record, desktop }, env)).toBe(true);
    state(1);
    expect(await isDesktopSessionObserved({ ...record, desktop }, env)).toBe(false);
  } finally {
    server.close();
  }
});
