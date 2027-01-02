import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  appendAction,
  beginCliEvidenceRun,
  beginCliRun,
  captureRunArtifact,
  createRun,
  createSession,
  destroySessionRecord,
  finalizeCliRunsForSession,
  listRuns,
  pruneFinalizedEvidenceRuns,
  readActions,
  renderRunReport,
  resolveCliRunOwner,
  type EnvLike,
  type EvidenceAction,
} from "../src/index.js";
import type { ReadProcess } from "../src/session-owner.js";

let root: string;
let projectDir: string;
let env: EnvLike;

beforeEach(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pickforge-cli-run-"));
  projectDir = path.join(root, "project");
  await fs.promises.mkdir(projectDir, { recursive: true });
  env = {
    PICKFORGE_HOME: path.join(root, "home"),
    PICKFORGE_STORAGE_MODE: "project-local",
  };
});

afterEach(async () => {
  await fs.promises.rm(root, { recursive: true, force: true });
});

function makeProcessTable(agentPid: number, startTicks: number): ReadProcess {
  return (pid: number) => {
    if (pid === 9000) {
      return { name: "sh", args: ["sh", "-c", "brontes"], ppid: agentPid, startTicks: 100 };
    }
    if (pid === agentPid) {
      return { name: "claude", args: ["claude"], ppid: 100, startTicks };
    }
    if (pid === 100) {
      return { name: "kitty", args: ["kitty"], ppid: 1, startTicks: 1 };
    }
    return undefined;
  };
}

