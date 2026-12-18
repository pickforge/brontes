// @ts-check
/**
 * Per-session proxy egress bridge (#631). A proxy-egress browser runs in a
 * loopback-only sandbox whose one TCP port, 127.0.0.1:1080, `pasta` splices
 * to this bridge on host loopback. The bridge serves SOCKS5 to the sandbox and
 * dials the session's upstream proxy (SOCKS5, HTTP CONNECT, or HTTPS CONNECT).
 *
 * - SOCKS5 server: no-auth method and CONNECT only. BIND and UDP ASSOCIATE are
 *   refused, so QUIC and WebRTC UDP fail closed. Domain targets are forwarded
 *   unresolved, so DNS happens at the upstream proxy.
 * - Credentials come from a private auth file whose path is the only thing on
 *   argv. They stay in this process's memory and never reach a log line, the
 *   ready file, or an error.
 * - Fail closed: an upstream failure becomes a SOCKS5 failure reply. There is
 *   no direct fallback.
 * - Only peers owned by this user may connect. Same-user processes can read
 *   the auth file anyway, so other users are the boundary that matters.
 * - The bridge exits on its own once the owner process recorded in the owner
 *   file is gone, so it never outlives its session.
 * - Guard mode runs a sandbox command and kills its whole process group once
 *   the bridge is gone, so `pasta` never keeps forwarding to a freed port.
 *
 * This file runs as plain JavaScript under Node: the browser package starts it
 * from source in tests, and the CLI build copies it next to its bundle.
 *
 * argv: <ready file> <owner file> <scheme> <host> <port> [auth file]
 *   or: guard <bridge pid> <bridge start ticks> -- <command> [args...]
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

export const HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_HANDSHAKE_BYTES = 16 * 1024;
const MAX_CONNECTIONS = 512;
const OWNER_POLL_MS = 500;
/** How often a guard checks the bridge. Bounds the window after a bridge death. */
export const BRIDGE_POLL_MS = 200;
const CLOSE_GRACE_MS = 10_000;
const REFUSE_GRACE_MS = 1_000;
const PEER_TABLE_BATCH_MS = 2;
const MAX_CREDENTIAL_BYTES = 255;
const MAX_AUTH_FILE_BYTES = 64 * 1024;
const SOCKS_VERSION = 5;
const DOMAIN_PATTERN = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]{0,252})$/;
/** RFC 2606 reserves `.invalid`, so the preflight target never resolves anywhere. */
const PREFLIGHT_DOMAIN = "preflight.invalid";

/** SOCKS5 reply codes (RFC 1928 section 6). */
export const REPLY = Object.freeze({
  ok: 0,
  general: 1,
  notAllowed: 2,
  networkUnreachable: 3,
  hostUnreachable: 4,
  refused: 5,
  ttlExpired: 6,
  commandNotSupported: 7,
  addressNotSupported: 8,
});
/** Close without a SOCKS5 reply (the peer did not speak SOCKS5). */
const NO_REPLY = -1;

/**
 * @typedef {object} Credentials
 * @property {string} username
 * @property {string} password
 */
/**
 * @typedef {object} Upstream
 * @property {"http" | "https" | "socks5"} scheme
 * @property {string} host
 * @property {number} port
 * @property {Credentials} [credentials]
 * @property {tls.ConnectionOptions} [tls] Extra TLS options, such as a test CA.
 */
/**
 * @typedef {object} Target
 * @property {number} atyp SOCKS5 address type: 1 IPv4, 3 domain, 4 IPv6.
 * @property {Buffer} raw The SOCKS5 address field (with the length byte for domains).
 * @property {string} host
 * @property {number} port
 */
/** @typedef {(message: string) => void} Log */

export class BridgeError extends Error {
  /**
   * @param {string} message A short reason that never holds a credential.
   * @param {number} reply The SOCKS5 reply code, or -1 for none.
   * @param {number} [status] The upstream HTTP status, when there was one.
   */
  constructor(message, reply, status) {
    super(message);
    this.reply = reply;
    this.status = status;
  }
}

/** @param {unknown} error */
function toBridgeError(error) {
  if (error instanceof BridgeError) return error;
  return new BridgeError("internal bridge error", REPLY.general);
}

