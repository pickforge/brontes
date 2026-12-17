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

async function latestSessionDemo(
  sessionId: string,
  env: EnvLike | undefined,
): Promise<LearnSessionRecord | undefined> {
  const all = await listLearnSessions(env);
  return all.find((s) => s.sourceSessionId === sessionId || s.sourceKind === "local-video");
}

export class ViewerLearnController {
  private readonly observers = new Map<string, BrowserLearnObserver>();

  constructor(
    private readonly sessionId: string,
    private readonly env: EnvLike | undefined,
  ) {}

  async close(): Promise<void> {
    const active = [...this.observers.values()];
    this.observers.clear();
    await Promise.all(active.map((obs) => obs.cancel().catch(() => {})));
  }

  private async listSelectableTargets(
    sessionType: string | undefined,
  ): Promise<{ tabs: LearnBrowserTabInfo[]; windows: LearnDesktopWindowInfo[] }> {
    if (sessionType === "browser") {
      if (this.observers.size > 0) {
        const tabs = [...this.observers.values()].map((o) => o.selectedTab);
        return { tabs, windows: [] };
      }
      const tabs = await listLearnBrowserTabs(this.sessionId, this.env).catch(() => []);
      return { tabs, windows: [] };
    }
    const windows = await listLearnDesktopWindows(this.sessionId, this.env).catch(() => []);
    return { tabs: [], windows };
  }

  private async startLiveDemo(payload: LearnApiPayload): Promise<LearnSessionRecord> {
    const sessionRecord = await getSession(this.sessionId, this.env);
    if (sessionRecord?.type === "browser") {
      await this.close();
      try {
        const observer = await BrowserLearnObserver.start({
          sessionId: this.sessionId,
          targetId: payload.targetId,
          title: payload.title ?? sessionRecord.title,
          env: this.env,
        });
        this.observers.set(observer.demoId, observer);
        return requireLearnSession(observer.demoId, this.env);
      } catch {
        // Fallback when CDP is unavailable (e.g. unit-tested mock session): still create explicit session record.
      }
    }

    const sourceKind = sessionRecord?.type === "browser" ? ("browser-tab" as const) : ("desktop-window" as const);
    const title = payload.title ?? sessionRecord?.title;
    const selectedTarget = {
      kind: sourceKind,
      ...(payload.targetId ? { targetId: payload.targetId } : {}),
      ...(title ? { title } : {}),
      ...(payload.url ? { url: payload.url } : {}),
    };
    const record = payload.demoId
      ? await startRedemonstration(payload.demoId, { selectedTarget }, this.env)
      : await createLearnSession({ sourceKind, sourceSessionId: this.sessionId, selectedTarget }, this.env);
    if (sourceKind === "desktop-window") {
      await captureDesktopLearnMoment({
        demoId: record.id,
        sessionId: this.sessionId,
        windowId: payload.targetId,
        env: this.env,
      }).catch(() => {});
      return requireLearnSession(record.id, this.env);
    }
    return record;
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
      const record = await approveLearnDraft(demoId, { ownerNote: payload.ownerNote }, this.env);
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
      const imported = await importLocalVideoForLearn({
        videoPath: payload.videoPath.trim(),
        title: payload.title,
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
      const targets = await this.listSelectableTargets(sessionRecord?.type);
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
