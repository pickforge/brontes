import {
  appendLearnMoment,
  cancelLearnSession,
  createLearnSession,
  detectSensitiveContext,
  finishLearnSession,
  parsePortableSkillMarkdown,
  pauseLearnSession,
  resumeLearnSession,
  sanitizeUntrustedText,
  sanitizeUrlForEvidence,
  type EnvLike,
  type LearnSessionRecord,
  type ParsedPortableStep,
  type RawLearnMomentInput,
} from "@pickforge/lab-core";
import { WebSocket } from "ws";
import { attachCdpClient, type CdpClientLease } from "./devtools.js";
import { readBrowserSessionCdpEndpoint } from "./session.js";

const CDP_TIMEOUT_MS = 10_000;

export interface LearnBrowserTabInfo {
  targetId: string;
  title: string;
  url: string;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
  sessionId?: string;
}

class CdpRpcClient {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private readonly listeners = new Set<(msg: CdpMessage) => void>();
  private closed = false;

  constructor(
    private readonly socket: WebSocket,
    private readonly lease: CdpClientLease,
  ) {
    socket.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as CdpMessage;
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry !== undefined) {
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message ?? "CDP error"));
            } else {
              entry.resolve(msg.result ?? {});
            }
          }
          return;
        }
        for (const fn of this.listeners) fn(msg);
      } catch {
        // Ignore malformed frames.
      }
    });
    socket.on("close", () => this.rejectAll(new Error("CDP socket closed")));
  }

  static async connect(sessionId: string, env: EnvLike = process.env): Promise<CdpRpcClient> {
    const endpoint = await readBrowserSessionCdpEndpoint(sessionId, env);
    if (endpoint === undefined) {
      throw new Error(`Browser session ${sessionId} has no live CDP endpoint`);
    }
    const lease = await attachCdpClient(endpoint, CDP_TIMEOUT_MS);
    try {
      const socket = await new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(lease.browserEndpoint);
        const timer = setTimeout(() => {
          ws.terminate();
          reject(new Error("Timed out opening CDP WebSocket"));
        }, CDP_TIMEOUT_MS);
        ws.once("open", () => {
          clearTimeout(timer);
          resolve(ws);
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          reject(err instanceof Error ? err : new Error(String(err)));
        });
      });
      return new CdpRpcClient(socket, lease);
    } catch (err) {
      lease.release();
      throw err;
    }
  }

  onEvent(handler: (msg: CdpMessage) => void): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    cdpSessionId?: string,
  ): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("CDP client closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call timed out: ${method}`));
      }, CDP_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      const payload = { id, method, params, ...(cdpSessionId ? { sessionId: cdpSessionId } : {}) };
      this.socket.send(JSON.stringify(payload));
    });
  }

  private rejectAll(err: Error): void {
    for (const entry of this.pending.values()) entry.reject(err);
    this.pending.clear();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectAll(new Error("CDP client closed"));
    try {
      this.socket.close();
    } catch {
      // Ignore already closed socket.
    }
    this.lease.release();
  }
}

export async function listLearnBrowserTabs(
  sessionId: string,
  env: EnvLike = process.env,
): Promise<LearnBrowserTabInfo[]> {
  const client = await CdpRpcClient.connect(sessionId, env);
  try {
    const res = await client.send("Target.getTargets");
    const infos = (res.targetInfos as Array<Record<string, unknown>> | undefined) ?? [];
    return infos
      .filter((t) => t.type === "page" && typeof t.targetId === "string")
      .map((t) => ({
        targetId: String(t.targetId),
        title: sanitizeUntrustedText(String(t.title ?? ""), 120).text,
        url: sanitizeUrlForEvidence(String(t.url ?? "about:blank")),
      }));
  } finally {
    await client.close();
  }
}

/**
 * In-page semantic observer script for the ONE explicitly selected tab.
 * Never attaches keydown/keyup/keypress/clipboard/microphone listeners.
 * Blocks password/OTP/payment/auth fields before emitting anything over CDP.
 */