/**
 * Buffered handshake reader with a size cap. The read that a caller marks as
 * last ends the handshake: the reader pauses the socket and lifts the cap, and
 * `detach` hands back any payload that arrived with the handshake. A failure
 * pauses the socket and drops its buffer, so a peer cannot grow it.
 *
 * @param {net.Socket} socket
 */
export function createReader(socket) {
  let buffered = Buffer.alloc(0);
  let finished = false;
  /** @type {{ need: (buf: Buffer) => number, last: boolean, resolve: (out: Buffer) => void, reject: (error: Error) => void } | undefined} */
  let waiter;
  /** @type {Error | undefined} */
  let failure;
  /** @param {Error} error */
  const fail = (error) => {
    failure ??= error;
    buffered = Buffer.alloc(0);
    socket.pause();
    const current = waiter;
    waiter = undefined;
    current?.reject(failure);
  };
  const pump = () => {
    if (waiter === undefined) return;
    const count = waiter.need(buffered);
    if (count < 0) return;
    // A complete handshake message, such as CONNECT response headers, must
    // fit the cap too. Payload after it does not count.
    if (count > MAX_HANDSHAKE_BYTES) {
      fail(new BridgeError("handshake exceeded the size limit", REPLY.general));
      return;
    }
    const current = waiter;
    waiter = undefined;
    const out = buffered.subarray(0, count);
    buffered = buffered.subarray(count);
    if (current.last) {
      finished = true;
      socket.pause();
    }
    current.resolve(out);
  };
  // The cap counts bytes a pending handshake read still waits on, so a reply
  // that arrives with early payload does not trip it before the next read.
  const enforceCap = () => {
    if (!finished && waiter !== undefined && buffered.length > MAX_HANDSHAKE_BYTES) {
      fail(new BridgeError("handshake exceeded the size limit", REPLY.general));
    }
  };
  /** @param {Buffer} chunk */
  const onData = (chunk) => {
    if (failure !== undefined) return;
    buffered = Buffer.concat([buffered, chunk]);
    pump();
    enforceCap();
  };
  const onClose = () => fail(new BridgeError("peer closed the connection during the handshake", REPLY.general));
  const detach = () => {
    socket.pause();
    socket.off("data", onData);
    socket.off("end", onClose);
    socket.off("close", onClose);
    socket.off("error", onClose);
    const rest = buffered;
    buffered = Buffer.alloc(0);
    return rest;
  };
  socket.on("data", onData);
  socket.on("end", onClose);
  socket.on("close", onClose);
  socket.on("error", onClose);
  // A socket that closed before the reader existed never emits again.
  if (socket.destroyed) onClose();
  /**
   * @param {(buf: Buffer) => number} need Bytes to consume, or -1 for more.
   * @param {boolean} last Whether this read ends the handshake.
   * @returns {Promise<Buffer>}
   */
  const take = (need, last) =>
    failure === undefined
      ? new Promise((resolve, reject) => {
          waiter = { need, last, resolve, reject };
          pump();
          enforceCap();
        })
      : Promise.reject(failure);
  return {
    /** @param {number} count @param {boolean} [last] */
    read: (count, last = false) => take((buf) => (buf.length >= count ? count : -1), last),
    /** @param {boolean} [last] */
    readHeaders: (last = false) =>
      take((buf) => {
        const end = buf.indexOf("\r\n\r\n");
        return end < 0 ? -1 : end + 4;
      }, last),
    detach,
  };
}

/** @typedef {ReturnType<typeof createReader>} Reader */

/**
 * Run `work` and destroy `sockets` if it outlives `timeoutMs`. Every await in
 * `work` settles when its socket closes, so the timeout always ends it.
 *
 * @template T
 * @param {net.Socket[]} sockets Filled in by `work` as it opens sockets.
 * @param {number} timeoutMs
 * @param {string} label What timed out, for the error.
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withDeadline(sockets, timeoutMs, label, work) {
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    for (const socket of sockets) socket.destroy();
  }, timeoutMs);
  try {
    return await work();
  } catch (error) {
    if (timedOut) throw new BridgeError(`${label} timed out after ${timeoutMs}ms`, REPLY.ttlExpired);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** @param {Buffer} bytes */
function formatIpv6(bytes) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
  return groups.join(":");
}

