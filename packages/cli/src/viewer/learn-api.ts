import type http from "node:http";
import {
  BrowserLearnObserver,
  listLearnBrowserTabs,
  type LearnBrowserTabInfo,
} from "@pickforge/lab-browser";
import {
  approveLearnDraft,
  cancelLearnSession,
  createLearnSession,
  editLearnDraft,
  exportLearnSkill,
  finishLearnSession,
  getActiveDraft,
  getSession,
  importLocalVideoForLearn,
  listLearnSessions,
  pauseLearnSession,
  renderPortableSkillMarkdown,
  requireLearnSession,
  resumeLearnSession,
  startRedemonstration,
  toLearnContractSnapshot,
  undoLearnDraft,
  type EnvLike,
  type LearnContractSnapshot,
  type LearnEditPatch,
  type LearnSessionRecord,
} from "@pickforge/lab-core";
import {
  captureDesktopLearnMoment,
  listLearnDesktopWindows,
  type LearnDesktopWindowInfo,
} from "@pickforge/lab-desktop-linux";

const MAX_LEARN_BODY_BYTES = 16 * 1024;

interface LearnApiPayload {
  action?: string;
  demoId?: string;
  title?: string;
  intent?: string;
  targetId?: string;
  url?: string;
  videoPath?: string;
  outDir?: string;
  ownerNote?: string;
  expectedVersion?: number;
  expectedDraftHash?: string;
  stepUpdates?: LearnEditPatch["stepUpdates"];
  removeStepIds?: string[];
  parameterUpdates?: LearnEditPatch["parameterUpdates"];
  doubtResolutions?: LearnEditPatch["doubtResolutions"];
}

function readJsonBody(request: http.IncomingMessage): Promise<LearnApiPayload | undefined> {
  return new Promise((resolve, reject) => {
    let length = 0;
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      cleanup();
      request.resume();
      reject(new Error("Body deadline"));
    }, 5_000);
    const cleanup = (): void => {
      clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
    };
    const onError = (): void => {
      cleanup();
      reject(new Error("Body failed"));
    };
    const onData = (chunk: Buffer): void => {
      length += chunk.length;
      if (length > MAX_LEARN_BODY_BYTES) {
        cleanup();
        request.resume();
        reject(new Error("Body too large"));
      } else {
        chunks.push(chunk);
      }
    };
    const onEnd = (): void => {
      cleanup();
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(parsed !== null && typeof parsed === "object" ? (parsed as LearnApiPayload) : undefined);
      } catch {
        resolve(undefined);
      }
    };
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onError);
  });
}

function withSkillMarkdown(
  record: LearnSessionRecord,
  env: EnvLike | undefined,
): LearnContractSnapshot & { skillMarkdown?: string } {
  const snap = toLearnContractSnapshot(record, env);
  const draft = getActiveDraft(record);
  return draft === undefined
    ? snap
    : { ...snap, skillMarkdown: renderPortableSkillMarkdown(record, draft) };
}

/** Strictly scope viewer queries to demonstrations owned by this session (A6/O12). */
async function latestSessionDemo(
  sessionId: string,
  env: EnvLike | undefined,
): Promise<LearnSessionRecord | undefined> {
  const owned = (await listLearnSessions(env)).filter((s) => s.sourceSessionId === sessionId);
  return owned.find((s) => s.status !== "cancelled") ?? owned[0];
}

export class ViewerLearnController {
  private readonly observers = new Map<string, BrowserLearnObserver>();

  constructor(
    private readonly sessionId: string,
    private readonly env: EnvLike | undefined,
  ) {}

  /** Release CDP cleanly without destroying prior reviewed draft versions (A16/O11). */
  async close(): Promise<void> {
    const active = [...this.observers.values()];
    this.observers.clear();
    await Promise.all(active.map((obs) => obs.detachAndPause().catch(() => {})));
  }

  private async requireOwnedDemo(demoId: string): Promise<LearnSessionRecord> {
    const record = await requireLearnSession(demoId, this.env);
    if (record.sourceSessionId !== this.sessionId) {
      throw new Error(`Demonstração ${demoId} não pertence à sessão ${this.sessionId}.`);
    }
    return record;
  }

