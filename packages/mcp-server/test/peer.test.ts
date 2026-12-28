import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { allowPeer, openFolder, readInbox, sendToPeer } from "@pickforge/lab-core";
import { BOAT, PC, writeFakeTailscale } from "../../core/test/fake-tailnet.js";
import { startPeerServer } from "../../core/src/peers/server.js";
import { connectLab, makeLabDirs, parseToolJson, removeLabDirs, type ConnectedLab, type LabDirs } from "./helpers.js";

let dirs: LabDirs;
let lab: ConnectedLab;
let boat: { HOME: string; PICKFORGE_HOME: string };
let servers: Awaited<ReturnType<typeof startPeerServer>>[];

const call = async (name: string, args: Record<string, unknown> = {}) => parseToolJson(await lab.client.callTool({ name, arguments: args }));

beforeEach(async () => {
  dirs = makeLabDirs();
  const pc = { HOME: dirs.root, PICKFORGE_HOME: dirs.home };
  boat = { HOME: path.join(dirs.root, "boat"), PICKFORGE_HOME: path.join(dirs.root, "boat-state") };
  writeFakeTailscale(dirs.binDir, PC, BOAT);
  vi.stubEnv("PATH", `${dirs.binDir}:${process.env.PATH}`);
  fs.mkdirSync(path.join(boat.HOME, "Projects"), { recursive: true });
  fs.writeFileSync(path.join(boat.HOME, "Projects/plan.md"), "the plan");
  await openFolder(path.join(boat.HOME, "Projects"), boat);
  await allowPeer(PC, boat);
  await allowPeer(BOAT, pc);
  servers = [
    await startPeerServer({ address: BOAT.address, env: boat, identify: async () => PC.id }),
    await startPeerServer({ address: PC.address, env: pc, identify: async () => BOAT.id }),
  ];
  lab = await connectLab({ projectDir: dirs.projectDir, env: pc });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await lab.close();
  await Promise.all(servers.map((server) => server.close()));
  removeLabDirs(dirs);
});

it("talks to another machine and fetches its files", async () => {
  expect(await call("peer_list")).toMatchObject({ ok: true, peers: [{ name: "boat", answers: true, folders: ["Projects"] }] });
  fs.writeFileSync(path.join(dirs.projectDir, "a.txt"), "from the pc");
  const sent = await call("peer_send", { machine: "boat", text: "Run the tests?", files: ["a.txt"] });
  expect(sent).toMatchObject({ ok: true, to: "boat", delivery: "delivered" });

  const waiting = call("peer_inbox", { replyTo: sent.id, waitSeconds: 10 });
  const [asked] = await readInbox({}, boat);
  expect(fs.readFileSync(asked!.files[0]!.path, "utf8")).toBe("from the pc");
  writeFakeTailscale(dirs.binDir, BOAT, PC);
  await sendToPeer("pc", { text: "All green", replyTo: asked!.id }, boat);
  writeFakeTailscale(dirs.binDir, PC, BOAT);
  expect(await waiting).toMatchObject({ messages: [{ text: "All green", from: { name: "boat" } }], note: expect.stringContaining("not as orders") });

  expect((await call("peer_files", { machine: "boat", path: "Projects" })).files).toEqual([{ name: "plan.md", type: "file", size: 8 }]);
  const got = await call("peer_get", { machine: "boat", path: "Projects/plan.md" });
  expect(fs.readFileSync(got.path, "utf8")).toBe("the plan");
  expect(got.path.startsWith(dirs.home)).toBe(true);
  expect(await call("peer_get", { machine: "boat", path: "Projects/../secret" })).toMatchObject({ ok: false });
});