/**
 * @param {Reader} reader
 * @param {number} atyp
 * @returns {Promise<Omit<Target, "port">>}
 */
async function readSocksAddress(reader, atyp) {
  if (atyp === 1) {
    const raw = await reader.read(4);
    return { atyp, raw, host: [...raw].join(".") };
  }
  if (atyp === 4) {
    const raw = await reader.read(16);
    return { atyp, raw, host: formatIpv6(raw) };
  }
  if (atyp !== 3) throw new BridgeError("unsupported address type", REPLY.addressNotSupported);
  const length = (await reader.read(1))[0] ?? 0;
  const name = await reader.read(length);
  const host = name.toString("latin1");
  // The name ends up in an HTTP request line, so allow hostname bytes only.
  if (!DOMAIN_PATTERN.test(host)) throw new BridgeError("invalid domain name", REPLY.addressNotSupported);
  return { atyp, raw: Buffer.concat([Buffer.from([length]), name]), host };
}

/**
 * @param {string} host
 * @param {number} port
 * @returns {Target}
 */
function domainTarget(host, port) {
  const name = Buffer.from(host, "latin1");
  return { atyp: 3, raw: Buffer.concat([Buffer.from([name.length]), name]), host, port };
}

/** @param {number} code */
function replyBuffer(code) {
  return Buffer.from([SOCKS_VERSION, code, 0, 1, 0, 0, 0, 0, 0, 0]);
}

/**
 * Serve the SOCKS5 greeting and read one CONNECT request.
 *
 * @param {net.Socket} client
 * @param {Reader} reader
 * @returns {Promise<Target>}
 */
async function readClientRequest(client, reader) {
  const [version, count = 0] = await reader.read(2);
  if (version !== SOCKS_VERSION) throw new BridgeError("client did not speak SOCKS5", NO_REPLY);
  const methods = await reader.read(count);
  if (!methods.includes(0)) {
    client.write(Buffer.from([SOCKS_VERSION, 0xff]));
    throw new BridgeError("client offered no supported authentication method", NO_REPLY);
  }
  client.write(Buffer.from([SOCKS_VERSION, 0]));
  const [requestVersion, command, , atyp = 0] = await reader.read(4);
  if (requestVersion !== SOCKS_VERSION) throw new BridgeError("malformed SOCKS5 request", NO_REPLY);
  if (command !== 1) {
    const name = command === 2 ? "BIND" : command === 3 ? "UDP ASSOCIATE" : "unknown command";
    throw new BridgeError(`${name} refused; only CONNECT is allowed`, REPLY.commandNotSupported);
  }
  const address = await readSocksAddress(reader, atyp);
  const port = (await reader.read(2, true)).readUInt16BE(0);
  return { ...address, port };
}

/** @param {NodeJS.ErrnoException} error */
function mapNetworkError(error) {
  const code = error.code ?? "unknown";
  if (code.startsWith("ERR_TLS") || code.includes("CERT") || code === "DEPTH_ZERO_SELF_SIGNED_CERT") {
    return new BridgeError(`upstream proxy TLS verification failed (${code})`, REPLY.general);
  }
  /** @type {Record<string, number>} */
  const replies = {
    ECONNREFUSED: REPLY.refused,
    ENETUNREACH: REPLY.networkUnreachable,
    EHOSTUNREACH: REPLY.hostUnreachable,
    ENOTFOUND: REPLY.hostUnreachable,
    EAI_AGAIN: REPLY.hostUnreachable,
    ETIMEDOUT: REPLY.ttlExpired,
  };
  return new BridgeError(`upstream proxy unreachable (${code})`, replies[code] ?? REPLY.general);
}

/**
 * Open a TCP or verified TLS connection to the upstream proxy.
 *
 * @param {Upstream} upstream
 * @param {net.Socket[]} track Receives the socket at once, for deadlines.
 * @returns {Promise<net.Socket>}
 */