  private async listSelectableTargets(
    sessionType: string | undefined,
  ): Promise<{ tabs: LearnBrowserTabInfo[]; windows: LearnDesktopWindowInfo[] }> {
    if (sessionType === "browser") {
      if (this.observers.size > 0) {
        return { tabs: [...this.observers.values()].map((o) => o.selectedTab), windows: [] };
      }
      const tabs = await listLearnBrowserTabs(this.sessionId, this.env).catch(() => []);
      return { tabs, windows: [] };
    }
    const windows = await listLearnDesktopWindows(this.sessionId, this.env).catch(() => []);
    return { tabs: [], windows };
  }

  private async startLiveDemo(payload: LearnApiPayload): Promise<LearnSessionRecord> {
    const sessionRecord = await getSession(this.sessionId, this.env);
    if (payload.demoId) {
      await this.requireOwnedDemo(payload.demoId);
    }
    if (sessionRecord?.type === "browser") {
      await this.close();
      // Never swallow CDP startup errors for real browser sessions (A19/O10); pass redemoId (A18/O9).
      const observer = await BrowserLearnObserver.start({
        sessionId: this.sessionId,
        targetId: payload.targetId,
        redemoId: payload.demoId,
        projectDir: sessionRecord.projectDir,
        title: payload.title ?? sessionRecord.title,
        env: this.env,
      });
      this.observers.set(observer.demoId, observer);
      return requireLearnSession(observer.demoId, this.env);
    }

    const windows = await listLearnDesktopWindows(this.sessionId, this.env);
    const chosenWindow = payload.targetId ? windows.find((w) => w.id === payload.targetId) : windows[0];
    if (chosenWindow === undefined) {
      throw new Error("Nenhuma janela selecionável encontrada na sessão desktop Lab.");
    }
    const selectedTarget = {
      kind: "desktop-window" as const,
      targetId: chosenWindow.id,
      title: payload.title ?? chosenWindow.title,
    };
    const record = payload.demoId
      ? await startRedemonstration(payload.demoId, { selectedTarget }, this.env)
      : await createLearnSession(
          {
            sourceKind: "desktop-window",
            sourceSessionId: this.sessionId,
            projectDir: sessionRecord?.projectDir,
            selectedTarget,
          },
          this.env,
        );
    const captured = await captureDesktopLearnMoment({
      demoId: record.id,
      sessionId: this.sessionId,
      windowId: chosenWindow.id,
      env: this.env,
    });
    return captured.session;
  }

  private async runControl(demoId: string, payload: LearnApiPayload): Promise<LearnSessionRecord> {
    const obs = this.observers.get(demoId);
    if (payload.action === "pause") return obs ? obs.pause() : pauseLearnSession(demoId, this.env);
    if (payload.action === "resume") return obs ? obs.resume() : resumeLearnSession(demoId, this.env);
    if (payload.action === "finish") {
      this.observers.delete(demoId);
      return obs ? obs.finish({ title: payload.title }) : finishLearnSession(demoId, { title: payload.title }, this.env);
    }
    if (payload.action === "cancel") {
      this.observers.delete(demoId);
      return obs ? obs.cancel() : cancelLearnSession(demoId, this.env);
    }
    if (payload.action === "capture-moment") {
      const cap = await captureDesktopLearnMoment({
        demoId,
        sessionId: this.sessionId,
        windowId: payload.targetId,
        env: this.env,
      });
      return cap.session;
    }
    return requireLearnSession(demoId, this.env);
  }

