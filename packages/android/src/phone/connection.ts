import { createHash } from "node:crypto";
import tls from "node:tls";
import { phoneRefusal, PhoneError } from "./errors.js";

export const PHONE_PORT = 47705;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const NEWLINE = 0x0a;
/** The first answer of a connection carries no id. */
const HELLO_ID = 0;

export interface PhoneAddress {
  host: string;
  port: number;
}

export interface PhoneWaitOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

/** No answer arrived, so the phone may or may not have done what was sent. */
export class PhoneConnectionLost extends Error {
  constructor(readonly reason: "dropped" | "timeout" | "aborted") {
    super(`Phone connection ${reason}`);
  }
}

interface Waiter {
  resolve(data: Record<string, unknown>): void;
  reject(error: Error): void;
}

/** One TLS connection. Requests may overlap, because answers are matched by id. */
export class PhoneConnection {
  private readonly waiters = new Map<number, Waiter>();
  private chunks: Buffer[] = [];
  private buffered = 0;
  private lastId = HELLO_ID;

  constructor(private readonly socket: tls.TLSSocket, readonly fingerprint: string) {
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("close", () => {
      for (const waiter of this.waiters.values()) waiter.reject(new PhoneConnectionLost("dropped"));
    });
  }

  hello(body: Record<string, unknown>, opts: PhoneWaitOptions): Promise<Record<string, unknown>> {
    return this.exchange(HELLO_ID, { v: 1, ...body }, opts);
  }

  request(op: string, fields: Record<string, unknown>, opts: PhoneWaitOptions): Promise<Record<string, unknown>> {
    this.lastId += 1;
    return this.exchange(this.lastId, { id: this.lastId, op, ...fields }, opts);
  }

  close(): void {
    this.socket.destroy();
  }

  private exchange(id: number, body: Record<string, unknown>, opts: PhoneWaitOptions): Promise<Record<string, unknown>> {
    const { signal } = opts;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const onAbort = (): void => lose("aborted");
      const timer = setTimeout(() => lose("timeout"), opts.timeoutMs);
      const settle = <T>(finish: (value: T) => void) => (value: T): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.waiters.delete(id);
        finish(value);
      };
      const waiter: Waiter = { resolve: settle(resolve), reject: settle(reject) };
      const lose = (reason: PhoneConnectionLost["reason"]): void => waiter.reject(new PhoneConnectionLost(reason));
      this.waiters.set(id, waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted === true) return lose("aborted");
      if (this.socket.destroyed) return lose("dropped");
      this.socket.write(`${JSON.stringify(body)}\n`);
    });
  }

  private receive(chunk: Buffer): void {
    let rest = chunk;
    for (let end = rest.indexOf(NEWLINE); end !== -1; end = rest.indexOf(NEWLINE)) {
      if (!this.buffer(rest.subarray(0, end))) return;
      const line = Buffer.concat(this.chunks, this.buffered).toString("utf8");
      this.chunks = [];
      this.buffered = 0;
      this.answer(line);
      rest = rest.subarray(end + 1);
    }
    this.buffer(rest);
  }

  private buffer(part: Buffer): boolean {
    this.chunks.push(part);
    this.buffered += part.length;
    if (this.buffered <= MAX_LINE_BYTES) return true;
    this.close();
    return false;
  }

  private answer(line: string): void {
    let message: { id?: unknown; ok?: unknown; data?: unknown; error?: unknown } | null;
    try {
      message = JSON.parse(line);
    } catch {
      return this.close();
    }
    const waiter = this.waiters.get(typeof message?.id === "number" ? message.id : HELLO_ID);
    if (waiter === undefined || message === null) return;
    if (message.ok !== true) return waiter.reject(phoneRefusal(message.error));
    const { data } = message;
    waiter.resolve(typeof data === "object" && data !== null ? data as Record<string, unknown> : {});
  }
}

export interface OpenPhoneOptions extends PhoneWaitOptions {
  address: PhoneAddress;
  /** SHA-256 of the paired certificate. Only pairing itself, over the cable, leaves it out. */
  fingerprint?: string;
}

/** Opens a connection and checks the certificate. Nothing is sent before that check. */
export function openPhone(opts: OpenPhoneOptions): Promise<PhoneConnection> {
  const { signal, address } = opts;
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) return reject(new PhoneConnectionLost("aborted"));
    // The certificate is self-signed. The pinned fingerprint below is what identifies the phone.
    const socket = tls.connect({ ...address, minVersion: "TLSv1.2", rejectUnauthorized: false });
    const fail = (error: Error): void => {
      stopWaiting();
      socket.destroy();
      reject(error);
    };
    const onClose = (): void => fail(new PhoneError("phone_unreachable"));
    const onAbort = (): void => fail(new PhoneConnectionLost("aborted"));
    const timer = setTimeout(onClose, opts.timeoutMs);
    const stopWaiting = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.off("close", onClose);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    // Every error is followed by "close".
    socket.on("error", () => {});
    socket.on("close", onClose);
    socket.once("secureConnect", () => {
      const certificate = socket.getPeerCertificate().raw as Buffer | undefined;
      const fingerprint = certificate === undefined ? "" : createHash("sha256").update(certificate).digest("hex");
      if (fingerprint === "" || (opts.fingerprint !== undefined && opts.fingerprint !== fingerprint)) {
        return fail(new PhoneError("certificate_changed"));
      }
      stopWaiting();
      socket.setNoDelay(true);
      resolve(new PhoneConnection(socket, fingerprint));
    });
  });
}