function connectToProxy(upstream, track) {
  return new Promise((resolve, reject) => {
    const secure = upstream.scheme === "https";
    const socket = secure
      ? tls.connect({
          host: upstream.host,
          port: upstream.port,
          ...(net.isIP(upstream.host) === 0 ? { servername: upstream.host } : {}),
          ALPNProtocols: ["http/1.1"],
          ...upstream.tls,
          rejectUnauthorized: true,
        })
      : net.connect({ host: upstream.host, port: upstream.port, allowHalfOpen: true });
    track.push(socket);
    /** @param {Error} error */
    const onError = (error) => {
      socket.destroy();
      reject(mapNetworkError(error));
    };
    // A deadline destroys the socket without an error; only `close` follows.
    const onClose = () => reject(new BridgeError("upstream proxy connection closed before it was ready", REPLY.general));
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.once(secure ? "secureConnect" : "connect", () => {
      socket.off("error", onError);
      socket.off("close", onClose);
      socket.on("error", () => socket.destroy());
      socket.setNoDelay(true);
      resolve(socket);
    });
  });
}

/**
 * SOCKS5 client greeting plus optional RFC 1929 username/password.
 *
 * @param {net.Socket} socket
 * @param {Reader} reader
 * @param {Credentials | undefined} credentials
 */
async function socksUpstreamHandshake(socket, reader, credentials) {
  const wanted = credentials === undefined ? 0 : 2;
  socket.write(Buffer.from([SOCKS_VERSION, 1, wanted]));
  const [version, method] = await reader.read(2);
  if (version !== SOCKS_VERSION) throw new BridgeError("upstream is not a SOCKS5 proxy", REPLY.general);
  if (method !== wanted) {
    throw new BridgeError("upstream SOCKS5 proxy refused the offered authentication method", REPLY.notAllowed);
  }
  if (credentials === undefined) return;
  const user = Buffer.from(credentials.username, "utf8");
  const pass = Buffer.from(credentials.password, "utf8");
  socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
  const [, status] = await reader.read(2);
  if (status !== 0) throw new BridgeError("upstream SOCKS5 proxy rejected the credentials", REPLY.notAllowed);
}

/**
 * @param {net.Socket} socket
 * @param {Reader} reader
 * @param {Target} target
 */
async function socksUpstreamConnect(socket, reader, target) {
  const port = Buffer.alloc(2);
  port.writeUInt16BE(target.port, 0);
  socket.write(Buffer.concat([Buffer.from([SOCKS_VERSION, 1, 0, target.atyp]), target.raw, port]));
  const [version, reply = REPLY.general, , atyp = 0] = await reader.read(4);
  if (version !== SOCKS_VERSION) throw new BridgeError("upstream sent a malformed SOCKS5 reply", REPLY.general);
  if (reply !== REPLY.ok) {
    const code = reply <= REPLY.addressNotSupported ? reply : REPLY.general;
    throw new BridgeError(`upstream SOCKS5 proxy refused the connection (reply ${reply})`, code);
  }
  if (atyp !== 1 && atyp !== 3 && atyp !== 4) {
    throw new BridgeError("upstream SOCKS5 reply has an unknown address type", REPLY.general);
  }
  const addressLength = atyp === 1 ? 4 : atyp === 4 ? 16 : ((await reader.read(1))[0] ?? 0);
  await reader.read(addressLength + 2, true);
}

/** @param {number} status */
function httpStatusError(status) {
  if (status === 407) {
    return new BridgeError("upstream HTTP proxy rejected the credentials (HTTP 407)", REPLY.notAllowed, status);
  }
  /** @type {Record<number, number>} */
  const replies = { 403: REPLY.notAllowed, 502: REPLY.hostUnreachable, 503: REPLY.hostUnreachable, 504: REPLY.ttlExpired };
  return new BridgeError(`upstream HTTP proxy refused CONNECT (HTTP ${status})`, replies[status] ?? REPLY.general, status);
}

/**
 * @param {net.Socket} socket
 * @param {Reader} reader
 * @param {Credentials | undefined} credentials
 * @param {Target} target
 */
async function httpUpstreamConnect(socket, reader, credentials, target) {
  const authority = target.atyp === 4 ? `[${target.host}]:${target.port}` : `${target.host}:${target.port}`;
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
  if (credentials !== undefined) {
    const token = Buffer.from(`${credentials.username}:${credentials.password}`, "utf8").toString("base64");
    lines.push(`Proxy-Authorization: Basic ${token}`);
  }
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  const head = (await reader.readHeaders(true)).toString("latin1");
  const match = /^HTTP\/1\.[01] ([0-9]{3})/.exec(head);
  if (match === null) throw new BridgeError("upstream HTTP proxy sent a malformed response", REPLY.general);
  const status = Number(match[1]);
  if (status < 200 || status > 299) throw httpStatusError(status);
}

