import { randomUUID } from "node:crypto";
import {
  appendLearnMoment,
  auditSkillMarkdown,
  cancelLearnSession,
  createLearnSession,
  detectSensitiveContext,
  finishLearnSession,
  parsePortableSkillMarkdown,
  pauseLearnSession,
  resumeLearnSession,
  sanitizeUntrustedText,
  sanitizeUrlForEvidence,
  startRedemonstration,
  withCapturePermit,
  type EnvLike,
  type LearnMomentKind,
  type LearnSessionRecord,
  type ParsedPortableStep,
  type RawLearnMomentInput,
} from "@pickforge/lab-core";
import { extensionRequest } from "./extension-client.js";

const ALLOWED_BROWSER_KINDS = new Set<LearnMomentKind>([
  "navigate",
  "click",
  "fill",
  "select",
  "toggle",
  "submit",
  "verify",
  "sensitive-blocked",
]);

export interface LearnBrowserTabInfo {
  targetId: string;
  title: string;
  url: string;
}

export async function listLearnBrowserTabs(
  sessionId: string,
  env: EnvLike = process.env,
): Promise<LearnBrowserTabInfo[]> {
  const tabs: Array<{ id: number; title: string; url: string }> = await extensionRequest(sessionId, env, "tabs.list");
  return tabs.filter((t) => t.url === "about:blank" || /^https?:\/\//i.test(t.url)).map((t) => ({
    targetId: String(t.id),
    title: sanitizeUntrustedText(t.title ?? "", 120).text,
    url: sanitizeUrlForEvidence(t.url),
  }));
}

async function chooseTab(sessionId: string, env: EnvLike, targetId?: string): Promise<LearnBrowserTabInfo> {
  const tabs = await listLearnBrowserTabs(sessionId, env);
  const chosen = targetId ? tabs.find((t) => t.targetId === targetId) : tabs[0];
  if (!chosen) throw new Error("Nenhuma aba selecionável encontrada na sessão de navegador Lab.");
  return chosen;
}

function validateBrowserPayload(payload: unknown): RawLearnMomentInput | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const parsed = payload as Record<string, unknown>;
  if (typeof parsed.kind !== "string" || !ALLOWED_BROWSER_KINDS.has(parsed.kind as LearnMomentKind)) {
    return undefined;
  }
  // Drop untrusted framePath / timestampMs from page payloads (O8).
  const safe: RawLearnMomentInput = {
    sourceKind: "browser-tab",
    kind: parsed.kind as LearnMomentKind,
    ...(typeof parsed.url === "string" ? { url: parsed.url } : {}),
    ...(typeof parsed.pageTitle === "string" ? { pageTitle: parsed.pageTitle } : {}),
    ...(typeof parsed.valueSample === "string" ? { valueSample: parsed.valueSample } : {}),
    ...(typeof parsed.outcomeHint === "string" ? { outcomeHint: parsed.outcomeHint } : {}),
    ...(typeof parsed.blockedReason === "string" ? { blockedReason: parsed.blockedReason } : {}),
    ...(typeof parsed.isVariableCandidate === "boolean" ? { isVariableCandidate: parsed.isVariableCandidate } : {}),
    ...(parsed.target && typeof parsed.target === "object"
      ? { target: parsed.target as RawLearnMomentInput["target"] }
      : {}),
  };
  return safe;
}

export interface StartBrowserLearnOptions {
  sessionId: string;
  targetId?: string;
  redemoId?: string;
  projectDir?: string;
  title?: string;
  goalHint?: string;
  env?: EnvLike;
}

export class BrowserLearnObserver {
  private timer?: NodeJS.Timeout;
  private closed = false;
  private pending = Promise.resolve();

  private constructor(
    public readonly demoId: string,
    public readonly selectedTab: LearnBrowserTabInfo,
    private readonly token: string,
    private readonly sessionId: string,
    private readonly env: EnvLike,
  ) {}

