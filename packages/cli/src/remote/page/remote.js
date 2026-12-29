const FRAME_MAGIC = [0x42, 0x52, 0x4a, 0x46];
const STORAGE_KEY = "brontes.remote.grant";
const EMBED_STORAGE_KEY = "brontes.remote.embed";
const REDUCED_MOTION_MQ = window.matchMedia("(prefers-reduced-motion: reduce)");
// T3 Code ServerBrowser downgrades CDP screencast to 0.5x + q=50 at >= 4 frames per 300ms
// and only exits motion mode at <= 2 frames per 300ms (or 200ms idle). A 160ms gap caps
// canvas paints at <= 2 per 300ms, leaving headroom for a DOM repaint and letting motion
// recover immediately if an external burst ever occurs, with 0ms latency on the first paint.
const T3_PAINT_MIN_GAP_MS = 160;
const DESKTOP_HOVER_THROTTLE_MS = 32;
const PASTE_CHUNK_CHARS = 3500;
const MAX_CLIENT_PASTE_CHARS = 65_536;
// T3 Code's phone viewer holds the word being composed until its keyboard loses focus, so the
// tap on Enviar can arrive before that word does.
const T3_LATE_TEXT_MS = 1_500;

const els = {
  body: document.body,
  btnSessions: document.getElementById("btn-sessions"),
  statusDot: document.getElementById("status-dot"),
  sessionLabel: document.getElementById("session-label"),
  sessionMeta: document.getElementById("session-meta"),
  dockTools: document.getElementById("dock-tools"),
  btnPointerMode: document.getElementById("btn-pointer-mode"),
  pointerModeLabel: document.getElementById("pointer-mode-label"),
  btnKeyboard: document.getElementById("btn-keyboard"),
  btnModeWatch: document.getElementById("btn-mode-watch"),
  btnModeControl: document.getElementById("btn-mode-control"),
  topFloat: document.getElementById("top-float"),
  banner: document.getElementById("banner"),
  dockGutter: document.getElementById("dock-gutter"),
  stage: document.getElementById("stage"),
  imeSink: document.getElementById("ime-sink"),
  viewport: document.getElementById("viewport"),
  canvas: document.getElementById("screen"),
  cursor: document.getElementById("virtual-cursor"),
  kite: document.querySelector("#virtual-cursor .kite"),
  pulse: document.getElementById("pulse-ring"),
  btnZoomReset: document.getElementById("btn-zoom-reset"),
  zoomLabel: document.getElementById("zoom-label"),
  empty: document.getElementById("empty-state"),
  emptyText: document.getElementById("empty-text"),
  btnEmptyReconnect: document.getElementById("btn-empty-reconnect"),
  btnEmptyCreate: document.getElementById("btn-empty-create"),
  kbdBar: document.getElementById("kbd-bar"),
  composeForm: document.getElementById("compose-form"),
  composeInput: document.getElementById("compose-input"),
  btnPaste: document.getElementById("btn-paste"),
  quickKeys: document.getElementById("quick-keys"),
  drawer: document.getElementById("drawer"),
  drawerCount: document.getElementById("drawer-count"),
  btnDrawerClose: document.getElementById("btn-drawer-close"),
  newSessionForm: document.getElementById("new-session-form"),
  newUrl: document.getElementById("new-url"),
  btnNewDesktop: document.getElementById("btn-new-desktop"),
  sessionList: document.getElementById("session-list"),
};

const ctx = els.canvas.getContext("2d", { alpha: false });

const state = {
  grant: null,
  sessions: [],
  sessionId: null,
  surfaceKind: "desktop",
  sessionTitle: "Brontes",
  sessionEnded: false,
  ws: null,
  bootEpoch: 0,
  controlling: false,
  autoControlPending: false,
  autoControlSessionId: null,
  autoTakeSuppressed: false,
  takePending: false,
  cancelPendingTake: false,
  pendingAutoClick: null,
  t3Embed: false,
  generation: 0,
  seq: 0,
  heartbeatTimer: null,
  pointerMode: "touch",
  screenW: 1280,
  screenH: 800,
  zoom: 1,
  panX: 0,
  panY: 0,
  cursorX: 640,
  cursorY: 400,
  decoding: false,
  pendingBlob: null,
  waitingBitmap: null,
  paintTimer: null,
  lastPaintAt: 0,
  lastSentConfigKey: "",
  configTimer: null,
  drawerOpen: false,
  kbdOpen: false,
  drawerHideTimer: null,
  kbdHideTimer: null,
  bannerKind: "status",
  ackBannerTimer: null,
  lateSend: null,
};

function isLocalHubHost() {
  const h = location.hostname;
  return h === "127.0.0.1" || h === "localhost" || h === "t3lo.test";
}

function isTouchPrimary() {
  return /Mobile|Android|iPhone|iPad/i.test(navigator.userAgent) && window.matchMedia("(pointer: coarse)").matches;
}

function hasHardwareWebGL() {
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl") || c.getContext("experimental-webgl");
    if (!gl) return false;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || "") : "";
    return renderer !== "" && !/swiftshader|llvmpipe|software|basic render/i.test(renderer);
  } catch {
    return false;
  }
}

function parseLaunchHash() {
  const hash = location.hash || "";
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const params = new URLSearchParams(raw);
  const code = params.get("code");
  const validCode = code && /^[A-Za-z0-9_-]{16,128}$/.test(code) ? code : null;
  const searchParams = new URLSearchParams(location.search || "");
  const embed = params.get("embed") || searchParams.get("embed");
  const autoControl = params.get("control") === "1" || searchParams.get("control") === "1";
  if (validCode || params.has("embed") || params.has("control")) {
    history.replaceState(null, "", location.pathname);
  }
  return { code: validCode, embed, autoControl };
}

function isHeadlessScreencastViewport() {
  if (!isLocalHubHost() || isTouchPrimary()) return false;
  if (window.devicePixelRatio !== 2) return false;
  const frameless = window.outerWidth === window.innerWidth && window.outerHeight === window.innerHeight;
  return frameless && !hasHardwareWebGL();
}

function resolveEmbedMode(explicitEmbed) {
  if (explicitEmbed === "t3" || explicitEmbed === "direct") {
    try { sessionStorage.setItem(EMBED_STORAGE_KEY, explicitEmbed); } catch { /* ignore */ }
    return explicitEmbed === "t3";
  }
  try {
    const saved = sessionStorage.getItem(EMBED_STORAGE_KEY);
    if (saved === "t3" || saved === "direct") return saved === "t3";
  } catch { /* ignore */ }
  return isHeadlessScreencastViewport();
}

function applyRenderProfile() {
  if (state.t3Embed) {
    els.body.dataset.render = "screencast";
  } else {
    delete els.body.dataset.render;
  }
}

function prefersReducedMotion() {
  return state.t3Embed || REDUCED_MOTION_MQ.matches;
}

function focusControlInput() {
  if (state.drawerOpen || state.kbdOpen) return;
  if (!isTouchPrimary() && els.imeSink) {
    els.imeSink.focus({ preventScroll: true });
  } else {
    els.stage.focus({ preventScroll: true });
  }
}

function isEditableElement(el) {
  if (!(el instanceof Element)) return false;
  if (el === els.imeSink) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable;
}

function syncTopFloat() {
  els.topFloat.hidden = els.banner.hidden && els.btnZoomReset.hidden;
}

function markScreencastRepaint() {
  if (state.t3Embed) state.lastPaintAt = performance.now();
}

function clearAckBannerTimer() {
  if (state.ackBannerTimer) {
    clearTimeout(state.ackBannerTimer);
    state.ackBannerTimer = null;
  }
}