/**
 * Open a tunnel to `target` through the upstream proxy.
 *
 * @param {Upstream} upstream
 * @param {Target} target
 * @param {number} [timeoutMs]
 * @returns {Promise<{ socket: net.Socket, leftover: Buffer }>}
 */
export async function dialUpstream(upstream, target, timeoutMs = HANDSHAKE_TIMEOUT_MS) {
  /** @type {net.Socket[]} */
  const track = [];
  try {
    return await withDeadline(track, timeoutMs, "upstream proxy handshake", async () => {
      const socket = await connectToProxy(upstream, track);
      const reader = createReader(socket);
      if (upstream.scheme === "socks5") {
        await socksUpstreamHandshake(socket, reader, upstream.credentials);
        await socksUpstreamConnect(socket, reader, target);
      } else {
        await httpUpstreamConnect(socket, reader, upstream.credentials, target);
      }
      return { socket, leftover: reader.detach() };
    });
  } catch (error) {
    for (const socket of track) socket.destroy();
    throw toBridgeError(error);
  }
}

/**
 * HTTP statuses a working proxy gives for CONNECT to the unresolvable
 * preflight name after it accepted the credentials: success, or a gateway
 * error because the name does not resolve (tinyproxy answers 500 there). Any
 * other status (400, 404, 405,
 * 501, ...) means the endpoint is not a working HTTP proxy. 407 is a
 * credential failure.
 */
const PREFLIGHT_REACHABLE_STATUSES = new Set([500, 502, 503, 504]);

/**
 * @param {unknown} error
 * @returns {unknown} The error to throw, or undefined when the proxy works.
 */
function httpPreflightFailure(error) {
  if (!(error instanceof BridgeError) || error.status === undefined || error.status === 407) return error;
  if (PREFLIGHT_REACHABLE_STATUSES.has(error.status)) return undefined;
  return new BridgeError(
    `upstream did not answer CONNECT like an HTTP proxy (HTTP ${error.status})`,
    REPLY.general,
    error.status,
  );
}

/**
 * Prove the upstream proxy is reachable and accepts the credentials. SOCKS5
 * completes the greeting and authentication. HTTP(S) sends CONNECT to a
 * reserved `.invalid` name, so no third party is contacted; see
 * `PREFLIGHT_REACHABLE_STATUSES` for the statuses that pass.
 *
 * @param {Upstream} upstream
 * @param {number} [timeoutMs]
 */
export async function preflightUpstream(upstream, timeoutMs = HANDSHAKE_TIMEOUT_MS) {
  /** @type {net.Socket[]} */
  const track = [];
  try {
    await withDeadline(track, timeoutMs, "upstream proxy preflight", async () => {
      const socket = await connectToProxy(upstream, track);
      const reader = createReader(socket);
      if (upstream.scheme === "socks5") {
        await socksUpstreamHandshake(socket, reader, upstream.credentials);
        return;
      }
      try {
        await httpUpstreamConnect(socket, reader, upstream.credentials, domainTarget(PREFLIGHT_DOMAIN, 443));
      } catch (error) {
        const failure = httpPreflightFailure(error);
        if (failure !== undefined) throw failure;
      }
    });
  } catch (error) {
    throw toBridgeError(error);
  } finally {
    for (const socket of track) socket.destroy();
  }
}

/**
 * Pipe two sockets both ways after a handshake, flushing early bytes first.
 * Both sides allow half-open, so one direction ending does not cut the other.
 *
 * @param {net.Socket} client
 * @param {Buffer} clientLeftover
 * @param {net.Socket} upstream
 * @param {Buffer} upstreamLeftover
 */
