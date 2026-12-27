import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

export type FakeAnswer = Record<string, unknown> | { error: Record<string, unknown> } | "drop" | "hang";
type Message = Record<string, any>;

export interface FakePhone {
  port: number;
  fingerprint: string;
  /** Every line received, in order. */
  lines: string[];
  /** The requests, without the first line of each connection. */
  requests: Message[];
  /** Answers by operation, for a test to replace. The first line of a connection is "token" or "pair". */
  on: Record<string, (request: Message) => FakeAnswer>;
  /** Answers with a new certificate from now on, as a phone after a reset does. */
  useNewCertificate(): void;
  close(): Promise<void>;
}

function makeCertificate(): { key: string; cert: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-phone-cert-"));
  try {
    const [key, cert] = [path.join(dir, "key"), path.join(dir, "cert")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
      "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=Fake phone"], { stdio: "ignore" });
    return { key: fs.readFileSync(key, "utf8"), cert: fs.readFileSync(cert, "utf8") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The phone side of docs/phone-control.md: it knows who has it, and tests replace single answers. */
export async function startFakePhone(): Promise<FakePhone> {
  const identity = makeCertificate();
  const lines: string[] = [];
  const requests: Message[] = [];
  let session: string | null = null;
  const on: FakePhone["on"] = {
    token: () => ({ device: "Pixel Test", app: "0.1.0" }),
    pair: () => ({ device: "Pixel Test", app: "0.1.0", addresses: ["192.168.0.4", "100.64.0.9"] }),
    status: () => ({ allowed: true, locked: false, screenOn: true, carModeUntil: null, session, control: session === null ? "none" : "agent" }),
    take: (request) => {
      session = request.session;
      return {};
    },
    release: (request) => {
      if (request.any === true || request.session === session) session = null;
      return {};
    },
  };
  const answer = (socket: tls.TLSSocket, name: string, message: Message): void => {
    const result = (on[name] ?? (() => ({})))(message);
    if (result === "drop") return void socket.destroy();
    if (result === "hang") return;
    const body = "error" in result ? { ok: false, error: result.error } : { ok: true, data: result };
    socket.write(`${JSON.stringify({ id: message.id, ...body })}\n`);
  };
  const sockets = new Set<tls.TLSSocket>();
  const server = tls.createServer(identity, (socket) => {
    let text = "";
    let greeted = false;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      text += chunk.toString("utf8");
      const parts = text.split("\n");
      text = parts.pop()!;
      for (const line of parts) {
        lines.push(line);
        const message = JSON.parse(line) as Message;
        if (greeted) requests.push(message);
        answer(socket, greeted ? message.op : "pair" in message ? "pair" : "token", message);
        greeted = true;
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    fingerprint: createHash("sha256").update(new X509Certificate(identity.cert).raw).digest("hex"),
    lines,
    requests,
    on,
    useNewCertificate: () => server.setSecureContext(makeCertificate()),
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

export const PHONE_TOKEN = "ab".repeat(32);

/** Writes the pairing a real `phone pair` leaves behind. */
export function writePairing(home: string, phone: Pick<FakePhone, "port" | "fingerprint">): string {
  const file = path.join(home, "phone.json");
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    device: "Pixel Test", address: `127.0.0.1:${phone.port}`, fingerprint: phone.fingerprint, token: PHONE_TOKEN,
  }), { mode: 0o600 });
  return file;
}
