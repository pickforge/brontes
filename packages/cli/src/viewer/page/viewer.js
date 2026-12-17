// Passive viewer page (pickforge/pickforge#207). Mirrors
// packages/cli/src/viewer/contract.ts; keep both in sync.
import RFB from "/novnc/core/rfb.js";
import { encodings } from "/novnc/core/encodings.js";

const CLOSE_CODES = {
  vncUnavailable: 4001,
  vncWritable: 4002,
  sessionEnded: 4003,
  shuttingDown: 4004,
};
const LAUNCH_ID_PATTERN = /^[0-9a-f]{32}$/;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 10000;
const WRITABLE_RETRY_MS = 5000;
const STATUS_API_PATH = "/api/status";
const STATUS_TIMEOUT_MS = 5000;
const SESSION_API_PATH = "/api/session";
const LEARN_API_PATH = "/api/learn";
const SESSION_POLL_MS = 5000;
/** Mirrors VIEWER_LABEL_MAX_CHARS. */
const LABEL_MAX_CHARS = 256;
/** Mirrors SESSION_TITLE_MAX_CHARS. */
const TITLE_MAX_CHARS = 80;
/** Control, format, bidi and line or paragraph separator characters. */
const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const TITLE = "Pickforge Brontes viewer";
/** Consecutive failed status probes that mean the bridge is gone for good. */
const MAX_PROBE_FAILURES = 2;

const STATUS_TEXT = {
  connecting: "Connecting",
  live: "Live",
  reconnecting: "Reconnecting",
  control: "Human control active",
  ended: "Session ended",
  stopped: "Viewer stopped",
  expired: "Link expired",
};
/** States that end the page: no further connection attempts. */
const FINAL_STATES = new Set(["ended", "stopped", "expired"]);
/** Every pointer, touch and wheel event the shield swallows. */
const SHIELDED_EVENTS = [
  "pointerdown",
  "pointerup",
  "pointermove",
  "mousedown",
  "mouseup",
  "mousemove",
  "click",
  "dblclick",
  "auxclick",
  "contextmenu",
  "wheel",
  "touchstart",
  "touchmove",
  "touchend",
];

const state = {
  launchId: "",
  token: "",
  status: "connecting",
  mode: "thumbnail",
  hidden: false,
  pageHidden: document.visibilityState === "hidden",
  connGen: 0,
  windowInFlight: false,
  windowDesiredMode: undefined,
  rfb: null,
  socket: null,
  attempts: 0,
  connectedOnce: false,
  retryTimer: undefined,
  probeFailures: 0,
  label: "",
  title: "",
  titleTimer: undefined,
  learnDemo: null,
  learnDirty: false,
  learnDrawerDismissed: false,
  renderedLearnVersion: null,
  renderedLearnHash: null,
};

function element(id) {
  return document.getElementById(id);
}

function storageKey(name) {
  return `pickforge.watch.${state.launchId}.${name}`;
}

function readStored(name) {
  try {
    return sessionStorage.getItem(storageKey(name)) ?? "";
  } catch {
    return "";
  }
}

function writeStored(name, value) {
  try {
    sessionStorage.setItem(storageKey(name), value);
  } catch {
    // Storage can be unavailable; the page still works until a reload.
  }
}

/**
 * The token, the label and the session title arrive in the fragment once,
 * then live in sessionStorage.
 */
function takeFragment() {
  const params = new URLSearchParams(location.hash.slice(1));
  if (location.hash !== "") {
    history.replaceState(null, "", location.pathname + location.search);
  }
  const token = params.get("token");
  const learn = params.get("learn") === "1";
  if (token) {
    const label = params.get("label") ?? "";
    const title = params.get("title") ?? "";
    writeStored("token", token);
    writeStored("label", label);
    writeStored("title", title);
    return { token, label, title, learn };
  }
  return { token: readStored("token"), label: readStored("label"), title: readStored("title"), learn };
}

function plainText(raw, maxChars) {
  return [...raw.replace(HIDDEN_CHARACTERS, "").trim()].slice(0, maxChars).join("");
}