const TAB_OBSERVER_SCRIPT = `(function(mode) {
  const BADGE_ID = "__brontes_learn_indicator";
  const STATE_KEY = "__brontesLearnObserver";
  function setBadge(text, active, paused) {
    let el = document.getElementById(BADGE_ID);
    if (!active) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement("div");
      el.id = BADGE_ID;
      el.setAttribute("data-brontes-learn-indicator", "true");
      el.style.cssText = "position:fixed;top:12px;right:12px;z-index:2147483647;padding:6px 12px;border-radius:999px;font:600 12px/1.2 system-ui,sans-serif;pointer-events:none;box-shadow:0 6px 18px rgba(0,0,0,0.35);";
      (document.body || document.documentElement).appendChild(el);
    }
    el.style.background = paused ? "#353538" : "#ff7a1a";
    el.style.color = paused ? "#f2f2f3" : "#0a0a0b";
    el.textContent = text;
  }
  if (mode === "cleanup") {
    const cur = window[STATE_KEY];
    if (cur) {
      document.removeEventListener("change", cur.onChange, true);
      document.removeEventListener("click", cur.onClick, true);
      document.removeEventListener("submit", cur.onSubmit, true);
      delete window[STATE_KEY];
    }
    setBadge("", false, false);
    return;
  }
  if (mode === "pause") {
    if (window[STATE_KEY]) window[STATE_KEY].paused = true;
    setBadge("Brontes Aprender · Pausado", true, true);
    return;
  }
  if (mode === "resume") {
    if (window[STATE_KEY]) window[STATE_KEY].paused = false;
    setBadge("Brontes Aprender · Gravando", true, false);
    return;
  }
  const SENSITIVE_RE = /password|passwd|senha|otp|2fa|mfa|cvv|cvc|credit.?card|cart[aã]o|token|secret|autorizar\\s+pagamento|pagar|excluir\\s+conta/i;
  function getLabel(el) {
    const aria = el.getAttribute && el.getAttribute("aria-label");
    if (aria) return aria.trim();
    if (el.id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lbl && lbl.textContent) return lbl.textContent.trim();
    }
    const parentLabel = el.closest && el.closest("label");
    if (parentLabel) {
      const clone = parentLabel.cloneNode(true);
      clone.querySelectorAll("input, select, textarea, button").forEach((n) => n.remove());
      const txt = (clone.textContent || "").trim();
      if (txt) return txt;
    }
    if (el.placeholder) return el.placeholder.trim();
    return (el.innerText || el.textContent || el.name || "").trim().slice(0, 120);
  }
  function getLandmark(el) {
    const sec = el.closest && el.closest("form, section, main, [role='region'], [role='dialog']");
    if (!sec) return undefined;
    const h = sec.querySelector("h1, h2, h3, legend");
    return h ? h.textContent.trim().slice(0, 80) : (sec.getAttribute("aria-label") || undefined);
  }
  function isSensitiveEl(el, label) {
    const t = (el.type || "").toLowerCase();
    const ac = (el.getAttribute && el.getAttribute("autocomplete") || "").toLowerCase();
    if (t === "password" || /password|one-time-code|cc-/.test(ac)) return true;
    return SENSITIVE_RE.test(label + " " + (el.name || "") + " " + (el.id || ""));
  }
  function emit(payload) {
    if (typeof window.__brontesLearnEmit === "function") {
      window.__brontesLearnEmit(JSON.stringify(payload));
    }
  }
  function buildTarget(el, label) {
    const tag = (el.tagName || "").toLowerCase();
    const role = el.getAttribute && el.getAttribute("role") || (tag === "button" || el.type === "submit" ? "button" : tag === "select" ? "combobox" : tag === "a" ? "link" : "textbox");
    const opts = tag === "select" ? Array.from(el.options || []).map(o => (o.textContent || o.value || "").trim()).filter(Boolean) : undefined;
    return {
      role, name: label, label,
      placeholder: el.placeholder || undefined,
      landmark: getLandmark(el),
      fieldType: el.type || tag,
      autocomplete: el.getAttribute && el.getAttribute("autocomplete") || undefined,
      options: opts
    };
  }
  function readOutcome() {
    const node = document.querySelector("[role='status'], [role='alert'], [data-status], .confirmation, .result, .status-banner");
    return node ? (node.textContent || "").trim().slice(0, 180) : undefined;
  }
  const onChange = (ev) => {
    const st = window[STATE_KEY];
    if (!st || st.paused) return;
    const el = ev.target;
    if (!el || !el.tagName) return;
    const label = getLabel(el);
    if (isSensitiveEl(el, label)) {
      emit({ kind: "sensitive-blocked", url: location.href, pageTitle: document.title, target: { label, fieldType: el.type || "input" }, blockedReason: "Campo sensível bloqueado na aba selecionada" });
      return;
    }
    const tag = el.tagName.toLowerCase();
    if (tag === "select") {
      const sel = el.options[el.selectedIndex];
      emit({ kind: "select", url: location.href, pageTitle: document.title, target: buildTarget(el, label), valueSample: sel ? (sel.textContent || sel.value || "").trim() : el.value, isVariableCandidate: true });
    } else if (el.type === "checkbox" || el.type === "radio") {
      emit({ kind: "toggle", url: location.href, pageTitle: document.title, target: buildTarget(el, label), valueSample: String(Boolean(el.checked)), isVariableCandidate: true });
    } else if (tag === "input" || tag === "textarea") {
      emit({ kind: "fill", url: location.href, pageTitle: document.title, target: buildTarget(el, label), valueSample: String(el.value || "").slice(0, 120), isVariableCandidate: true });
    }
  };
  const onClick = (ev) => {
    const st = window[STATE_KEY];
    if (!st || st.paused) return;
    const raw = ev.target;
    const el = raw && raw.closest ? raw.closest("button, a, [role='button'], input[type='submit']") : null;
    if (!el) return;
    const label = getLabel(el);
    if (isSensitiveEl(el, label)) {
      emit({ kind: "sensitive-blocked", url: location.href, pageTitle: document.title, target: { role: "button", label }, blockedReason: "Ação sensível bloqueada na aba selecionada" });
      return;
    }
    setTimeout(() => {
      emit({ kind: "click", url: location.href, pageTitle: document.title, target: buildTarget(el, label), outcomeHint: readOutcome() });
    }, 80);
  };
  const onSubmit = (ev) => {
    const st = window[STATE_KEY];
    if (!st || st.paused) return;
    const form = ev.target;
    setTimeout(() => {
      const out = readOutcome();
      if (out) emit({ kind: "verify", url: location.href, pageTitle: document.title, target: { role: "status", label: getLandmark(form) || "Resultado" }, outcomeHint: out });
    }, 120);
  };
  if (window[STATE_KEY]) {
    window[STATE_KEY].paused = false;
  } else {
    window[STATE_KEY] = { paused: false, onChange, onClick, onSubmit };
    document.addEventListener("change", onChange, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("submit", onSubmit, true);
  }
  setBadge("Brontes Aprender · Gravando", true, false);
})`;