describe("CLI run reuse", () => {
  it("reuses one run for consecutive actions on the same session and keeps each action and screenshot", async () => {
    const ownerEnv: EnvLike = { ...env, T3CODE_THREAD_ID: "thr-owner-a" };
    const t0 = new Date("2027-01-02T10:00:00.000Z");
    const t1 = new Date("2027-01-02T10:02:00.000Z");

    const first = await beginCliRun(
      projectDir,
      { target: { kind: "session", sessionId: "desk-11111111" }, slug: "desktop", now: t0 },
      ownerEnv,
    );
    expect(first.reused).toBe(false);
    expect(first.ephemeral).toBe(false);

    const shot1 = await captureRunArtifact(first.run, "screenshots", "act-1.png", async (p) => {
      await fs.promises.writeFile(p, Buffer.from("png-1"));
    });
    await first.run.addArtifact("screenshot", "act-1.png", shot1);
    const a1: EvidenceAction = {
      actionId: "act-1",
      source: "cli",
      tool: "desktop_screenshot",
      sessionId: "desk-11111111",
      startedAt: t0.toISOString(),
      status: "ok",
      artifacts: ["screenshots/act-1.png"],
    };
    await appendAction(first.run, a1);

    const second = await beginCliRun(
      projectDir,
      { target: { kind: "session", sessionId: "desk-11111111" }, slug: "desktop", now: t1 },
      ownerEnv,
    );
    expect(second.reused).toBe(true);
    expect(second.run.runId).toBe(first.run.runId);

    const shot2 = await captureRunArtifact(second.run, "screenshots", "act-2.png", async (p) => {
      await fs.promises.writeFile(p, Buffer.from("png-2"));
    });
    await second.run.addArtifact("screenshot", "act-2.png", shot2);
    const a2: EvidenceAction = {
      actionId: "act-2",
      source: "cli",
      tool: "desktop_click",
      sessionId: "desk-11111111",
      startedAt: t1.toISOString(),
      status: "ok",
      artifacts: ["screenshots/act-2.png"],
    };
    await appendAction(second.run, a2);

    const runs = await listRuns(projectDir, ownerEnv);
    expect(runs).toHaveLength(1);
    const actions = await readActions(first.run.dir);
    expect(actions).toHaveLength(2);
    expect(fs.readFileSync(shot1, "utf8")).toBe("png-1");
    expect(fs.readFileSync(shot2, "utf8")).toBe("png-2");

    const markdown = renderRunReport(
      await second.run.readManifest(),
      second.run.dir,
      actions,
    ).join("\n");
    expect(markdown).toContain("Step 1: cli / desktop_screenshot");
    expect(markdown).toContain("Step 2: cli / desktop_click");
    expect(markdown).toContain("screenshots/act-1.png");
    expect(markdown).toContain("screenshots/act-2.png");
  });

  it("reuses one run for consecutive session-less android actions on the same serial", async () => {
    const ownerEnv: EnvLike = { ...env, T3CODE_THREAD_ID: "thr-android" };
    const t0 = new Date("2027-01-02T10:00:00.000Z");
    const t1 = new Date("2027-01-02T10:01:00.000Z");

    const first = await beginCliRun(
      projectDir,
      { target: { kind: "android", serial: "emulator-5554" }, now: t0 },
      ownerEnv,
    );
    const second = await beginCliRun(
      projectDir,
      { target: { kind: "android", serial: "emulator-5554" }, now: t1 },
      ownerEnv,
    );
    const otherDevice = await beginCliRun(
      projectDir,
      { target: { kind: "android", serial: "emulator-5556" }, now: t1 },
      ownerEnv,
    );

    expect(second.reused).toBe(true);
    expect(second.run.runId).toBe(first.run.runId);
    expect(otherDevice.reused).toBe(false);
    expect(otherDevice.run.runId).not.toBe(first.run.runId);
  });

  it("never shares a run between two different owners on the same target", async () => {
    const t0 = new Date("2027-01-02T10:00:00.000Z");
    const ownerA: EnvLike = { ...env, T3CODE_THREAD_ID: "thr-agent-alpha" };
    const ownerB: EnvLike = { ...env, T3CODE_THREAD_ID: "thr-agent-beta" };

    const a1 = await beginCliRun(
      projectDir,
      { target: { kind: "session", sessionId: "desk-shared" }, now: t0 },
      ownerA,
    );
    const b1 = await beginCliRun(
      projectDir,
      { target: { kind: "session", sessionId: "desk-shared" }, now: t0 },
      ownerB,
    );
    const a2 = await beginCliRun(
      projectDir,
      { target: { kind: "session", sessionId: "desk-shared" }, now: t0 },
      ownerA,
    );
    const b2 = await beginCliRun(
      projectDir,
      { target: { kind: "session", sessionId: "desk-shared" }, now: t0 },
      ownerB,
    );

    expect(a1.run.runId).not.toBe(b1.run.runId);
    expect(a2.reused).toBe(true);
    expect(a2.run.runId).toBe(a1.run.runId);
    expect(b2.reused).toBe(true);
    expect(b2.run.runId).toBe(b1.run.runId);
  });

  it("never shares a run between two different owning agent processes", async () => {
    const t0 = new Date("2027-01-02T10:00:00.000Z");
    // Use current process PID so identityIsAlive passes, differentiated by startTicks / T3 env absent
    const procEnv: EnvLike = { ...env };
    delete procEnv.T3CODE_THREAD_ID;
    const owner1 = resolveCliRunOwner(procEnv, {
      parentPid: 9000,
      readProcess: makeProcessTable(2001, 500),
    });
    const owner2 = resolveCliRunOwner(procEnv, {
      parentPid: 9000,
      readProcess: makeProcessTable(2002, 500),
    });
    expect(owner1).toBeDefined();
    expect(owner2).toBeDefined();
    expect(owner1!.key).not.toBe(owner2!.key);

    // Unknown owner fails closed and never shares a run
    const unknown1 = await beginCliRun(
      projectDir,
      {
        target: { kind: "android", serial: "emulator-5554" },
        now: t0,
        parentPid: 9000,
        readProcess: () => undefined,
      },
      procEnv,
    );
    const unknown2 = await beginCliRun(
      projectDir,
      {
        target: { kind: "android", serial: "emulator-5554" },
        now: t0,
        parentPid: 9000,
        readProcess: () => undefined,
      },
      procEnv,
    );
    expect(unknown1.ephemeral).toBe(true);
    expect(unknown2.ephemeral).toBe(true);
    expect(unknown1.run.runId).not.toBe(unknown2.run.runId);
  });

  it("rotates and finalizes the previous run once the idle time limit passes", async () => {
    const ownerEnv: EnvLike = { ...env, T3CODE_THREAD_ID: "thr-ttl" };
    const t0 = new Date("2027-01-02T10:00:00.000Z");
    const tWithin = new Date("2027-01-02T10:04:00.000Z");
    const tExpired = new Date("2027-01-02T10:15:00.000Z");

    const first = await beginCliRun(
      projectDir,
      {
        target: { kind: "android", serial: "emulator-5554" },
        now: t0,
        idleTtlMs: 5 * 60 * 1000,
      },
      ownerEnv,
    );
    const second = await beginCliRun(
      projectDir,
      {
        target: { kind: "android", serial: "emulator-5554" },
        now: tWithin,
        idleTtlMs: 5 * 60 * 1000,
      },
      ownerEnv,
    );
    expect(second.reused).toBe(true);
    expect(second.run.runId).toBe(first.run.runId);

    const third = await beginCliRun(
      projectDir,
      {
        target: { kind: "android", serial: "emulator-5554" },
        now: tExpired,
        idleTtlMs: 5 * 60 * 1000,
      },
      ownerEnv,
    );
    expect(third.reused).toBe(false);
    expect(third.run.runId).not.toBe(first.run.runId);
    expect(third.finalizedExpired.map((r) => r.runId)).toEqual([first.run.runId]);
    expect((await first.run.readManifest()).status).toBe("completed");
  });

  it("finalizes session CLI runs on destroySession and protects active CLI runs from pruning", async () => {
    const ownerEnv: EnvLike = { ...env, T3CODE_THREAD_ID: "thr-session" };
    const session = await createSession(
      {
        type: "desktop",
        projectDir,
        status: "running",
        desktop: { display: ":55", homePolicy: "private" },
      },
      ownerEnv,
    );
    const active = await beginCliEvidenceRun(
      projectDir,
      { target: { kind: "session", sessionId: session.id }, slug: "desktop" },
      ownerEnv,
    );

    // Create finalized evidence runs and verify pruning never touches the active CLI run
    for (let i = 0; i < 3; i += 1) {
      const old = await createRun(projectDir, `old-${i}`, { evidence: true }, ownerEnv);
      await old.finish("completed");
    }
    const removed = await pruneFinalizedEvidenceRuns(projectDir, { keep: 1 }, ownerEnv);
    expect(removed).toHaveLength(2);
    expect(fs.existsSync(active.run.dir)).toBe(true);

    // Destroy the session: CLI run is finalized and report.html is written
    await destroySessionRecord(session.id, ownerEnv, "completed");
    expect((await active.run.readManifest()).status).toBe("completed");
    expect(fs.existsSync(path.join(active.run.dir, "report.html"))).toBe(true);

    // Idempotent second finalize returns empty
    expect(await finalizeCliRunsForSession(projectDir, session.id, "completed", ownerEnv)).toEqual([]);
  });

  it("distinguishes two different agents spawned under the same Node parent", () => {
    const procEnv: EnvLike = { ...env };
    delete procEnv.T3CODE_THREAD_ID;
    const sharedTree = (agentName: string, agentPid: number): ReadProcess => (pid: number) => {
      if (pid === 9000) return { name: "sh", args: ["sh", "-c", "brontes"], ppid: agentPid, startTicks: 500 };
      if (pid === agentPid) return { name: agentName, args: [agentName], ppid: 700, startTicks: 400 };
      if (pid === 700) return { name: "node", args: ["node", "launcher.js"], ppid: 100, startTicks: 300 };
      if (pid === 100) return { name: "kitty", args: ["kitty"], ppid: 1, startTicks: 1 };
      return undefined;
    };
    const codex = resolveCliRunOwner(procEnv, { parentPid: 9000, readProcess: sharedTree("codex", 2001) });
    const claude = resolveCliRunOwner(procEnv, { parentPid: 9000, readProcess: sharedTree("claude", 2002) });
    expect(codex).toBeDefined();
    expect(claude).toBeDefined();
    expect(codex!.key).not.toBe(claude!.key);

    // Also distinguish two agents inheriting the same T3CODE_THREAD_ID under a T3 ancestor
    const t3Env: EnvLike = { ...env, T3CODE_THREAD_ID: "thr-shared" };
    const t3Tree = (agentName: string, agentPid: number): ReadProcess => (pid: number) => {
      if (pid === 9000) return { name: "sh", args: ["sh", "-c", "brontes"], ppid: agentPid, startTicks: 500 };
      if (pid === agentPid) return { name: agentName, args: [agentName], ppid: 700, startTicks: 400 };
      if (pid === 700) return { name: "t3-code", args: ["t3-code"], ppid: 100, startTicks: 300 };
      if (pid === 100) return { name: "kitty", args: ["kitty"], ppid: 1, startTicks: 1 };
      return undefined;
    };
    const t3Codex = resolveCliRunOwner(t3Env, { parentPid: 9000, readProcess: t3Tree("codex", 2001) });
    const t3Claude = resolveCliRunOwner(t3Env, { parentPid: 9000, readProcess: t3Tree("claude", 2002) });
    expect(t3Codex!.key).not.toBe(t3Claude!.key);
  });

  it("rejects invalid Android serial characters before creating a run", async () => {
    const ownerEnv: EnvLike = { ...env, T3CODE_THREAD_ID: "thr-serial-check" };
    await expect(
      beginCliRun(projectDir, { target: { kind: "android", serial: "user@secret" } }, ownerEnv),
    ).rejects.toThrow(/Invalid Android target serial/);
    expect(await listRuns(projectDir, ownerEnv)).toHaveLength(0);
  });

  it("refuses a tampered pointer to another run and rotates truncated or opportunistically expired runs", async () => {
    const ownerA: EnvLike = { ...env, T3CODE_THREAD_ID: "thr-owner-a" };
    const ownerB: EnvLike = { ...env, T3CODE_THREAD_ID: "thr-owner-b" };
    const t0 = new Date("2027-01-02T10:00:00.000Z");
    const t1 = new Date("2027-01-02T10:02:00.000Z");
    const tExpired = new Date("2027-01-02T10:30:00.000Z");

    // 1. Foreign run cannot be adopted or finalized via a tampered pointer
    const foreign = await createRun(projectDir, "foreign", { sessionId: "desk-other", evidence: true, now: t0 }, ownerA);
    const a1 = await beginCliRun(projectDir, { target: { kind: "session", sessionId: "desk-a" }, now: t0 }, ownerA);
    const runsDir = path.join(projectDir, ".picklab", "runs");
    const ptrName = fs.readdirSync(runsDir).find((n) => n.startsWith(".active-cli-"))!;
    const ptrPath = path.join(runsDir, ptrName);
    const rawPtr = JSON.parse(fs.readFileSync(ptrPath, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(ptrPath, `${JSON.stringify({ ...rawPtr, runId: foreign.runId })}\n`);
    const a2 = await beginCliRun(projectDir, { target: { kind: "session", sessionId: "desk-a" }, now: t1 }, ownerA);
    expect(a2.reused).toBe(false);
    expect(a2.run.runId).not.toBe(foreign.runId);
    expect((await foreign.readManifest()).status).toBe("running");

    // 2. Truncated run rotates and stamps evidenceTruncated on finalization
    fs.writeFileSync(path.join(a2.run.dir, ".evidence-truncated"), "1\n");
    const a3 = await beginCliRun(projectDir, { target: { kind: "session", sessionId: "desk-a" }, now: t1 }, ownerA);
    expect(a3.reused).toBe(false);
    expect(a3.run.runId).not.toBe(a2.run.runId);
    expect(await a2.run.readManifest()).toMatchObject({ status: "completed", evidenceTruncated: true });

    // 3. Expired session-less run from Owner A is opportunistically finalized when Owner B runs later
    const serialA = await beginCliRun(
      projectDir,
      { target: { kind: "android", serial: "emulator-5554" }, now: t0, idleTtlMs: 60_000 },
      ownerA,
    );
    const serialB = await beginCliRun(
      projectDir,
      { target: { kind: "android", serial: "emulator-5556" }, now: tExpired },
      ownerB,
    );
    expect(serialB.finalizedExpired.map((r) => r.runId)).toContain(serialA.run.runId);
    expect((await serialA.run.readManifest()).status).toBe("completed");
    expect(a1.run.runId).not.toBe(a2.run.runId);
  });
});
