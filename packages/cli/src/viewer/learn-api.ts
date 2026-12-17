import type http from "node:http";
import {
  approveLearnDraft,
  cancelLearnSession,
  createLearnSession,
  editLearnDraft,
  finishLearnSession,
  getActiveDraft,
  getSession,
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
  type LearnSessionRecord,
} from "@pickforge/lab-core";

const MAX_LEARN_BODY_BYTES = 8 * 1024;

interface LearnApiPayload {
  action?: string;
  demoId?: string;
  title?: string;
  intent?: string;
  targetId?: string;
  url?: string;
  ownerNote?: string;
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
  return all.find((s) => s.sourceSessionId === sessionId);
}

async function startViewerLearn(
  sessionId: string,
  payload: LearnApiPayload,
  env: EnvLike | undefined,
): Promise<LearnSessionRecord> {
  const sessionRecord = await getSession(sessionId, env);
  const sourceKind = sessionRecord?.type === "browser" ? ("browser-tab" as const) : ("desktop-window" as const);
  const title = payload.title ?? sessionRecord?.title;
  const selectedTarget = {
    kind: sourceKind,
    ...(payload.targetId ? { targetId: payload.targetId } : {}),
    ...(title ? { title } : {}),
    ...(payload.url ? { url: payload.url } : {}),
  };
  if (payload.demoId) {
    return startRedemonstration(payload.demoId, { selectedTarget }, env);
  }
  return createLearnSession({ sourceKind, sourceSessionId: sessionId, selectedTarget }, env);
}

async function executeLearnAction(
  sessionId: string,
  payload: LearnApiPayload,
  env: EnvLike | undefined,
): Promise<LearnSessionRecord> {
  if (payload.action === "start") {
    return startViewerLearn(sessionId, payload, env);
  }
  const demoId = payload.demoId ?? (await latestSessionDemo(sessionId, env))?.id;
  if (demoId === undefined) throw new Error("Nenhuma demonstração ativa para esta sessão.");

  const handlers: Record<string, () => Promise<LearnSessionRecord>> = {
    pause: () => pauseLearnSession(demoId, env),
    resume: () => resumeLearnSession(demoId, env),
    finish: () => finishLearnSession(demoId, { title: payload.title }, env),
    cancel: () => cancelLearnSession(demoId, env),
    edit: () => editLearnDraft(demoId, { title: payload.title, intent: payload.intent }, env),
    undo: () => undoLearnDraft(demoId, env),
    approve: () => approveLearnDraft(demoId, { ownerNote: payload.ownerNote }, env),
  };
  const handler = payload.action ? handlers[payload.action] : undefined;
  return handler ? handler() : requireLearnSession(demoId, env);
}

export async function handleViewerLearnRequest(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  sessionId: string,
  env: EnvLike | undefined,
  exactContentType: (req: http.IncomingMessage, name: string, expected: string) => boolean,
): Promise<void> {
  if (request.method === "GET") {
    const latest = await latestSessionDemo(sessionId, env);
    const body = latest === undefined
      ? { active: false, demo: null }
      : { active: true, demo: withSkillMarkdown(latest, env) };
    response.writeHead(200);
    response.end(JSON.stringify(body));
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
    const record = await executeLearnAction(sessionId, payload, env);
    response.writeHead(200);
    response.end(JSON.stringify({ ok: true, demo: withSkillMarkdown(record, env) }));
  } catch (error) {
    response.writeHead(400);
    response.end(JSON.stringify({ ok: false, error: (error as Error).message }));
  }
}
