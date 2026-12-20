const FRAME_MAGIC = [0x42, 0x52, 0x4a, 0x46];
const STORAGE_KEY = "brontes.remote.grant";
const REDUCED_MOTION_MQ = window.matchMedia("(prefers-reduced-motion: reduce)");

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
  viewport: document.getElementById("viewport"),
  canvas: document.getElementById("screen"),
  cursor: document.getElementById("virtual-cursor"),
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

const ctx = els.canvas.getContext("2d");

const state = {
  grant: null,
  sessions: [],
  sessionId: null,
  sessionTitle: "Brontes",
  sessionEnded: false,
  ws: null,
  controlling: false,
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
  drawerOpen: false,
  kbdOpen: false,
  drawerHideTimer: null,
  kbdHideTimer: null,
};

function prefersReducedMotion() {
  return REDUCED_MOTION_MQ.matches;
}

function syncTopFloat() {
  els.topFloat.hidden = els.banner.hidden && els.btnZoomReset.hidden;
}

function showBanner(msg) {
  if (!msg) {
    els.banner.hidden = true;
    els.banner.textContent = "";
    syncTopFloat();
    updateTransform();
    return;
  }
  els.banner.textContent = msg;
  els.banner.hidden = false;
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
      }, 360);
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
      }, 360);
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

function readHashCode() {
  const hash = location.hash || "";
  const match = /(?:^#|&)code=([A-Za-z0-9_-]{16,128})/.exec(hash);
  if (match) {
    history.replaceState(null, "", location.pathname);
    return match[1];
  }
  return null;
}

function pathSessionId() {
  const m = /^\/s\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/.exec(location.pathname);
  return m ? m[1] : null;
}

async function bootstrapAuth() {
  const code = readHashCode();
  if (code) {
    const res = await fetch("/api/launch/exchange", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    const data = await res.json().catch(() => ({ ok: false }));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || "Código de acesso expirado. Gere um novo link no Brontes.");
    }
    state.grant = data;
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch { /* ignore */ }
    return;
  }
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || "null");
    if (saved && saved.sessionToken && saved.expiresAt > Date.now()) {
      state.grant = saved;
      return;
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
  els.cursor.hidden = false;
  els.cursor.style.left = `${(state.cursorX / state.screenW) * w}px`;
  els.cursor.style.top = `${(state.cursorY / state.screenH) * h}px`;
}

function showPulse(sx, sy) {
  if (prefersReducedMotion()) return;
  const rect = els.canvas.getBoundingClientRect();
  els.pulse.style.left = `${(sx / state.screenW) * rect.width}px`;
  els.pulse.style.top = `${(sy / state.screenH) * rect.height}px`;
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
  state.seq += 1;
  sendWs({
    type: "input",
    generation: state.generation,
    seq: state.seq,
    action,
  });
}