function showBanner(msg, kind = "status") {
  markScreencastRepaint();
  clearAckBannerTimer();
  state.bannerKind = msg ? kind : "status";
  if (!msg) {
    els.banner.hidden = true;
    els.banner.textContent = "";
    syncTopFloat();
    updateTransform();
    return;
  }
  els.banner.textContent = msg;
  els.banner.hidden = false;
  if (kind === "ack" || kind === "transient") {
    state.ackBannerTimer = setTimeout(() => {
      state.ackBannerTimer = null;
      if (state.bannerKind === kind) showBanner(null);
    }, 4000);
  }
  syncTopFloat();
  updateTransform();
}

function setEmpty(msg, allowCreate = false, allowReconnect = false) {
  if (!msg) {
    els.empty.hidden = true;
    return;
  }
  els.emptyText.textContent = msg;
  els.btnEmptyCreate.hidden = !allowCreate || Boolean(state.grant?.scopedSessionId);
  els.btnEmptyReconnect.hidden = !allowReconnect || !state.sessionId;
  els.empty.hidden = false;
}

function setStatusDot(kind) {
  els.statusDot.className = `dot ${kind}`;
}

function hasReadableTitle(title, id) {
  return Boolean(title && title.trim() && title.trim() !== id);
}

function updateNameplate() {
  const known = state.sessions.find((s) => s.id === state.sessionId);
  const readable = hasReadableTitle(state.sessionTitle, state.sessionId);
  const label = readable
    ? state.sessionTitle.trim()
    : state.sessionId
      ? `${formatSessionType(known?.type || "sessão")} · ${state.sessionId}`
      : "Brontes";
  els.sessionLabel.textContent = label;
  els.btnSessions.title = state.sessionId ? `${label} (${state.sessionId})` : "Sessões do Lab";
  if (!state.sessionId) {
    els.sessionMeta.textContent = state.sessions.length === 0 ? "Sem sessões" : "Conectando…";
    return;
  }
  if (state.sessionEnded) {
    els.sessionMeta.textContent = "Encerrada";
    return;
  }
  if (state.controlling) {
    els.sessionMeta.textContent = "Em controle";
    return;
  }
  const connected = state.ws?.readyState === WebSocket.OPEN;
  els.sessionMeta.textContent = connected ? "Assistindo" : "Reconectando…";
}

function setModeButtonsDisabled(disabled) {
  els.btnModeWatch.disabled = disabled;
  els.btnModeControl.disabled = disabled;
}

function setBackgroundInert(inert) {
  for (const el of [els.topFloat, els.stage, els.kbdBar, els.dockGutter]) {
    if (el) el.inert = inert;
  }
}

/** How long a panel takes to leave, from the shared token, plus one frame. */
function panelMs(panel) {
  return (parseFloat(getComputedStyle(panel).getPropertyValue("--duration-panel")) || 0) + 20;
}

function setDrawerOpen(open, restoreFocus = false) {
  if (state.drawerHideTimer) {
    clearTimeout(state.drawerHideTimer);
    state.drawerHideTimer = null;
  }
  state.drawerOpen = open;
  els.btnSessions.setAttribute("aria-expanded", String(open));
  if (open) {
    setBackgroundInert(true);
    els.drawer.hidden = false;
    if (prefersReducedMotion()) {
      els.drawer.classList.add("open");
    } else {
      void els.drawer.offsetWidth;
      els.drawer.classList.add("open");
    }
    els.btnDrawerClose.focus();
  } else {
    setBackgroundInert(false);
    els.drawer.classList.remove("open");
    if (prefersReducedMotion()) {
      els.drawer.hidden = true;
    } else {
      state.drawerHideTimer = setTimeout(() => {
        if (!state.drawerOpen) els.drawer.hidden = true;
        state.drawerHideTimer = null;
      }, panelMs(els.drawer));
    }
    if (restoreFocus) els.btnSessions.focus();
  }
}

function setKeyboardOpen(open, restoreFocus = false) {
  if (state.kbdHideTimer) {
    clearTimeout(state.kbdHideTimer);
    state.kbdHideTimer = null;
  }
  state.kbdOpen = open;
  els.btnKeyboard.setAttribute("aria-pressed", String(open));
  els.btnKeyboard.title = open ? "Fechar teclado" : "Abrir teclado";
  if (open) {
    els.kbdBar.hidden = false;
    if (prefersReducedMotion()) {
      els.kbdBar.classList.add("open");
    } else {
      void els.kbdBar.offsetWidth;
      els.kbdBar.classList.add("open");
    }
    updateTransform();
    els.composeInput.focus();
  } else {
    els.kbdBar.classList.remove("open");
    if (prefersReducedMotion()) {
      els.kbdBar.hidden = true;
      updateTransform();
    } else {
      state.kbdHideTimer = setTimeout(() => {
        if (!state.kbdOpen) {
          els.kbdBar.hidden = true;
          updateTransform();
        }
        state.kbdHideTimer = null;
      }, panelMs(els.kbdBar));
    }
    if (restoreFocus && !els.dockTools.hidden) {
      els.btnKeyboard.focus();
    }
  }
}

function updatePointerModeUi() {
  const trackpad = state.pointerMode === "trackpad";
  els.btnPointerMode.dataset.pointerMode = state.pointerMode;
  els.btnPointerMode.setAttribute("aria-pressed", String(trackpad));
  els.pointerModeLabel.textContent = trackpad ? "Cursor" : "Toque";
  const label = trackpad ? "Modo cursor trackpad" : "Modo de toque direto";
  els.btnPointerMode.title = label;
  els.btnPointerMode.setAttribute("aria-label", label);
}

function updateZoomUi() {
  const transformed = state.zoom > 1.01 || Math.abs(state.panX) > 2 || Math.abs(state.panY) > 2;
  const wasHidden = els.btnZoomReset.hidden;
  els.btnZoomReset.hidden = !transformed;
  if (transformed) {
    els.zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;
  }
  syncTopFloat();
  return wasHidden !== els.btnZoomReset.hidden;
}

function resetZoom() {
  state.zoom = 1;
  state.panX = 0;
  state.panY = 0;
  updateTransform();
  scheduleStreamConfigSync();
}

function authHeaders(isWrite = false) {
  const headers = { "X-Brontes-Remote-Token": state.grant.sessionToken };
  if (isWrite) {
    headers["X-Brontes-Csrf"] = state.grant.csrfToken;
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

async function apiJson(path, opts = {}) {
  const isWrite = opts.method && opts.method !== "GET";
  const res = await fetch(path, {
    ...opts,
    credentials: "same-origin",
    headers: { ...authHeaders(isWrite), ...opts.headers },
  });
  const data = await res.json().catch(() => ({ ok: false }));
  if (!res.ok) throw new Error(data.error || `Erro HTTP ${res.status}`);
  return data;
}

function pathSessionId() {
  const m = /^\/s\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/.exec(location.pathname);
  return m ? m[1] : null;
}

let launchExchangeTail = Promise.resolve();

function enqueueLaunchExchange(fn) {
  const run = launchExchangeTail.then(fn, fn);
  launchExchangeTail = run.then(() => {}, () => {});
  return run;
}

function exchangeLaunchCode(launch, epoch) {
  return enqueueLaunchExchange(async () => {
    if (epoch !== state.bootEpoch) return false;
    const res = await fetch("/api/launch/exchange", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: launch.code }),
    });
    if (epoch !== state.bootEpoch) return false;
    const data = await res.json().catch(() => ({ ok: false }));
    if (epoch !== state.bootEpoch) return false;
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Código de acesso expirado. Gere um novo link no Brontes.");
    }
    state.grant = data;
    state.autoTakeSuppressed = false;
    if (launch.autoControl) {
      state.autoControlPending = true;
      state.autoControlSessionId = data.scopedSessionId || pathSessionId() || null;
    }
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch { /* ignore */ }
    return true;
  });
}

async function bootstrapAuth(epoch) {
  const launch = parseLaunchHash();
  state.t3Embed = resolveEmbedMode(launch.embed);
  state.autoControlPending = false;
  state.autoControlSessionId = null;
  applyRenderProfile();
  if (launch.code) return exchangeLaunchCode(launch, epoch);
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || "null");
    if (saved && saved.sessionToken && saved.expiresAt > Date.now()) {
      state.grant = saved;
      return true;
    }
  } catch { /* ignore */ }
  throw new Error("Abra pelo link gerado em `brontes-lab remote url`.");
}