  private async runDraftAction(demoId: string, payload: LearnApiPayload): Promise<Record<string, unknown>> {
    if (payload.action === "edit") {
      const record = await editLearnDraft(
        demoId,
        {
          title: payload.title,
          intent: payload.intent,
          stepUpdates: payload.stepUpdates,
          removeStepIds: payload.removeStepIds,
          parameterUpdates: payload.parameterUpdates,
          doubtResolutions: payload.doubtResolutions,
        },
        this.env,
      );
      return { ok: true, demo: withSkillMarkdown(record, this.env) };
    }
    if (payload.action === "undo") {
      const record = await undoLearnDraft(demoId, this.env);
      return { ok: true, demo: withSkillMarkdown(record, this.env) };
    }
    if (payload.action === "approve") {
      // Enforce version + content hash match from the reviewed preview (A8).
      if (payload.expectedVersion === undefined || !payload.expectedDraftHash) {
        throw new Error("Aprovação na prévia exige expectedVersion e expectedDraftHash.");
      }
      const record = await approveLearnDraft(
        demoId,
        {
          ownerNote: payload.ownerNote,
          expectedVersion: payload.expectedVersion,
          expectedDraftHash: payload.expectedDraftHash,
        },
        this.env,
      );
      return { ok: true, demo: withSkillMarkdown(record, this.env) };
    }
    if (payload.action === "export") {
      if (!payload.outDir?.trim()) throw new Error("Informe o diretório de destino para exportar SKILL.md.");
      const exported = await exportLearnSkill(demoId, payload.outDir.trim(), this.env);
      const record = await requireLearnSession(demoId, this.env);
      return { ok: true, exported, demo: withSkillMarkdown(record, this.env) };
    }
    const record = await this.runControl(demoId, payload);
    return { ok: true, demo: withSkillMarkdown(record, this.env) };
  }

  private async handlePostPayload(payload: LearnApiPayload): Promise<Record<string, unknown>> {
    if (payload.action === "start") {
      const record = await this.startLiveDemo(payload);
      return { ok: true, demo: withSkillMarkdown(record, this.env) };
    }
    if (payload.action === "import-video") {
      if (!payload.videoPath?.trim()) throw new Error("Informe o caminho local do vídeo.");
      const sessionRecord = await getSession(this.sessionId, this.env);
      const imported = await importLocalVideoForLearn({
        videoPath: payload.videoPath.trim(),
        title: payload.title,
        sourceSessionId: this.sessionId,
        projectDir: sessionRecord?.projectDir,
        env: this.env,
      });
      return {
        ok: true,
        demo: withSkillMarkdown(imported.session, this.env),
        extractedFrames: imported.extractedFrames,
        blockedFrames: imported.blockedFrames,
      };
    }
    const demoId = payload.demoId ?? (await latestSessionDemo(this.sessionId, this.env))?.id;
    if (demoId === undefined) throw new Error("Nenhuma demonstração ativa para esta sessão.");
    await this.requireOwnedDemo(demoId);
    return this.runDraftAction(demoId, payload);
  }

  async handleRequest(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    exactContentType: (req: http.IncomingMessage, name: string, expected: string) => boolean,
  ): Promise<void> {
    if (request.method === "GET") {
      const sessionRecord = await getSession(this.sessionId, this.env);
      const latest = await latestSessionDemo(this.sessionId, this.env);
      // Listing targets attaches to the session's single CDP slot, so only an explicit Aprender action asks for it.
      const targets = request.headers["x-brontes-learn-targets"] === "1"
        ? await this.listSelectableTargets(sessionRecord?.type)
        : {};
      response.writeHead(200);
      response.end(
        JSON.stringify({
          active: latest !== undefined,
          sessionType: sessionRecord?.type ?? "desktop",
          demo: latest === undefined ? null : withSkillMarkdown(latest, this.env),
          ...targets,
        }),
      );
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405);
      response.end();
      return;
    }
    if (!exactContentType(request, "content-type", "application/json")) {
      response.writeHead(415);
      response.end();
      return;
    }
    if (Number(request.headers["content-length"]) > MAX_LEARN_BODY_BYTES) {
      response.writeHead(413);
      request.resume();
      response.end();
      return;
    }
    let payload: LearnApiPayload | undefined;
    try {
      payload = await readJsonBody(request);
    } catch (error) {
      response.writeHead((error as Error).message === "Body too large" ? 413 : 400);
      response.end();
      return;
    }
    if (payload === undefined || typeof payload.action !== "string") {
      response.writeHead(400);
      response.end();
      return;
    }
    try {
      const body = await this.handlePostPayload(payload);
      response.writeHead(200);
      response.end(JSON.stringify(body));
    } catch (error) {
      response.writeHead(400);
      response.end(JSON.stringify({ ok: false, error: (error as Error).message }));
    }
  }
}
