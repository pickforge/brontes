import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";

export function writeExecutable(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

export type FakeChromeMode =
  | "ready"
  | "crash"
  | "crash-after-ready"
  | "launcher"
  | "stall"
  | "stubborn-stall";

/** Map a window on the session display only when the fake browser is ready. */
export function writeFakeChrome(binDir: string, mode: FakeChromeMode): void {
  const server = path.join(binDir, "fake-chrome.cjs");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(
    server,
    [
      'const fs = require("node:fs");',
      'const { spawn } = require("node:child_process");',
      'const path = require("node:path");',
      `const MODE = ${JSON.stringify(mode === "launcher" ? "ready" : mode)};`,
      "let profile = null;",
      "for (const a of process.argv.slice(2)) {",
      '  if (a.startsWith("--user-data-dir=")) profile = a.slice("--user-data-dir=".length);',
      "}",
      "const sessionDir = profile ? path.dirname(profile) : null;",
      "function safeWrite(p, data) {",
      "  try { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); } catch {}",
      "}",
      // Handlers first: chrome.pid is the readiness marker, so a test that waits
      // for it never signals a fake whose handlers are not installed yet.
      'if (MODE === "stubborn-stall") {',
      '  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => {});',
      "}",
      'if (sessionDir) safeWrite(path.join(sessionDir, "chrome.pid"), String(process.pid));',
      "if (profile) {",
      '  safeWrite(path.join(profile, "fake-chrome-env.json"), JSON.stringify(process.env));',
      '  safeWrite(path.join(profile, "fake-chrome-argv.json"), JSON.stringify(process.argv.slice(2)));',
      "}",
      'if (MODE === "crash") { console.error("fake Chrome crashed before mapping a window"); process.exit(1); }',
      'if (MODE === "ready" || MODE === "crash-after-ready") {',
      '  const terminal = spawn("xterm", ["-title", "Fake Chromium", "-e", "sleep", "infinity"], { stdio: "inherit" });',
      '  if (MODE === "crash-after-ready") {',
      '    terminal.once("spawn", () => {',
      '      console.error("fake Chrome crashed while opening a window");',
      '      terminal.kill();',
      '      process.exit(1);',
      '    });',
      '  }',
      '  process.once("SIGTERM", () => {',
      '    safeWrite(path.join(sessionDir, "closing"), "1");',
      '    const slow = fs.existsSync(path.join(sessionDir, "slow-close"));',
      '    setTimeout(() => {',
      '      safeWrite(path.join(sessionDir, "exited-after-close"), "1");',
      '      terminal.kill();',
      '      process.exit(0);',
      '    }, slow ? 2000 : 0);',
      '  });',
      '}',
      'if (MODE === "stall" || MODE === "stubborn-stall") console.error("fake Chrome stalled before mapping a window");',
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  writeExecutable(
    path.join(binDir, "chromium"),
    mode === "launcher"
      ? `#!/bin/sh\n'${process.execPath}' '${server}' "$@" &\nexit 0\n`
      : `#!/bin/sh\nexec '${process.execPath}' '${server}' "$@"\n`,
  );
  // Explicit callers may still select Chrome by its stable binary name.
  fs.copyFileSync(path.join(binDir, "chromium"), path.join(binDir, "google-chrome-stable"));
}

/**
 * A PATH that finds the fake browser first, then the real system directories so
 * the production Xvfb (a light, concurrency-tested dependency) resolves. The
 * fake is named after the top detection candidate, so it still wins over any
 * real browser under /usr/bin.
 */
export function fakePath(binDir: string): string {
  return [binDir, "/usr/bin", "/bin"].join(path.delimiter);
}

/** Read exactly `count` bytes from a socket, buffering early bytes. */
export function socketReader(socket: net.Socket): (count: number) => Promise<Buffer> {
  let buffered = Buffer.alloc(0);
  let waiting: { count: number; resolve: (out: Buffer) => void; reject: (error: Error) => void } | undefined;
  const pump = () => {
    if (waiting === undefined || buffered.length < waiting.count) return;
    const { count, resolve } = waiting;
    waiting = undefined;
    const out = buffered.subarray(0, count);
    buffered = buffered.subarray(count);
    resolve(out);
  };
  socket.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    pump();
  });
  socket.on("close", () => waiting?.reject(new Error("socket closed")));
  socket.on("error", () => {});
  return (count) =>
    new Promise((resolve, reject) => {
      waiting = { count, resolve, reject };
      pump();
    });
}

export interface FakeProxy {
  port: number;
  /** Credentials and targets each client presented, in order. */
  auth: string[];
  targets: string[];
  close(): Promise<void>;
}

async function listenFake(server: net.Server, record: Omit<FakeProxy, "port" | "close">): Promise<FakeProxy> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    ...record,
    port: (server.address() as net.AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** After a tunnel opens, the fake proxies act as the target: they echo bytes. */
function echo(socket: net.Socket): void {
  socket.on("data", (chunk: Buffer) => socket.write(chunk));
}

/** A SOCKS5 proxy that requires RFC 1929 `user:password` and echoes tunnels. */
export async function startFakeSocksProxy(expected: string): Promise<FakeProxy> {
  const record = { auth: [] as string[], targets: [] as string[] };
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    void (async () => {
      const read = socketReader(socket);
      const [, count = 0] = await read(2);
      const methods = await read(count);
      if (!methods.includes(2)) return socket.end(Buffer.from([5, 0xff]));
      socket.write(Buffer.from([5, 2]));
      const [, userLength = 0] = await read(2);
      const user = (await read(userLength)).toString();
      const passLength = (await read(1))[0] ?? 0;
      const pass = (await read(passLength)).toString();
      record.auth.push(`${user}:${pass}`);
      if (`${user}:${pass}` !== expected) return socket.end(Buffer.from([1, 1]));
      socket.write(Buffer.from([1, 0]));
      const [, , , atyp] = await read(4);
      const host = atyp === 3 ? (await read((await read(1))[0] ?? 0)).toString() : (await read(atyp === 1 ? 4 : 16)).toString("hex");
      record.targets.push(`${host}:${(await read(2)).readUInt16BE(0)}`);
      socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
      socket.removeAllListeners("data");
      echo(socket);
    })().catch(() => socket.destroy());
  });
  return listenFake(server, record);
}