export interface StartBrowserLearnOptions {
  sessionId: string;
  targetId?: string;
  title?: string;
  goalHint?: string;
  env?: EnvLike;
}

/**
 * Live explicit browser demonstration observer attached strictly to one
 * selected tab inside a Brontes Lab browser session.
 */
export class BrowserLearnObserver {
  private paused = false;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly offEvent: () => void;

  private constructor(
    public readonly demoId: string,
    public readonly selectedTab: LearnBrowserTabInfo,
    private readonly client: CdpRpcClient,
    private readonly cdpSessionId: string,
    private readonly env: EnvLike,
  ) {
    this.offEvent = client.onEvent((msg) => {
      if (msg.sessionId !== this.cdpSessionId) return;
      if (msg.method === "Runtime.bindingCalled" && msg.params?.name === "__brontesLearnEmit") {
        const rawText = String(msg.params.payload ?? "");
        this.enqueueMomentPayload(rawText);
      }
    });
  }

  static async start(opts: StartBrowserLearnOptions): Promise<BrowserLearnObserver> {
    const env = opts.env ?? process.env;
    const client = await CdpRpcClient.connect(opts.sessionId, env);
    try {
      const targetRes = await client.send("Target.getTargets");
      const pages = ((targetRes.targetInfos as Array<Record<string, unknown>> | undefined) ?? [])
        .filter((t) => t.type === "page" && typeof t.targetId === "string");
      const chosen = opts.targetId
        ? pages.find((t) => t.targetId === opts.targetId)
        : pages[0];
      if (!chosen) {
        throw new Error("Nenhuma aba selecionável encontrada na sessão de navegador Lab.");
      }
      const tab: LearnBrowserTabInfo = {
        targetId: String(chosen.targetId),
        title: sanitizeUntrustedText(String(chosen.title ?? ""), 120).text,
        url: sanitizeUrlForEvidence(String(chosen.url ?? "about:blank")),
      };
      const attached = await client.send("Target.attachToTarget", {
        targetId: tab.targetId,
        flatten: true,
      });
      const cdpSessionId = String(attached.sessionId);
      await client.send("Runtime.enable", {}, cdpSessionId);
      await client.send("Runtime.addBinding", { name: "__brontesLearnEmit" }, cdpSessionId);

      const session = await createLearnSession(
        {
          sourceKind: "browser-tab",
          sourceSessionId: opts.sessionId,
          selectedTarget: {
            kind: "browser-tab",
            targetId: tab.targetId,
            title: opts.title ?? (tab.title || "Aba selecionada"),
            url: tab.url,
          },
          goalHint: opts.goalHint,
        },
        env,
      );

      await appendLearnMoment(
        session.id,
        {
          sourceKind: "browser-tab",
          kind: "navigate",
          url: tab.url,
          pageTitle: tab.title,
        },
        env,
      );

      const observer = new BrowserLearnObserver(session.id, tab, client, cdpSessionId, env);
      await observer.evalMode("start");
      return observer;
    } catch (err) {
      await client.close();
      throw err;
    }
  }