/**
 * Shows the session title and label, as plain text, in the window title,
 * the thumbnail strip and the toolbar caption. With a title, the session id
 * (the label before " · ") is the muted part; without one, the label shows
 * as it is.
 */
function showLabel() {
  const label = plainText(state.label, LABEL_MAX_CHARS);
  const title = plainText(state.title, TITLE_MAX_CHARS);
  const sessionId = label.split(" \u00b7 ")[0];
  document.title = [title, label, TITLE].filter((part) => part !== "").join(" \u00b7 ");
  element("label-title").textContent = title === "" ? label : title;
  element("label-id").textContent = title === "" ? "" : sessionId;
  element("label").hidden = false;
  element("restore-title").textContent = title === "" ? (label === "" ? TITLE : label) : title;
  element("caption-title").textContent = title === "" ? label : title;
  element("caption-id").textContent = title === "" || sessionId === "" ? "" : ` \u00b7 ${sessionId}`;
  element("caption").hidden = title === "" && label === "";
}

/** Follows title changes while the view can still connect. */
function scheduleTitlePoll() {
  clearTimeout(state.titleTimer);
  state.titleTimer = FINAL_STATES.has(state.status) ? undefined : setTimeout(pollTitle, SESSION_POLL_MS);
}

async function pollTitle() {
  state.titleTimer = undefined;
  if (FINAL_STATES.has(state.status)) return;
  let response;
  try {
    response = await fetch(SESSION_API_PATH, {
      headers: { Authorization: `Bearer ${state.token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
  } catch {
    response = null;
  }
  if (FINAL_STATES.has(state.status)) return;
  if (response !== null && (response.status === 401 || response.status === 403)) {
    finish("expired");
    return;
  }
  const title = await readTitle(response);
  if (title !== undefined && title !== state.title) {
    state.title = title;
    writeStored("title", title);
    showLabel();
  }
  scheduleTitlePoll();
  void loadLearnState(false);
}

/** The title from a session response, "" when unset, undefined when unusable. */
async function readTitle(response) {
  if (response === null || !response.ok) return undefined;
  const body = await response.json().catch(() => null);
  if (body === null || typeof body !== "object") return undefined;
  if (body.title === null) return "";
  return typeof body.title === "string" ? body.title : undefined;
}

function setStatus(status) {
  state.status = status;
  document.body.dataset.status = status;
  element("status-text").textContent = STATUS_TEXT[status];
}

function streamPaused() {
  return state.hidden || state.pageHidden;
}

function stopConnection() {
  state.connGen += 1;
  clearTimeout(state.retryTimer);
  state.retryTimer = undefined;
  const rfb = state.rfb;
  const socket = state.socket;
  state.rfb = null;
  state.socket = null;
  if (rfb !== null) {
    try {
      rfb.disconnect();
    } catch {
      // Already disconnected.
    }
  }
  if (socket !== null && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) {
    try {
      socket.close(1000);
    } catch {
      // Already closing or closed.
    }
  }
}

function finish(status) {
  stopConnection();
  clearTimeout(state.titleTimer);
  state.titleTimer = undefined;
  setStatus(status);
}

function scheduleRetry(delayMs, status) {
  if (streamPaused() || FINAL_STATES.has(state.status)) return;
  setStatus(status);
  clearTimeout(state.retryTimer);
  state.retryTimer = setTimeout(connect, delayMs);
}

function backoffMs() {
  const delay = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** state.attempts);
  state.attempts += 1;
  return delay;
}

function onSocketClose(socket, code) {
  if (state.socket !== socket) return;
  state.rfb = null;
  state.socket = null;
  if (streamPaused() || FINAL_STATES.has(state.status)) return;
  if (code === CLOSE_CODES.sessionEnded) {
    finish("ended");
  } else if (code === CLOSE_CODES.shuttingDown) {
    finish("stopped");
  } else if (code === CLOSE_CODES.vncWritable) {
    scheduleRetry(WRITABLE_RETRY_MS, "control");
  } else if (code === CLOSE_CODES.vncUnavailable) {
    retryWithBackoff();
  } else {
    void probeThenRetry();
  }
}

function retryWithBackoff() {
  scheduleRetry(backoffMs(), state.connectedOnce ? "reconnecting" : "connecting");
}

/**
 * An abnormal close looks the same for a rejected token and an outage. A
 * restarted bridge has a new token and a new port, so ask before retrying.
 */
async function probeThenRetry() {
  if (streamPaused() || FINAL_STATES.has(state.status)) return;
  const gen = state.connGen;
  setStatus(state.connectedOnce ? "reconnecting" : "connecting");
  let response;
  try {
    response = await fetch(STATUS_API_PATH, {
      headers: { Authorization: `Bearer ${state.token}` },
      cache: "no-store",
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    });
  } catch {
    response = null;
  }
  if (gen !== state.connGen || streamPaused() || FINAL_STATES.has(state.status)) return;
  if (response === null) {
    state.probeFailures += 1;
    if (state.probeFailures >= MAX_PROBE_FAILURES) {
      finish("stopped");
      return;
    }
  } else {
    state.probeFailures = 0;
    if (response.status === 401 || response.status === 403) {
      finish("expired");
      return;
    }
  }
  retryWithBackoff();
}

/**
 * Cursor pseudo-encodings that must not be offered to read-only x11vnc (#486).
 * x11vnc applies `-nocursorshape` by polling, so offering cursor encodings lets
 * libvncserver emit one stray cursor shape update on connect.
 */
const BLOCKED_CURSOR_ENCODINGS = new Set([
  encodings.pseudoEncodingCursor, // -239 (RichCursor)
  -240, // XCursor
  -314, // CursorWithAlpha / ExtendedCursor
  encodings.pseudoEncodingVMwareCursor, // 0x574d5664
  -232, // PointerPos
]);

const baseClientEncodings = RFB.messages.clientEncodings;
RFB.messages.clientEncodings = function clientEncodingsWithoutCursor(sock, list) {
  return baseClientEncodings.call(
    this,
    sock,
    list.filter((encoding) => !BLOCKED_CURSOR_ENCODINGS.has(encoding)),
  );
};

function configure(rfb) {
  rfb.viewOnly = true;
  rfb.scaleViewport = true;
  rfb.resizeSession = false;
  rfb.focusOnClick = false;
  rfb.clipViewport = false;
  rfb.showDotCursor = false;
  rfb.background = "#0a0a0b";
}

function connect() {
  state.retryTimer = undefined;
  if (streamPaused() || FINAL_STATES.has(state.status)) return;
  if (state.socket !== null || state.rfb !== null) stopConnection();
  state.connGen += 1;
  const url = `ws://${location.host}/websockify?token=${encodeURIComponent(state.token)}`;
  // Our own socket, handed to noVNC, so the page sees the close code.
  const socket = new WebSocket(url);
  socket.addEventListener("close", (event) => onSocketClose(socket, event.code));
  const rfb = new RFB(element("screen"), socket);
  configure(rfb);
  rfb.addEventListener("connect", () => {
    state.attempts = 0;
    state.connectedOnce = true;
    setStatus("live");
  });
  state.rfb = rfb;
  state.socket = socket;
}

function validDimension(value) {
  return Number.isInteger(value) && value > 0;
}

function validSize(size) {
  if (size === null || typeof size !== "object") return false;
  return validDimension(size.width) && validDimension(size.height);
}

async function sendWindowRequest(mode) {
  let response;
  try {
    response = await fetch(`/api/launches/${state.launchId}/window`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${state.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ mode }),
      cache: "no-store",
    });
  } catch {
    return;
  }
  if (response.status === 401 || response.status === 403) {
    finish("expired");
    return;
  }
  if (!response.ok || state.windowDesiredMode !== undefined) return;
  const body = await response.json().catch(() => null);
  if (body === null || body.applied === true || !validSize(body.size)) return;
  window.resizeTo(
    Math.min(body.size.width, screen.availWidth),
    Math.min(body.size.height, screen.availHeight),
  );
}

/** Serialize window resize requests so an older Hide never overrides a newer Show. */
async function requestWindow(mode) {
  state.windowDesiredMode = mode;
  if (state.windowInFlight) return;
  state.windowInFlight = true;
  try {
    while (state.windowDesiredMode !== undefined) {
      const next = state.windowDesiredMode;
      state.windowDesiredMode = undefined;
      await sendWindowRequest(next);
    }
  } finally {
    state.windowInFlight = false;
  }
}

function setHidden(hidden) {
  if (hidden && state.mode !== "thumbnail") return;
  if (state.hidden === hidden) return;
  state.hidden = hidden;
  writeStored("hidden", hidden ? "1" : "");
  if (hidden) {
    document.body.dataset.hidden = "true";
    element("restore").hidden = false;
    // Stop VNC streaming immediately, but keep the lightweight session-title poll
    // alive so the bridge does not idle-shut-down while the restore pill is open.
    stopConnection();
    void requestWindow("hidden");
    return;
  }
  delete document.body.dataset.hidden;
  element("restore").hidden = true;
  void requestWindow("thumbnail");
  if (!streamPaused() && !FINAL_STATES.has(state.status) && state.token !== "") {
    state.attempts = 0;
    setStatus(state.connectedOnce ? "reconnecting" : "connecting");
    connect();
  }
}

/**
 * Pause VNC streaming while the browser window is hidden (for example on a
 * Hyprland special workspace or minimized) and reconnect immediately once it
 * becomes visible again (#227). The title poll stays active when the page is
 * not frozen, and the bridge also checks for live browser viewer launches so a
 * frozen hidden page can reconnect when shown again.
 */
function onVisibilityChange() {
  const hidden = document.visibilityState === "hidden";
  if (state.pageHidden === hidden) return;
  state.pageHidden = hidden;
  if (hidden) {
    stopConnection();
    return;
  }
  if (!streamPaused() && !FINAL_STATES.has(state.status) && state.token !== "") {
    state.attempts = 0;
    setStatus(state.connectedOnce ? "reconnecting" : "connecting");
    connect();
  }
}

function setMode(mode, resize) {
  state.mode = mode;
  document.body.dataset.mode = mode;
  if (mode !== "thumbnail" && state.hidden) setHidden(false);
  element("toolbar").hidden = mode !== "expanded";
  element("shield").title = mode === "expanded" ? "" : "Expand";
  writeStored("mode", mode);
  if (resize) void requestWindow(mode);
}

/** Capture phase: the event never reaches noVNC and never grants control. */
function onShieldEvent(event) {
  event.preventDefault();
  event.stopPropagation();
  if (event.type === "click" && state.mode === "thumbnail") setMode("expanded", true);
}

function isHideShortcut(event) {
  if (state.mode !== "thumbnail" || event.repeat) return false;
  if (event.ctrlKey || event.altKey || event.metaKey) return false;
  return event.key.toLowerCase() === "h";
}

function onKeyDown(event) {
  if (event.key === "Escape" && state.mode === "expanded") {
    event.preventDefault();
    setMode("thumbnail", true);
  } else if (isHideShortcut(event)) {
    event.preventDefault();
    setHidden(!state.hidden);
  }
}

function renderLearnSteps(demo) {
  const list = element("learn-steps");
  list.replaceChildren();
  for (const step of demo.draft.steps ?? []) {
    const li = document.createElement("li");
    li.className = "learn-step-row";
    const meta = document.createElement("div");
    meta.className = "learn-step-meta";
    const origin = document.createElement("span");
    origin.className = "muted";
    origin.textContent = `[${step.action}] ${step.provenance.momentId} · ${step.provenance.sourceKind}`;
    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "tool-btn";
    removeBtn.textContent = "Remover";
    removeBtn.addEventListener("click", () => {
      const payload = buildCurrentEditPayload(demo.demoId, { removeStepIds: [step.id] });
      payload.stepUpdates = payload.stepUpdates.filter((s) => s.id !== step.id);
      void callLearnApi(payload);
    });
    meta.append(origin, removeBtn);
    const input = document.createElement("input");
    input.type = "text";
    input.value = step.description;
    input.dataset.stepId = step.id;
    input.addEventListener("input", () => { state.learnDirty = true; });
    li.append(meta, input);
    list.appendChild(li);
  }
}

function renderLearnParamsAndDoubts(demo) {
  const paramsBox = element("learn-params");
  paramsBox.replaceChildren();
  for (const param of demo.draft.parameters ?? []) {
    const row = document.createElement("div");
    row.className = "learn-param-row";
    const label = document.createElement("span");
    label.textContent = `${param.name} (${param.label}) · ${param.constant ? "Fixo" : "Variável"}`;
    const fixedInput = document.createElement("input");
    fixedInput.type = "text";
    fixedInput.placeholder = "Valor fixo revisado";
    fixedInput.value = param.fixedValue ?? "";
    fixedInput.hidden = !param.constant;
    fixedInput.dataset.fixedParam = param.name;
    fixedInput.addEventListener("input", () => { state.learnDirty = true; });
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "tool-btn";
    toggle.textContent = param.constant ? "Tornar variável" : "Fixar valor";
    toggle.addEventListener("click", () => {
      const updates = collectParamUpdates().filter((p) => p.name !== param.name);
      updates.push({
        name: param.name,
        constant: !param.constant,
        ...(fixedInput.value ? { fixedValue: fixedInput.value } : {}),
      });
      void callLearnApi(buildCurrentEditPayload(demo.demoId, { parameterUpdates: updates }));
    });
    row.append(label, fixedInput, toggle);
    paramsBox.appendChild(row);
  }
  const doubtsBox = element("learn-doubts");
  doubtsBox.replaceChildren();
  for (const doubt of demo.draft.doubts ?? []) {
    const row = document.createElement("div");
    row.className = "learn-doubt-row";
    const txt = document.createElement("span");
    txt.textContent = `${doubt.resolved ? "Resolvida" : "Aberta"}: ${doubt.question}`;
    row.appendChild(txt);
    if (!doubt.resolved) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tool-btn";
      btn.textContent = "Confirmar padrão";
      btn.addEventListener("click", () => void callLearnApi(buildCurrentEditPayload(demo.demoId, {
        doubtResolutions: [{ id: doubt.id, resolution: doubt.suggestedDefault ?? "Confirmado pelo dono" }],
      })));
      row.appendChild(btn);
    }
    doubtsBox.appendChild(row);
  }
}

function renderLearnDrawer(demo) {
  const draft = demo.draft;
  state.renderedLearnVersion = demo.currentVersion;
  state.renderedLearnHash = demo.draftHash ?? null;
  element("learn-meta").textContent = `v${demo.currentVersion} · ${demo.approved ? "aprovado" : "rascunho"}`;
  element("learn-title-input").value = draft.title ?? "";
  element("learn-intent-input").value = draft.intent ?? "";
  element("learn-export").disabled = !demo.approved;
  renderLearnSteps(demo);
  renderLearnParamsAndDoubts(demo);
  element("learn-skill-preview").textContent = demo.skillMarkdown ?? "";
}

function renderSelectableTargets(payload) {
  const select = element("learn-target");
  const prevValue = select.value;
  const items = payload.tabs?.length ? payload.tabs : (payload.windows ?? []);
  select.replaceChildren();
  for (const item of items) {
    const opt = document.createElement("option");
    opt.value = item.targetId ?? item.id ?? "";
    opt.textContent = item.title || item.url || opt.value;
    select.appendChild(opt);
  }
  if (prevValue && items.some((i) => (i.targetId ?? i.id ?? "") === prevValue)) {
    select.value = prevValue;
  }
  select.hidden = items.length === 0;
}

function renderLearnUi() {
  const demo = state.learnDemo;
  const status = demo ? demo.status : "";
  const active = status === "recording" || status === "paused";
  const paused = status === "paused";
  const reviewable = status === "review" || status === "approved";
  element("learn-btn").hidden = active;
  element("learn-import-toggle").hidden = active;
  element("learn-indicator").hidden = !active;
  element("learn-indicator").dataset.paused = String(paused);
  element("learn-indicator-text").textContent = demo?.indicator?.label ?? "Aprendendo";
  element("learn-capture").hidden = !active || demo?.sourceKind !== "desktop-window";
  element("learn-pause").hidden = !active;
  element("learn-pause").textContent = paused ? "Retomar" : "Pausar";
  element("learn-finish").hidden = !active;
  element("learn-cancel").hidden = !active;
  element("learn-drawer").hidden = !reviewable || state.learnDrawerDismissed;
  if (reviewable && demo?.draft && !state.learnDirty) renderLearnDrawer(demo);
}

function setLearnNotice(text) {
  const node = element("learn-notice");
  node.textContent = text;
  node.hidden = text === "";
}

// Each action makes any state read that started before it stale.
let learnStateSeq = 0;

async function callLearnApi(payload) {
  if (state.token === "") return null;
  learnStateSeq += 1;
  const response = await fetch(LEARN_API_PATH, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${state.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    cache: "no-store",
  }).catch(() => null);
  learnStateSeq += 1;
  if (response === null) return null;
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    setLearnNotice(body?.error ?? "Falha na operação Brontes Aprender.");
    return null;
  }
  setLearnNotice(body?.exported ? `Exportado: ${body.exported.skillMdPath}` : "");
  if (body?.demo) {
    state.learnDirty = false;
    state.learnDrawerDismissed = false;
    state.learnDemo = body.demo;
    renderLearnUi();
  }
  return body;
}

