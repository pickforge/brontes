import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processIdentityMatches, readProcessIdentity, runCommand } from "@pickforge/lab-core";
import { afterEach, describe, expect, it } from "vitest";
import {
  REPLY,
  createBridgeServer,
  createPeerChecker,
  parseCredentials,
  preflightUpstream,
} from "../src/egress-bridge-main.js";
import { socksRequest, startFakeHttpProxy, startFakeSocksProxy, type FakeProxy } from "./fakes.js";

const PASSWORD = "Pa55w0rdCanary";
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

async function startBridge(
  upstream: Parameters<typeof createBridgeServer>[0],
  options: Parameters<typeof createBridgeServer>[2] = {},
): Promise<{ port: number; logs: string[] }> {
  const logs: string[] = [];
  const server = createBridgeServer(upstream, (line) => logs.push(line), options);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { port: (server.address() as net.AddressInfo).port, logs };
}

async function fake(start: () => Promise<FakeProxy>): Promise<FakeProxy> {
  const proxy = await start();
  closers.push(() => proxy.close());
  return proxy;
}

/** A raw TCP server for misbehaving upstreams. */
async function rawServer(onConnection: (socket: net.Socket) => void): Promise<number> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    for (const socket of sockets) socket.destroy();
  }));
  return (server.address() as net.AddressInfo).port;
}

function closed(socket: net.Socket): Promise<void> {
  return new Promise((resolve) => (socket.destroyed ? resolve() : socket.once("close", () => resolve())));
}

async function roundTrip(port: number): Promise<string> {
  const tunnel = await socksRequest(port, 1, "example.test", 443);
  expect(tunnel.reply).toBe(REPLY.ok);
  tunnel.socket.write("ping");
  const echoed = (await tunnel.read(4)).toString();
  tunnel.socket.destroy();
  return echoed;
}