  private enqueueMomentPayload(rawJson: string): void {
    if (this.paused) return;
    let parsed: RawLearnMomentInput;
    try {
      parsed = JSON.parse(rawJson) as RawLearnMomentInput;
    } catch {
      return;
    }
    this.writeChain = this.writeChain
      .then(async () => {
        await appendLearnMoment(this.demoId, { ...parsed, sourceKind: "browser-tab" }, this.env);
      })
      .catch(() => {});
  }

  private async evalMode(mode: "start" | "pause" | "resume" | "cleanup"): Promise<void> {
    await this.client.send(
      "Runtime.evaluate",
      { expression: `${TAB_OBSERVER_SCRIPT}(${JSON.stringify(mode)});`, awaitPromise: false },
      this.cdpSessionId,
    );
  }

  /** Run a synthetic interaction or DOM expression inside the selected tab (for Lab E2E proof). */
  async evaluateInTab(expression: string): Promise<unknown> {
    const res = await this.client.send(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true },
      this.cdpSessionId,
    );
    return (res.result as { value?: unknown } | undefined)?.value;
  }

  async flush(): Promise<void> {
    await new Promise((r) => setTimeout(r, 220));
    await this.writeChain;
  }

  async pause(): Promise<LearnSessionRecord> {
    await this.flush();
    this.paused = true;
    await this.evalMode("pause");
    return pauseLearnSession(this.demoId, this.env);
  }

  async resume(): Promise<LearnSessionRecord> {
    this.paused = false;
    await this.evalMode("resume");
    return resumeLearnSession(this.demoId, this.env);
  }

  async finish(opts: { title?: string; goalHint?: string } = {}): Promise<LearnSessionRecord> {
    await this.flush();
    this.paused = true;
    await this.evalMode("cleanup").catch(() => {});
    this.offEvent();
    await this.client.close();
    return finishLearnSession(this.demoId, opts, this.env);
  }

  async cancel(): Promise<LearnSessionRecord> {
    this.paused = true;
    await this.evalMode("cleanup").catch(() => {});
    this.offEvent();
    await this.client.close();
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

const SEMANTIC_STEP_EXECUTOR = `(function(step, value) {
  function norm(s) {
    return String(s || "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").toLowerCase().replace(/\\s+/g, " ").trim();
  }
  function getLabel(el) {
    const aria = el.getAttribute && el.getAttribute("aria-label");
    if (aria) return aria.trim();
    if (el.id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lbl && lbl.textContent) return lbl.textContent.trim();
    }
    const parentLabel = el.closest && el.closest("label");
    if (parentLabel) {
      const clone = parentLabel.cloneNode(true);
      clone.querySelectorAll("input, select, textarea, button").forEach((n) => n.remove());
      const txt = (clone.textContent || "").trim();
      if (txt) return txt;
    }
    if (el.placeholder) return el.placeholder.trim();
    return (el.innerText || el.textContent || el.name || "").trim();
  }
  const SENSITIVE_RE = /password|passwd|senha|otp|2fa|mfa|cvv|cvc|credit.?card|cart[aã]o|autorizar\\s+pagamento|pagar|excluir\\s+conta/i;
  function isSensitive(el, label) {
    const t = (el.type || "").toLowerCase();
    const ac = (el.getAttribute && el.getAttribute("autocomplete") || "").toLowerCase();
    if (t === "password" || /password|one-time-code|cc-/.test(ac)) return true;
    return SENSITIVE_RE.test(label + " " + (el.name || "") + " " + (el.id || ""));
  }
  const wanted = norm(step.targetLabel || step.targetName || step.targetPlaceholder || "");
  const selector = step.action === "click"
    ? "button, a, [role='button'], input[type='submit']"
    : step.action === "select"
      ? "select"
      : "input, textarea";
  const all = Array.from(document.querySelectorAll(selector)).filter((el) => {
    const style = window.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && !el.disabled;
  });
  const exact = all.filter((el) => norm(getLabel(el)) === wanted);
  const partial = exact.length > 0 ? exact : all.filter((el) => {
    const lbl = norm(getLabel(el));
    const ph = norm(el.placeholder || "");
    return wanted !== "" && (lbl.includes(wanted) || wanted.includes(lbl) || (ph !== "" && ph.includes(wanted)));
  });
  if (partial.length === 0) return { ok: false, code: "E_TARGET_NOT_FOUND", count: 0 };
  if (partial.length > 1) {
    return { ok: false, code: "E_AMBIGUOUS_TARGET", count: partial.length, candidates: partial.map(getLabel) };
  }
  const el = partial[0];
  const label = getLabel(el);
  if (isSensitive(el, label)) {
    return { ok: false, code: "E_SENSITIVE_ACTION", label };
  }
  if (step.action === "fill") {
    el.focus();
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (step.action === "select") {
    const wantVal = norm(value);
    const opt = Array.from(el.options || []).find((o) => norm(o.textContent) === wantVal || norm(o.value) === wantVal);
    if (!opt) return { ok: false, code: "E_TARGET_NOT_FOUND", count: 0, detail: "Opção não encontrada" };
    el.value = opt.value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (step.action === "toggle") {
    el.checked = value === "true" || value === "1" || value === "sim";
    el.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (step.action === "click") {
    el.click();
  }
  return { ok: true, label };
})`;

async function evaluateStep(
  client: CdpRpcClient,
  cdpSessionId: string,
  step: ParsedPortableStep,
  value: string,
): Promise<{ ok: boolean; code?: string; label?: string; count?: number; candidates?: string[] }> {
  const res = await client.send(
    "Runtime.evaluate",
    {
      expression: `${SEMANTIC_STEP_EXECUTOR}(${JSON.stringify(step)}, ${JSON.stringify(value)});`,
      returnByValue: true,
    },
    cdpSessionId,
  );
  return ((res.result as { value?: unknown } | undefined)?.value ?? { ok: false, code: "E_TARGET_NOT_FOUND" }) as {
    ok: boolean;
    code?: string;
    label?: string;
    count?: number;
    candidates?: string[];
  };
}

async function attachPageForApply(
  client: CdpRpcClient,
  targetId: string | undefined,
  url: string | undefined,
): Promise<{ cdpSessionId: string; safeUrl: string; sensitiveReasons: string[] }> {
  const targetRes = await client.send("Target.getTargets");
  const pages = ((targetRes.targetInfos as Array<Record<string, unknown>> | undefined) ?? [])
    .filter((t) => t.type === "page" && typeof t.targetId === "string");
  const chosen = targetId ? pages.find((t) => t.targetId === targetId) : pages[0];
  if (!chosen) throw new Error("Nenhuma aba aberta na sessão Lab.");
  const attached = await client.send("Target.attachToTarget", {
    targetId: String(chosen.targetId),
    flatten: true,
  });
  const cdpSessionId = String(attached.sessionId);
  await client.send("Page.enable", {}, cdpSessionId);
  await client.send("Runtime.enable", {}, cdpSessionId);
  if (url) {
    await client.send("Page.navigate", { url }, cdpSessionId);
    await new Promise((r) => setTimeout(r, 350));
  }
  const pageInfoRes = await client.send(
    "Runtime.evaluate",
    {
      expression: `({ url: location.href, title: document.title, hasPassword: Boolean(document.querySelector('input[type="password"]')) })`,
      returnByValue: true,
    },
    cdpSessionId,
  );
  const pageInfo = (pageInfoRes.result as { value?: { url: string; title: string; hasPassword: boolean } })?.value;
  const safeUrl = sanitizeUrlForEvidence(pageInfo?.url ?? url ?? "");
  const pageSens = detectSensitiveContext({
    url: pageInfo?.url,
    title: pageInfo?.title,
    fieldType: pageInfo?.hasPassword ? "password" : undefined,
  });
  return { cdpSessionId, safeUrl, sensitiveReasons: pageSens.sensitive ? pageSens.reasons : [] };
}

function buildStepRefusalDetail(
  code: ApplyPortableSkillResult["errorCode"],
  step: ParsedPortableStep,
  outcome: { label?: string; count?: number; candidates?: string[] },
): string {
  if (code === "E_AMBIGUOUS_TARGET") {
    return `Alvo ambíguo (${outcome.count} candidatos: ${(outcome.candidates ?? []).join(", ")})`;
  }
  if (code === "E_SENSITIVE_ACTION") {
    return `Controle sensível recusado: ${outcome.label ?? ""}`;
  }
  return `Alvo semântico não encontrado para passo ${step.order}`;
}

async function runPortableSteps(
  client: CdpRpcClient,
  cdpSessionId: string,
  steps: readonly ParsedPortableStep[],
  inputs: Record<string, string>,
  stepsReport: ApplySkillStepReport[],
): Promise<{ errorCode?: ApplyPortableSkillResult["errorCode"]; error?: string }> {
  for (const step of steps) {
    if (step.action === "navigate" || step.action === "verify") {
      stepsReport.push({ order: step.order, action: step.action, status: "skipped", detail: step.description });
      continue;
    }
    if (step.action === "checkpoint" || step.sensitive) {
      stepsReport.push({ order: step.order, action: step.action, status: "refused", detail: step.description });
      return {
        errorCode: "E_SENSITIVE_ACTION",
        error: `Etapa sensível exige ação manual do dono: ${step.description}`,
      };
    }
    const value = step.parameterRef ? (inputs[step.parameterRef] ?? "") : "";
    const outcome = await evaluateStep(client, cdpSessionId, step, value);
    if (!outcome.ok) {
      const code = (outcome.code ?? "E_TARGET_NOT_FOUND") as ApplyPortableSkillResult["errorCode"];
      const detail = buildStepRefusalDetail(code, step, outcome);
      stepsReport.push({ order: step.order, action: step.action, status: "refused", detail });
      return { errorCode: code, error: detail };
    }
    stepsReport.push({
      order: step.order,
      action: step.action,
      status: "executed",
      matchedLabel: outcome.label,
      detail: `Executado em "${outcome.label ?? ""}"`,
    });
  }
  return {};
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

async function readFinalOutcome(
  client: CdpRpcClient,
  cdpSessionId: string,
  fallbackUrl: string,
): Promise<{ finalUrl: string; observedOutcome: string; criteriaMatched: boolean }> {
  await new Promise((r) => setTimeout(r, 150));
  const outcomeRes = await client.send(
    "Runtime.evaluate",
    {
      expression: `({ url: location.href, status: (document.querySelector("[role='status'], [role='alert'], [data-status], .confirmation, .result, .status-banner")?.textContent || "").trim(), bodyText: (document.body?.innerText || "").slice(0, 600) })`,
      returnByValue: true,
    },
    cdpSessionId,
  );
  const outVal = (outcomeRes.result as { value?: { url: string; status: string; bodyText: string } })?.value;
  const observedOutcome = sanitizeUntrustedText(outVal?.status || outVal?.bodyText || "", 260).text;
  const finalUrl = sanitizeUrlForEvidence(outVal?.url ?? fallbackUrl);
  const criteriaMatched =
    observedOutcome.length > 0 && /(?:registrad|confirmad|sucesso|protocolo|salvo|criad)/i.test(observedOutcome);
  return { finalUrl, observedOutcome, criteriaMatched };
}

/**
 * Execute a portable Agent Skills SKILL.md directly in a Brontes Lab browser
 * session using semantic matching only (zero coordinates, zero video
 * reprocessing). Refuses missing parameters, ambiguity, and sensitive actions.
 */
export async function applyPortableSkillInBrowser(
  opts: ApplyPortableSkillOptions,
): Promise<ApplyPortableSkillResult> {
  const env = opts.env ?? process.env;
  const parsed = parsePortableSkillMarkdown(opts.skillMarkdown);
  const stepsReport: ApplySkillStepReport[] = [];
  const missing = parsed.parameters.find((p) => p.required && !opts.inputs[p.name]?.trim());
  if (missing !== undefined) {
    return refusedResult(
      parsed.name,
      "E_MISSING_PARAM",
      `Parâmetro obrigatório ausente: ${missing.name} (${missing.label})`,
      opts.url ? sanitizeUrlForEvidence(opts.url) : "",
      stepsReport,
    );
  }

  const client = await CdpRpcClient.connect(opts.sessionId, env);
  try {
    const page = await attachPageForApply(client, opts.targetId, opts.url);
    if (page.sensitiveReasons.length > 0) {
      const reason = page.sensitiveReasons.join("; ");
      return refusedResult(parsed.name, "E_SENSITIVE_ACTION", `Execução recusada em página sensível: ${reason}`, page.safeUrl, [
        { order: 0, action: "checkpoint", status: "refused", detail: reason },
      ]);
    }
    const stepErr = await runPortableSteps(client, page.cdpSessionId, parsed.steps, opts.inputs, stepsReport);
    if (stepErr.errorCode !== undefined) {
      return refusedResult(parsed.name, stepErr.errorCode, stepErr.error ?? "Passo recusado", page.safeUrl, stepsReport);
    }
    const { finalUrl, observedOutcome, criteriaMatched } = await readFinalOutcome(client, page.cdpSessionId, page.safeUrl);
    return {
      ok: criteriaMatched,
      skillName: parsed.name,
      ...(criteriaMatched ? {} : { errorCode: "E_CRITERIA_FAILED", error: "Critério de sucesso não confirmado na tela final." }),
      finalUrl,
      observedOutcome,
      steps: stepsReport,
      criteriaMatched,
    };
  } finally {
    await client.close();
  }
}
