import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appendLearnMoment,
  createLearnSession,
  finishLearnSession,
  getActiveDraft,
  listLearnSessions,
  requireLearnSession,
  toLearnContractSnapshot,
} from "@pickforge/lab-core";
import {
  runLearnApply,
  runLearnApprove,
  runLearnCaptureWindow,
  runLearnControl,
  runLearnEdit,
  runLearnExport,
  runLearnImportVideo,
  runLearnPreview,
  runLearnStart,
  runLearnStatus,
  runLearnTabs,
  runLearnUndo,
  runLearnWindows,
} from "../src/commands/learn.js";
import { ViewerLearnController } from "../src/viewer/learn-api.js";

interface Loose extends Response {
  json(): Promise<any>;
}
const OWNER = "desk-owner";
let root: string;
let env: Record<string, string>;
let savedHome: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "brontes-cli-learn-"));
  env = { ...process.env, HOME: path.join(root, "home"), PICKFORGE_HOME: path.join(root, "pf") } as Record<string, string>;
  fs.mkdirSync(env.HOME!, { recursive: true });
  savedHome = process.env.PICKFORGE_HOME;
  process.env.PICKFORGE_HOME = env.PICKFORGE_HOME;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.PICKFORGE_HOME;
  else process.env.PICKFORGE_HOME = savedHome;
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

async function seedReview(sessionId = OWNER): Promise<string> {
  const rec = await createLearnSession(
    {
      sourceKind: "browser-tab",
      sourceSessionId: sessionId,
      selectedTarget: { kind: "browser-tab", targetId: "t1", title: "Portal", url: "http://127.0.0.1:4100/p" },
    },
    env,
  );
  await appendLearnMoment(rec.id, { kind: "fill", target: { role: "textbox", label: "Nome" }, valueSample: "Ana" }, env);
  await appendLearnMoment(rec.id, { kind: "click", target: { role: "button", label: "Enviar" } }, env);
  await finishLearnSession(rec.id, { title: "Enviar Formulario" }, env);
  return rec.id;
}

async function capture<T>(fn: () => Promise<T>): Promise<{ code: T; out: string; err: string }> {
  let out = "";
  let err = "";
  vi.spyOn(console, "log").mockImplementation((...a) => void (out += `${a.join(" ")}\n`));
  vi.spyOn(console, "error").mockImplementation((...a) => void (err += `${a.join(" ")}\n`));
  const code = await fn();
  vi.restoreAllMocks();
  return { code, out, err };
}

