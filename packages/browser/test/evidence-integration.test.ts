import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { PassThrough, Readable, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  acquireHumanLease,
  listRuns,
  readActions,
  releaseHumanLease,
  resolveRunStorage,
} from "@pickforge/lab-core";
import { findOnPath } from "@pickforge/lab-desktop-linux";
import {
  createBrowserSession, destroyBrowserSession, detectChromeBinary,
  runProjectDevtoolsMcp, TAKEOVER_BUSY_ERROR_CODE,
} from "../src/index.js";

const ready = detectChromeBinary() && findOnPath("Xvfb") && findOnPath("xdotool");
const TYPED_PASSWORD = "typed-password-4821";
const QUERY_TOKEN = "query-token-5932";
let root: string;
let projectDir: string;

beforeEach(async () => {
  root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pickforge-lab-evidence-integration-"),
  );
  projectDir = path.join(root, "project");
  await fs.promises.mkdir(projectDir);
});

afterEach(async () => {
  await fs.promises.rm(root, { recursive: true, force: true });
});

function sink(chunks: Buffer[]): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
}

async function recursiveText(dir: string): Promise<string> {
  const chunks: string[] = [];
  const walk = async (current: string): Promise<void> => {
    for (const entry of await fs.promises.readdir(current, {
      withFileTypes: true,
    })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        chunks.push(await fs.promises.readFile(full, "utf8"));
      }
    }
  };
  await walk(dir);
  return chunks.join("\n");
}