function updateControlUi(controlling, infoText = null) {
  state.controlling = controlling;
  els.body.dataset.mode = controlling ? "control" : "watch";
  els.btnModeWatch.setAttribute("aria-pressed", String(!controlling));
  els.btnModeControl.setAttribute("aria-pressed", String(controlling));
  els.dockTools.hidden = !controlling;
  if (!controlling) {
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

async function drawJpegBlob(blob, seq) {
  if (state.decoding) {
    state.pendingBlob = { blob, seq };
    return;
  }
  state.decoding = true;
  try {
    const bmp = await createImageBitmap(blob);
    if (document.hidden) {
      bmp.close();
      return;
    }
    if (els.canvas.width !== bmp.width || els.canvas.height !== bmp.height) {
      els.canvas.width = bmp.width;
      els.canvas.height = bmp.height;
    }
    ctx.drawImage(bmp, 0, 0);
    bmp.close();
    setEmpty(null);
  } catch { /* ignore bad frame */ }
  finally {
    sendWs({ type: "frameAck", seq });
    state.decoding = false;
    if (state.pendingBlob) {
      const next = state.pendingBlob;
      state.pendingBlob = null;
      void drawJpegBlob(next.blob, next.seq);
    }
  }
}

function handleBinaryFrame(buf) {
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
  void drawJpegBlob(new Blob([bytes.subarray(16)], { type: "image/jpeg" }), seq);
}

const REVOKE_LABELS = {
  returned: null,
  "taken-over": "Outro dispositivo assumiu o controle.",
  "heartbeat-timeout": "Controle devolvido por inatividade.",
  "lease-lost": "Autorização de controle encerrada.",
  "session-ended": "Sessão encerrada.",
  stopping: "Hub remoto encerrado.",
};

const JSON_HANDLERS = {
  hello(msg) {
    state.screenW = msg.width || 1280;
    state.screenH = msg.height || 800;
    const sid = msg.sessionId || state.sessionId;
    const known = state.sessions.find((s) => s.id === sid);
    state.sessionTitle = hasReadableTitle(msg.title, sid)
      ? msg.title
      : (known?.title || known?.projectName || sid);
    setModeButtonsDisabled(false);
    setStatusDot("live");
    updateNameplate();
    updateTransform();
    renderSessionList();
    if (msg.hasControl && msg.controllerDevice) showBanner(`Em controle por ${msg.controllerDevice}.`);
  },
  controlGranted(msg) {
    state.generation = msg.generation;
    state.seq = 0;
    updateControlUi(true, null);
  },
  controlDenied(msg) {
    updateControlUi(false, msg.error || "Não foi possível assumir o controle.");
  },
  revoked(msg) {
    updateControlUi(false, REVOKE_LABELS[msg.reason] ?? "Controle devolvido.");
  },
  sessionEnded() {
    state.sessionEnded = true;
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
  updateControlUi(false, null);
  state.sessionId = sessionId;
  const known = state.sessions.find((s) => s.id === sessionId);
  state.sessionTitle = known?.title || known?.projectName || sessionId;
  state.sessionEnded = false;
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
    const deviceName = /Mobile|Android|iPhone|iPad/i.test(navigator.userAgent) ? "Celular (T3)" : "Desktop (T3)";
    sendWs({ type: "auth", token: state.grant.sessionToken, deviceName });
    const mobile = window.innerWidth < 700;
    sendWs({ type: "config", maxWidth: mobile ? 840 : 1280, quality: mobile ? 68 : 76, fps: mobile ? 10 : 14 });
    updateNameplate();
  });

  ws.addEventListener("message", (ev) => {
    if (ev.data instanceof ArrayBuffer) {
      handleBinaryFrame(ev.data);
      return;
    }
    try { handleJsonMessage(JSON.parse(ev.data)); } catch { /* ignore */ }
  });

  ws.addEventListener("close", () => {
    if (state.ws !== ws) return;
    state.ws = null;
    updateControlUi(false, null);
    setStatusDot("error");
    setModeButtonsDisabled(true);
    updateNameplate();
    if (!state.sessionEnded) {
      setEmpty("Conexão com a sessão encerrada.", false, true);
    }
  });
}

async function refreshSessions(autoSelect = false) {
  const data = await apiJson("/api/sessions");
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
    try {
      await apiJson(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
      await refreshSessions(session.id === state.sessionId);
    } catch (err) {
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
  try {
    setEmpty("Iniciando sessão no Lab…");
    setDrawerOpen(false, false);
    const body = { type };
    if (url && url.trim()) body.url = url.trim();
    const res = await apiJson("/api/sessions", { method: "POST", body: JSON.stringify(body) });
    await refreshSessions(false);
    if (res.session?.id) connectSession(res.session.id);
  } catch (err) {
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
    singleStart = {
      x: t.clientX,
      y: t.clientY,
      lastX: t.clientX,
      lastY: t.clientY,
      moved: false,
      longPressed: false,
    };
    scrollCarryX = 0;
    scrollCarryY = 0;
    if (state.controlling) {
      longPressTimer = setTimeout(() => {
        if (!singleStart || singleStart.moved) return;
        singleStart.longPressed = true;
        const pos = state.pointerMode === "trackpad"
          ? { x: Math.round(state.cursorX), y: Math.round(state.cursorY) }
          : clientToSession(singleStart.x, singleStart.y);
        if (pos) {
          showPulse(pos.x, pos.y);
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
    state.cursorX = Math.max(0, Math.min(state.screenW - 1, state.cursorX + dx * sens));
    state.cursorY = Math.max(0, Math.min(state.screenH - 1, state.cursorY + dy * sens));
    updateVirtualCursor();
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
  if (!singleStart || !state.controlling) return false;
  return !singleStart.moved && !singleStart.longPressed;
}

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
      showPulse(pos.x, pos.y);
      sendInput({ kind: "click", x: pos.x, y: pos.y, button: 1 });
    }
  }
  if (touches.size === 0) {
    singleStart = null;
    lastPanMid = null;
  }
}, { passive: false });

// Desktop mouse & keyboard in Control mode
els.canvas.addEventListener("mousedown", (ev) => {
  if (!state.controlling) return;
  ev.preventDefault();
  els.stage.focus();
  const pos = clientToSession(ev.clientX, ev.clientY);
  if (!pos) return;
  const button = ev.button === 2 ? 3 : ev.button === 1 ? 2 : 1;
  showPulse(pos.x, pos.y);
  sendInput({ kind: "click", x: pos.x, y: pos.y, button });
});

els.canvas.addEventListener("contextmenu", (ev) => {
  if (state.controlling) ev.preventDefault();
});

els.stage.addEventListener("wheel", (ev) => {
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

els.stage.addEventListener("keydown", (ev) => {
  if (!state.controlling) return;
  if (state.drawerOpen || ev.target !== els.stage) return;
  if (document.activeElement === els.composeInput || document.activeElement === els.newUrl) return;
  ev.preventDefault();
  const map = {
    Enter: "Return",
    Escape: "Escape",
    Tab: "Tab",
    Backspace: "BackSpace",
    Delete: "Delete",
    ArrowLeft: "Left",
    ArrowRight: "Right",
    ArrowUp: "Up",
    ArrowDown: "Down",
    Home: "Home",
    End: "End",
    PageUp: "Page_Up",
    PageDown: "Page_Down",
    " ": "space",
  };
  const mods = [];
  if (ev.ctrlKey) mods.push("Ctrl");
  if (ev.altKey) mods.push("Alt");
  if (ev.shiftKey && ev.key.length > 1) mods.push("Shift");
  if (ev.metaKey) mods.push("Super");
  const mapped = map[ev.key];
  if (mapped) {
    sendInput({ kind: "pressKey", key: [...mods, mapped].join("+") });
  } else if (ev.key.length === 1) {
    if (mods.length > 0) {
      sendInput({ kind: "pressKey", key: [...mods, ev.key].join("+") });
    } else {
      sendInput({ kind: "typeText", text: ev.key });
    }
  }
});

// UI controls
els.btnModeWatch.addEventListener("click", () => {
  if (!state.sessionId || !state.controlling) return;
  sendWs({ type: "release" });
  updateControlUi(false, null);
});

els.btnModeControl.addEventListener("click", () => {
  if (!state.sessionId || state.controlling) return;
  sendWs({ type: "take" });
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

els.composeForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const text = els.composeInput.value;
  if (!text) return;
  sendInput({ kind: "typeText", text });
  els.composeInput.value = "";
});

els.btnPaste.addEventListener("click", async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text) sendInput({ kind: "paste", text });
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
  new ResizeObserver(updateTransform).observe(els.stage);
}
window.addEventListener("resize", updateTransform);
window.addEventListener("orientationchange", updateTransform);

// Privacy & lease safety: hide screen and release control when backgrounded/locked.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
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

(async () => {
  updatePointerModeUi();
  try {
    await bootstrapAuth();
    if (state.grant.scopedSessionId) {
      els.newSessionForm.hidden = true;
    }
    await refreshSessions(true);
  } catch (err) {
    setStatusDot("error");
    setEmpty(err instanceof Error ? err.message : "Erro ao iniciar Brontes Remoto.");
  }
})();