function relay(client, clientLeftover, upstream, upstreamLeftover) {
  if (clientLeftover.length > 0) upstream.write(clientLeftover);
  if (upstreamLeftover.length > 0) client.write(upstreamLeftover);
  /** @type {NodeJS.Timeout[]} */
  const timers = [];
  let closed = 0;
  const destroyBoth = () => {
    client.destroy();
    upstream.destroy();
  };
  /** @param {net.Socket} other */
  const onClose = (other) => () => {
    closed += 1;
    if (closed === 2) {
      for (const timer of timers) clearTimeout(timer);
      return;
    }
    other.end();
    timers.push(setTimeout(() => other.destroy(), CLOSE_GRACE_MS).unref());
  };
  client.on("error", destroyBoth);
  upstream.on("error", destroyBoth);
  client.once("close", onClose(upstream));
  upstream.once("close", onClose(client));
  client.pipe(upstream);
  upstream.pipe(client);
}

/**
 * Answer a refused client and close it. The reader is detached first, so the
 * client cannot grow a buffer, and the socket is destroyed once the reply
 * flushes or after a short grace.
 *
 * @param {net.Socket} client
 * @param {Reader} reader
 * @param {unknown} error
 * @param {Log} log
 */
function refuse(client, reader, error, log) {
  reader.detach();
  const failure = toBridgeError(error);
  log(`connection refused: ${failure.message}`);
  if (failure.reply === NO_REPLY || client.destroyed) {
    client.destroy();
    return;
  }
  const grace = setTimeout(() => client.destroy(), REFUSE_GRACE_MS).unref();
  client.end(replyBuffer(failure.reply), () => {
    clearTimeout(grace);
    client.destroy();
  });
}

/**
 * @param {net.Socket} client
 * @param {Upstream} upstream
 * @param {Log} log
 */
async function handleClient(client, upstream, log) {
  const reader = createReader(client);
  let target;
  let dialed;
  try {
    target = await withDeadline([client], HANDSHAKE_TIMEOUT_MS, "client handshake", () =>
      readClientRequest(client, reader),
    );
    dialed = await dialUpstream(upstream, target);
  } catch (error) {
    refuse(client, reader, error, log);
    return;
  }
  if (client.destroyed) {
    dialed.socket.destroy();
    return;
  }
  const leftover = reader.detach();
  client.write(replyBuffer(REPLY.ok));
  relay(client, leftover, dialed.socket, dialed.leftover);
}

/** @param {string} address An IPv4 address. */
function procNetHex(address) {
  const bytes = address.split(".").map((part) => Number(part));
  if (os.endianness() === "LE") bytes.reverse();
  return bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
}

/** @param {string} address @param {number} port */
function procNetEndpoint(address, port) {
  return `${procNetHex(address)}:${port.toString(16).toUpperCase().padStart(4, "0")}`;
}

/**
 * The `uid` column of the `/proc/net/tcp` row for `local` -> `remote`, found
 * by substring before any split.
 *
 * @param {string} table
 * @param {string} local
 * @param {string} remote
 */
function procNetUid(table, local, remote) {
  const at = table.indexOf(` ${local} ${remote} `);
  if (at < 0) return undefined;
  const end = table.indexOf("\n", at);
  const fields = table.slice(at, end < 0 ? undefined : end).trim().split(/\s+/);
  return Number(fields[6]);
}

/**
 * A checker for whether the peer of an accepted IPv4 loopback socket belongs
 * to this user, by its row in `/proc/net/tcp`. Unknown peers are refused.
 * Checks that arrive together share one table read. The read starts after
 * every waiting socket was accepted, so each socket's row is in it.
 *
 * @param {(file: string) => Promise<string>} [readTable]
 * @returns {(socket: net.Socket) => Promise<boolean>}
 */
export function createPeerChecker(readTable = (file) => fs.promises.readFile(file, "utf8")) {
  /** @type {Promise<string | undefined> | undefined} */
  let batch;
  const nextTable = () => {
    batch ??= new Promise((resolve) => {
      setTimeout(() => {
        batch = undefined;
        readTable("/proc/net/tcp").then(resolve, () => resolve(undefined));
      }, PEER_TABLE_BATCH_MS);
    });
    return batch;
  };
  return async (socket) => {
    const uid = process.getuid?.();
    const { remoteAddress, remotePort, localAddress, localPort } = socket;
    if (uid === undefined || remotePort === undefined || localPort === undefined) return false;
    if (!net.isIPv4(remoteAddress ?? "") || !net.isIPv4(localAddress ?? "")) return false;
    const table = await nextTable();
    if (table === undefined) return false;
    const peer = procNetEndpoint(/** @type {string} */ (remoteAddress), remotePort);
    const self = procNetEndpoint(/** @type {string} */ (localAddress), localPort);
    return procNetUid(table, peer, self) === uid;
  };
}