describe("viewer learn controller", () => {
  let server: http.Server;
  let base: string;
  let controller: ViewerLearnController;

  beforeEach(async () => {
    controller = new ViewerLearnController(OWNER, env);
    server = http.createServer((req, res) => {
      void controller.handleRequest(req, res, (r, name, expected) => r.headers[name] === expected);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await controller.close();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const post = (body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
    fetch(base, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) }) as Promise<Loose>;
  const get = () => fetch(base) as Promise<Loose>;

  it("lists the owned demo and ignores demos from other sessions", async () => {
    const empty = await (await get()).json();
    expect(empty).toMatchObject({ active: false, demo: null, sessionType: "desktop" });
    expect(empty).not.toHaveProperty("windows");
    const withTargets = await (await fetch(base, { headers: { "X-Brontes-Learn-Targets": "1" } })).json();
    expect(withTargets).toMatchObject({ active: false, demo: null, sessionType: "desktop", windows: [] });
    await seedReview("desk-other");
    expect((await (await get()).json()).active).toBe(false);
    const id = await seedReview();
    const body = await (await get()).json();
    expect(body.active).toBe(true);
    expect(body.demo.demoId).toBe(id);
    expect(body.demo.skillMarkdown).toContain("Enviar Formulario");
  });

  it("rejects bad methods, content types, bodies and sizes", async () => {
    expect((await fetch(base, { method: "DELETE" })).status).toBe(405);
    expect((await post({ action: "pause" }, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post("{not json")).status).toBe(400);
    expect((await post("[1]")).status).toBe(400);
    expect((await post({ noAction: true })).status).toBe(400);
    expect((await post({ action: "pause", pad: "x".repeat(20_000) })).status).toBe(413);
    const chunked = await new Promise<number>((resolve) => {
      const req = http.request(base, { method: "POST", headers: { "content-type": "application/json" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", () => resolve(0));
      req.write("{\"action\":\"pause\",\"pad\":\"");
      req.write("y".repeat(20_000));
      req.end("\"}");
    });
    expect([413, 0]).toContain(chunked);
  });

  it("reports action errors as 400 with a message", async () => {
    const no = await post({ action: "pause" });
    expect(no.status).toBe(400);
    expect((await no.json()).error).toMatch(/Nenhuma demonstração ativa/);
    expect((await (await post({ action: "start" })).json()).error).toBeTruthy();
    expect((await (await post({ action: "import-video", videoPath: " " })).json()).error).toMatch(/caminho local/);
    expect((await (await post({ action: "import-video", videoPath: "/nope/x.txt" })).json()).error).toMatch(/Extensão/);
    expect((await (await post({ action: "pause", demoId: "missing-demo" })).json()).ok).toBe(false);
    const foreign = await seedReview("desk-other");
    const refused = await (await post({ action: "pause", demoId: foreign })).json();
    expect(refused.error).toMatch(/não pertence/);
    expect((await (await post({ action: "start", demoId: foreign })).json()).error).toMatch(/não pertence/);
  });

  it("edits, undoes, gates approval on version and hash, and exports", async () => {
    const id = await seedReview();
    const edit = await (await post({ action: "edit", demoId: id, title: "Novo Titulo" })).json();
    expect(edit.demo.currentVersion).toBe(2);
    const undo = await (await post({ action: "undo" })).json();
    expect(undo.demo.currentVersion).toBe(1);

    expect((await (await post({ action: "approve" })).json()).error).toMatch(/expectedVersion/);
    const stale = await (await post({ action: "approve", expectedVersion: 1, expectedDraftHash: "bad" })).json();
    expect(stale.error).toMatch(/Stale draft hash/i);
    expect((await (await post({ action: "export", outDir: path.join(root, "out") })).json()).error).toMatch(/approval/i);
    expect((await (await post({ action: "export", outDir: "  " })).json()).error).toMatch(/diretório/);

    const snap = toLearnContractSnapshot(await requireLearnSession(id, env), env);
    const ok = await (
      await post({ action: "approve", expectedVersion: 1, expectedDraftHash: snap.draftHash, ownerNote: "ok" })
    ).json();
    expect(ok.demo.status).toBe("approved");
    const exported = await (await post({ action: "export", outDir: path.join(root, "out") })).json();
    expect(fs.existsSync(exported.exported.skillMdPath)).toBe(true);
  });

  it("pauses, resumes, finishes, cancels and falls through on unknown actions", async () => {
    const rec = await createLearnSession(
      { sourceKind: "browser-tab", sourceSessionId: OWNER, selectedTarget: { kind: "browser-tab", targetId: "t" } },
      env,
    );
    expect((await (await post({ action: "pause", demoId: rec.id })).json()).demo.status).toBe("paused");
    expect((await (await post({ action: "resume", demoId: rec.id })).json()).demo.status).toBe("recording");
    expect((await (await post({ action: "noop", demoId: rec.id })).json()).demo.status).toBe("recording");
    const finished = await (await post({ action: "finish", title: "Titulo Final" })).json();
    expect(finished.demo.status).toBe("review");
    const cancelled = await (await post({ action: "cancel", demoId: rec.id })).json();
    expect(cancelled.ok).toBe(true);
    expect((await listLearnSessions(env)).length).toBe(1);
  });
});

describe("learn CLI commands", () => {
  it("shows status, preview, edit, undo and the approval gate for a seeded demo", async () => {
    const id = await seedReview();
    const list = await capture(() => runLearnStatus(undefined, { json: true }));
    expect(JSON.parse(list.out).sessions).toHaveLength(1);
    const one = await capture(() => runLearnStatus(id, {}));
    expect(one.out).toContain(`${id}  review`);
    expect((await capture(() => runLearnStatus("missing", {}))).code).toBe(1);

    const prev = await capture(() => runLearnPreview(id, { json: true }));
    expect(JSON.parse(prev.out).skillMarkdown).toContain("Enviar Formulario");

    const stepId = getActiveDraft(await requireLearnSession(id, env))!.steps[0]!.id;
    const edit = await capture(() =>
      runLearnEdit(id, {
        stepDesc: [`${stepId}=Preencher nome`],
        paramConstant: ["nome_ana=true"],
        paramFixed: ["nome_ana=Ana"],
        json: true,
      }),
    );
    expect(edit.code).toBe(0);
    expect(JSON.parse(edit.out).currentVersion).toBe(2);
    await capture(() => runLearnUndo(id, {}));
    const bad = await capture(() => runLearnEdit(id, { stepDesc: ["sem-igual"] }));
    expect(bad.err).toMatch(/Expected key=value/);
    expect(bad.code).toBe(1);

    const titled = await capture(() => runLearnEdit(id, { title: "Renomeado", addSuccess: ["Ok visivel"], json: true }));
    expect(JSON.parse(titled.out).currentVersion).toBe(3);
    const undo = await capture(() => runLearnUndo(id, {}));
    expect(undo.out).toContain("voltou para v2");

    expect((await capture(() => runLearnApprove(id, {}))).err).toMatch(/--expected-version/);
    const stale = await capture(() => runLearnApprove(id, { expectedVersion: "2", expectedHash: "bad" }));
    expect(stale.code).toBe(1);
    const unapproved = await capture(() => runLearnExport(id, { out: path.join(root, "o") }));
    expect(unapproved.err).toMatch(/approval/i);

    const snap = toLearnContractSnapshot(await requireLearnSession(id, env), env);
    const approved = await capture(() =>
      runLearnApprove(id, { expectedVersion: String(snap.currentVersion), expectedHash: snap.draftHash, note: "ok" }),
    );
    expect(approved.out).toContain("Aprovado pelo dono");
    const exported = await capture(() => runLearnExport(id, { out: path.join(root, "o"), json: true }));
    expect(fs.existsSync(JSON.parse(exported.out).skillMdPath)).toBe(true);
  });

  it("controls a demo, refuses unsupported start sources and previews a demo without draft", async () => {
    const rec = await createLearnSession(
      { sourceKind: "browser-tab", sourceSessionId: OWNER, selectedTarget: { kind: "browser-tab", targetId: "t" } },
      env,
    );
    expect((await capture(() => runLearnPreview(rec.id, {}))).err).toMatch(/ainda não possui rascunho/);
    expect((await capture(() => runLearnControl(rec.id, "pause", {}))).out).toContain("paused");
    expect((await capture(() => runLearnControl(rec.id, "resume", {}))).out).toContain("recording");
    expect((await capture(() => runLearnControl(rec.id, "finish", { title: "Fim" }))).out).toContain("review");
    expect((await capture(() => runLearnControl(rec.id, "cancel", {}))).code).toBe(0);

    expect((await capture(() => runLearnStart({ source: "local-video" }))).err).toMatch(/import-video/);
    expect((await capture(() => runLearnStart({ source: "browser-tab" }))).err).toMatch(/Viewer/);
    expect((await capture(() => runLearnStart({}))).err).toMatch(/--session/);
    const started = await capture(() => runLearnStart({ session: OWNER, target: "0x1", title: "Janela", goal: "g" }));
    expect(started.out).toContain("Demonstração iniciada");
    const redemo = await capture(() => runLearnStart({ session: OWNER, target: "0x1", redemo: "missing" }));
    expect(redemo.code).toBe(1);
  });

  it("fails cleanly for missing sessions, video files and skill paths", async () => {
    expect((await capture(() => runLearnTabs({ session: "none" }))).code).toBe(1);
    expect((await capture(() => runLearnWindows({ session: "none" }))).code).toBe(1);
    expect((await capture(() => runLearnCaptureWindow("d", { session: "none" }))).code).toBe(1);
    const txt = path.join(root, "notes.txt");
    fs.writeFileSync(txt, "x");
    expect((await capture(() => runLearnImportVideo(txt, {}))).err).toMatch(/Extensão/);
    expect((await capture(() => runLearnImportVideo(path.join(root, "gone.mp4"), { maxFrames: "3" }))).code).toBe(1);
    expect((await capture(() => runLearnApply(path.join(root, "nope"), { session: "none" }))).code).toBe(1);
    const dir = path.join(root, "skill");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: x\n---\n");
    const applied = await capture(() => runLearnApply(dir, { session: "none", input: ["a=b", "bad"] }));
    expect(applied.err).toMatch(/Expected key=value/);
  });

  const ffmpegInstalled = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
  it.skipIf(!ffmpegInstalled)("rejects an empty .mp4 file", async () => {
    const mp4 = path.join(root, "empty.mp4");
    fs.writeFileSync(mp4, "");
    expect((await capture(() => runLearnImportVideo(mp4, {}))).err).toMatch(/Tamanho/);
  });
});

