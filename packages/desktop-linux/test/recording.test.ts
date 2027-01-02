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
  // Stop from a subdirectory still uses the session's own evidence run.
  const subdir = path.join(root, "nested");
  fs.mkdirSync(subdir, { recursive: true });
  const stopped = await stopDesktopRecording({ sessionId, projectDir: subdir, env, source: "test" });
  expect(stopped.runDir).toBe((await core.beginEvidenceRun(root, sessionId, { slug: "computer-use" }, env)).run.dir);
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

it("records through a viewer that can draw the cursor, and without one that cannot", async () => {
  const viewer = path.join(root, "bin", "brontes-viewer");
  const install = (help: string) => fs.writeFileSync(viewer, `#!${process.execPath}
if (process.argv[2] === "--help") { console.log(${JSON.stringify(help)}); process.exit(0); }
require("node:fs").writeFileSync(process.argv.at(-1), JSON.stringify([process.env.DISPLAY ?? null, ...process.argv.slice(2)]));
process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);
`, { mode: 0o755 });
  install("usage: --daemon");
  await startDesktopRecording({ sessionId, env });
  expect((await stop()).bytes).toBe(1024);
  install("usage: --daemon --record --display");
  await startDesktopRecording({ sessionId, env: { ...env, DISPLAY: ":2992" }, maxSeconds: 30 });
  const argv = JSON.parse(fs.readFileSync((await stop()).path, "utf8")) as string[];
  expect(argv.slice(0, 11)).toEqual(
    [null, "--record", "--display", ":2992", "--xvfb-pid", "1", "--xvfb-start-ticks", "1", "--fps", "30", "--"]);
  expect(argv).toEqual(expect.arrayContaining(["-t", "30", "-fs"]));
});

it("rejects a malformed session id before it reaches a path", async () => {
  await expect(startDesktopRecording({ sessionId: "../../x", env })).rejects.toThrow(/Invalid session id/);
  await expect(stopDesktopRecording({ sessionId: "../../x", projectDir: root, env, source: "test" })).rejects.toThrow(/Invalid session id/);
});

