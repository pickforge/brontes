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
  withAgentPermit,
  type EnvLike,
  type LearnMomentKind,
  type LearnSessionRecord,
  type ParsedPortableStep,
  type RawLearnMomentInput,
} from "@pickforge/lab-core";
import { WebSocket } from "ws";
import { attachCdpClient, CdpAlreadyAttachedError, type CdpClientLease } from "./devtools.js";
import { readBrowserSessionCdpEndpoint } from "./session.js";

const CDP_TIMEOUT_MS = 10_000;
const ISOLATED_WORLD_NAME = "brontes-learn-isolated";
const ALLOWED_BROWSER_KINDS = new Set<LearnMomentKind>([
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

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
  sessionId?: string;
}

/**
 * The relay holds one client per session and frees it a moment after close, so a
 * tab listing right before a start can still hold the slot. Wait briefly for it.
 */
async function attachLearnCdpClient(endpoint: Parameters<typeof attachCdpClient>[0]): Promise<CdpClientLease> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await attachCdpClient(endpoint, CDP_TIMEOUT_MS);
    } catch (err) {
      if (!(err instanceof CdpAlreadyAttachedError) || attempt >= 10) throw err;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

class CdpRpcClient {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private readonly listeners = new Set<(msg: CdpMessage) => void>();
  private readonly closeListeners = new Set<() => void>();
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
            if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
            else entry.resolve(msg.result ?? {});
          }
          return;
        }
        for (const fn of this.listeners) fn(msg);
      } catch {
        // Ignore malformed frames.
      }
    });
    // Release the separate CDP lease immediately on unexpected socket close (A17).
    socket.on("close", () => {
      if (!this.closed) {
        this.closed = true;
        this.lease.release();
      }
      this.rejectAll(new Error("CDP socket closed"));
      for (const fn of this.closeListeners) fn();
    });
  }

  static async connect(sessionId: string, env: EnvLike = process.env): Promise<CdpRpcClient> {
    const endpoint = await readBrowserSessionCdpEndpoint(sessionId, env);
    if (endpoint === undefined) {
      throw new Error(`Browser session ${sessionId} has no live CDP endpoint`);
    }
    const lease = await attachLearnCdpClient(endpoint);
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

  onClose(handler: () => void): () => void {
    this.closeListeners.add(handler);
    return () => this.closeListeners.delete(handler);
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
 * Isolated-world semantic observer script for the ONE explicitly selected tab.
 * Never attaches keydown/keyup/keypress/clipboard/microphone listeners.
 * Blocks sensitive fields AND sensitive form/page contexts before reading values.
 * Never truncates before Node-side redaction (A4/A26/O8).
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
    const cur = globalThis[STATE_KEY];
    if (cur) {
      document.removeEventListener("change", cur.onChange, true);
      document.removeEventListener("click", cur.onClick, true);
      document.removeEventListener("submit", cur.onSubmit, true);
      delete globalThis[STATE_KEY];
    }
    setBadge("", false, false);
    return;
  }
  if (mode === "pause" && globalThis[STATE_KEY]) {
    globalThis[STATE_KEY].paused = true;
    setBadge("Brontes Aprender · Pausado", true, true);
    return;
  }
  if (mode === "resume" && globalThis[STATE_KEY]) {
    globalThis[STATE_KEY].paused = false;
    setBadge("Brontes Aprender · Gravando", true, false);
    return;
  }
  const SENSITIVE_RE = /password|passwd|senha|otp|2fa|mfa|cvv|cvc|credit.?card|cart[aã]o|token|secret|login|sign.?in|entrar|oauth|permiss|autorizar\\s+pagamento|pagar|checkout|excluir\\s+conta/i;
  function cleanLabelText(lbl) {
    const clone = lbl.cloneNode(true);
    clone.querySelectorAll("input, select, textarea, button, option").forEach((n) => n.remove());
    return (clone.textContent || "").trim();
  }
  function getLabel(el) {
    const aria = el.getAttribute && el.getAttribute("aria-label");
    if (aria) return aria.trim();
    if (el.id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      const txt = lbl ? cleanLabelText(lbl) : "";
      if (txt) return txt;
    }
    const parentLabel = el.closest && el.closest("label");
    if (parentLabel) {
      const txt = cleanLabelText(parentLabel);
      if (txt) return txt;
    }
    if (el.placeholder) return el.placeholder.trim();
    const tag = (el.tagName || "").toLowerCase();
    // Never read prefilled form values (textarea/input/select textContent) as labels (A4).
    if (tag === "input" || tag === "textarea" || tag === "select") return (el.name || "").trim();
    return (el.innerText || el.textContent || el.name || "").trim();
  }
  function getLandmark(el) {
    const sec = el.closest && el.closest("form, section, main, [role='region'], [role='dialog'], dialog");
    if (!sec) return undefined;
    const h = sec.querySelector("h1, h2, h3, legend");
    return h ? (h.textContent || "").trim() : (sec.getAttribute("aria-label") || undefined);
  }
  function isSensitiveContext(el, label) {
    const t = (el.type || "").toLowerCase();
    const ac = (el.getAttribute && el.getAttribute("autocomplete") || "").toLowerCase();
    if (t === "password" || /password|one-time-code|cc-/.test(ac)) return true;
    const form = el.closest && el.closest("form, [role='dialog'], dialog");
    const formText = form ? (form.getAttribute("action") || "") + " " + (form.querySelector("h1,h2,h3,legend")?.textContent || "") : "";
    const isAuthForm = Boolean(form && form.querySelector("input[type='password']") && /login|sign.?in|entrar|auth/i.test(formText + " " + document.title + " " + location.pathname));
    if (isAuthForm) return true;
    return SENSITIVE_RE.test(label + " " + (el.name || "") + " " + (el.id || "") + " " + formText);
  }
  function emit(payload) {
    if (typeof globalThis.__brontesLearnEmit === "function") {
      globalThis.__brontesLearnEmit(JSON.stringify(payload));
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
    return node ? (node.textContent || "").trim() : undefined;
  }
  const onChange = (ev) => {
    const st = globalThis[STATE_KEY];
    if (!st || st.paused) return;
    const el = ev.target;
    if (!el || !el.tagName) return;
    const label = getLabel(el);
    if (isSensitiveContext(el, label)) {
      emit({ kind: "sensitive-blocked", url: location.href, pageTitle: document.title, target: { label, fieldType: el.type || "input" }, blockedReason: "Campo ou formulário sensível bloqueado na aba selecionada" });
      return;
    }
    const tag = el.tagName.toLowerCase();
    if (tag === "select") {
      const sel = el.options[el.selectedIndex];
      emit({ kind: "select", url: location.href, pageTitle: document.title, target: buildTarget(el, label), valueSample: sel ? (sel.textContent || sel.value || "").trim() : el.value, isVariableCandidate: true });
    } else if (el.type === "checkbox" || el.type === "radio") {
      emit({ kind: "toggle", url: location.href, pageTitle: document.title, target: buildTarget(el, label), valueSample: String(Boolean(el.checked)), isVariableCandidate: true });
    } else if (tag === "input" || tag === "textarea") {
      emit({ kind: "fill", url: location.href, pageTitle: document.title, target: buildTarget(el, label), isVariableCandidate: true });
    }
  };
  const onClick = (ev) => {
    const st = globalThis[STATE_KEY];
    if (!st || st.paused) return;
    const raw = ev.target;
    const el = raw && raw.closest ? raw.closest("button, a, [role='button'], input[type='submit']") : null;
    if (!el) return;
    const label = getLabel(el);
    if (isSensitiveContext(el, label)) {
      emit({ kind: "sensitive-blocked", url: location.href, pageTitle: document.title, target: { role: "button", label }, blockedReason: "Ação sensível bloqueada na aba selecionada" });
      return;
    }
    setTimeout(() => {
      emit({ kind: "click", url: location.href, pageTitle: document.title, target: buildTarget(el, label), outcomeHint: readOutcome() });
    }, 80);
  };
  const onSubmit = (ev) => {
    const st = globalThis[STATE_KEY];
    if (!st || st.paused) return;
    const form = ev.target;
    setTimeout(() => {
      const out = readOutcome();
      if (out) emit({ kind: "verify", url: location.href, pageTitle: document.title, target: { role: "status", label: getLandmark(form) || "Resultado" }, outcomeHint: out });
    }, 120);
  };
  const startPaused = mode === "pause";
  if (globalThis[STATE_KEY]) {
    globalThis[STATE_KEY].paused = startPaused;
  } else {
    globalThis[STATE_KEY] = { paused: startPaused, onChange, onClick, onSubmit };
    document.addEventListener("change", onChange, true);
    document.addEventListener("click", onClick, true);
    document.addEventListener("submit", onSubmit, true);
  }
  setBadge(startPaused ? "Brontes Aprender · Pausado" : "Brontes Aprender · Gravando", true, startPaused);
})`;

function validateBrowserPayload(rawJson: string): RawLearnMomentInput | undefined {
  let parsed: Record<string, unknown>;
  try {
    const val: unknown = JSON.parse(rawJson);
    if (val === null || typeof val !== "object") return undefined;
    parsed = val as Record<string, unknown>;
  } catch {
    return undefined;
  }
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

/**
 * Live explicit browser demonstration observer attached strictly to one
 * selected tab inside an isolated CDP world. Survives navigation, respects
 * pause/resume, and releases its CDP lease immediately on close or disconnect.
 */
export class BrowserLearnObserver {
  private paused = false;
  private disconnected = false;
  private isolatedContextId: number | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly offEvent: () => void;
  private readonly offClose: () => void;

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
        this.enqueueMomentPayload(String(msg.params.payload ?? ""));
      } else if (msg.method === "Page.frameNavigated") {
        const frame = msg.params?.frame as { id?: string; parentId?: string; url?: string } | undefined;
        if (frame && !frame.parentId && typeof frame.id === "string") {
          void this.reattachAfterNavigation(frame.id, frame.url);
        }
      }
    });
    this.offClose = client.onClose(() => {
      this.disconnected = true;
      this.paused = true;
      void pauseLearnSession(this.demoId, this.env).catch(() => {});
    });
  }

  static async start(opts: StartBrowserLearnOptions): Promise<BrowserLearnObserver> {
    const env = opts.env ?? process.env;
    const client = await CdpRpcClient.connect(opts.sessionId, env);
    try {
      const targetRes = await client.send("Target.getTargets");
      const pages = ((targetRes.targetInfos as Array<Record<string, unknown>> | undefined) ?? [])
        .filter((t) => t.type === "page" && typeof t.targetId === "string");
      const chosen = opts.targetId ? pages.find((t) => t.targetId === opts.targetId) : pages[0];
      if (!chosen) throw new Error("Nenhuma aba selecionável encontrada na sessão de navegador Lab.");
      const tab: LearnBrowserTabInfo = {
        targetId: String(chosen.targetId),
        title: sanitizeUntrustedText(String(chosen.title ?? ""), 120).text,
        url: sanitizeUrlForEvidence(String(chosen.url ?? "about:blank")),
      };
      const attached = await client.send("Target.attachToTarget", { targetId: tab.targetId, flatten: true });
      const cdpSessionId = String(attached.sessionId);
      await client.send("Page.enable", {}, cdpSessionId);
      await client.send("Runtime.enable", {}, cdpSessionId);
      // Bind strictly to our isolated world so main-world page scripts cannot forge events (O8).
      await client.send(
        "Runtime.addBinding",
        { name: "__brontesLearnEmit", executionContextName: ISOLATED_WORLD_NAME },
        cdpSessionId,
      );

      const selectedTarget = {
        kind: "browser-tab" as const,
        targetId: tab.targetId,
        title: opts.title ?? (tab.title || "Aba selecionada"),
        url: tab.url,
      };
      const session = opts.redemoId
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

      await appendLearnMoment(
        session.id,
        { sourceKind: "browser-tab", kind: "navigate", url: tab.url, pageTitle: tab.title },
        env,
      );

      const observer = new BrowserLearnObserver(session.id, tab, client, cdpSessionId, env);
      await observer.attachIsolatedWorld();
      await observer.evalMode("start");
      return observer;
    } catch (err) {
      await client.close();
      throw err;
    }
  }

  private async attachIsolatedWorld(frameId?: string): Promise<void> {
    let targetFrameId = frameId;
    if (!targetFrameId) {
      const tree = await this.client.send("Page.getFrameTree", {}, this.cdpSessionId);
      targetFrameId = (tree.frameTree as { frame?: { id?: string } } | undefined)?.frame?.id;
    }
    if (!targetFrameId) return;
    const world = await this.client.send(
      "Page.createIsolatedWorld",
      { frameId: targetFrameId, worldName: ISOLATED_WORLD_NAME, grantUniveralAccess: false },
      this.cdpSessionId,
    );
    this.isolatedContextId = typeof world.executionContextId === "number" ? world.executionContextId : undefined;
  }

  private async reattachAfterNavigation(frameId: string, rawUrl?: string): Promise<void> {
    try {
      await this.attachIsolatedWorld(frameId);
      await this.evalMode(this.paused ? "pause" : "start");
      if (!this.paused && rawUrl) {
        this.writeChain = this.writeChain
          .then(async () => {
            await appendLearnMoment(this.demoId, { sourceKind: "browser-tab", kind: "navigate", url: rawUrl }, this.env);
          })
          .catch(() => {});
      }
    } catch {
      // Tab closed or navigating again.
    }
  }

  private enqueueMomentPayload(rawJson: string): void {
    if (this.paused) return;
    const validated = validateBrowserPayload(rawJson);
    if (validated === undefined) return;
    this.writeChain = this.writeChain
      .then(async () => {
        await appendLearnMoment(this.demoId, validated, this.env);
      })
      .catch(() => {});
  }

  private async evalMode(mode: "start" | "pause" | "resume" | "cleanup"): Promise<void> {
    const res = await this.client.send(
      "Runtime.evaluate",
      {
        expression: `${TAB_OBSERVER_SCRIPT}(${JSON.stringify(mode)});`,
        awaitPromise: false,
        ...(this.isolatedContextId === undefined ? {} : { contextId: this.isolatedContextId }),
      },
      this.cdpSessionId,
    );
    if (res.exceptionDetails !== undefined) {
      const details = res.exceptionDetails as { text?: string; exception?: { description?: string } };
      throw new Error(`Observer evaluation failed (${mode}): ${details.exception?.description ?? details.text ?? "unknown error"}`);
    }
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
    await this.evalMode("pause").catch(() => {});
    return pauseLearnSession(this.demoId, this.env);
  }

  async resume(): Promise<LearnSessionRecord> {
    if (this.disconnected) {
      throw new Error("Observador do navegador desconectado; inicie ou re-demonstre novamente.");
    }
    await this.evalMode("resume");
    this.paused = false;
    return resumeLearnSession(this.demoId, this.env);
  }

  async detachAndPause(): Promise<void> {
    await this.flush();
    this.paused = true;
    await this.evalMode("cleanup").catch(() => {});
    this.offEvent();
    this.offClose();
    await this.client.close();
    await pauseLearnSession(this.demoId, this.env).catch(() => {});
  }

  async finish(opts: { title?: string; goalHint?: string } = {}): Promise<LearnSessionRecord> {
    await this.flush();
    this.paused = true;
    await this.evalMode("cleanup").catch(() => {});
    this.offEvent();
    this.offClose();
    await this.client.close();
    return finishLearnSession(this.demoId, opts, this.env);
  }

  async cancel(): Promise<LearnSessionRecord> {
    this.paused = true;
    await this.writeChain;
    await this.evalMode("cleanup").catch(() => {});
    this.offEvent();
    this.offClose();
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

const SEMANTIC_STEP_EXECUTOR = `(function(step, value) {
  function norm(s) {
    return String(s || "").normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").toLowerCase().replace(/\\s+/g, " ").trim();
  }
  function cleanLabelText(lbl) {
    const clone = lbl.cloneNode(true);
    clone.querySelectorAll("input, select, textarea, button, option").forEach((n) => n.remove());
    return (clone.textContent || "").trim();
  }
  function getLabel(el) {
    const aria = el.getAttribute && el.getAttribute("aria-label");
    if (aria) return aria.trim();
    if (el.id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      const txt = lbl ? cleanLabelText(lbl) : "";
      if (txt) return txt;
    }
    const parentLabel = el.closest && el.closest("label");
    if (parentLabel) {
      const txt = cleanLabelText(parentLabel);
      if (txt) return txt;
    }
    if (el.placeholder) return el.placeholder.trim();
    const tag = (el.tagName || "").toLowerCase();
    // Never read prefilled form values (textarea/input/select textContent) as labels (A4).
    if (tag === "input" || tag === "textarea" || tag === "select") return (el.name || "").trim();
    return (el.innerText || el.textContent || el.name || "").trim();
  }
  const SENSITIVE_RE = /password|passwd|senha|otp|2fa|mfa|cvv|cvc|credit.?card|cart[aã]o|login|sign.?in|entrar|oauth|permiss|autorizar\\s+pagamento|pagar|checkout|excluir\\s+conta|delete\\s+account/i;
  function isSensitive(el, label) {
    const t = (el.type || "").toLowerCase();
    const ac = (el.getAttribute && el.getAttribute("autocomplete") || "").toLowerCase();
    if (t === "password" || /password|one-time-code|cc-/.test(ac)) return true;
    const container = el.closest && el.closest("form, [role='dialog'], dialog");
    const hasPwdInForm = Boolean(container && container.querySelector("input[type='password']"));
    const formAction = container ? (container.getAttribute("action") || "") : "";
    const ctxText = container ? formAction + " " + (container.querySelector("h1,h2,h3,legend")?.textContent || "") + " " + (container.getAttribute("aria-label") || "") : "";
    return hasPwdInForm || SENSITIVE_RE.test(label + " " + (el.name || "") + " " + (el.id || "") + " " + ctxText);
  }
  const wanted = norm(step.targetLabel || step.targetName || step.targetPlaceholder || "");
  if (!wanted) return { ok: false, code: "E_TARGET_NOT_FOUND", count: 0 };
  const selector = step.action === "click"
    ? "button, a, [role='button'], input[type='submit']"
    : step.action === "select"
      ? "select"
      : "input, textarea";
  const all = Array.from(document.querySelectorAll(selector)).filter((el) => {
    const style = window.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden" && !el.disabled;
  });
  const exact = all.filter((el) => {
    const lbl = norm(getLabel(el));
    return lbl !== "" && lbl === wanted;
  });
  const partial = exact.length > 0 ? exact : all.filter((el) => {
    const lbl = norm(getLabel(el));
    const ph = norm(el.placeholder || "");
    if (lbl === "" && ph === "") return false;
    return (lbl !== "" && (lbl.includes(wanted) || wanted.includes(lbl))) || (ph !== "" && ph.includes(wanted));
  });
  if (partial.length === 0) return { ok: false, code: "E_TARGET_NOT_FOUND", count: 0 };
  if (partial.length > 1) {
    return { ok: false, code: "E_AMBIGUOUS_TARGET", count: partial.length, candidates: partial.map(getLabel) };
  }
  const el = partial[0];
  const label = getLabel(el);
  if (isSensitive(el, label)) return { ok: false, code: "E_SENSITIVE_ACTION", label };
  if (step.action === "fill") {
    el.focus();
    el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (step.action === "select") {
    const wantVal = norm(value);
    const options = Array.from(el.options || []);
    const matches = options.filter((o) => norm(o.textContent) === wantVal || norm(o.value) === wantVal);
    if (matches.length === 0) return { ok: false, code: "E_TARGET_NOT_FOUND", count: 0 };
    if (matches.length > 1) return { ok: false, code: "E_AMBIGUOUS_TARGET", count: matches.length, candidates: matches.map((o) => (o.textContent || o.value || "").trim()) };
    el.selectedIndex = options.indexOf(matches[0]);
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
    { expression: `${SEMANTIC_STEP_EXECUTOR}(${JSON.stringify(step)}, ${JSON.stringify(value)});`, returnByValue: true },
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

async function checkLivePageSensitivity(
  client: CdpRpcClient,
  cdpSessionId: string,
  fallbackUrl: string,
): Promise<{ safeUrl: string; sensitiveReasons: string[] }> {
  const pageInfoRes = await client.send(
    "Runtime.evaluate",
    {
      expression: `({
        url: location.href,
        title: document.title,
        hasPassword: Boolean(document.querySelector('input[type="password"]')),
        dialogText: Array.from(document.querySelectorAll('dialog[open], [role="dialog"]')).map(d => (d.textContent || "").trim()).join(" ")
      })`,
      returnByValue: true,
    },
    cdpSessionId,
  );
  const info = (pageInfoRes.result as { value?: { url: string; title: string; hasPassword: boolean; dialogText: string } })?.value;
  const safeUrl = sanitizeUrlForEvidence(info?.url ?? fallbackUrl);
  const sens = detectSensitiveContext({
    url: info?.url,
    title: info?.title,
    fieldType: info?.hasPassword ? "password" : undefined,
    text: info?.dialogText,
  });
  return { safeUrl, sensitiveReasons: sens.sensitive ? sens.reasons : [] };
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
  client: CdpRpcClient,
  cdpSessionId: string,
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
  const live = await checkLivePageSensitivity(client, cdpSessionId, latestUrl);
  if (live.sensitiveReasons.length > 0) {
    const reason = live.sensitiveReasons.join("; ");
    stepsReport.push({ order: step.order, action: step.action, status: "refused", detail: reason });
    return { errorCode: "E_SENSITIVE_ACTION", error: `Execução recusada em contexto sensível: ${reason}`, safeUrl: live.safeUrl };
  }
  const value = step.fixedValue ?? (step.parameterRef ? (inputs[step.parameterRef] ?? "") : "");
  const outcome = await evaluateStep(client, cdpSessionId, step, value);
  if (!outcome.ok) {
    const code = (outcome.code ?? "E_TARGET_NOT_FOUND") as ApplyPortableSkillResult["errorCode"];
    const detail = buildStepRefusalDetail(code, step, outcome);
    stepsReport.push({ order: step.order, action: step.action, status: "refused", detail });
    return { errorCode: code, error: detail, safeUrl: live.safeUrl };
  }
  const safeLabel = sanitizeUntrustedText(outcome.label ?? "", 120).text;
  stepsReport.push({ order: step.order, action: step.action, status: "executed", matchedLabel: safeLabel, detail: `Executado em "${safeLabel}"` });
  return { safeUrl: live.safeUrl };
}

async function runPortableSteps(
  client: CdpRpcClient,
  cdpSessionId: string,
  steps: readonly ParsedPortableStep[],
  inputs: Record<string, string>,
  fallbackUrl: string,
  stepsReport: ApplySkillStepReport[],
): Promise<{ errorCode?: ApplyPortableSkillResult["errorCode"]; error?: string; safeUrl: string }> {
  let latestUrl = fallbackUrl;
  for (const step of steps) {
    const res = await executeOnePortableStep(client, cdpSessionId, step, inputs, latestUrl, stepsReport);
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
  client: CdpRpcClient,
  cdpSessionId: string,
  fallbackUrl: string,
  criteria: readonly string[],
): Promise<{ finalUrl: string; observedOutcome: string; criteriaMatched: boolean }> {
  await new Promise((r) => setTimeout(r, 150));
  const outcomeRes = await client.send(
    "Runtime.evaluate",
    {
      expression: `({ url: location.href, status: (document.querySelector("[role='status'], [role='alert'], [data-status], .confirmation, .result, .status-banner")?.textContent || "").trim() })`,
      returnByValue: true,
    },
    cdpSessionId,
  );
  const outVal = (outcomeRes.result as { value?: { url: string; status: string } })?.value;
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

  return withAgentPermit(opts.sessionId, env, async () => {
    const client = await CdpRpcClient.connect(opts.sessionId, env);
    try {
      const targetRes = await client.send("Target.getTargets");
      const pages = ((targetRes.targetInfos as Array<Record<string, unknown>> | undefined) ?? [])
        .filter((t) => t.type === "page" && typeof t.targetId === "string");
      const chosen = opts.targetId ? pages.find((t) => t.targetId === opts.targetId) : pages[0];
      if (!chosen) throw new Error("Nenhuma aba aberta na sessão Lab.");
      const attached = await client.send("Target.attachToTarget", { targetId: String(chosen.targetId), flatten: true });
      const cdpSessionId = String(attached.sessionId);
      await client.send("Page.enable", {}, cdpSessionId);
      await client.send("Runtime.enable", {}, cdpSessionId);
      if (opts.url) {
        await client.send("Page.navigate", { url: opts.url }, cdpSessionId);
        await new Promise((r) => setTimeout(r, 350));
      }

      const initialUrl = sanitizeUrlForEvidence(opts.url ?? String(chosen.url ?? ""));
      const stepRes = await runPortableSteps(client, cdpSessionId, parsed.steps, opts.inputs, initialUrl, stepsReport);
      if (stepRes.errorCode !== undefined) {
        return refusedResult(parsed.name, stepRes.errorCode, stepRes.error ?? "Passo recusado", stepRes.safeUrl, stepsReport);
      }
      const { finalUrl, observedOutcome, criteriaMatched } = await readFinalOutcome(
        client,
        cdpSessionId,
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
    } finally {
      await client.close();
    }
  });
}