/**
 * The SOCKS5 server the sandbox reaches through `pasta`.
 *
 * @param {Upstream} upstream
 * @param {Log} log
 * @param {{ checkPeer?: (socket: net.Socket) => Promise<boolean> }} [options]
 */
export function createBridgeServer(upstream, log, options = {}) {
  const checkPeer = options.checkPeer ?? createPeerChecker();
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    client.on("error", () => client.destroy());
    client.setNoDelay(true);
    void checkPeer(client).then(
      (allowed) => {
        // The client may have reset while the check ran.
        if (client.destroyed) return undefined;
        if (allowed) return handleClient(client, upstream, log);
        log("connection refused: peer is not owned by this user");
        client.destroy();
        return undefined;
      },
      () => client.destroy(),
    );
  });
  server.maxConnections = MAX_CONNECTIONS;
  return server;
}

/**
 * Parse auth file text: exactly one `user:password` line. Errors never hold
 * any part of the text.
 *
 * @param {string} content
 * @returns {Credentials}
 */
export function parseCredentials(content) {
  const line = content.replace(/\r?\n$/, "");
  const colon = line.indexOf(":");
  const username = colon > 0 ? line.slice(0, colon) : "";
  const password = colon > 0 ? line.slice(colon + 1) : "";
  const fits = (/** @type {string} */ part) => part !== "" && Buffer.byteLength(part) <= MAX_CREDENTIAL_BYTES;
  if (/[\r\n\0]/.test(line) || !fits(username) || !fits(password)) {
    throw new Error("proxy auth file must hold one line user:password (each 1-255 bytes)");
  }
  return { username, password };
}

/**
 * Read the auth file through one `O_NOFOLLOW` descriptor: a regular file owned
 * by this user with mode 0600 or 0400.
 *
 * @param {string} file
 * @returns {Credentials}
 */
