// The session supervisor owns both ends. Only the native socket is mounted
// inside the browser sandbox. Never interpret a native reply as a command.
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { once } from "node:events";

async function listen(file, accept) {
  const server = net.createServer(accept);
  server.listen(file);
  await once(server, "listening");
  fs.chmodSync(file, 0o600);
}

// Mirror checkHumanLeaseBusy. A stale writable VNC server still blocks
// access until the watchdog removes it. Never follow a replaced lease file.
function busy(lease, sessionId, readProcStat) {
  if (lease.sessionId !== sessionId || typeof lease.leaseId !== "string") return true;
  if (!Number.isSafeInteger(lease.ownerPid) || lease.ownerPid <= 0 ||
      !Number.isFinite(Date.parse(lease.expiresAt))) return true;
  if (lease.reservationOnly === true) return false;
  if (lease.vncPending || lease.vncPid !== undefined) return true;
  if (Date.now() > Date.parse(lease.expiresAt)) return false;
  const stat = readProcStat(lease.ownerPid);
  if (stat) return stat.state !== "Z" && (lease.ownerStartTicks === undefined || lease.ownerStartTicks === stat.startTicks);
  try { process.kill(lease.ownerPid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

export async function serve(tmp, readProcStat) {
  let native;
  let ready = false;
  let next = 0;
  const pending = new Map();
  const session = path.dirname(fs.realpathSync(tmp));
  function blocked() {
    try {
      const file = path.join(session, "human.lease.json");
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return false;
      if (!stat.isFile() || stat.size > 16384) return true;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const opened = fs.fstatSync(fd);
        if (opened.ino !== stat.ino || opened.dev !== stat.dev) return true;
        return busy(JSON.parse(fs.readFileSync(fd, "utf8")), path.basename(session), readProcStat);
      } finally { fs.closeSync(fd); }
    } catch { return true; }
  }
  function send(value) {
    const body = Buffer.from(JSON.stringify(value));
    if (body.length > 921600) throw new Error("Page request too large");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length);
    native.write(Buffer.concat([header, body]));
  }
  function control(active, id = 0) {
    send({ id, method: "human.control", params: { active } });
  }
  const observer = fs.watch(session, (_, name) => {
    if (name === "human.lease.json" && ready && !blocked()) control(false);
  });
  observer.unref();
  await listen(path.join(tmp, "bridge/native.sock"), (socket) => {
    if (native) return socket.destroy();
    native = socket;
    let data = Buffer.alloc(0);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      ready = false;
      native = undefined;
      for (const client of pending.values()) client.destroy();
      pending.clear();
    });
    socket.on("data", (chunk) => {
      data = Buffer.concat([data, chunk]);
      while (data.length >= 4) {
        const length = data.readUInt32LE();
        if (!length || length > 8 * 1024 * 1024) return socket.destroy();
        if (data.length < 4 + length) break;
        try {
          const reply = JSON.parse(data.toString("utf8", 4, length + 4));
          data = data.subarray(length + 4);
          if (reply.hello === 1) { ready = true; control(blocked()); continue; }
          const client = pending.get(reply.id);
          if (client) {
            pending.delete(reply.id);
            client.end(reply.paused === true ? '{"paused":true}' : JSON.stringify(reply));
          }
        } catch { return socket.destroy(); }
      }
    });
  });
  await listen(path.join(tmp, "page.sock"), (client) => {
    const id = ++next;
    let data = "";
    client.setEncoding("utf8").setTimeout(26000, () => client.destroy());
    client.on("error", () => client.destroy());
    client.on("close", () => pending.delete(id));
    client.on("data", (part) => {
      data += part;
      if (data.length > 921600) return client.destroy();
      if (!data.endsWith("\n")) return;
      client.pause();
      if (blocked()) {
        if (data !== '{"method":"human.pause"}\n') return client.end('{"error":"Human control is active"}');
        if (!ready || !native) return client.end('{"paused":true}');
        pending.set(id, client);
        control(true, id);
        return;
      }
      if (!ready || !native) return client.end('{"error":"Extension unavailable"}');
      if (pending.size >= 32) return client.end('{"error":"Extension busy"}');
      try {
        const { method, params } = JSON.parse(data);
        if (typeof method !== "string" || method.startsWith("human.")) return client.destroy();
        pending.set(id, client);
        control(false);
        send({ id, method, params });
      } catch { client.destroy(); }
    });
  });
}