  static async start(opts: StartBrowserLearnOptions): Promise<BrowserLearnObserver> {
    const env = opts.env ?? process.env;
    const tab = await chooseTab(opts.sessionId, env, opts.targetId);
    const selectedTarget = {
      kind: "browser-tab" as const,
      targetId: tab.targetId,
      title: opts.title ?? (tab.title || "Aba selecionada"),
      url: tab.url,
    };
    const token = randomUUID();
    const params = { tabId: Number(tab.targetId), token };
    // Attach before resetting an approved draft. A busy or inaccessible tab must leave it intact.
    await extensionRequest(opts.sessionId, env, "learn.start", params);
    let session: LearnSessionRecord | undefined;
    try {
      session = opts.redemoId
        ? await startRedemonstration(opts.redemoId, { selectedTarget, goalHint: opts.goalHint }, env)
        : await createLearnSession(
            {
              sourceKind: "browser-tab",
              sourceSessionId: opts.sessionId,
              projectDir: opts.projectDir,
              selectedTarget,
              goalHint: opts.goalHint,
            },
            env,
          );

      const observer = new BrowserLearnObserver(session.id, tab, token, opts.sessionId, env);
      await appendLearnMoment(
        session.id,
        { sourceKind: "browser-tab", kind: "navigate", url: tab.url, pageTitle: tab.title },
        env,
      );
      observer.schedulePoll();
      return observer;
    } catch (err) {
      await extensionRequest(opts.sessionId, env, "learn.cleanup", params).catch(() => {});
      if (session) await pauseLearnSession(session.id, env).catch(() => {});
      throw err;
    }
  }

  private schedulePoll(): void {
    if (this.closed) return;
    this.timer = setTimeout(() => {
      void this.sync("poll").then(() => this.schedulePoll()).catch(() => {});
    }, 500);
    this.timer.unref();
  }

  private sync(mode: "poll" | "pause" | "resume" | "cleanup"): Promise<void> {
    const next = this.pending.then(async () => {
      if (this.closed) throw new Error("Browser observer closed");
      const events: unknown[] = await extensionRequest(this.sessionId, this.env, "learn." + mode, {
        tabId: Number(this.selectedTab.targetId),
        token: this.token,
      });
      for (const event of events) {
        const moment = validateBrowserPayload(event);
        if (moment) await appendLearnMoment(this.demoId, moment, this.env);
      }
    });
    this.pending = next.catch(async () => {
      this.closed = true;
      clearTimeout(this.timer);
      await pauseLearnSession(this.demoId, this.env).catch(() => {});
    });
    return next;
  }

  async flush(): Promise<void> {
    await new Promise((r) => setTimeout(r, 220));
    await this.sync("poll");
  }

  async pause(): Promise<LearnSessionRecord> {
    await this.flush();
    await this.sync("pause");
    return pauseLearnSession(this.demoId, this.env);
  }

  async resume(): Promise<LearnSessionRecord> {
    await this.sync("resume");
    return resumeLearnSession(this.demoId, this.env);
  }

  private async close(): Promise<void> {
    if (!this.closed) await this.sync("cleanup").catch(() => {});
    this.closed = true;
    clearTimeout(this.timer);
    await this.pending;
  }

  async detachAndPause(): Promise<void> {
    await this.flush().catch(() => {});
    await this.close();
    await pauseLearnSession(this.demoId, this.env).catch(() => {});
  }

  async finish(opts: { title?: string; goalHint?: string } = {}): Promise<LearnSessionRecord> {
    await this.flush().catch(() => {});
    await this.close();
    return finishLearnSession(this.demoId, opts, this.env);
  }

  async cancel(): Promise<LearnSessionRecord> {
    await this.close();
    return cancelLearnSession(this.demoId, this.env);
  }
}

export interface ApplyPortableSkillOptions {
  sessionId: string;
  skillMarkdown: string;
  inputs: Record<string, string>;
  url?: string;
  targetId?: string;
  env?: EnvLike;
}