async function loadLearnState(withTargets) {
  if (state.token === "") return;
  const headers = { Authorization: `Bearer ${state.token}` };
  if (withTargets) headers["X-Brontes-Learn-Targets"] = "1";
  const seq = learnStateSeq;
  const response = await fetch(LEARN_API_PATH, {
    headers,
    cache: "no-store",
  }).catch(() => null);
  if (response === null || !response.ok) return;
  const body = await response.json().catch(() => null);
  if (!body) return;
  if (withTargets) renderSelectableTargets(body);
  if (seq !== learnStateSeq) return;
  state.learnDemo = body.demo ?? null;
  renderLearnUi();
}

function collectStepUpdates() {
  return Array.from(element("learn-steps").querySelectorAll("input[data-step-id]")).map((el) => ({
    id: el.dataset.stepId,
    description: el.value,
  }));
}

function collectParamUpdates() {
  return Array.from(element("learn-params").querySelectorAll("input[data-fixed-param]")).map((el) => ({
    name: el.dataset.fixedParam,
    fixedValue: el.value,
  }));
}

function buildCurrentEditPayload(demoId, extra) {
  return {
    action: "edit",
    demoId,
    title: element("learn-title-input").value,
    intent: element("learn-intent-input").value,
    stepUpdates: collectStepUpdates(),
    parameterUpdates: collectParamUpdates(),
    ...extra,
  };
}

