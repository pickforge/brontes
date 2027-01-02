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
import {
  hasActiveCliRunForSessionIn,
  isCliRunPointerAlive,
  parseCliRunPointer,
} from "../src/cli-run.js";
import { DirHandle } from "../src/dir-handle.js";
import { readProcessStartTicks } from "../src/proc.js";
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

  it("validates desktop, session and TTL inputs and reuses desktop display runs", async () => {
    const ownerEnv: EnvLike = { ...env, T3CODE_THREAD_ID: "thr-validation" };
    const t0 = new Date("2027-01-02T10:00:00.000Z");

    await expect(
      beginCliRun(projectDir, { target: { kind: "desktop", display: "bad" } }, ownerEnv),
    ).rejects.toThrow(/Invalid desktop target display/);
    await expect(
      beginCliRun(projectDir, { target: { kind: "session", sessionId: "../bad" } }, ownerEnv),
    ).rejects.toThrow(/Invalid session id/);
    await expect(
      beginCliRun(projectDir, { target: { kind: "desktop", display: ":55" }, idleTtlMs: 0 }, ownerEnv),
    ).rejects.toThrow(/Invalid CLI run idleTtlMs/);
    await expect(
      finalizeCliRunsForSession(projectDir, "../bad", "completed", ownerEnv),
    ).rejects.toThrow(/Invalid session id/);
    expect(await finalizeCliRunsForSession(projectDir, "desk-none", "completed", ownerEnv)).toEqual([]);

    const d1 = await beginCliRun(projectDir, { target: { kind: "desktop", display: ":55" }, now: t0 }, ownerEnv);
    const d2 = await beginCliRun(projectDir, { target: { kind: "desktop", display: ":55" }, now: t0 }, ownerEnv);
    expect(d2.reused).toBe(true);
    expect(d2.run.runId).toBe(d1.run.runId);
  });

  it("resolves interactive shell, non-shell program and T3 ownership edge cases", () => {
    const procEnv: EnvLike = { ...env };
    delete procEnv.T3CODE_THREAD_ID;

    // Interactive shell fallback when no agent or other program is in the chain
    const interactiveShell = resolveCliRunOwner(procEnv, {
      parentPid: 9000,
      readProcess: (pid) =>
        pid === 9000
          ? { name: "bash", args: ["bash", "--login", "-i"], ppid: 100, startTicks: 200 }
          : pid === 100
            ? { name: "kitty", args: ["kitty"], ppid: 1, startTicks: 1 }
            : undefined,
    });
    expect(interactiveShell?.process?.pid).toBe(9000);

    // Non-interactive shell alone cannot prove ownership
    const nonInteractive = resolveCliRunOwner(procEnv, {
      parentPid: 9000,
      readProcess: (pid) =>
        pid === 9000
          ? { name: "sh", args: ["sh", "-c", "brontes"], ppid: 100, startTicks: 200 }
          : pid === 100
            ? { name: "kitty", args: ["kitty"], ppid: 1, startTicks: 1 }
            : undefined,
    });
    expect(nonInteractive).toBeUndefined();

    // Non-shell program fallback below host
    const programOwner = resolveCliRunOwner(procEnv, {
      parentPid: 9000,
      readProcess: (pid) =>
        pid === 9000
          ? { name: "python3", args: ["python3", "runner.py"], ppid: 100, startTicks: 300 }
          : pid === 100
            ? { name: "kitty", args: ["kitty"], ppid: 1, startTicks: 1 }
            : undefined,
    });
    expect(programOwner?.process?.pid).toBe(9000);

    // T3 thread directly under t3-code (no agent child) uses thread + T3CODE_HOME without process liveness
    const t3Direct = resolveCliRunOwner(
      { ...env, T3CODE_THREAD_ID: "thr-direct", T3CODE_HOME: "/tmp/t3" },
      {
        parentPid: 9000,
        readProcess: (pid) =>
          pid === 9000
            ? { name: "t3-code", args: ["t3-code"], ppid: 100, startTicks: 400 }
            : pid === 100
              ? { name: "kitty", args: ["kitty"], ppid: 1, startTicks: 1 }
              : undefined,
      },
    );
    expect(t3Direct).toBeDefined();
    expect(t3Direct?.process).toBeUndefined();

    // Invalid T3 thread id or unprovable T3 parent fails closed
    expect(resolveCliRunOwner({ ...env, T3CODE_THREAD_ID: "../invalid" })).toBeUndefined();
    expect(
      resolveCliRunOwner(
        { ...env, T3CODE_THREAD_ID: "thr-orphan" },
        { parentPid: 9000, readProcess: () => undefined },
      ),
    ).toBeUndefined();
  });

  it("validates CLI pointer parsing and liveness checks", () => {
    expect(parseCliRunPointer("not-json")).toBeUndefined();
    expect(parseCliRunPointer("null")).toBeUndefined();
    expect(parseCliRunPointer(JSON.stringify({ version: 2 }))).toBeUndefined();
    expect(parseCliRunPointer(JSON.stringify({ version: 1, claim: true }))).toBeUndefined();
    expect(
      parseCliRunPointer(JSON.stringify({ version: 1, runId: "../bad", targetHash: "a", ownerKey: "b", evidence: true })),
    ).toBeUndefined();

    const base = {
      version: 1,
      runId: "20270102-run",
      targetHash: "abcd",
      ownerKey: "ef01",
      evidence: true,
      createdAt: "2027-01-02T10:00:00.000Z",
      lastUsedAt: "2027-01-02T10:00:00.000Z",
      idleTtlMs: 60_000,
      claimPid: process.pid,
    };
    expect(parseCliRunPointer(JSON.stringify({ ...base, targetHash: 123 }))).toBeUndefined();
    expect(parseCliRunPointer(JSON.stringify({ ...base, createdAt: 123 }))).toBeUndefined();
    expect(parseCliRunPointer(JSON.stringify({ ...base, idleTtlMs: 0 }))).toBeUndefined();
    expect(parseCliRunPointer(JSON.stringify({ ...base, idleTtlMs: "60000" }))).toBeUndefined();
    expect(parseCliRunPointer(JSON.stringify({ ...base, sessionId: 42 }))).toBeUndefined();
    expect(parseCliRunPointer(JSON.stringify({ ...base, ownerProcess: null }))).toBeUndefined();
    expect(parseCliRunPointer(JSON.stringify({ ...base, ownerProcess: { pid: 1.5, startTicks: 1, pidNamespace: "ns" } }))).toBeUndefined();
    expect(parseCliRunPointer(JSON.stringify({ ...base, ownerProcess: { pid: -1, startTicks: 1, pidNamespace: "ns" } }))).toBeUndefined();
    expect(parseCliRunPointer(JSON.stringify({ ...base, ownerProcess: { pid: 1, startTicks: 1, pidNamespace: "" } }))).toBeUndefined();

    const ns = fs.readlinkSync("/proc/self/ns/pid");
    const valid = parseCliRunPointer(
      JSON.stringify({
        ...base,
        sessionId: "desk-1",
        claimStartTicks: 123,
        ownerProcess: { pid: process.pid, startTicks: (readProcessStartTicks(process.pid) ?? 1) + 999, pidNamespace: ns },
      }),
    );
    expect(valid).toBeDefined();
    const nowMs = Date.parse("2027-01-02T10:00:30.000Z");
    // Dead/mismatched startTicks ownerProcess -> not alive
    expect(isCliRunPointerAlive(valid!, nowMs)).toBe(false);
    // Valid pointer without ownerProcess -> alive within TTL
    expect(isCliRunPointerAlive({ ...valid!, ownerProcess: undefined }, nowMs)).toBe(true);
    // Invalid lastUsedAt or future clock skew -> not alive
    expect(isCliRunPointerAlive({ ...valid!, ownerProcess: undefined, lastUsedAt: "invalid" }, nowMs)).toBe(false);
    expect(isCliRunPointerAlive({ ...valid!, ownerProcess: undefined, lastUsedAt: "2027-01-02T10:05:00.000Z" }, nowMs)).toBe(false);
    // Matching live process -> alive
    const liveTicks = readProcessStartTicks(process.pid)!;
    expect(
      isCliRunPointerAlive(
        { ...valid!, ownerProcess: { pid: process.pid, startTicks: liveTicks, pidNamespace: ns } },
        nowMs,
      ),
    ).toBe(true);
  });

  it("recovers from corrupt, empty, stale-claim, missing-run and mismatched-evidence pointers", async () => {
    const ownerEnv: EnvLike = { ...env, T3CODE_THREAD_ID: "thr-recovery" };
    const t0 = new Date("2027-01-02T10:00:00.000Z");
    const target = { kind: "android" as const, serial: "emulator-5554" };

    const r1 = await beginCliRun(projectDir, { target, now: t0, evidence: true }, ownerEnv);
    const runsDir = path.join(projectDir, ".picklab", "runs");
    const ptrName = fs.readdirSync(runsDir).find((n) => n.startsWith(".active-cli-"))!;
    const ptrPath = path.join(runsDir, ptrName);

    // 1. Corrupt JSON pointer is unlinked and replaced
    fs.writeFileSync(ptrPath, "{broken");
    const r2 = await beginCliRun(projectDir, { target, now: t0, evidence: true }, ownerEnv);
    expect(r2.reused).toBe(false);

    // 2. Stale claim from a dead PID is unlinked and replaced
    fs.writeFileSync(
      ptrPath,
      JSON.stringify({
        version: 1,
        claim: true,
        targetHash: "x",
        ownerKey: "y",
        ownerPid: 999_999_999,
        claimedAt: t0.toISOString(),
      }),
    );
    const r3 = await beginCliRun(projectDir, { target, now: t0, evidence: true }, ownerEnv);
    expect(r3.reused).toBe(false);

    // 3. Empty pointer file is cleaned up after grace attempts
    fs.writeFileSync(ptrPath, "");
    const r4 = await beginCliRun(projectDir, { target, now: t0, evidence: true }, ownerEnv);
    expect(r4.reused).toBe(false);

    // 4. Evidence mode mismatch rotates and finalizes the previous run
    const r5 = await beginCliRun(projectDir, { target, now: t0, evidence: false }, ownerEnv);
    expect(r5.reused).toBe(false);
    expect((await r4.run.readManifest()).status).toBe("completed");

    // 5. Missing run directory behind pointer recovers cleanly
    await fs.promises.rm(r5.run.dir, { recursive: true, force: true });
    const r6 = await beginCliRun(projectDir, { target, now: t0, evidence: true }, ownerEnv);
    expect(r6.reused).toBe(false);
    expect(r1.run.runId).not.toBe(r6.run.runId);

    // 6. Corrupt manifest JSON behind pointer recovers cleanly
    fs.writeFileSync(path.join(r6.run.dir, "manifest.json"), "{corrupt");
    const r7 = await beginCliRun(projectDir, { target, now: t0, evidence: true }, ownerEnv);
    expect(r7.reused).toBe(false);

    // 7. Tampered manifest owner key or already-completed manifest rotates cleanly
    const manifestPath = path.join(r7.run.dir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, meta: { ...manifest.meta, cliOwnerKey: "other-owner" } }));
    const r8 = await beginCliRun(projectDir, { target, now: t0, evidence: true }, ownerEnv);
    expect(r8.reused).toBe(false);

    await r8.run.finish("completed");
    const r9 = await beginCliRun(projectDir, { target, now: t0, evidence: true }, ownerEnv);
    expect(r9.reused).toBe(false);

    // 8. Malformed claim shapes and mismatched pointer targetHash recover cleanly
    fs.writeFileSync(ptrPath, JSON.stringify({ version: 1, claim: true, targetHash: 1, ownerKey: "y" }));
    const r10 = await beginCliRun(projectDir, { target, now: t0, evidence: true }, ownerEnv);
    expect(r10.reused).toBe(false);

    const validPtr = JSON.parse(fs.readFileSync(ptrPath, "utf8"));
    fs.writeFileSync(ptrPath, JSON.stringify({ ...validPtr, targetHash: "wrong-target-hash" }));
    const r11 = await beginCliRun(projectDir, { target, now: t0, evidence: true }, ownerEnv);
    expect(r11.reused).toBe(false);
  });

  it("checks active session pointers and claims conservatively", async () => {
    const ownerEnv: EnvLike = { ...env, T3CODE_THREAD_ID: "thr-active-check" };
    const t0 = new Date("2027-01-02T10:00:00.000Z");
    const runsDir = path.join(projectDir, ".picklab", "runs");
    await fs.promises.mkdir(runsDir, { recursive: true });
    const rootHandle = await DirHandle.open(runsDir);
    try {
      expect(await hasActiveCliRunForSessionIn(rootHandle, "desk-x", t0.getTime())).toBe(false);

      // Live claim for desk-x -> active
      const claimFile = ".active-cli-claim.json";
      fs.writeFileSync(
        path.join(runsDir, claimFile),
        JSON.stringify({
          version: 1,
          claim: true,
          targetHash: "t",
          ownerKey: "o",
          sessionId: "desk-x",
          ownerPid: process.pid,
          ownerStartTicks: readProcessStartTicks(process.pid),
          claimedAt: t0.toISOString(),
        }),
      );
      expect(await hasActiveCliRunForSessionIn(rootHandle, "desk-x", t0.getTime())).toBe(true);
      expect(await hasActiveCliRunForSessionIn(rootHandle, "desk-other", t0.getTime())).toBe(false);

      // Empty file -> fail closed (active)
      fs.writeFileSync(path.join(runsDir, claimFile), "");
      expect(await hasActiveCliRunForSessionIn(rootHandle, "desk-x", t0.getTime())).toBe(true);

      // Corrupt file -> fail closed (active)
      fs.writeFileSync(path.join(runsDir, claimFile), "{bad");
      expect(await hasActiveCliRunForSessionIn(rootHandle, "desk-x", t0.getTime())).toBe(true);
      fs.unlinkSync(path.join(runsDir, claimFile));

      // Finalize cleans up pointer whose run dir was removed
      const run = await beginCliRun(projectDir, { target: { kind: "session", sessionId: "desk-gone" }, now: t0 }, ownerEnv);
      await fs.promises.rm(run.run.dir, { recursive: true, force: true });
      expect(await finalizeCliRunsForSession(projectDir, "desk-gone", "completed", ownerEnv)).toEqual([]);
      expect(fs.readdirSync(runsDir).filter((n) => n.startsWith(".active-cli-"))).toEqual([]);
    } finally {
      await rootHandle.close();
    }
  });
});
