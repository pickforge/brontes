import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as core from "@pickforge/lab-core";

vi.mock("../src/x11-target.js", async (original) => ({
  ...(await original<typeof import("../src/x11-target.js")>()),
  verifyOwnedDisplayTarget: vi.fn(async () => ({ display: ":2992", pid: 1, startTicks: 1 })),
}));
import { verifyOwnedDisplayTarget } from "../src/x11-target.js";
import {
  buildRecordingArgs,
  interruptDesktopRecording,
  startDesktopRecording,
  stopDesktopRecording,
} from "../src/recording.js";

// Writes bytes to the output path. "record" runs until SIGTERM, "fail" exits
// at once, "exit" and "cap" exit on their own after the startup check.
const FAKE_FFMPEG = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const mode = process.env.FAKE_FFMPEG_MODE || "record";
if (mode === "fail") { console.error("x11grab: cannot open display"); process.exit(1); }
const size = mode === "cap" ? Number(args[args.indexOf("-fs") + 1]) : 1024;
fs.writeFileSync(args.at(-1), Buffer.alloc(size, 1));
if (mode === "record") { process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000); }
else setTimeout(() => process.exit(0), 800);
`;

let root: string;
let env: Record<string, string>;
let sessionId: string;

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pickforge-recording-"));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "ffmpeg"), FAKE_FFMPEG, { mode: 0o755 });
  env = { PICKFORGE_HOME: path.join(root, "home"), PICKFORGE_STORAGE_MODE: "project-local", PATH: bin };
  const record = await core.createSession({ type: "desktop", status: "running", projectDir: root,
    desktop: { display: ":2992", xvfbPid: 4_194_313, xvfbStartTimeTicks: 321 } }, env);
  sessionId = record.id;
});

afterEach(async () => {
  await stopDesktopRecording({ sessionId, projectDir: root, env, source: "test" }).catch(() => {});
  vi.mocked(verifyOwnedDisplayTarget).mockClear();
  fs.rmSync(root, { recursive: true, force: true });
});

function recorderPid(): number {
  const state = path.join(core.sessionDataDir(sessionId, env), "recording", "recording.json");
  return (JSON.parse(fs.readFileSync(state, "utf8")) as { pid: number }).pid;
}

async function waitForExit(pid: number): Promise<void> {
  await vi.waitFor(() => expect(core.isPidAlive(pid)).toBe(false), { timeout: 5_000, interval: 50 });
}

const stop = () => stopDesktopRecording({ sessionId, projectDir: root, env, source: "test" });

it("builds capped x11grab argv and refuses a malformed display", () => {
  const args = buildRecordingArgs(":2992", "/tmp/out $(touch x).mp4", 30, 5_000_000);
  expect(args).toEqual(expect.arrayContaining(["x11grab", ":2992", "-t", "30", "-fs", "5000000"]));
  expect(args.at(-1)).toBe("/tmp/out $(touch x).mp4");
  expect(() => buildRecordingArgs("host:0", "/tmp/out.mp4", 30, 1)).toThrow();
});

it("records after the ownership check, links the video in evidence, and refuses a second stop", async () => {
  const started = await startDesktopRecording({ sessionId, env, maxSeconds: 30, maxMiB: 5 });
  expect(started).toMatchObject({ display: ":2992", maxSeconds: 30, maxBytes: 5 * 1024 * 1024 });
  expect(verifyOwnedDisplayTarget).toHaveBeenCalledWith(sessionId, ":2992", env);
  await expect(startDesktopRecording({ sessionId, env })).rejects.toThrow(/already has a recording/);

  const pid = recorderPid();
  const stopped = await stop();
  expect(core.isPidAlive(pid)).toBe(false);
  expect(stopped).toMatchObject({ endedBy: "request", bytes: 1024, warnings: [] });
  expect(fs.statSync(stopped.path).size).toBe(1024);
  const actions = await core.readActions(stopped.runDir);
  expect(actions).toContainEqual(expect.objectContaining({
    tool: "desktop_record_stop", status: "ok", artifacts: [path.relative(stopped.runDir, stopped.path)],
    video: expect.objectContaining({ endedBy: "request", maxSeconds: 30 }),
  }));
  await expect(stop()).rejects.toThrow(/has no recording to stop/);
});

it.each([
  ["missing ffmpeg", () => { env.PATH = path.join(root, "empty"); }, /ffmpeg is missing/],
  ["ffmpeg that exits early", () => { env.FAKE_FFMPEG_MODE = "fail"; }, /ffmpeg exited before recording started: x11grab: cannot open display/],
  ["foreign display", () => { vi.mocked(verifyOwnedDisplayTarget).mockResolvedValueOnce(undefined); }, /Refusing to record :2992/],
])("start refuses a %s and leaves no recording", async (_name, arrange, message) => {
  arrange();
  await expect(startDesktopRecording({ sessionId, env })).rejects.toThrow(message);
  await expect(stop()).rejects.toThrow(/has no recording to stop/);
});

it.each([
  ["cap", "running", "size-cap"],
  ["exit", "running", "exited"],
  ["exit", "stopped", "session-ended"],
] as const)("ffmpeg mode %s with the session %s ends by %s", async (mode, status, endedBy) => {
  env.FAKE_FFMPEG_MODE = mode;
  await startDesktopRecording({ sessionId, env, maxMiB: 1 });
  await waitForExit(recorderPid());
  if (status === "stopped") await core.updateSession(sessionId, { status }, env);
  const stopped = await stop();
  expect(stopped.endedBy).toBe(endedBy);
  expect(stopped.runId).toContain(status === "stopped" ? "desktop-video" : "computer-use");
  expect(stopped.warnings).toHaveLength(endedBy === "exited" ? 1 : 0);
});

it("reports the duration cap from the time ffmpeg last wrote", async () => {
  env.FAKE_FFMPEG_MODE = "exit";
  await startDesktopRecording({ sessionId, env, maxSeconds: 5 });
  await waitForExit(recorderPid());
  const video = path.join(core.sessionDataDir(sessionId, env), "recording", "video.mp4");
  const later = new Date(Date.now() + 5_000);
  fs.utimesSync(video, later, later);
  expect((await stop()).endedBy).toBe("duration-cap");
});

it("an interrupt stops ffmpeg and needs an explicit stop and start", async () => {
  await startDesktopRecording({ sessionId, env });
  const pid = recorderPid();
  expect(await interruptDesktopRecording(sessionId, env, "takeover")).toBe(true);
  expect(core.isPidAlive(pid)).toBe(false);
  expect(await interruptDesktopRecording(sessionId, env, "takeover")).toBe(false);
  await expect(startDesktopRecording({ sessionId, env })).rejects.toThrow(/already has a recording/);
  expect((await stop()).endedBy).toBe("takeover");
  await startDesktopRecording({ sessionId, env });
});

it("stores the video in a one-shot run when evidence is off", async () => {
  fs.mkdirSync(path.join(root, ".picklab"), { recursive: true });
  fs.writeFileSync(path.join(root, ".picklab", "config.json"), JSON.stringify({ evidence: { enabled: false } }));
  await startDesktopRecording({ sessionId, env });
  const stopped = await stop();
  const manifest = JSON.parse(fs.readFileSync(path.join(stopped.runDir, "manifest.json"), "utf8")) as core.RunManifest;
  expect(manifest).toMatchObject({ slug: "desktop-video", status: "completed" });
  expect(manifest.artifacts).toEqual([expect.objectContaining({ type: "other", path: path.relative(stopped.runDir, stopped.path) })]);
});
