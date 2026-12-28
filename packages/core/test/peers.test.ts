import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getPeerFile, listPeerFiles, PEER_HEADER, pullMessage, pushMessage } from "../src/peers/client.js";
import { FrameReader, writeFrame, type PeerMessage } from "../src/peers/frame.js";
import { pendingMessages, prepareMessage, queueMessage as enqueue, readInbox, receiveMessage, sweepMail, type OutgoingInput } from "../src/peers/mailbox.js";
import { startPeerServer } from "../src/peers/server.js";
import { describePeers, runPeerService, sendToPeer } from "../src/peers/service.js";
import { allowPeer, closeFolder, denyPeer, openFolder, readPeerConfig, type PeerRef } from "../src/peers/store.js";
import { BOAT, PC, writeFakeTailscale } from "./fake-tailnet.js";

let root: string;
let shared: string;
let pc: { HOME: string; PICKFORGE_HOME: string };
let boat: typeof pc;
let caller: PeerRef | undefined;
let server: Awaited<ReturnType<typeof startPeerServer>>;
let target: typeof BOAT & { port: number };

const write = (file: string, text = "x") => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const queueMessage = async (peer: PeerRef, input: OutgoingInput, env: typeof pc) => enqueue(peer, await prepareMessage(input, env), env);
const machine = (name: string) => ({ HOME: path.join(root, name), PICKFORGE_HOME: path.join(root, name, "state") });

beforeEach(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-peers-")));
  pc = machine("pc");
  boat = machine("boat");
  shared = path.join(boat.HOME, "Projects");
  write(path.join(shared, "site/index.html"), "hello");
  await openFolder(shared, boat);
  await allowPeer(PC, boat);
  await allowPeer(BOAT, pc);
  caller = PC;
  server = await startPeerServer({ address: "127.0.0.1", port: 0, env: boat, identify: async () => caller });
  target = { ...BOAT, address: "127.0.0.1", port: server.port };
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function raw(headers: Record<string, string>): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: server.port, path: "/v1/files", headers }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).once("error", reject);
  });
}

it("answers allowed machines only, and never a web page", async () => {
  expect(await raw({ [PEER_HEADER]: "1" })).toBe(200);
  expect(await raw({})).toBe(403);
  expect(await raw({ [PEER_HEADER]: "1", origin: "https://example.com" })).toBe(403);
  expect(await raw({ [PEER_HEADER]: "1", host: `rebind.example.com:${server.port}` })).toBe(403);
  for (const other of [{ id: "nOther9", name: "pc" }, undefined]) {
    caller = other;
    await expect(listPeerFiles(target)).rejects.toThrow("does not allow this machine");
  }
  caller = PC;
  await denyPeer("pc", boat);
  await expect(getPeerFile(target, "Projects/site/index.html", pc)).rejects.toThrow("does not allow this machine");
});

it("reads open folders and nothing else", async () => {
  const outside = write(path.join(boat.HOME, "private/note.txt"));
  for (const name of [".env", ".env.local", ".ssh/id_ed25519", ".config/app/token", "app.pem", "credentials.json", ".pickforge/a"]) write(path.join(shared, name));
  write(path.join(shared, ".env.example"));
  fs.symlinkSync(outside, path.join(shared, "note.txt"));
  fs.symlinkSync(path.dirname(outside), path.join(shared, "linked"));
  fs.symlinkSync(path.join(shared, ".env"), path.join(shared, "plain.txt"));

  expect(await listPeerFiles(target)).toEqual({ files: [{ name: "Projects", type: "folder" }], truncated: false });
  expect((await listPeerFiles(target, "Projects")).files.map(({ name }) => name).sort()).toEqual([".env.example", "site"]);
  for (const file of [
    "Projects/.env", "Projects/.ssh/id_ed25519", "Projects/.config/app/token", "Projects/app.pem", "Projects/credentials.json", "Projects/note.txt",
    "Projects/linked/note.txt", "Projects/plain.txt", "Projects/../private/note.txt", "private/note.txt", outside, "Projects/site", "Projects/missing",
  ]) await expect(getPeerFile(target, file, pc), file).rejects.toThrow("Not in an open folder");

  const first = await getPeerFile(target, "Projects/site/index.html", pc);
  const second = await getPeerFile(target, "Projects/site/index.html", pc);
  expect(second.path).not.toBe(first.path);
  expect([first, second].map((got) => fs.readFileSync(got.path, "utf8"))).toEqual(["hello", "hello"]);
  await closeFolder("Projects", boat);
  await expect(getPeerFile(target, "Projects/site/index.html", pc)).rejects.toThrow("Not in an open folder");
});

it("keeps the home folder and folders with secrets closed", async () => {
  fs.mkdirSync(path.join(boat.HOME, ".ssh"));
  for (const folder of ["/", root, boat.HOME, path.join(boat.HOME, ".ssh")]) await expect(openFolder(folder, boat), folder).rejects.toThrow();
});