export interface ApplySkillStepReport {
  order: number;
  action: string;
  status: "executed" | "skipped" | "refused";
  matchedLabel?: string;
  detail: string;
}

export interface ApplyPortableSkillResult {
  ok: boolean;
  skillName: string;
  errorCode?:
    | "E_UNAPPROVED_SKILL"
    | "E_UNSUPPORTED_PLAN"
    | "E_MISSING_PARAM"
    | "E_AMBIGUOUS_TARGET"
    | "E_TARGET_NOT_FOUND"
    | "E_SENSITIVE_ACTION"
    | "E_CRITERIA_FAILED";
  error?: string;
  finalUrl: string;
  observedOutcome: string;
  steps: ApplySkillStepReport[];
  criteriaMatched: boolean;
}

type TabRequest = (method: string, params?: Record<string, unknown>) => Promise<any>;

async function checkLivePageSensitivity(
  request: TabRequest,
): Promise<{ safeUrl: string; sensitiveReasons: string[]; documentId: string }> {
  const info: { url: string; title: string; hasPassword: boolean; dialogText: string; documentId: string } =
    await request("learn.inspect");
  const safeUrl = sanitizeUrlForEvidence(info.url);
  const sens = detectSensitiveContext({
    url: info.url,
    title: info.title,
    fieldType: info.hasPassword ? "password" : undefined,
    text: info.dialogText,
  });
  return { safeUrl, documentId: info.documentId, sensitiveReasons: sens.sensitive ? sens.reasons : [] };
}

function buildStepRefusalDetail(
  code: ApplyPortableSkillResult["errorCode"],
  step: ParsedPortableStep,
  outcome: { label?: string; count?: number; candidates?: string[] },
): string {
  if (code === "E_AMBIGUOUS_TARGET") {
    const safeCandidates = (outcome.candidates ?? []).map((c) => sanitizeUntrustedText(c, 80).text);
    return `Alvo ambíguo (${outcome.count} candidatos: ${safeCandidates.join(", ")})`;
  }
  if (code === "E_SENSITIVE_ACTION") {
    return `Controle sensível recusado: ${sanitizeUntrustedText(outcome.label ?? "", 80).text}`;
  }
  return `Alvo semântico não encontrado para passo ${step.order}`;
}

async function executeOnePortableStep(
  request: TabRequest,
  step: ParsedPortableStep,
  inputs: Record<string, string>,
  latestUrl: string,
  stepsReport: ApplySkillStepReport[],
): Promise<{ errorCode?: ApplyPortableSkillResult["errorCode"]; error?: string; safeUrl: string }> {
  if (step.action === "navigate" || step.action === "verify") {
    stepsReport.push({ order: step.order, action: step.action, status: "skipped", detail: step.description });
    return { safeUrl: latestUrl };
  }
  if (step.action === "checkpoint" || step.sensitive) {
    stepsReport.push({ order: step.order, action: step.action, status: "refused", detail: step.description });
    return { errorCode: "E_SENSITIVE_ACTION", error: `Etapa sensível exige ação manual do dono: ${step.description}`, safeUrl: latestUrl };
  }
  const live = await checkLivePageSensitivity(request);
  if (live.sensitiveReasons.length > 0) {
    const reason = live.sensitiveReasons.join("; ");
    stepsReport.push({ order: step.order, action: step.action, status: "refused", detail: reason });
    return { errorCode: "E_SENSITIVE_ACTION", error: `Execução recusada em contexto sensível: ${reason}`, safeUrl: live.safeUrl };
  }
  const value = step.fixedValue ?? (step.parameterRef ? (inputs[step.parameterRef] ?? "") : "");
  const outcome: { ok: boolean; code?: ApplyPortableSkillResult["errorCode"]; label?: string; count?: number; candidates?: string[] } =
    await request("learn.step", { step, value, documentId: live.documentId });
  if (!outcome.ok) {
    const code = outcome.code ?? "E_TARGET_NOT_FOUND";
    const detail = buildStepRefusalDetail(code, step, outcome);
    stepsReport.push({ order: step.order, action: step.action, status: "refused", detail });
    return { errorCode: code, error: detail, safeUrl: live.safeUrl };
  }
  const safeLabel = sanitizeUntrustedText(outcome.label ?? "", 120).text;
  stepsReport.push({ order: step.order, action: step.action, status: "executed", matchedLabel: safeLabel, detail: `Executado em "${safeLabel}"` });
  return { safeUrl: live.safeUrl };
}