describe.skipIf(!ready && process.env.PICKFORGE_REQUIRE_BROWSER !== "1")("browser evidence integration", () => {
  it("negotiates page tools with one client and refuses unsupported commands without navigating", async () => {
    const env = { PATH: process.env.PATH, PICKFORGE_HOME: path.join(root, "home") };
    const session = await createBrowserSession({ projectDir, registryEnv: env });
    const input = new PassThrough();
    const chunks: Buffer[] = [];
    const relay = runProjectDevtoolsMcp({ projectDir, env, input, output: sink(chunks) });
    const send = (method: string, id?: number, params?: object) =>
      input.write(JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n");
    try {
      send("initialize", 1, { protocolVersion: "2025-03-26" });
      send("notifications/initialized");
      send("tools/list", 2);
      await expect.poll(() => chunks.length).toBe(2);
      await expect(runProjectDevtoolsMcp({
        projectDir, env, input: Readable.from([]), output: sink([]),
      })).rejects.toThrow(/already attached/);
      send("tools/call", undefined, { name: "new_page", arguments: { url: "http://127.0.0.1/" } });
      send("tools/call", 3, { name: "evaluate_script", arguments: { function: TYPED_PASSWORD } });
      send("tools/call", 4, { name: "navigate_page", arguments: { type: "reload", script: TYPED_PASSWORD } });
      send("tools/call", 5, { name: "select_page", arguments: { pageId: 0 } });
      send("tools/call", 6, { name: "list_pages" });
      send("ping", 7);
      input.end();
      await relay;
      const output = Buffer.concat(chunks).toString();
      expect(output).not.toContain(TYPED_PASSWORD);
      const replies = output.trim().split("\n").map(line => JSON.parse(line));
      expect(replies.map(reply => reply.id)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(replies[0].result.protocolVersion).toBe("2025-03-26");
      const names = replies[1].result.tools.map((tool: { name: string }) => tool.name);
      expect(names).toEqual(expect.arrayContaining(["take_snapshot", "drag", "resize_page"]));
      expect(names).not.toContain("evaluate_script");
      expect(replies.slice(2, 5).map(reply => reply.error.code)).toEqual([-32602, -32602, -32602]);
      expect(replies[5].result.structuredContent.pages).toEqual([]);
      expect(replies[6].result).toEqual({});
    } finally {
      input.end();
      await relay.finally(() => destroyBrowserSession(session.id, env));
    }
  }, 30_000);

  it("runs page tools, pauses on takeover and reports failures without field values or URL queries", async () => {
    let loads = 0;
    let held: http.ServerResponse | undefined;
    let duringLease: http.ServerResponse | undefined;
    let slow: http.ServerResponse | undefined;
    const server = http.createServer((request, response) => {
      if (request.url === "/slow") {
        slow = response;
        return;
      }
      if (request.url === "/other") return response.end("Other tab");
      if (request.url === "/hold") {
        held = response;
        return;
      }
      if (request.url === "/during-lease") {
        duringLease = response;
        return;
      }
      if (request.url === "/after-lease") return response.writeHead(204).end();
      if (request.url === "/moved") return response.writeHead(302, { Location: "/other" }).end();
      if (request.url?.startsWith("/fail")) return response.writeHead(503).end();
      if (request.url === "/favicon.ico") return response.writeHead(204).end();
      loads++;
      response.setHeader("Content-Type", "text/html; charset=windows-1252");
      response.end(`<input aria-label="Task"><input type="password" value="${TYPED_PASSWORD}">
        <button onclick="if(document.querySelector('input').value==='note')this.textContent='Saved'">Save</button>
        <button draggable="true" id="start">Drag</button>
        <a href="next?q=caf&eacute;">Next</a><a href="javascript:void 0">Script</a>
        <a href="/file?X-Amz-Signature=${QUERY_TOKEN}">File</a><a href="/#login_otp=${QUERY_TOKEN}&lang=en">Hash</a>
        <a href="/j/1?pwd=${QUERY_TOKEN}">Meeting</a><a href="/go/?next=/in;session=${QUERY_TOKEN}&page=2">Inner</a>
        <a href="https://user:${TYPED_PASSWORD}@example.com/a">Signed</a><a href="/${"a".repeat(2048)}">Long</a>
        <button ondragover="event.preventDefault()" ondrop="this.textContent='Dropped'">Target</button>
        <script>
          fetch('/hold').then(() => {
            fetch('/during-lease').then(() => document.body.append('Late answer'));
            throw Error('private');
          });
          fetch('/fail?token=${QUERY_TOKEN}');throw Error('${TYPED_PASSWORD}')</script>`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP server");
    const url = `http://127.0.0.1:${address.port}`;
    const env = { PATH: process.env.PATH, PICKFORGE_HOME: path.join(root, "home") };
    async function call(name: string, args = {}) {
      const output: Buffer[] = [];
      const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
      await runProjectDevtoolsMcp({
        projectDir, env, input: Readable.from([JSON.stringify(message) + "\n"]), output: sink(output),
      });
      const text = Buffer.concat(output).toString();
      expect(text).not.toContain(QUERY_TOKEN);
      expect(text).not.toContain(TYPED_PASSWORD);
      return JSON.parse(text);
    }

    let sessionId;
    try {
      const session = await createBrowserSession({ projectDir, registryEnv: env });
      sessionId = session.id;
      expect((await call("new_page", { url: "file:///private" })).result.isError).toBe(true);
      expect((await call("fill_form", { elements: [{ uid: "1_1", value: false }] })).error.code).toBe(-32602);
      expect((await call("navigate_page", { url: url + "/?token=" + QUERY_TOKEN })).result.structuredContent.url).toBe(url + "/");
      expect((await call("resize_page", { width: 790, height: 480 })).result.structuredContent)
        .toMatchObject({ width: 790, height: 480 });
      const snapshot = (await call("take_snapshot")).result.structuredContent.snapshot;
      expect(snapshot).toContain(`link "Next" url="${url}/next?q=caf%E9"`);
      expect(snapshot).toContain('link "Signed" url="https://example.com/a"');
      for (const name of ["Script", "File", "Hash", "Meeting", "Inner", "Long"]) expect(snapshot).toMatch(new RegExp(`link "${name}" *\\n`));
      const from_uid = /uid=(\d+_\d+) button "Drag"/.exec(snapshot)?.[1];
      const to_uid = /uid=(\d+_\d+) button "Target"/.exec(snapshot)?.[1];
      expect((await call("drag", { from_uid, to_uid })).result.structuredContent.dispatched).toBe(true);
      expect((await call("wait_for", { text: ["Dropped"] })).result.structuredContent.found).toBe(true);
      const field = /uid=(\d+_\d+) text /.exec(snapshot)?.[1];
      const password = /uid=(\d+_\d+) password /.exec(snapshot)?.[1];
      const button = /uid=(\d+_\d+) button /.exec(snapshot)?.[1];
      expect((await call("fill", { uid: password, value: TYPED_PASSWORD })).result.isError).toBe(true);
      expect((await call("fill", { uid: field, value: "note" })).result.structuredContent.filled).toBe(1);
      expect((await call("click", { uid: button })).result.structuredContent.dispatched).toBe(true);
      expect((await call("wait_for", { text: ["Saved"] })).result.structuredContent.found).toBe(true);
      expect((await call("take_screenshot")).result.content[0].mimeType).toBe("image/png");
      expect((await call("list_network_requests")).result.structuredContent.networkRequests)
        .toContainEqual(expect.objectContaining({ url: url + "/fail", status: 503 }));
      expect((await call("list_console_messages")).result.structuredContent.total).toBeGreaterThan(0);
      await expect.poll(() => Boolean(held)).toBe(true);
      const reservation = await acquireHumanLease(sessionId, env, { reservationOnly: true });
      try {
        expect((await call("list_console_messages")).result.structuredContent.total).toBeGreaterThan(0);
      } finally {
        await releaseHumanLease(sessionId, reservation.leaseId, env);
      }
      const expired = await acquireHumanLease(sessionId, env, { ttlMs: 1000 });
      await expect.poll(async () => (await call("list_pages")).result?.structuredContent.pages.length).toBe(1);
      await releaseHumanLease(sessionId, expired.leaseId, env);
      const lease = await acquireHumanLease(sessionId, env);
      try {
        held!.end();
        await expect.poll(() => Boolean(duringLease)).toBe(true);
        expect((await call("take_snapshot")).error.code).toBe(TAKEOVER_BUSY_ERROR_CODE);
      } finally {
        await releaseHumanLease(sessionId, lease.leaseId, env);
      }
      // An answered call proves that the extension collects again.
      expect((await call("take_snapshot")).result.structuredContent.snapshot).toContain("Saved");
      // A request of the human stays private when its redirect comes after the return.
      duringLease!.writeHead(302, { Location: "/after-lease" }).end();
      expect((await call("wait_for", { text: ["Late answer"] })).result.structuredContent.found).toBe(true);
      // Using the address bar makes Chrome load a hidden search page in this tab (#692).
      execFileSync("xdotool", ["mousemove", "400", "400", "click", "1", "key", "ctrl+l", "type", "a"], {
        env: { ...process.env, DISPLAY: session.display }, timeout: 10_000,
      });
      await delay(500);
      expect((await call("list_network_requests")).result.structuredContent)
        .toEqual({ networkRequests: [], total: 0 });
      expect((await call("list_console_messages")).result.structuredContent.total).toBe(0);
      const first = (await call("get_tab_id")).result.structuredContent.pageId;
      const other = (await call("new_page", { url: url + "/other" })).result.structuredContent.pageId;
      expect(other).not.toBe(first);
      expect((await call("list_pages")).result.structuredContent.pages).toHaveLength(2);
      expect((await call("select_page", { pageId: first })).result.structuredContent.pageId).toBe(first);
      expect((await call("close_page", { pageId: other })).result.structuredContent.closed).toBe(other);
      expect(loads).toBe(1);
      expect((await call("navigate_page", { type: "reload" })).result.structuredContent.url).toBe(url + "/");
      expect(loads).toBe(2);
      expect((await call("navigate_page", { url: url + "/moved" })).result.structuredContent.url).toBe(url + "/other");
      expect((await call("list_network_requests")).result.structuredContent.networkRequests)
        .toContainEqual(expect.objectContaining({ url: url + "/other", status: 200, resourceType: "main_frame" }));
      const navigating = call("navigate_page", { url: url + "/slow" });
      await expect.poll(() => Boolean(slow)).toBe(true);
      const handoff = await acquireHumanLease(sessionId, env);
      try {
        expect((await navigating).error.code).toBe(TAKEOVER_BUSY_ERROR_CODE);
      } finally {
        await releaseHumanLease(sessionId, handoff.leaseId, env);
      }
    } finally {
      slow?.end();
      held?.end();
      duringLease?.end();
      server.close();
      if (sessionId) await destroyBrowserSession(sessionId, env);
    }
    const [run] = await listRuns(projectDir, env);
    const runDir = path.join((await resolveRunStorage(projectDir, env)).runsDir, run.runId);
    const records = await readActions(runDir);
    expect(records).toContainEqual(expect.objectContaining({ tool: "network_failure" }));
    const html = await fs.promises.readFile(path.join(runDir, "report.html"), "utf8");
    expect(html).toContain("chrome_devtools/fill");
    expect(html).toContain("503");
    expect(html).toContain("DevTools tool failed");
    const stored = await recursiveText(runDir);
    expect(stored).not.toContain(TYPED_PASSWORD);
    expect(stored).not.toContain(QUERY_TOKEN);
  }, 90_000);

  it("keeps a human navigation private when a service worker redirects it after the return", async () => {
    const waiting = new Map<string, http.ServerResponse>();
    const server = http.createServer((request, response) => {
      const url = request.url!;
      if (url === "/sw/trigger" || url === "/sw/gate") return void waiting.set(url, response);
      if (url === "/sw/worker.js") {
        response.setHeader("Content-Type", "text/javascript");
        return response.end(`onactivate = (event) => event.waitUntil(clients.claim());
          onfetch = (event) => {
            if (event.request.url.endsWith("/sw/go")) {
              event.respondWith(fetch("/sw/gate").then(() => Response.redirect("/private-page")));
            }
          };`);
      }
      response.setHeader("Content-Type", "text/html");
      if (url === "/private-page") return response.end("Private page");
      if (url !== "/sw/") return response.writeHead(204).end();
      response.end(`<body><script>
        navigator.serviceWorker.oncontrollerchange = () => {
          document.body.append("Worker ready");
          fetch("/sw/trigger").then(() => { location.href = "/sw/go"; });
        };
        navigator.serviceWorker.register("/sw/worker.js");
      </script>`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const env = { PATH: process.env.PATH, PICKFORGE_HOME: path.join(root, "home") };
    async function call(name: string, args = {}) {
      const output: Buffer[] = [];
      const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
      await runProjectDevtoolsMcp({
        projectDir, env, input: Readable.from([JSON.stringify(message) + "\n"]), output: sink(output),
      });
      return JSON.parse(Buffer.concat(output).toString());
    }

    const session = await createBrowserSession({ projectDir, registryEnv: env });
    try {
      await call("navigate_page", { url: url + "/sw/" });
      expect((await call("wait_for", { text: ["Worker ready"] })).result.structuredContent.found).toBe(true);
      await expect.poll(() => waiting.has("/sw/trigger")).toBe(true);
      const lease = await acquireHumanLease(session.id, env);
      try {
        waiting.get("/sw/trigger")!.end();
        await expect.poll(() => waiting.has("/sw/gate")).toBe(true);
      } finally {
        await releaseHumanLease(session.id, lease.leaseId, env);
      }
      // An answered call proves that the extension collects again.
      expect((await call("list_pages")).result.structuredContent.pages).toHaveLength(1);
      waiting.get("/sw/gate")!.end();
      await expect.poll(async () => (await call("take_snapshot")).result?.structuredContent?.snapshot,
        { timeout: 10_000 }).toContain("Private page");
      const { networkRequests } = (await call("list_network_requests")).result.structuredContent;
      expect(networkRequests.map((request: { url: string }) => request.url)).not.toContain(url + "/private-page");
    } finally {
      for (const response of waiting.values()) response.end();
      server.close();
      await destroyBrowserSession(session.id, env);
    }
  }, 60_000);
});