// One target listing at a time: it holds the session's single CDP slot.
let targetsLoading = null;
function loadTargets() {
  targetsLoading ??= loadLearnState(true).finally(() => { targetsLoading = null; });
}

function bindLearnControls() {
  element("learn-btn").addEventListener("pointerenter", loadTargets);
  element("learn-btn").addEventListener("focus", loadTargets);
  element("learn-title-input").addEventListener("input", () => { state.learnDirty = true; });
  element("learn-intent-input").addEventListener("input", () => { state.learnDirty = true; });
  element("learn-btn").addEventListener("click", async () => {
    await targetsLoading;
    const targetId = element("learn-target").value || undefined;
    void callLearnApi({ action: "start", ...(targetId ? { targetId } : {}) });
  });
  element("learn-capture").addEventListener("click", () => void callLearnApi({ action: "capture-moment", demoId: state.learnDemo?.demoId }));
  element("learn-pause").addEventListener("click", () => {
    const paused = state.learnDemo?.status === "paused";
    void callLearnApi({ action: paused ? "resume" : "pause", demoId: state.learnDemo?.demoId });
  });
  element("learn-finish").addEventListener("click", () => void callLearnApi({ action: "finish", demoId: state.learnDemo?.demoId }));
  element("learn-cancel").addEventListener("click", () => void callLearnApi({ action: "cancel", demoId: state.learnDemo?.demoId }));
  element("learn-save").addEventListener("click", () => void callLearnApi({
    action: "edit",
    demoId: state.learnDemo?.demoId,
    title: element("learn-title-input").value,
    intent: element("learn-intent-input").value,
    stepUpdates: collectStepUpdates(),
    parameterUpdates: collectParamUpdates(),
  }));
  element("learn-undo").addEventListener("click", () => void callLearnApi({ action: "undo", demoId: state.learnDemo?.demoId }));
  element("learn-redemo").addEventListener("click", () => {
    const targetId = element("learn-target").value || state.learnDemo?.selectedTarget?.targetId || undefined;
    void callLearnApi({ action: "start", demoId: state.learnDemo?.demoId, ...(targetId ? { targetId } : {}) });
  });
  element("learn-approve").addEventListener("click", () => {
    if (state.learnDirty) {
      setLearnNotice("Salve ou desfaça suas edições antes de aprovar.");
      return;
    }
    void callLearnApi({
      action: "approve",
      demoId: state.learnDemo?.demoId,
      expectedVersion: state.renderedLearnVersion,
      expectedDraftHash: state.renderedLearnHash,
    });
  });
  element("learn-export").addEventListener("click", () => void callLearnApi({
    action: "export",
    demoId: state.learnDemo?.demoId,
    outDir: element("learn-export-dir").value,
  }));
  element("learn-close").addEventListener("click", () => {
    state.learnDrawerDismissed = true;
    element("learn-drawer").hidden = true;
  });
  element("learn-import-toggle").addEventListener("click", () => { element("learn-import-panel").hidden = false; });
  element("learn-import-close").addEventListener("click", () => { element("learn-import-panel").hidden = true; });
  element("learn-import-submit").addEventListener("click", async () => {
    const res = await callLearnApi({
      action: "import-video",
      videoPath: element("learn-video-path").value,
      title: element("learn-video-title").value || undefined,
    });
    if (res?.ok) element("learn-import-panel").hidden = true;
    else element("learn-import-msg").textContent = "Falha ao importar vídeo local.";
  });
}