function updateTransform() {
  if (state.zoom <= 1.01) {
    state.zoom = 1;
    state.panX = 0;
    state.panY = 0;
  }
  updateZoomUi();
  const stageStyle = getComputedStyle(els.stage);
  const padX = (parseFloat(stageStyle.paddingLeft) || 0) + (parseFloat(stageStyle.paddingRight) || 0);
  const padY = (parseFloat(stageStyle.paddingTop) || 0) + (parseFloat(stageStyle.paddingBottom) || 0);
  const stageRect = els.stage.getBoundingClientRect();
  const availW = Math.max(1, stageRect.width - padX);
  const availH = Math.max(1, stageRect.height - padY);
  const baseScale = Math.min(availW / state.screenW, availH / state.screenH) || 1;
  const scale = baseScale * state.zoom;
  const drawW = Math.round(state.screenW * scale);
  const drawH = Math.round(state.screenH * scale);
  els.canvas.style.width = `${drawW}px`;
  els.canvas.style.height = `${drawH}px`;
  els.viewport.style.transform = `translate(${Math.round(state.panX)}px, ${Math.round(state.panY)}px)`;
  updateVirtualCursor(drawW, drawH);
}

function updateVirtualCursor(drawW, drawH) {
  if (!state.controlling || state.pointerMode !== "trackpad") {
    els.cursor.hidden = true;
    return;
  }
  const w = drawW || els.canvas.getBoundingClientRect().width;
  const h = drawH || els.canvas.getBoundingClientRect().height;
  // A press that never got to play must not play as the kite appears.
  if (els.cursor.hidden) els.kite.classList.remove("pressing");
  els.cursor.hidden = false;
  els.cursor.style.translate = `${(state.cursorX / state.screenW) * w}px ${(state.cursorY / state.screenH) * h}px`;
}

let leanTimer = null;
let lastLeanAt = 0;

// The tail drags behind the tip, by the same curve as crates/pickforge-cursor.
function leanCursor(dx, dy) {
  if (prefersReducedMotion()) return;
  const now = performance.now();
  const seconds = Math.min(40, Math.max(8, now - lastLeanAt)) / 1000;
  lastLeanAt = now;
  const lean = 0.2 * Math.tanh((0.8 * dx - 0.6 * dy) / seconds / 2600);
  els.kite.style.rotate = Math.abs(lean) < 0.02 ? "" : `${lean}rad`;
  clearTimeout(leanTimer);
  leanTimer = setTimeout(() => { els.kite.style.rotate = ""; }, 90);
}

function squeezeCursor() {
  els.kite.classList.remove("pressing");
  els.kite.getBoundingClientRect();
  els.kite.classList.add("pressing");
}

function showPulse(sx, sy, button) {
  if (state.t3Embed) return;
  const rect = els.canvas.getBoundingClientRect();
  els.pulse.style.left = `${(sx / state.screenW) * rect.width}px`;
  els.pulse.style.top = `${(sy / state.screenH) * rect.height}px`;
  els.pulse.dataset.button = button === 1 ? "main" : "other";
  els.pulse.hidden = false;
  els.pulse.style.animation = "none";
  void els.pulse.offsetWidth;
  els.pulse.style.animation = "";
}

function clientToSession(clientX, clientY) {
  const rect = els.canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const x = Math.round(((clientX - rect.left) / rect.width) * state.screenW);
  const y = Math.round(((clientY - rect.top) / rect.height) * state.screenH);
  return {
    x: Math.max(0, Math.min(state.screenW - 1, x)),
    y: Math.max(0, Math.min(state.screenH - 1, y)),
  };
}

function sendWs(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(obj));
  }
}

function sendInput(action) {
  if (!state.controlling || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  // Anything else sent can move the remote focus, and a late word must not reach the next field.
  if (action.kind !== "move") state.lateSend = null;
  state.seq += 1;
  sendWs({
    type: "input",
    generation: state.generation,
    seq: state.seq,
    action,
  });
}

function sendPasteText(text) {
  if (!text || !state.controlling) return;
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (!trimmed) return;
  const chars = [...trimmed];
  if (chars.length > MAX_CLIENT_PASTE_CHARS) {
    showBanner(`Texto muito grande para colar (${chars.length} caracteres; limite ${MAX_CLIENT_PASTE_CHARS}).`, "transient");
    return;
  }
  for (let i = 0; i < chars.length; i += PASTE_CHUNK_CHARS) {
    const chunk = chars.slice(i, i + PASTE_CHUNK_CHARS).join("");
    sendInput({ kind: "paste", text: chunk, preserveTrailingNewline: true });
  }
}

function updateControlUi(controlling, infoText = null) {
  markScreencastRepaint();
  state.controlling = controlling;
  els.body.dataset.mode = controlling ? "control" : "watch";
  els.btnModeWatch.setAttribute("aria-pressed", String(!controlling));
  els.btnModeControl.setAttribute("aria-pressed", String(controlling));
  els.dockTools.hidden = !controlling;
  if (!controlling) {
    resetTouchGestures();
    consumedKeyCodes.clear();
    setKeyboardOpen(false, false);
    els.cursor.hidden = true;
    if (state.heartbeatTimer) {
      clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
    setStatusDot(state.ws?.readyState === WebSocket.OPEN ? "live" : "error");
  } else {
    setStatusDot("control");
    if (state.heartbeatTimer) clearInterval(state.heartbeatTimer);
    state.heartbeatTimer = setInterval(() => {
      sendWs({ type: "heartbeat", generation: state.generation });
    }, 10_000);
    updatePointerModeUi();
    updateVirtualCursor();
  }
  updateNameplate();
  showBanner(infoText);
}

function computeStreamConfig() {
  const local = isLocalHubHost();
  const touch = isTouchPrimary();
  const stageRect = els.stage.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const targetSessionW = Math.max(640, Math.min(2560, state.screenW || 1280));
  const maxWidth = local
    ? targetSessionW
    : Math.min(targetSessionW, Math.max(960, Math.round(Math.max(320, stageRect.width) * dpr * state.zoom)));
  const quality = local ? 90 : touch ? 78 : 84;
  const minQuality = local ? 74 : 52;
  const chroma444 = local;
  const fps = state.t3Embed ? 12 : touch ? 15 : 28;
  return { maxWidth, quality, minQuality, chroma444, fps };
}

function sendStreamConfig(force = false) {
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  const cfg = computeStreamConfig();
  const key = JSON.stringify(cfg);
  if (!force && key === state.lastSentConfigKey) return;
  state.lastSentConfigKey = key;
  sendWs({ type: "config", ...cfg });
}

function scheduleStreamConfigSync() {
  if (state.configTimer) clearTimeout(state.configTimer);
  state.configTimer = setTimeout(() => {
    state.configTimer = null;
    sendStreamConfig(false);
  }, 180);
}

function paintBitmapNow(bmp) {
  if (document.hidden) {
    bmp.close();
    return;
  }
  if (els.canvas.width !== bmp.width || els.canvas.height !== bmp.height) {
    els.canvas.width = bmp.width;
    els.canvas.height = bmp.height;
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bmp, 0, 0);
  bmp.close();
  state.lastPaintAt = performance.now();
  setEmpty(null);
}

function scheduleScreencastPaintTimer(delayMs) {
  if (state.paintTimer) return;
  state.paintTimer = setTimeout(() => {
    state.paintTimer = null;
    const latest = state.waitingBitmap;
    if (!latest) return;
    const elapsed = performance.now() - state.lastPaintAt;
    if (elapsed < T3_PAINT_MIN_GAP_MS) {
      scheduleScreencastPaintTimer(Math.max(1, Math.ceil(T3_PAINT_MIN_GAP_MS - elapsed)));
      return;
    }
    state.waitingBitmap = null;
    paintBitmapNow(latest);
  }, delayMs);
}

function scheduleBitmapPaint(bmp) {
  if (!state.t3Embed) {
    paintBitmapNow(bmp);
    return;
  }
  const now = performance.now();
  const elapsed = now - state.lastPaintAt;
  if (elapsed >= T3_PAINT_MIN_GAP_MS && !state.paintTimer) {
    paintBitmapNow(bmp);
    return;
  }
  if (state.waitingBitmap) {
    state.waitingBitmap.close();
  }
  state.waitingBitmap = bmp;
  scheduleScreencastPaintTimer(Math.max(1, Math.ceil(T3_PAINT_MIN_GAP_MS - elapsed)));
}

function requestTakeControl() {
  if (state.controlling || state.takePending) return;
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return;
  state.cancelPendingTake = false;
  state.takePending = true;
  sendWs({ type: "take" });
}

function captureControlTarget() {
  return { ws: state.ws, sessionId: state.sessionId, generation: state.generation };
}

function isSameControlTarget(snap) {
  if (!snap || !state.controlling || state.ws !== snap.ws) return false;
  return state.sessionId === snap.sessionId && state.generation === snap.generation;
}

async function pasteFromHostClipboard() {
  const snap = captureControlTarget();
  if (!navigator.clipboard?.readText) throw new Error("Clipboard unavailable");
  const text = await navigator.clipboard.readText();
  if (text && isSameControlTarget(snap)) sendPasteText(text);
}

function clearPendingPaints() {
  state.pendingBlob = null;
  if (state.paintTimer) {
    clearTimeout(state.paintTimer);
    state.paintTimer = null;
  }
  if (state.waitingBitmap) {
    state.waitingBitmap.close();
    state.waitingBitmap = null;
  }
}

async function drawJpegBlob(ws, blob, seq) {
  if (state.ws !== ws) return;
  if (state.decoding) {
    state.pendingBlob = { ws, blob, seq };
    return;
  }
  state.decoding = true;
  try {
    const bmp = await createImageBitmap(blob);
    if (state.ws !== ws) {
      bmp.close();
      return;
    }
    scheduleBitmapPaint(bmp);
  } catch { /* ignore bad frame */ }
  finally {
    if (state.ws === ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "frameAck", seq }));
    }
    state.decoding = false;
    if (state.pendingBlob) {
      const next = state.pendingBlob;
      state.pendingBlob = null;
      if (next.ws === state.ws) void drawJpegBlob(next.ws, next.blob, next.seq);
    }
  }
}