it("sends a message with files once, and hands over what waits", async () => {
  const file = write(path.join(pc.HOME, "report.txt"), "numbers");
  const out = await queueMessage(BOAT, { text: "look", files: [file] }, pc);
  await receiveMessage(PC, new FrameReader(Readable.from(writeFrame(out.message, out.paths))), boat);
  await pushMessage(target, out);
  const [got, ...more] = await readInbox({}, boat);
  expect(more).toEqual([]);
  expect(got).toMatchObject({ text: "look", from: PC, files: [{ name: "report.txt", size: 7 }] });
  expect(fs.readFileSync(got!.files[0]!.path, "utf8")).toBe("numbers");
  expect(await readInbox({}, boat)).toEqual([]);

  const answer = await queueMessage(PC, { text: "fine", replyTo: got!.id }, boat);
  await queueMessage({ id: "nOther9", name: "other" }, { text: "not for the pc" }, boat);
  expect(await pullMessage(target, pc)).toBe(answer.message.id);
  expect(await pullMessage(target, pc)).toBeUndefined();
  for (let round = 0; round < 2; round++) expect(await readInbox({ replyTo: got!.id }, pc)).toMatchObject([{ text: "fine", from: { name: "boat" } }]);
});

it("gives a new message to one reader", async () => {
  for (const text of ["one", "two"]) {
    const { message } = await queueMessage(BOAT, { text }, pc);
    const copies = [0, 1].map(() => receiveMessage(PC, new FrameReader(Readable.from(writeFrame(message, []))), boat));
    await Promise.all(copies);
  }
  const reads = await Promise.all([0, 1, 2, 3].map(() => readInbox({}, boat)));
  expect(reads.flat().map(({ text }) => text).sort()).toEqual(["one", "two"]);
  expect((await readInbox({ all: true }, boat)).map(({ text, read }) => [text, read])).toEqual([["one", true], ["two", true]]);
});

it("passes over a file that does not fit, and says so to the sender", async () => {
  const file = write(path.join(root, "large.bin"), "x".repeat(20_000_000));
  const large = await queueMessage(PC, { files: [file] }, boat);
  const text = await queueMessage(PC, { text: "small" }, boat);
  const upload = await queueMessage(BOAT, { files: [file] }, pc);
  const open = () => process.getActiveResourcesInfo().filter((kind) => kind === "TCPSocketWrap" || kind === "FSReqPromise").length;
  const before = open();
  vi.spyOn(fs.promises, "statfs").mockResolvedValue({ bavail: 0, bsize: 4096 } as fs.StatsFs);
  await expect(pullMessage(target, pc)).rejects.toMatchObject({ id: large.message.id, message: "Not enough free space" });
  expect(await pullMessage(target, pc, { skip: [large.message.id] })).toBe(text.message.id);
  await expect(pushMessage(target, upload)).rejects.toThrow("Not enough free space");
  vi.restoreAllMocks();
  await pushMessage(target, upload);
  vi.spyOn(fs.promises, "statfs").mockResolvedValue({ bavail: 0, bsize: 4096 } as fs.StatsFs);
  await pushMessage(target, upload); // It has this one, so the size does not matter.
  await expect.poll(open).toBeLessThanOrEqual(before); // An answer in the middle of an upload ends the upload.
  expect(await readInbox({}, boat)).toHaveLength(1);
});

it("drops what nobody collected for a week", async () => {
  const old = await queueMessage(BOAT, { text: "old" }, pc);
  await queueMessage(BOAT, { text: "fresh" }, pc);
  write(path.join(old.dir, "message.json"), JSON.stringify({ ...old.message, sentAt: new Date(Date.now() - 8 * 86_400_000).toISOString() }));
  await sweepMail(pc);
  expect(fs.readdirSync(path.dirname(old.dir))).toHaveLength(1);
});

it("follows a machine that was renamed or replaced", async () => {
  caller = { ...PC, name: "pc-new" };
  const { message, paths } = await prepareMessage({ text: "hi" }, pc);
  await pushMessage(target, { message, paths, dir: "" });
  expect(await readInbox({}, boat)).toMatchObject([{ from: { name: "pc-new" } }]);
  await allowPeer({ id: "nOther9", name: "pc-new" }, boat);
  await queueMessage(PC, { text: "waits" }, boat);
  await denyPeer("pc-new", boat, PC.id);
  expect((await readPeerConfig(boat)).allowed.map(({ id }) => id)).toEqual(["nOther9"]);
  expect(await pendingMessages(PC.id, boat)).toEqual([]);
  await expect(listPeerFiles(target)).rejects.toThrow("does not allow this machine");
  await allowPeer({ id: "nOld1", name: "pc" }, boat);
  await allowPeer(PC, boat);
  expect((await readPeerConfig(boat)).allowed.map(({ id }) => id)).toEqual(["nOther9", PC.id]);
});