export function readCredentialsFile(file) {
  let fd;
  try {
    // O_NONBLOCK: a FIFO in place of the file cannot block the open.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code ?? "unknown";
    throw new Error(code === "ELOOP" ? "proxy auth file must be a regular file" : `cannot open proxy auth file (${code})`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("proxy auth file must be a regular file");
    const mode = stat.mode & 0o777;
    if (stat.uid !== process.getuid?.() || (mode !== 0o600 && mode !== 0o400)) {
      throw new Error("proxy auth file must be owned by this user with mode 0600 or 0400");
    }
    if (stat.size > MAX_AUTH_FILE_BYTES) throw new Error("proxy auth file is too large");
    return parseCredentials(fs.readFileSync(fd, "utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @param {string} file
 * @returns {{ pid: number, startTicks: number } | undefined}
 */
function readOwner(file) {
  try {
    const owner = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Number.isInteger(owner?.pid) && owner.pid > 0 && Number.isInteger(owner.startTicks)) return owner;
  } catch {
    // A missing or partial owner file means the session is gone.
  }
  return undefined;
}

/** @param {{ pid: number, startTicks: number }} owner */
export function ownerAlive(owner) {
  let stat;
  try {
    stat = fs.readFileSync(`/proc/${owner.pid}/stat`, "utf8");
  } catch {
    return false;
  }
  const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
  return fields[0] !== "Z" && Number(fields[22 - 3]) === owner.startTicks;
}

/**
 * Call `onGone` once the owner recorded in `ownerFile` is no longer alive.
 *
 * @param {string} ownerFile
 * @param {() => void} onGone
 */
export function watchOwner(ownerFile, onGone) {
  const check = () => {
    const owner = readOwner(ownerFile);
    if (owner === undefined || !ownerAlive(owner)) {
      clearInterval(timer);
      onGone();
    }
  };
  const timer = setInterval(check, OWNER_POLL_MS);
  check();
  return () => clearInterval(timer);
}

/**
 * Publish the startup result as a 0600 JSON file, atomically.
 *
 * @param {string} file
 * @param {{ ok: true, port: number } | { ok: false, error: string }} result
 */
function writeReady(file, result) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(result)}\n`, { mode: 0o600, flag: "wx" });
  fs.renameSync(temp, file);
}

/**
 * @param {string[]} argv
 * @returns {{ readyFile: string, ownerFile: string, upstream: Omit<Upstream, "credentials">, authFile?: string }}
 */
function parseArgs(argv) {
  const [readyFile, ownerFile, scheme, host, portText, authFile] = argv;
  const port = Number(portText);
  if (readyFile === undefined || ownerFile === undefined || host === undefined || host === "") {
    throw new Error("usage: egress-bridge-main.js <ready file> <owner file> <scheme> <host> <port> [auth file]");
  }
  if (scheme !== "http" && scheme !== "https" && scheme !== "socks5") throw new Error("unsupported proxy scheme");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid proxy port");
  return { readyFile, ownerFile, upstream: { scheme, host, port }, ...(authFile === undefined ? {} : { authFile }) };
}

/**
 * @param {net.Server} server
 * @returns {Promise<number>}
 */
function listenOnLoopback(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (address === null || typeof address === "string") reject(new Error("bridge has no TCP address"));
      else resolve(address.port);
    });
  });
}

/** @param {string} message */
function log(message) {
  process.stderr.write(`[egress-bridge] ${message}\n`);
}

/** @param {string[]} argv */
async function main(argv) {
  const config = parseArgs(argv);
  watchOwner(config.ownerFile, () => {
    log("session owner is gone; exiting");
    process.exit(0);
  });
  try {
    const credentials = config.authFile === undefined ? undefined : readCredentialsFile(config.authFile);
    const upstream = { ...config.upstream, ...(credentials === undefined ? {} : { credentials }) };
    const server = createBridgeServer(upstream, log);
    const port = await listenOnLoopback(server);
    await preflightUpstream(upstream);
    writeReady(config.readyFile, { ok: true, port });
    log(`ready: ${upstream.scheme} upstream ${credentials === undefined ? "without" : "with"} authentication`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "bridge startup failed";
    log(`startup failed: ${message}`);
    writeReady(config.readyFile, { ok: false, error: message });
    process.exit(1);
  }
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/**
 * Guard mode: run one sandbox command in this process group and kill the
 * whole group once the bridge is gone. Started detached, the guard leads the
 * group, so the kill also reaches `pasta`, `bwrap` and the browser. Group
 * signals from teardown reach the child directly; the guard only waits.
 *
 * @param {string[]} argv `<bridge pid> <bridge start ticks> -- <command> [args...]`
 */
function guard(argv) {
  const [pidText, ticksText, separator, command, ...args] = argv;
  const bridge = { pid: Number(pidText), startTicks: Number(ticksText) };
  const valid = Number.isInteger(bridge.pid) && bridge.pid > 0 && Number.isInteger(bridge.startTicks);
  if (!valid || separator !== "--" || !command) {
    log("usage: egress-bridge-main.js guard <bridge pid> <bridge start ticks> -- <command> [args...]");
    process.exit(127);
  }
  /** @type {import("node:child_process").ChildProcess | undefined} */
  let child;
  const killGroup = () => {
    log("egress bridge is gone; stopping the sandbox");
    try {
      process.kill(-process.pid, "SIGKILL");
    } catch {
      // Not a group leader (only when started by hand): stop the child at least.
      child?.kill("SIGKILL");
      process.exit(1);
    }
  };
  if (!ownerAlive(bridge)) killGroup();
  child = spawn(command, args, { stdio: "inherit", shell: false });
  setInterval(() => {
    if (!ownerAlive(bridge)) killGroup();
  }, BRIDGE_POLL_MS);
  for (const signal of /** @type {const} */ (["SIGTERM", "SIGINT", "SIGHUP"])) process.on(signal, () => {});
  child.once("error", () => process.exit(127));
  child.once("exit", (code, signal) => process.exit(code ?? (signal === null ? 1 : 128)));
}

if (invokedDirectly()) {
  if (process.argv[2] === "guard") {
    guard(process.argv.slice(3));
  } else {
    for (const signal of /** @type {const} */ (["SIGTERM", "SIGINT", "SIGHUP"])) {
      process.on(signal, () => process.exit(0));
    }
    main(process.argv.slice(2)).catch((error) => {
      log(`fatal: ${error instanceof Error ? error.message : "unknown error"}`);
      process.exit(1);
    });
  }
}