async function runPortableSteps(
  request: TabRequest,
  steps: readonly ParsedPortableStep[],
  inputs: Record<string, string>,
  fallbackUrl: string,
  stepsReport: ApplySkillStepReport[],
): Promise<{ errorCode?: ApplyPortableSkillResult["errorCode"]; error?: string; safeUrl: string }> {
  let latestUrl = fallbackUrl;
  for (const step of steps) {
    const res = await executeOnePortableStep(request, step, inputs, latestUrl, stepsReport);
    latestUrl = res.safeUrl;
    if (res.errorCode !== undefined) return res;
  }
  return { safeUrl: latestUrl };
}

function refusedResult(
  skillName: string,
  errorCode: ApplyPortableSkillResult["errorCode"],
  error: string,
  finalUrl: string,
  steps: ApplySkillStepReport[],
): ApplyPortableSkillResult {
  return { ok: false, skillName, errorCode, error, finalUrl, observedOutcome: "", steps, criteriaMatched: false };
}

const NEGATIVE_OUTCOME_RE =
  /\b(?:n[aã]o\s+(?:foi|p[oô]de|conseguiu|salvo|registrad\w*|confirmad\w*|criad\w*|conclu[ií]d\w*)|erro|falha|inv[aá]lid[oa]|recusad[oa]|negad[oa]|bloquead[oa])\b/i;

const CRITERIA_STOPWORDS = new Set([
  "para", "como", "pelo", "pela", "este", "esta", "isso", "tela", "sem", "com", "uma", "exibir",
  "confirmar", "mensagem", "estado", "final", "interface", "erros", "indicando", "visivel",
]);

function normalizeCompare(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function matchesSingleCriterion(normOutcome: string, criterion: string): boolean {
  const quoted = [...criterion.matchAll(/"([^"]{3,40})"/g)].map((m) => normalizeCompare(m[1]!));
  if (quoted.length > 0) {
    return quoted.every((tok) => normOutcome.includes(tok));
  }
  const tokens = normalizeCompare(criterion)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !CRITERIA_STOPWORDS.has(w));
  return tokens.length > 0 && tokens.every((tok) => normOutcome.includes(tok));
}

function matchesApprovedCriteria(outcome: string, criteria: readonly string[]): boolean {
  if (outcome.trim() === "" || NEGATIVE_OUTCOME_RE.test(outcome)) return false;
  const normOutcome = normalizeCompare(outcome);
  return criteria.some((criterion) => matchesSingleCriterion(normOutcome, criterion));
}

async function readFinalOutcome(
  request: TabRequest,
  fallbackUrl: string,
  criteria: readonly string[],
): Promise<{ finalUrl: string; observedOutcome: string; criteriaMatched: boolean }> {
  await new Promise((r) => setTimeout(r, 150));
  const outVal: { url: string; status: string } = await request("learn.outcome");
  const observedOutcome = sanitizeUntrustedText(outVal?.status || "", 260).text;
  const finalUrl = sanitizeUrlForEvidence(outVal?.url ?? fallbackUrl);
  return { finalUrl, observedOutcome, criteriaMatched: matchesApprovedCriteria(observedOutcome, criteria) };
}