/**
 * An HTTP CONNECT proxy that requires Basic `user:password` and echoes
 * tunnels. With `tlsOptions` it serves HTTPS.
 */
export async function startFakeHttpProxy(expected: string, tlsOptions?: tls.TlsOptions): Promise<FakeProxy> {
  const record = { auth: [] as string[], targets: [] as string[] };
  const handle = (socket: net.Socket) => {
    socket.on("error", () => {});
    let head = "";
    const onData = (chunk: Buffer) => {
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      socket.off("data", onData);
      const target = /^CONNECT (\S+) HTTP\/1\.1\r\n/.exec(head)?.[1] ?? "";
      const token = /\r\nProxy-Authorization: Basic (\S+)\r\n/i.exec(head)?.[1];
      record.targets.push(target);
      record.auth.push(token === undefined ? "" : Buffer.from(token, "base64").toString());
      if (token === undefined || Buffer.from(token, "base64").toString() !== expected) {
        socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      echo(socket);
    };
    socket.on("data", onData);
  };
  const server = tlsOptions === undefined ? net.createServer(handle) : tls.createServer(tlsOptions, handle);
  return listenFake(server, record);
}

/**
 * Open a SOCKS5 request through `port` and return the reply code. On success
 * the socket is a tunnel; it is destroyed otherwise.
 */
export async function socksRequest(
  port: number,
  command: number,
  host: string,
  targetPort: number,
): Promise<{ reply: number; socket: net.Socket; read: (count: number) => Promise<Buffer> }> {
  const socket = net.connect({ host: "127.0.0.1", port });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const read = socketReader(socket);
  socket.write(Buffer.from([5, 1, 0]));
  await read(2);
  const name = Buffer.from(host);
  const portBytes = Buffer.alloc(2);
  portBytes.writeUInt16BE(targetPort, 0);
  socket.write(Buffer.concat([Buffer.from([5, command, 0, 3, name.length]), name, portBytes]));
  const [, reply = -1] = await read(10);
  if (reply !== 0) socket.destroy();
  return { reply, socket, read };
}