function handleBinaryFrame(ws, buf) {
  if (state.ws !== ws) return;
  const bytes = new Uint8Array(buf);
  if (bytes.length <= 16) return;
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== FRAME_MAGIC[i]) return;
  }
  const view = new DataView(buf);
  const sw = view.getUint16(4, false);
  const sh = view.getUint16(6, false);
  const seq = view.getUint32(12, false);
  if (sw !== state.screenW || sh !== state.screenH) {
    state.screenW = sw;
    state.screenH = sh;
    updateTransform();
  }
  void drawJpegBlob(ws, new Blob([bytes.subarray(16)], { type: "image/jpeg" }), seq);
}

const REVOKE_LABELS = {
  returned: null,
  "taken-over": "Outro dispositivo assumiu o controle.",
  "heartbeat-timeout": "Controle devolvido por inatividade.",
  "lease-lost": "Autorização de controle encerrada.",
  "session-ended": "Sessão encerrada.",
  stopping: "Hub remoto encerrado.",
};

function applyHelloSessionMeta(msg) {
  const sid = msg.sessionId || state.sessionId;
  const known = state.sessions.find((s) => s.id === sid);
  const fallbackSurface = known?.type === "android" ? "android" : "desktop";
  state.surfaceKind = msg.surfaceKind || known?.surfaceKind || fallbackSurface;
  const fallbackTitle = known?.title || known?.projectName || sid;
  state.sessionTitle = hasReadableTitle(msg.title, sid) ? msg.title : fallbackTitle;
}

function shouldAutoTakeOnHello(msg) {
  if (!state.autoControlPending || state.controlling || document.hidden) return false;
  const target = state.autoControlSessionId;
  const sid = msg.sessionId || state.sessionId;
  return !target || target === sid;
}

const JSON_HANDLERS = {
  hello(msg) {
    state.screenW = msg.width || 1280;
    state.screenH = msg.height || 800;
    applyHelloSessionMeta(msg);
    setModeButtonsDisabled(false);
    setStatusDot("live");
    updateNameplate();
    updateTransform();
    renderSessionList();
    sendStreamConfig(false);
    if (shouldAutoTakeOnHello(msg)) {
      state.autoControlPending = false;
      state.autoControlSessionId = null;
      requestTakeControl();
    } else if (msg.hasControl && msg.controllerDevice) {
      showBanner(`Em controle por ${msg.controllerDevice}.`);
    }
  },
  controlGranted(msg) {
    state.takePending = false;
    if (document.hidden || state.cancelPendingTake) {
      state.cancelPendingTake = false;
      state.pendingAutoClick = null;
      sendWs({ type: "release" });
      updateControlUi(false, null);
      return;
    }
    if (msg.generation !== state.generation) {
      state.generation = msg.generation;
      state.seq = 0;
    }
    state.autoTakeSuppressed = false;
    updateControlUi(true, null);
    focusControlInput();
    const pending = state.pendingAutoClick;
    state.pendingAutoClick = null;
    if (
      pending &&
      pending.ws === state.ws &&
      pending.sessionId === state.sessionId &&
      Date.now() - pending.at < 2500
    ) {
      sendInput({ kind: "click", x: pending.x, y: pending.y, button: pending.button });
    }
  },
  controlDenied(msg) {
    state.takePending = false;
    state.cancelPendingTake = false;
    state.pendingAutoClick = null;
    updateControlUi(false, msg.error || "Não foi possível assumir o controle.");
  },
  revoked(msg) {
    state.takePending = false;
    state.cancelPendingTake = false;
    state.pendingAutoClick = null;
    if (msg.reason === "taken-over") state.autoTakeSuppressed = true;
    resetDesktopDrag(false);
    updateControlUi(false, REVOKE_LABELS[msg.reason] ?? "Controle devolvido.");
  },
  ack(msg) {
    if (msg.ok !== false) {
      if (state.bannerKind === "ack") showBanner(null);
      return;
    }
    if (msg.code === "INPUT_OVERFLOW" && heldDesktopButtons.size > 0) {
      resetDesktopDrag(true);
    }
    if (msg.error && msg.code !== "STALE_SEQ") {
      showBanner(msg.error, "ack");
    }
  },
  sessionEnded() {
    state.sessionEnded = true;
    state.takePending = false;
    state.cancelPendingTake = false;
    state.pendingAutoClick = null;
    resetDesktopDrag(false);
    clearPendingPaints();
    updateControlUi(false, "Sessão encerrada.");
    setEmpty("Esta sessão foi encerrada.", true, false);
    setModeButtonsDisabled(true);
    updateNameplate();
  },
  error(msg) {
    if (msg.error) showBanner(msg.error);
  },
  state(msg) {
    if (!state.controlling) {
      showBanner(msg.hasControl && msg.controllerDevice ? `Em controle por ${msg.controllerDevice}.` : null);
    }
  },
};

function handleJsonMessage(msg) {
  JSON_HANDLERS[msg.type]?.(msg);
}