function validateSkillBeforeApply(
  skillMarkdown: string,
  inputs: Record<string, string>,
  url: string | undefined,
): { parsed: ReturnType<typeof parsePortableSkillMarkdown> } | { refusal: ApplyPortableSkillResult } {
  const audit = auditSkillMarkdown(skillMarkdown);
  let parsed: ReturnType<typeof parsePortableSkillMarkdown> | undefined;
  try {
    parsed = parsePortableSkillMarkdown(skillMarkdown);
  } catch {
    parsed = undefined;
  }
  const safeUrl = url ? sanitizeUrlForEvidence(url) : "";
  if (!audit.ok || parsed === undefined) {
    const codes = audit.issues.map((i) => i.code).join(", ") || "frontmatter";
    return {
      refusal: refusedResult(
        parsed?.name ?? "",
        "E_UNAPPROVED_SKILL",
        `SKILL.md falhou na auditoria portátil: ${codes}`,
        safeUrl,
        [],
      ),
    };
  }
  if (parsed.metadata.approval_state !== "approved" || parsed.metadata.requires_video_reprocessing !== "false") {
    return {
      refusal: refusedResult(
        parsed.name,
        "E_UNAPPROVED_SKILL",
        "Execução recusada: SKILL.md precisa estar aprovada pelo dono (approval_state=approved) e sem dependência de vídeo.",
        safeUrl,
        [],
      ),
    };
  }
  const executable = parsed.steps.filter((s) => s.action !== "navigate" && s.action !== "verify");
  if (executable.length === 0) {
    return {
      refusal: refusedResult(
        parsed.name,
        "E_UNSUPPORTED_PLAN",
        "SKILL.md não possui passos executáveis (apenas verificação ou vazio).",
        safeUrl,
        [],
      ),
    };
  }
  const missing = parsed.parameters.find((p) => p.required && !inputs[p.name]?.trim());
  if (missing !== undefined) {
    return {
      refusal: refusedResult(
        parsed.name,
        "E_MISSING_PARAM",
        `Parâmetro obrigatório ausente: ${missing.name} (${missing.label})`,
        safeUrl,
        [],
      ),
    };
  }
  return { parsed };
}

/**
 * Execute an owner-approved portable Agent Skills SKILL.md directly in a
 * Brontes Lab browser session using semantic matching only (zero coordinates,
 * zero video reprocessing). Respects human takeover permits and refuses
 * unapproved skills, missing parameters, ambiguity, and sensitive actions.
 */
export async function applyPortableSkillInBrowser(
  opts: ApplyPortableSkillOptions,
): Promise<ApplyPortableSkillResult> {
  const env = opts.env ?? process.env;
  const check = validateSkillBeforeApply(opts.skillMarkdown, opts.inputs, opts.url);
  if ("refusal" in check) return check.refusal;
  const { parsed } = check;
  const stepsReport: ApplySkillStepReport[] = [];

  // Keep the permit between steps so a short handoff cannot split a replay.
  // Each extension request also checks for a pending takeover before acting.
  // What it reports is text of the page.
  return withCapturePermit(opts.sessionId, env, async () => {
    const chosen = await chooseTab(opts.sessionId, env, opts.targetId);
    const request: TabRequest = (method, params) =>
      extensionRequest(opts.sessionId, env, method, { tabId: Number(chosen.targetId), ...params });
    if (opts.url) await request("tabs.navigate", { url: opts.url });

    const initialUrl = sanitizeUrlForEvidence(opts.url ?? String(chosen.url ?? ""));
    const stepRes = await runPortableSteps(request, parsed.steps, opts.inputs, initialUrl, stepsReport);
    if (stepRes.errorCode !== undefined) {
      return refusedResult(parsed.name, stepRes.errorCode, stepRes.error ?? "Passo recusado", stepRes.safeUrl, stepsReport);
    }
    const { finalUrl, observedOutcome, criteriaMatched } = await readFinalOutcome(
      request,
      stepRes.safeUrl,
      parsed.successCriteria,
    );
    return {
      ok: criteriaMatched,
      skillName: parsed.name,
      ...(criteriaMatched
        ? {}
        : { errorCode: "E_CRITERIA_FAILED", error: "Critério de sucesso aprovado não confirmado na tela final." }),
      finalUrl,
      observedOutcome,
      steps: stepsReport,
      criteriaMatched,
    };
  });
}