function start() {
  const match = /^\/viewer\/([^/]+)$/.exec(location.pathname);
  state.launchId = match !== null && LAUNCH_ID_PATTERN.test(match[1]) ? match[1] : "";
  const fragment = state.launchId === "" ? { token: "", label: "", title: "", learn: false } : takeFragment();
  state.token = fragment.token;
  state.label = fragment.label;
  state.title = fragment.title;
  showLabel();
  const shield = element("shield");
  for (const type of SHIELDED_EVENTS) {
    shield.addEventListener(type, onShieldEvent, { capture: true, passive: false });
  }
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", stopConnection);
  element("collapse").addEventListener("click", () => setMode("thumbnail", true));
  element("hide").addEventListener("click", (event) => {
    event.stopPropagation();
    setHidden(true);
  });
  element("restore").addEventListener("click", () => setHidden(false));
  bindLearnControls();
  if (state.token === "") {
    setStatus("expired");
    return;
  }
  const restored = fragment.learn || readStored("mode") === "expanded" ? "expanded" : "thumbnail";
  setMode(restored, restored === "expanded");
  if (restored === "thumbnail" && readStored("hidden") === "1") {
    setHidden(true);
  } else if (!streamPaused()) {
    setStatus("connecting");
    connect();
  }
  scheduleTitlePoll();
  if (fragment.learn) loadTargets();
  else void loadLearnState(false);
}

start();