function connectSession(sessionId) {
  if (state.ws) {
    state.ws.close(1000, "Switch session");
    state.ws = null;
  }
  state.takePending = false;
  state.cancelPendingTake = false;
  state.pendingAutoClick = null;
  state.generation = 0;
  state.seq = 0;
  clearPendingPaints();
  resetTouchGestures();
  resetDesktopDrag(false);
  updateControlUi(false, null);
  state.sessionId = sessionId;
  const known = state.sessions.find((s) => s.id === sessionId);
  state.surfaceKind = known?.surfaceKind || (known?.type === "android" ? "android" : "desktop");
  state.sessionTitle = known?.title || known?.projectName || sessionId;
  state.sessionEnded = false;
  state.lastSentConfigKey = "";
  state.zoom = 1;
  state.panX = 0;
  state.panY = 0;
  setModeButtonsDisabled(true);
  updateNameplate();
  renderSessionList();
  setEmpty("Conectando à sessão…");

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws/sessions/${encodeURIComponent(sessionId)}`);
  ws.binaryType = "arraybuffer";
  state.ws = ws;

  ws.addEventListener("open", () => {
    if (state.ws !== ws) return;
    const deviceName = /Mobile|Android|iPhone|iPad/i.test(navigator.userAgent) ? "Celular (T3)" : "Desktop (T3)";
    sendWs({ type: "auth", token: state.grant.sessionToken, deviceName });
    sendStreamConfig(true);
    updateNameplate();
  });

  ws.addEventListener("message", (ev) => {
    if (state.ws !== ws) return;
    if (ev.data instanceof ArrayBuffer) {
      handleBinaryFrame(ws, ev.data);
      return;
    }
    try { handleJsonMessage(JSON.parse(ev.data)); } catch { /* ignore */ }
  });

  ws.addEventListener("close", () => {
    if (state.ws !== ws) return;
    state.ws = null;
    state.takePending = false;
    state.cancelPendingTake = false;
    state.pendingAutoClick = null;
    clearPendingPaints();
    resetTouchGestures();
    resetDesktopDrag(false);
    updateControlUi(false, null);
    setStatusDot("error");
    setModeButtonsDisabled(true);
    updateNameplate();
    if (!state.sessionEnded) {
      setEmpty("Conexão com a sessão encerrada.", false, true);
    }
  });
}

async function refreshSessions(autoSelect = false, expectedEpoch = state.bootEpoch) {
  const data = await apiJson("/api/sessions");
  if (expectedEpoch !== state.bootEpoch) return;
  state.sessions = data.sessions || [];
  renderSessionList();
  if (autoSelect) {
    const preferred = state.grant?.scopedSessionId || pathSessionId();
    const target = preferred && state.sessions.some((s) => s.id === preferred)
      ? preferred
      : state.sessions[0]?.id;
    if (target) {
      connectSession(target);
    } else {
      state.sessionId = null;
      state.sessionTitle = "Brontes";
      updateNameplate();
      setEmpty("Nenhuma sessão do Lab ativa no momento.", true);
    }
  }
}

function formatSessionType(type) {
  if (type === "browser") return "Navegador";
  if (type === "desktop") return "Desktop";
  return type;
}

function buildDeleteButton(session) {
  const del = document.createElement("button");
  del.type = "button";
  del.className = "pill surface";
  del.textContent = "Encerrar";
  let armed = false;
  let disarmTimer = null;
  del.addEventListener("click", async () => {
    if (!armed) {
      armed = true;
      del.className = "pill danger";
      del.textContent = "Confirmar?";
      disarmTimer = setTimeout(() => {
        armed = false;
        del.className = "pill surface";
        del.textContent = "Encerrar";
      }, 4000);
      return;
    }
    clearTimeout(disarmTimer);
    const epoch = state.bootEpoch;
    try {
      await apiJson(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
      if (epoch !== state.bootEpoch) return;
      await refreshSessions(session.id === state.sessionId, epoch);
    } catch (err) {
      if (epoch !== state.bootEpoch) return;
      showBanner(err.message);
    }
  });
  return del;
}

function buildSessionRow(s, titleCounts) {
  const isActive = s.id === state.sessionId;
  const li = document.createElement("li");
  li.className = `session-item${isActive ? " active" : ""}`;

  const selectBtn = document.createElement("button");
  selectBtn.type = "button";
  selectBtn.className = "session-select";
  if (isActive) selectBtn.setAttribute("aria-current", "true");

  const rawName = (s.title || s.projectName || "").trim();
  const readable = hasReadableTitle(rawName, s.id);
  const needsId = !readable || (titleCounts.get(rawName) || 0) > 1;
  const displayName = readable ? rawName : `${formatSessionType(s.type)} sem título`;
  selectBtn.title = `${displayName} (${s.id})`;

  const titleRow = document.createElement("span");
  titleRow.className = "session-title-row";
  const title = document.createElement("span");
  title.className = "session-title";
  title.textContent = displayName;
  titleRow.appendChild(title);
  if (isActive) {
    const badge = document.createElement("span");
    badge.className = "session-active-badge";
    badge.textContent = "Ativa";
    titleRow.appendChild(badge);
  }

  const sub = document.createElement("span");
  sub.className = "session-sub";
  const subParts = [formatSessionType(s.type)];
  if (needsId) subParts.push(s.id);
  if (s.hasControl) subParts.push("Em controle");
  sub.textContent = subParts.join(" · ");
  selectBtn.append(titleRow, sub);
  selectBtn.addEventListener("click", () => {
    setDrawerOpen(false, false);
    if (s.id !== state.sessionId) connectSession(s.id);
    els.stage.focus();
  });

  li.appendChild(selectBtn);
  if (!state.grant?.scopedSessionId) li.appendChild(buildDeleteButton(s));
  return li;
}

function renderSessionList() {
  const count = state.sessions.length;
  els.drawerCount.textContent = count === 1 ? "1 ativa" : `${count} ativas`;
  els.sessionList.innerHTML = "";
  if (count === 0) {
    const li = document.createElement("li");
    li.className = "session-empty";
    li.textContent = "Nenhuma sessão ativa.";
    els.sessionList.appendChild(li);
    return;
  }
  const titleCounts = new Map();
  for (const s of state.sessions) {
    const key = (s.title || s.projectName || "").trim();
    if (key) titleCounts.set(key, (titleCounts.get(key) || 0) + 1);
  }
  for (const s of state.sessions) {
    els.sessionList.appendChild(buildSessionRow(s, titleCounts));
  }
}

async function createLabSession(type, url) {
  const epoch = state.bootEpoch;
  try {
    setEmpty("Iniciando sessão no Lab…");
    setDrawerOpen(false, false);
    const body = { type };
    if (url && url.trim()) body.url = url.trim();
    const res = await apiJson("/api/sessions", { method: "POST", body: JSON.stringify(body) });
    if (epoch !== state.bootEpoch) return;
    await refreshSessions(false, epoch);
    if (epoch !== state.bootEpoch) return;
    if (res.session?.id) connectSession(res.session.id);
  } catch (err) {
    if (epoch !== state.bootEpoch) return;
    showBanner(err.message);
    setEmpty("Não foi possível criar a sessão.", true);
  }
}

// Touch & mouse gestures
let touches = new Map();
let pinchStartDist = 0;
let pinchStartZoom = 1;
let lastPanMid = null;
let singleStart = null;
let longPressTimer = null;
let scrollCarryY = 0;
let scrollCarryX = 0;

function resetTouchGestures() {
  if (longPressTimer) {
    clearTimeout(longPressTimer);
    longPressTimer = null;
  }
  touches.clear();
  singleStart = null;
  lastPanMid = null;
  scrollCarryX = 0;
  scrollCarryY = 0;
}

function touchMidAndDist() {
  const pts = [...touches.values()];
  if (pts.length < 2) return null;
  const dx = pts[1].clientX - pts[0].clientX;
  const dy = pts[1].clientY - pts[0].clientY;
  return {
    dist: Math.hypot(dx, dy),
    midX: (pts[0].clientX + pts[1].clientX) / 2,
    midY: (pts[0].clientY + pts[1].clientY) / 2,
  };
}

function isInteractiveTarget(target) {
  return target instanceof Element && Boolean(target.closest("button, input, textarea, a"));
}

els.kite.addEventListener("animationend", () => els.kite.classList.remove("pressing"));

els.stage.addEventListener("touchstart", (ev) => {
  if (isInteractiveTarget(ev.target)) return;
  ev.preventDefault();
  for (const t of ev.changedTouches) touches.set(t.identifier, t);
  if (touches.size === 2) {
    clearTimeout(longPressTimer);
    singleStart = null;
    const info = touchMidAndDist();
    pinchStartDist = info.dist || 1;
    pinchStartZoom = state.zoom;
    lastPanMid = { x: info.midX, y: info.midY };
    return;
  }
  if (touches.size === 1) {
    const t = ev.changedTouches[0];
    const target = state.controlling ? captureControlTarget() : null;
    singleStart = {
      x: t.clientX,
      y: t.clientY,
      lastX: t.clientX,
      lastY: t.clientY,
      moved: false,
      longPressed: false,
      target,
    };
    scrollCarryX = 0;
    scrollCarryY = 0;
    if (target) {
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        if (!singleStart || singleStart.moved || !isSameControlTarget(singleStart.target)) return;
        singleStart.longPressed = true;
        const pos = state.pointerMode === "trackpad"
          ? { x: Math.round(state.cursorX), y: Math.round(state.cursorY) }
          : clientToSession(singleStart.x, singleStart.y);
        if (pos) {
          showPulse(pos.x, pos.y, 3);
          squeezeCursor();
          sendInput({ kind: "click", x: pos.x, y: pos.y, button: 3 });
        }
      }, 450);
    }
  }
}, { passive: false });

function handleTwoFingerMove() {
  const info = touchMidAndDist();
  if (!info || !lastPanMid) return;
  state.zoom = Math.max(1, Math.min(4, pinchStartZoom * (info.dist / pinchStartDist)));
  state.panX += info.midX - lastPanMid.x;
  state.panY += info.midY - lastPanMid.y;
  lastPanMid = { x: info.midX, y: info.midY };
  updateTransform();
}

function applyControlDrag(t, dx, dy) {
  if (state.pointerMode === "trackpad") {
    const sens = 1.6 / state.zoom;
    const { cursorX, cursorY } = state;
    state.cursorX = Math.max(0, Math.min(state.screenW - 1, cursorX + dx * sens));
    state.cursorY = Math.max(0, Math.min(state.screenH - 1, cursorY + dy * sens));
    updateVirtualCursor();
    leanCursor(state.cursorX - cursorX, state.cursorY - cursorY);
    sendInput({ kind: "move", x: Math.round(state.cursorX), y: Math.round(state.cursorY) });
    return;
  }
  scrollCarryX += dx;
  scrollCarryY += dy;
  const stepY = Math.trunc(-scrollCarryY / 28);
  const stepX = Math.trunc(-scrollCarryX / 28);
  if (stepX === 0 && stepY === 0) return;
  scrollCarryX += stepX * 28;
  scrollCarryY += stepY * 28;
  const pos = clientToSession(t.clientX, t.clientY);
  sendInput({ kind: "scroll", deltaX: stepX, deltaY: stepY, ...pos });
}

function handleSingleFingerMove(t) {
  const dx = t.clientX - singleStart.lastX;
  const dy = t.clientY - singleStart.lastY;
  singleStart.lastX = t.clientX;
  singleStart.lastY = t.clientY;
  if (Math.hypot(t.clientX - singleStart.x, t.clientY - singleStart.y) > 8) {
    singleStart.moved = true;
    clearTimeout(longPressTimer);
  }
  if (!singleStart.moved) return;
  if (!state.controlling) {
    state.panX += dx;
    state.panY += dy;
    updateTransform();
    return;
  }
  applyControlDrag(t, dx, dy);
}

els.stage.addEventListener("touchmove", (ev) => {
  if (isInteractiveTarget(ev.target)) return;
  ev.preventDefault();
  for (const t of ev.changedTouches) touches.set(t.identifier, t);
  if (touches.size === 2) {
    handleTwoFingerMove();
    return;
  }
  if (touches.size === 1 && singleStart) {
    handleSingleFingerMove(ev.changedTouches[0]);
  }
}, { passive: false });

function isSingleTapReady() {
  if (!singleStart || !isSameControlTarget(singleStart.target)) return false;
  return !singleStart.moved && !singleStart.longPressed;
}

els.stage.addEventListener("touchcancel", () => {
  resetTouchGestures();
});

els.stage.addEventListener("touchend", (ev) => {
  if (isInteractiveTarget(ev.target)) return;
  ev.preventDefault();
  for (const t of ev.changedTouches) touches.delete(t.identifier);
  clearTimeout(longPressTimer);
  if (touches.size === 0 && isSingleTapReady()) {
    const pos = state.pointerMode === "trackpad"
      ? { x: Math.round(state.cursorX), y: Math.round(state.cursorY) }
      : clientToSession(singleStart.x, singleStart.y);
    if (pos) {
      showPulse(pos.x, pos.y, 1);
      squeezeCursor();
      sendInput({ kind: "click", x: pos.x, y: pos.y, button: 1 });
    }
  }
  if (touches.size === 0) {
    const wasPinching = lastPanMid !== null;
    singleStart = null;
    lastPanMid = null;
    if (wasPinching) scheduleStreamConfigSync();
  }
}, { passive: false });

// Desktop mouse (hover, multi-button press/drag/release, pan when zoomed, pointer-centered zoom) & keyboard
const heldDesktopButtons = new Map();
const consumedKeyCodes = new Set();
let desktopPan = null;
let hoverTimer = null;
let pendingHoverPos = null;
let lastHoverSentAt = 0;
let imeComposing = false;

function flushDesktopHover() {
  if (hoverTimer) {
    clearTimeout(hoverTimer);
    hoverTimer = null;
  }
  const pos = pendingHoverPos;
  pendingHoverPos = null;
  if (!pos || !state.controlling || state.surfaceKind === "android") return;
  lastHoverSentAt = performance.now();
  sendInput({ kind: "move", x: pos.x, y: pos.y });
}

function queueDesktopHover(pos) {
  if (!state.controlling || state.surfaceKind === "android") return;
  pendingHoverPos = pos;
  const elapsed = performance.now() - lastHoverSentAt;
  if (elapsed >= DESKTOP_HOVER_THROTTLE_MS && !hoverTimer) {
    flushDesktopHover();
    return;
  }
  if (!hoverTimer) {
    hoverTimer = setTimeout(flushDesktopHover, Math.max(1, Math.ceil(DESKTOP_HOVER_THROTTLE_MS - elapsed)));
  }
}

function clearHoverQueue() {
  if (hoverTimer) {
    clearTimeout(hoverTimer);
    hoverTimer = null;
  }
  pendingHoverPos = null;
}

function resetDesktopDrag(sendRelease = true) {
  clearHoverQueue();
  desktopPan = null;
  const entries = [...heldDesktopButtons.values()];
  heldDesktopButtons.clear();
  if (!sendRelease || !state.controlling || state.surfaceKind === "android") return;
  for (const active of entries) {
    if (active.sentDown) {
      sendInput({ kind: "mouseUp", x: active.lastX, y: active.lastY, button: active.button });
    }
  }
}

function canAutoTakeOnCanvasClick() {
  if (!state.t3Embed || state.autoTakeSuppressed || document.hidden) return false;
  return Boolean(state.sessionId) && !state.sessionEnded;
}

function shouldStartDesktopPan(ev) {
  if (state.zoom <= 1.01) return false;
  if (ev.button === 1 || ev.altKey) return true;
  return !state.controlling && ev.button === 0 && !canAutoTakeOnCanvasClick();
}

els.canvas.addEventListener("mousedown", (ev) => {
  ev.preventDefault();
  if (shouldStartDesktopPan(ev)) {
    desktopPan = { button: ev.button, lastX: ev.clientX, lastY: ev.clientY };
    return;
  }
  const pos = clientToSession(ev.clientX, ev.clientY);
  if (!pos) return;
  const button = ev.button === 2 ? 3 : ev.button === 1 ? 2 : 1;
  if (!state.controlling) {
    if (canAutoTakeOnCanvasClick()) {
      state.pendingAutoClick = {
        x: pos.x,
        y: pos.y,
        button,
        at: Date.now(),
        ws: state.ws,
        sessionId: state.sessionId,
      };
      requestTakeControl();
    }
    return;
  }
  focusControlInput();
  showPulse(pos.x, pos.y, button);
  const entry = {
    button,
    startClientX: ev.clientX,
    startClientY: ev.clientY,
    startX: pos.x,
    startY: pos.y,
    lastX: pos.x,
    lastY: pos.y,
    sentDown: state.surfaceKind !== "android",
    moved: false,
  };
  heldDesktopButtons.set(button, entry);
  if (entry.sentDown) {
    flushDesktopHover();
    sendInput({ kind: "mouseDown", x: pos.x, y: pos.y, button });
  }
});

function updateHeldButtonsPosition(ev, pos) {
  for (const active of heldDesktopButtons.values()) {
    if (Math.hypot(ev.clientX - active.startClientX, ev.clientY - active.startClientY) > 4) {
      active.moved = true;
    }
    active.lastX = pos.x;
    active.lastY = pos.y;
  }
}

function handleDesktopMouseMove(ev) {
  if (desktopPan) {
    state.panX += ev.clientX - desktopPan.lastX;
    state.panY += ev.clientY - desktopPan.lastY;
    desktopPan.lastX = ev.clientX;
    desktopPan.lastY = ev.clientY;
    updateTransform();
    return;
  }
  if (!state.controlling) return;
  if (heldDesktopButtons.size > 0) {
    const pos = clientToSession(ev.clientX, ev.clientY);
    if (!pos) return;
    updateHeldButtonsPosition(ev, pos);
    if (state.surfaceKind !== "android") queueDesktopHover(pos);
    return;
  }
  if (ev.target === els.canvas && state.surfaceKind !== "android") {
    const pos = clientToSession(ev.clientX, ev.clientY);
    if (pos) queueDesktopHover(pos);
  }
}

window.addEventListener("mousemove", handleDesktopMouseMove);

window.addEventListener("mouseup", (ev) => {
  if (desktopPan && ev.button === desktopPan.button) {
    desktopPan = null;
    return;
  }
  const button = ev.button === 2 ? 3 : ev.button === 1 ? 2 : 1;
  const active = heldDesktopButtons.get(button);
  if (!active) return;
  heldDesktopButtons.delete(button);
  const pos = clientToSession(ev.clientX, ev.clientY) || { x: active.lastX, y: active.lastY };
  if (!state.controlling) return;
  if (state.surfaceKind === "android") {
    const action = active.moved
      ? { kind: "drag", fromX: active.startX, fromY: active.startY, toX: pos.x, toY: pos.y, button, durationMs: 220 }
      : { kind: "click", x: pos.x, y: pos.y, button };
    sendInput(action);
    return;
  }
  clearHoverQueue();
  sendInput({ kind: "mouseUp", x: pos.x, y: pos.y, button });
});

window.addEventListener("blur", () => {
  consumedKeyCodes.clear();
  resetDesktopDrag(true);
});

els.canvas.addEventListener("contextmenu", (ev) => {
  if (state.controlling) ev.preventDefault();
});

function zoomAroundClientPoint(clientX, clientY, factor) {
  const prevZoom = state.zoom;
  const nextZoom = Math.max(1, Math.min(3.5, prevZoom * factor));
  if (nextZoom <= 1.01) {
    resetZoom();
    return;
  }
  const rect = els.canvas.getBoundingClientRect();
  const ratio = nextZoom / prevZoom;
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  state.zoom = nextZoom;
  state.panX += (clientX - cx) * (1 - ratio);
  state.panY += (clientY - cy) * (1 - ratio);
  updateTransform();
  scheduleStreamConfigSync();
}

els.stage.addEventListener("wheel", (ev) => {
  if (ev.ctrlKey || ev.metaKey) {
    ev.preventDefault();
    zoomAroundClientPoint(ev.clientX, ev.clientY, ev.deltaY < 0 ? 1.15 : 1 / 1.15);
    return;
  }
  if (!state.controlling) return;
  ev.preventDefault();
  const dy = ev.deltaY === 0 ? 0 : Math.max(-5, Math.min(5, Math.sign(ev.deltaY) * Math.max(1, Math.round(Math.abs(ev.deltaY) / 60))));
  const dx = ev.deltaX === 0 ? 0 : Math.max(-5, Math.min(5, Math.sign(ev.deltaX) * Math.max(1, Math.round(Math.abs(ev.deltaX) / 60))));
  if (dx === 0 && dy === 0) return;
  const pos = clientToSession(ev.clientX, ev.clientY);
  sendInput({ kind: "scroll", deltaX: dx, deltaY: dy, ...pos });
}, { passive: false });

// Escape dismissal for floating sheets (drawer / keyboard) before forwarding to stage
document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  if (state.drawerOpen) {
    ev.preventDefault();
    ev.stopPropagation();
    setDrawerOpen(false, true);
    return;
  }
  if (state.kbdOpen) {
    ev.preventDefault();
    ev.stopPropagation();
    setKeyboardOpen(false, true);
  }
}, true);

const SPECIAL_KEY_MAP = {
  Enter: "Return",
  Escape: "Escape",
  Tab: "Tab",
  Backspace: "BackSpace",
  Delete: "Delete",
  Insert: "Insert",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  ArrowDown: "Down",
  Home: "Home",
  End: "End",
  PageUp: "Page_Up",
  PageDown: "Page_Down",
  " ": "space",
  F1: "F1",
  F2: "F2",
  F3: "F3",
  F4: "F4",
  F5: "F5",
  F6: "F6",
  F7: "F7",
  F8: "F8",
  F9: "F9",
  F10: "F10",
  F11: "F11",
  F12: "F12",
};

const IGNORED_KEYS = new Set(["Dead", "Process", "Unidentified"]);

function isCanvasKeyFocusTarget() {
  const active = document.activeElement;
  return active === els.stage || active === els.imeSink || active === document.body || active === null;
}

function isT3PasteShortcut(ev) {
  if (!state.t3Embed || document.activeElement !== els.imeSink) return false;
  const accel = ev.ctrlKey || ev.metaKey;
  return accel && !ev.altKey && ev.key.toLowerCase() === "v";
}

function isDirectHostPasteShortcut(ev) {
  if (state.t3Embed) return false;
  const accel = ev.ctrlKey || ev.metaKey;
  return accel && ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === "v";
}

function shouldSkipRemoteKeydown(ev) {
  if (!state.controlling || state.drawerOpen || state.kbdOpen) return true;
  if (!isCanvasKeyFocusTarget()) return true;
  if (imeComposing || ev.isComposing || IGNORED_KEYS.has(ev.key)) return true;
  if (ev.code && consumedKeyCodes.has(ev.code)) {
    ev.preventDefault();
    return true;
  }
  if (isT3PasteShortcut(ev)) {
    if (ev.code) consumedKeyCodes.add(ev.code);
    return true;
  }
  return false;
}

function collectKeyModifiers(ev) {
  const mods = [];
  if (ev.ctrlKey) mods.push("Ctrl");
  if (ev.altKey) mods.push("Alt");
  if (ev.shiftKey && ev.key.length > 1) mods.push("Shift");
  if (ev.metaKey) mods.push("Super");
  return mods;
}

function isExitControlFocusChord(ev) {
  if (!ev.ctrlKey || !ev.altKey || !ev.shiftKey) return false;
  return ev.code === "Escape" || ev.key === "Escape";
}

function handleRemoteKeydown(ev) {
  if (shouldSkipRemoteKeydown(ev)) return;
  if (isExitControlFocusChord(ev)) {
    ev.preventDefault();
    if (ev.code) consumedKeyCodes.add(ev.code);
    els.btnModeWatch.focus();
    return;
  }
  if (isDirectHostPasteShortcut(ev)) {
    ev.preventDefault();
    if (ev.code) consumedKeyCodes.add(ev.code);
    pasteFromHostClipboard().catch(() => {});
    return;
  }
  ev.preventDefault();
  const mods = collectKeyModifiers(ev);
  const mapped = SPECIAL_KEY_MAP[ev.key];
  if (mapped) {
    sendInput({ kind: "pressKey", key: [...mods, mapped].join("+") });
    return;
  }
  if (ev.key.length !== 1) return;
  const action = mods.length > 0
    ? { kind: "pressKey", key: [...mods, ev.key].join("+") }
    : { kind: "typeText", text: ev.key };
  sendInput(action);
}

window.addEventListener("keydown", handleRemoteKeydown);
window.addEventListener("keyup", (ev) => {
  if (ev.code) consumedKeyCodes.delete(ev.code);
});

function flushImeSinkText(isPaste) {
  if (!els.imeSink) return;
  const text = els.imeSink.value;
  els.imeSink.value = "";
  if (!text || !state.controlling || state.drawerOpen || state.kbdOpen) return;
  if (isPaste || text.length > 1) {
    sendPasteText(text);
  } else {
    sendInput({ kind: "typeText", text });
  }
}

// Capture CDP Input.insertText (T3 ServerBrowser paste & Portuguese accents/IME) via hidden textarea sink.
if (els.imeSink) {
  els.imeSink.addEventListener("compositionstart", () => {
    imeComposing = true;
  });
  els.imeSink.addEventListener("compositionend", () => {
    imeComposing = false;
    flushImeSinkText(false);
  });
  els.imeSink.addEventListener("input", (ev) => {
    if (imeComposing || ev.isComposing) return;
    flushImeSinkText(ev.inputType === "insertFromPaste");
  });
  els.imeSink.addEventListener("paste", (ev) => {
    if (!state.controlling || state.drawerOpen || state.kbdOpen) return;
    const text = ev.clipboardData?.getData("text/plain");
    if (text) {
      ev.preventDefault();
      els.imeSink.value = "";
      sendPasteText(text);
    }
  });
}

window.addEventListener("paste", (ev) => {
  if (!state.controlling || state.drawerOpen || state.kbdOpen) return;
  if (ev.target === els.imeSink || isEditableElement(ev.target)) return;
  const text = ev.clipboardData?.getData("text/plain");
  if (text) {
    ev.preventDefault();
    sendPasteText(text);
  }
});

// UI controls
els.btnModeWatch.addEventListener("click", () => {
  state.pendingAutoClick = null;
  if (state.takePending) {
    state.cancelPendingTake = true;
    state.takePending = false;
    state.autoTakeSuppressed = true;
  }
  if (!state.sessionId || !state.controlling) return;
  state.autoTakeSuppressed = true;
  resetDesktopDrag(true);
  sendWs({ type: "release" });
  updateControlUi(false, null);
});

els.btnModeControl.addEventListener("click", () => {
  if (!state.sessionId || state.controlling) return;
  state.autoTakeSuppressed = false;
  requestTakeControl();
});

els.btnPointerMode.addEventListener("click", () => {
  state.pointerMode = state.pointerMode === "touch" ? "trackpad" : "touch";
  updatePointerModeUi();
  updateVirtualCursor();
});

els.btnKeyboard.addEventListener("click", () => {
  setKeyboardOpen(!state.kbdOpen, false);
});

els.btnZoomReset.addEventListener("click", resetZoom);

function sendComposeText() {
  const text = els.composeInput.value;
  if (!text) return;
  sendPasteText(text);
  els.composeInput.value = "";
}

els.composeForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  sendComposeText();
  // The Enter key keeps focus in the field, and what is typed next must wait for its own submit.
  const tapped = document.activeElement !== els.composeInput;
  state.lateSend = state.t3Embed && tapped
    ? { target: captureControlTarget(), until: performance.now() + T3_LATE_TEXT_MS }
    : null;
});
els.composeInput.addEventListener("input", () => {
  const late = state.lateSend;
  state.lateSend = null;
  if (late && performance.now() < late.until && isSameControlTarget(late.target)) sendComposeText();
});
els.composeInput.addEventListener("pointerdown", () => { state.lateSend = null; });
window.addEventListener("keydown", () => { state.lateSend = null; }, true);

els.btnPaste.addEventListener("click", async () => {
  try {
    await pasteFromHostClipboard();
  } catch {
    showBanner("Cole o texto no campo acima e toque em Enviar.");
    els.composeInput.focus();
  }
});

els.quickKeys.addEventListener("click", (ev) => {
  const btn = ev.target.closest("button[data-key]");
  if (!btn) return;
  sendInput({ kind: "pressKey", key: btn.dataset.key });
});

els.btnSessions.addEventListener("click", async () => {
  setDrawerOpen(!state.drawerOpen, false);
  if (state.drawerOpen) {
    try { await refreshSessions(false); } catch (err) { showBanner(err.message); }
  }
});

els.btnDrawerClose.addEventListener("click", () => { setDrawerOpen(false, true); });
els.drawer.addEventListener("click", (ev) => { if (ev.target === els.drawer) setDrawerOpen(false, true); });

els.newSessionForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  void createLabSession("browser", els.newUrl.value);
});
els.btnNewDesktop.addEventListener("click", () => {
  void createLabSession("desktop");
});
els.btnEmptyCreate.addEventListener("click", () => {
  void createLabSession("browser");
});
els.btnEmptyReconnect.addEventListener("click", () => {
  if (state.sessionId) connectSession(state.sessionId);
});

if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(() => {
    updateTransform();
    scheduleStreamConfigSync();
  }).observe(els.stage);
}
window.addEventListener("resize", () => {
  updateTransform();
  scheduleStreamConfigSync();
});
window.addEventListener("orientationchange", () => {
  updateTransform();
  scheduleStreamConfigSync();
});

// Privacy & lease safety: hide screen and release control when backgrounded/locked.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    state.autoControlPending = false;
    state.autoControlSessionId = null;
    if (state.takePending) state.cancelPendingTake = true;
    state.takePending = false;
    state.pendingAutoClick = null;
    consumedKeyCodes.clear();
    clearPendingPaints();
    resetTouchGestures();
    resetDesktopDrag(true);
    if (state.controlling) {
      sendWs({ type: "release" });
      updateControlUi(false, "Controle devolvido ao sair da tela.");
    }
    sendWs({ type: "config", paused: true });
    ctx.clearRect(0, 0, els.canvas.width, els.canvas.height);
  } else if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    sendWs({ type: "config", paused: false, forceKeyframe: true });
  } else if (state.ws && state.ws.readyState === WebSocket.CONNECTING) {
    return;
  } else if (state.sessionId && !state.sessionEnded) {
    connectSession(state.sessionId);
  }
});

async function bootRemotePage() {
  const epoch = ++state.bootEpoch;
  if (state.ws) {
    const old = state.ws;
    state.ws = null;
    old.close(1000, "Re-authenticate");
  }
  state.takePending = false;
  state.cancelPendingTake = false;
  state.pendingAutoClick = null;
  state.generation = 0;
  state.seq = 0;
  clearPendingPaints();
  resetTouchGestures();
  resetDesktopDrag(false);
  updateControlUi(false, null);
  setModeButtonsDisabled(true);
  setEmpty("Conectando ao Brontes…");
  updatePointerModeUi();
  try {
    const active = await bootstrapAuth(epoch);
    if (!active || epoch !== state.bootEpoch) return;
    if (state.grant.scopedSessionId) {
      els.newSessionForm.hidden = true;
    }
    await refreshSessions(true, epoch);
  } catch (err) {
    if (epoch !== state.bootEpoch) return;
    setStatusDot("error");
    setEmpty(err instanceof Error ? err.message : "Erro ao iniciar Brontes Remoto.");
  }
}

window.addEventListener("hashchange", () => {
  if (location.hash && /(?:^#|&)(?:code|embed|control)=/.test(location.hash)) {
    void bootRemotePage();
  }
});

void bootRemotePage();