it.each([
  ["browser", { type: "browser" as const }, /Use browser screenshots/],
  ["writable VNC", { desktop: { display: ":2992", vncControl: true } }, /writable VNC \(--vnc-control\)/],
])("start refuses a %s session", async (_name, overrides, message) => {
  const record = await core.createSession({ type: "desktop", status: "running", projectDir: root,
    desktop: { display: ":2992" }, ...overrides }, env);
  await expect(startDesktopRecording({ sessionId: record.id, env })).rejects.toThrow(message);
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

it("stores the video in a one-shot run with a report when evidence is off", async () => {
  fs.mkdirSync(path.join(root, ".picklab"), { recursive: true });
  fs.writeFileSync(path.join(root, ".picklab", "config.json"), JSON.stringify({ evidence: { enabled: false } }));
  await startDesktopRecording({ sessionId, env });
  const stopped = await stop();
  const relative = path.relative(stopped.runDir, stopped.path);
  const manifest = JSON.parse(fs.readFileSync(path.join(stopped.runDir, "manifest.json"), "utf8")) as core.RunManifest;
  expect(manifest).toMatchObject({ slug: "desktop-video", status: "completed" });
  expect(manifest.artifacts).toContainEqual(expect.objectContaining({ type: "other", path: relative }));
  const report = fs.readFileSync(path.join(stopped.runDir, core.EVIDENCE_REPORT), "utf8");
  expect(report).toContain(`href="${relative}"`);
  expect(report).toContain("stopped on request");
});

it("keeps the recording when storing fails, so a later stop can retry", async () => {
  await startDesktopRecording({ sessionId, env });
  // The second stop reuses the session's evidence run; a read-only videos folder fails the copy.
  const videos = path.join((await stop()).runDir, "videos");
  await startDesktopRecording({ sessionId, env });
  fs.chmodSync(videos, 0o500);
  try {
    await expect(stop()).rejects.toThrow(/it is kept, so stop again to retry/);
  } finally {
    fs.chmodSync(videos, 0o700);
  }
  const retried = await stop();
  expect(retried.endedBy).toBe("request");
  expect(fs.statSync(retried.path).size).toBe(1024);
});

it("saves the recorder before the startup wait, so a takeover then still stops it", async () => {
  const state = path.join(core.sessionDataDir(sessionId, env), "recording", "recording.json");
  const starting = startDesktopRecording({ sessionId, env });
  await vi.waitFor(() => expect(fs.existsSync(state)).toBe(true), { timeout: 2_000, interval: 10 });
  const pid = recorderPid();
  expect(await interruptDesktopRecording(sessionId, env, "takeover")).toBe(true);
  expect(core.isPidAlive(pid)).toBe(false);
  await expect(starting).rejects.toThrow(/ffmpeg exited before recording started/);
});

it("stores a video that would pass the run budget in a one-shot run, with a warning", async () => {
  await startDesktopRecording({ sessionId, env });
  const first = await stop();
  // A sparse file fills the active run to just under its cap.
  const filler = path.join(first.runDir, "logs", "filler.bin");
  fs.writeFileSync(filler, "");
  fs.truncateSync(filler, core.EVIDENCE_MAX_BYTES - 32 * 1024);
  await startDesktopRecording({ sessionId, env });
  const second = await stop();
  expect(second.runId).toContain("desktop-video");
  expect(second.warnings).toEqual([expect.stringMatching(/does not fit the remaining 100 MiB evidence budget/)]);
  expect(await core.readActions(second.runDir)).toContainEqual(expect.objectContaining({ status: "ok", artifacts: [path.relative(second.runDir, second.path)] }));
});

it("fails start clearly and preserves the video when stop lands during the startup check", async () => {
  const dir = path.join(core.sessionDataDir(sessionId, env), "recording");
  const state = path.join(dir, "recording.json");
  const video = path.join(dir, "video.mp4");
  const starting = startDesktopRecording({ sessionId, env });
  await vi.waitFor(() => {
    expect(fs.existsSync(state)).toBe(true);
    expect(fs.existsSync(video) && fs.statSync(video).size > 0).toBe(true);
  }, { timeout: 2_000, interval: 10 });
  const pid = recorderPid();
  const [startResult, stopResult] = await Promise.allSettled([starting, stop()]);
  expect(startResult.status).toBe("rejected");
  expect(startResult.status === "rejected" ? String(startResult.reason) : "").toMatch(/stopped during startup/);
  expect(stopResult.status).toBe("fulfilled");
  if (stopResult.status === "fulfilled") {
    expect(stopResult.value.endedBy).toBe("request");
    expect(fs.statSync(stopResult.value.path).size).toBe(1024);
  }
  expect(core.isPidAlive(pid)).toBe(false);
});

it("republishes the report with the video when teardown finalizes the run mid-stop", async () => {
  await startDesktopRecording({ sessionId, env });
  // Ensure the session's active evidence run already exists before stop and teardown race.
  const { run } = await core.beginEvidenceRun(root, sessionId, { slug: "computer-use" }, env);
  const copyFile = fs.promises.copyFile.bind(fs.promises);
  const copySpy = vi.spyOn(fs.promises, "copyFile").mockImplementationOnce(async (src, dest) => {
    // Teardown finalizes the run and writes its initial report before stop appends the video action.
    await core.destroySessionRecord(sessionId, env);
    expect(fs.readFileSync(path.join(run.dir, core.EVIDENCE_REPORT), "utf8")).not.toContain("videos/");
    return copyFile(src, dest);
  });
  try {
    const stopped = await stop();
    const relative = path.relative(stopped.runDir, stopped.path);
    expect(stopped.runDir).toBe(run.dir);
    const report = fs.readFileSync(path.join(stopped.runDir, core.EVIDENCE_REPORT), "utf8");
    expect(report).toContain(`href="${relative}"`);
    const share = fs.readFileSync(path.join(stopped.runDir, core.EVIDENCE_SHARE_REPORT), "utf8");
    expect(share).not.toContain(`href="${relative}"`);
    expect(share).toContain(`${relative}: Video attachment not embedded in standalone share report`);
  } finally {
    copySpy.mockRestore();
  }
});

it("preserves a restored recording for retry when stop fails during the startup check", async () => {
  const dir = path.join(core.sessionDataDir(sessionId, env), "recording");
  const state = path.join(dir, "recording.json");
  const video = path.join(dir, "video.mp4");
  const starting = startDesktopRecording({ sessionId, env });
  await vi.waitFor(() => {
    expect(fs.existsSync(state)).toBe(true);
    expect(fs.existsSync(video) && fs.statSync(video).size > 0).toBe(true);
  }, { timeout: 2_000, interval: 10 });
  const copySpy = vi.spyOn(fs.promises, "copyFile").mockRejectedValueOnce(new Error("disk full"));
  try {
    const [startResult, stopResult] = await Promise.allSettled([starting, stop()]);
    expect(startResult.status).toBe("rejected");
    expect(startResult.status === "rejected" ? String(startResult.reason) : "").toMatch(/stopped during startup/);
    expect(stopResult.status).toBe("rejected");
    expect(stopResult.status === "rejected" ? String(stopResult.reason) : "").toMatch(/it is kept, so stop again to retry/);
  } finally {
    copySpy.mockRestore();
  }
  const retried = await stop();
  expect(retried.endedBy).toBe("request");
  expect(fs.statSync(retried.path).size).toBe(1024);
});

it("finalizes and publishes a newly created run if the session ends mid-stop", async () => {
  await startDesktopRecording({ sessionId, env });
  const copyFile = fs.promises.copyFile.bind(fs.promises);
  const copySpy = vi.spyOn(fs.promises, "copyFile").mockImplementationOnce(async (src, dest) => {
    // Session ends after stop created a fresh evidence run (no prior run existed).
    await core.destroySessionRecord(sessionId, env, "completed");
    return copyFile(src, dest);
  });
  try {
    const stopped = await stop();
    const manifest = JSON.parse(fs.readFileSync(path.join(stopped.runDir, "manifest.json"), "utf8")) as core.RunManifest;
    expect(manifest.status).toBe("completed");
    const relative = path.relative(stopped.runDir, stopped.path);
    expect(fs.readFileSync(path.join(stopped.runDir, core.EVIDENCE_REPORT), "utf8")).toContain(`href="${relative}"`);
  } finally {
    copySpy.mockRestore();
  }
});