describe("proxy egress bridge", () => {
  it.each([
    ["socks5", startFakeSocksProxy, "example.test:443"],
    ["http", startFakeHttpProxy, "example.test:443"],
  ] as const)("tunnels CONNECT through an authenticated %s upstream with remote DNS", async (scheme, start, target) => {
    const upstream = await fake(() => start(`alice:${PASSWORD}`));
    const credentials = { username: "alice", password: PASSWORD };
    const bridge = await startBridge({ scheme, host: "127.0.0.1", port: upstream.port, credentials });
    expect(await roundTrip(bridge.port)).toBe("ping");
    // The hostname reaches the upstream unresolved, with the credentials.
    expect(upstream.targets).toEqual([target]);
    expect(upstream.auth).toEqual([`alice:${PASSWORD}`]);
    await expect(preflightUpstream({ scheme, host: "127.0.0.1", port: upstream.port, credentials })).resolves.toBeUndefined();
  });

  it.each([
    ["socks5", startFakeSocksProxy, /rejected the credentials$/],
    ["http", startFakeHttpProxy, /rejected the credentials \(HTTP 407\)/],
  ] as const)("fails closed with a SOCKS5 refusal when a %s upstream rejects the credentials", async (scheme, start, message) => {
    const upstream = await fake(() => start("alice:other"));
    const credentials = { username: "alice", password: PASSWORD };
    const bridge = await startBridge({ scheme, host: "127.0.0.1", port: upstream.port, credentials });
    expect((await socksRequest(bridge.port, 1, "example.test", 443)).reply).toBe(REPLY.notAllowed);
    const preflight = preflightUpstream({ scheme, host: "127.0.0.1", port: upstream.port, credentials });
    await expect(preflight).rejects.toThrow(message);
    expect(bridge.logs.join("\n")).toMatch(message);
    expect(bridge.logs.join("\n")).not.toContain(PASSWORD);
  });

  it("refuses BIND and UDP ASSOCIATE so UDP never leaves the sandbox", async () => {
    const upstream = await fake(() => startFakeSocksProxy(`alice:${PASSWORD}`));
    const bridge = await startBridge({ scheme: "socks5", host: "127.0.0.1", port: upstream.port });
    expect((await socksRequest(bridge.port, 2, "example.test", 443)).reply).toBe(REPLY.commandNotSupported);
    expect((await socksRequest(bridge.port, 3, "example.test", 443)).reply).toBe(REPLY.commandNotSupported);
    expect(upstream.targets).toEqual([]);
    expect(bridge.logs).toEqual([
      "connection refused: BIND refused; only CONNECT is allowed",
      "connection refused: UDP ASSOCIATE refused; only CONNECT is allowed",
    ]);
  });

  it("reports a dead upstream as unreachable instead of falling back to direct", async () => {
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const bridge = await startBridge({ scheme: "http", host: "127.0.0.1", port });
    expect((await socksRequest(bridge.port, 1, "example.test", 443)).reply).toBe(REPLY.refused);
    await expect(preflightUpstream({ scheme: "socks5", host: "127.0.0.1", port })).rejects.toThrow(
      "upstream proxy unreachable (ECONNREFUSED)",
    );
  });

  it("verifies the HTTPS upstream certificate before sending credentials", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-egress-tls-"));
    closers.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
    const made = await runCommand("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1",
      "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem"),
    ], { timeoutMs: 20_000 }).catch(() => undefined);
    if (made?.ok !== true) return;
    const cert = fs.readFileSync(path.join(dir, "cert.pem"));
    const upstream = await fake(() =>
      startFakeHttpProxy(`alice:${PASSWORD}`, { cert, key: fs.readFileSync(path.join(dir, "key.pem")) }),
    );
    const credentials = { username: "alice", password: PASSWORD };
    const untrusted = { scheme: "https" as const, host: "127.0.0.1", port: upstream.port, credentials };
    await expect(preflightUpstream(untrusted)).rejects.toThrow(/TLS verification failed/);
    expect(upstream.auth).toEqual([]);
    const bridge = await startBridge({ ...untrusted, tls: { ca: cert } });
    expect(await roundTrip(bridge.port)).toBe("ping");
    expect(upstream.auth).toEqual([`alice:${PASSWORD}`]);
  });

  it.each([
    [400, /did not answer CONNECT like an HTTP proxy \(HTTP 400\)/],
    [405, /did not answer CONNECT like an HTTP proxy \(HTTP 405\)/],
    [500, undefined],
    [503, undefined],
    [504, undefined],
  ] as const)("treats HTTP %i from the preflight CONNECT as %s", async (status, failure) => {
    const server = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => socket.end(`HTTP/1.1 ${status} Status\r\nContent-Length: 0\r\n\r\n`));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const preflight = preflightUpstream({ scheme: "http", host: "127.0.0.1", port: (server.address() as net.AddressInfo).port });
    if (failure === undefined) await expect(preflight).resolves.toBeUndefined();
    else await expect(preflight).rejects.toThrow(failure);
  });

  it("times out a stalled TLS upstream instead of hanging", async () => {
    // Accepts TCP but never answers the TLS handshake.
    const port = await rawServer(() => {});
    const started = Date.now();
    await expect(preflightUpstream({ scheme: "https", host: "127.0.0.1", port }, 300)).rejects.toThrow(
      "upstream proxy preflight timed out after 300ms",
    );
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("closes a refused client that keeps writing instead of buffering it", async () => {
    const upstream = await fake(() => startFakeSocksProxy(`alice:${PASSWORD}`));
    const bridge = await startBridge({ scheme: "socks5", host: "127.0.0.1", port: upstream.port });
    for (const request of [Buffer.from([5, 2, 0, 1, 127, 0, 0, 1, 0, 80]), Buffer.alloc(20_000, 0x41)]) {
      const socket = net.connect({ host: "127.0.0.1", port: bridge.port });
      socket.on("error", () => {});
      socket.on("data", () => {});
      socket.write(Buffer.from([5, 1, 0]));
      socket.write(request);
      const flood = setInterval(() => socket.writable && socket.write(Buffer.alloc(4096, 0x42)), 5);
      try {
        await expect(closed(socket)).resolves.toBeUndefined();
      } finally {
        clearInterval(flood);
      }
    }
  });

  it("refuses an upstream SOCKS5 reply with an unknown address type", async () => {
    const port = await rawServer((socket) => {
      socket.once("data", () => {
        socket.write(Buffer.from([5, 0]));
        socket.once("data", () => socket.write(Buffer.from([5, 0, 0, 9, 0, 0, 0, 0])));
      });
    });
    const bridge = await startBridge({ scheme: "socks5", host: "127.0.0.1", port });
    expect((await socksRequest(bridge.port, 1, "example.test", 443)).reply).toBe(REPLY.general);
  });

  it("passes payload that arrives with the upstream handshake reply through the tunnel", async () => {
    const payload = Buffer.alloc(20_000, 0x43);
    const port = await rawServer((socket) => {
      socket.once("data", () => {
        socket.write(Buffer.from([5, 0]));
        socket.once("data", () => socket.write(Buffer.concat([Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]), payload])));
      });
    });
    const bridge = await startBridge({ scheme: "socks5", host: "127.0.0.1", port });
    const tunnel = await socksRequest(bridge.port, 1, "example.test", 443);
    expect(tunnel.reply).toBe(REPLY.ok);
    expect((await tunnel.read(payload.length)).equals(payload)).toBe(true);
    tunnel.socket.destroy();

    // HTTP CONNECT: payload after the header terminator passes, an oversized header does not.
    const header = (extra: string) => `HTTP/1.1 200 Connection established\r\n${extra}\r\n`;
    const httpPort = (extra: string) =>
      rawServer((socket) => socket.once("data", () => socket.write(Buffer.concat([Buffer.from(header(extra)), payload]))));
    const small = await startBridge({ scheme: "http", host: "127.0.0.1", port: await httpPort("") });
    const httpTunnel = await socksRequest(small.port, 1, "example.test", 443);
    expect(httpTunnel.reply).toBe(REPLY.ok);
    expect((await httpTunnel.read(payload.length)).equals(payload)).toBe(true);
    httpTunnel.socket.destroy();
    const huge = await startBridge({ scheme: "http", host: "127.0.0.1", port: await httpPort(`X-Pad: ${"p".repeat(18_000)}\r\n`) });
    expect((await socksRequest(huge.port, 1, "example.test", 443)).reply).toBe(REPLY.general);
    expect(huge.logs.join("\n")).toContain("handshake exceeded the size limit");
  });

  it("shares one /proc/net/tcp read across connections that arrive together", async () => {
    const upstream = await fake(() => startFakeSocksProxy(`alice:${PASSWORD}`));
    let reads = 0;
    const checkPeer = createPeerChecker((file) => {
      reads += 1;
      return fs.promises.readFile(file, "utf8");
    });
    const credentials = { username: "alice", password: PASSWORD };
    const bridge = await startBridge({ scheme: "socks5", host: "127.0.0.1", port: upstream.port, credentials }, { checkPeer });
    const echoes = await Promise.all(Array.from({ length: 20 }, () => roundTrip(bridge.port)));
    expect(echoes).toEqual(Array.from({ length: 20 }, () => "ping"));
    expect(reads).toBeLessThan(20);
  });

  it("guard kills its whole process group once the bridge is gone", async () => {
    const script = fileURLToPath(new URL("../src/egress-bridge-main.js", import.meta.url));
    const fakeBridge = spawn("sleep", ["30"], { stdio: "ignore" });
    const bridge = await expect.poll(() => readProcessIdentity(fakeBridge.pid!)).toBeDefined().then(() => readProcessIdentity(fakeBridge.pid!)!);
    const guard = spawn(process.execPath, [script, "guard", String(bridge.pid), String(bridge.startTicks), "--", "sleep", "30"], {
      detached: true,
      stdio: "ignore",
    });
    try {
      await expect.poll(() => readProcessIdentity(guard.pid!)).toBeDefined();
      const guardIdentity = readProcessIdentity(guard.pid!)!;
      fakeBridge.kill("SIGKILL");
      await expect.poll(() => processIdentityMatches(guardIdentity), { timeout: 3_000 }).toBe(false);
      await expect.poll(() => {
        try {
          process.kill(-guardIdentity.pid, 0);
          return true;
        } catch {
          return false;
        }
      }, { timeout: 3_000 }).toBe(false);
    } finally {
      fakeBridge.kill("SIGKILL");
      try {
        process.kill(-guard.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  });

  it("parses one user:password line and keeps colons in the password", () => {
    expect(parseCredentials(`alice:${PASSWORD}:x\n`)).toEqual({ username: "alice", password: `${PASSWORD}:x` });
    for (const bad of ["alice", ":pw", "alice:", "a:b\nc:d"]) {
      expect(() => parseCredentials(bad)).toThrow(/one line user:password/);
    }
  });
});