it("refuses to send keys and logins", async () => {
  const key = write(path.join(pc.HOME, "id_rsa"));
  fs.symlinkSync(key, path.join(pc.HOME, "photo.txt"));
  for (const file of [key, path.join(pc.HOME, "photo.txt"), write(path.join(pc.HOME, ".env")), write(path.join(pc.HOME, ".ssh/config"))]) {
    await expect(queueMessage(BOAT, { files: [file] }, pc), file).rejects.toThrow();
  }
  expect(await pendingMessages(BOAT.id, pc)).toEqual([]);
});

it("sends a received file on from the default state folder", async () => {
  const home = { HOME: boat.HOME };
  const { message, paths } = await prepareMessage({ files: [write(path.join(pc.HOME, "a.txt"))] }, pc);
  await receiveMessage(PC, new FrameReader(Readable.from(writeFrame(message, paths))), home);
  const [got] = await readInbox({}, home);
  expect(got!.files[0]!.path).toContain("/.pickforge/");
  expect((await prepareMessage({ files: [got!.files[0]!.path] }, home)).message.files).toMatchObject([{ name: "a.txt" }]);
  await expect(prepareMessage({ files: [write(path.join(boat.HOME, ".pickforge/lab/phone.json"))] }, home)).rejects.toThrow("stays here");
  const custom = { HOME: pc.HOME, PICKFORGE_HOME: path.join(pc.HOME, "work/state") };
  await expect(prepareMessage({ files: [write(path.join(custom.PICKFORGE_HOME, "phone.json"))] }, custom)).rejects.toThrow("stays here");
  await expect(openFolder(path.join(pc.HOME, "work"), custom)).rejects.toThrow("stays closed");
});

it("leaves nothing behind after a broken transfer", async () => {
  const message = (changes: Partial<PeerMessage["files"][number]> = {}): PeerMessage => ({
    id: randomUUID(), text: "", sentAt: new Date().toISOString(), files: [{ name: "a.txt", size: 5, sha256: createHash("sha256").update("hello").digest("hex"), ...changes }],
  });
  const receive = (sent: PeerMessage, bytes: string) => receiveMessage(PC, new FrameReader(Readable.from([Buffer.from(`${JSON.stringify(sent)}\n${bytes}`)])), boat);
  await expect(receive(message(), "hel")).rejects.toThrow("ended early");
  await expect(receive(message(), "jello")).rejects.toThrow("changed on the way");
  for (const name of ["../a.txt", "a/b", ".bashrc", ""]) await expect(receive(message({ name }), "hello"), name).rejects.toThrow("Not a valid message");
  await expect(receive(message({ size: 2 ** 50 }), "hello")).rejects.toThrow();
  const state = path.join(boat.PICKFORGE_HOME, "peers");
  expect(fs.readdirSync(path.join(state, "incoming"))).toEqual([]);
  expect(fs.existsSync(path.join(state, "received"))).toBe(false);
  expect(await readInbox({}, boat)).toEqual([]);
});

it("keeps a message for a machine that does not answer and delivers it when it does", async () => {
  const bin = path.join(root, "bin");
  writeFakeTailscale(bin, PC, BOAT);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  expect(await sendToPeer("boat", { text: "later" }, pc)).toMatchObject({ to: "boat", delivery: "queued" });
  expect(await describePeers(pc)).toMatchObject({ self: "pc", peers: [{ name: "boat", answers: false, waiting: 1 }], notAllowed: ["phone"] });
  await expect(sendToPeer("phone", { text: "hi" }, pc)).rejects.toThrow("is not allowed here");

  const there = await startPeerServer({ address: BOAT.address, env: boat, identify: async () => PC });
  const stop = new AbortController();
  const waiting = await queueMessage(PC, { text: "from boat" }, boat);
  const service = runPeerService({ env: pc, signal: stop.signal });
  try {
    expect(await readInbox({ waitMs: 8_000 }, boat)).toMatchObject([{ text: "later" }]);
    expect(await readInbox({ waitMs: 8_000 }, pc)).toMatchObject([{ id: waiting.message.id }]);
    expect(await sendToPeer("boat", { text: "now" }, pc)).toMatchObject({ delivery: "delivered" });
    expect((await describePeers(pc)).peers).toMatchObject([{ answers: true, folders: ["Projects"], waiting: 0 }]);
    await denyPeer("pc", boat);
    await expect(sendToPeer("boat", { text: "refused" }, pc)).rejects.toThrow("does not allow this machine");
    expect(await pendingMessages(BOAT.id, pc)).toEqual([]);
  } finally {
    stop.abort();
    await service;
    await there.close();
  }
}, 20_000);
