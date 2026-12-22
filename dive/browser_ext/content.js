const PAGE_TOKEN = Math.random().toString(36).slice(2, 8);
const SELECTOR = [
  "a[href]",
  "button",
  "[role='button']",
  "[role='link']",
  "[role='tab']",
  "[role='menuitem']",
  "[role='menuitemcheckbox']",
  "[role='menuitemradio']",
  "[role='option']",
  "[role='checkbox']",
  "[role='switch']",
  "summary",
  "input:not([type='hidden']):not([type='password'])",
  "textarea",
  "select"
].join(",");

const OVERLAY_SELECTOR = [
  "dialog[open]",
  "[role='dialog']",
  "[role='alertdialog']",
  "[role='menu']",
  "[role='listbox']",
  "[popover]:popover-open",
  "details[open] > *:not(summary)",
  "[id*='portal' i]",
  "[data-portal-root]",
  "[data-radix-popper-content-wrapper]",
  "[data-floating-ui-portal]",
  "[class*='Popover']",
  "[class*='Overlay']",
  "[class*='SelectMenu']",
  "[class*='ActionMenu']",
  "[class*='dropdown-menu']",
  "[data-focus-trap]"
].join(",");

const SECRET_FIELD_SELECTOR =
  "input[type='password'], input[autocomplete*='password' i], input[autocomplete='one-time-code' i], input[autocomplete^='cc-' i]";

let refMap = new Map();
let snapshotGen = 0;
let seq = 0;
let timer = null;

function firstCleanLine(raw) {
  if (!raw) return "";
  const lines = String(raw)
    .split(/\r?\n/)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return (lines[0] || "").slice(0, 90);
}

function cleanText(raw) {
  return (raw || "").replace(/\s+/g, " ").trim().slice(0, 90);
}

function cleanAttr(el, name) {
  return cleanText(el.getAttribute(name));
}

function isCheckOrRadio(el) {
  if (el.tagName.toLowerCase() !== "input") return false;
  const inputType = (el.getAttribute("type") || "").toLowerCase();
  return inputType === "checkbox" || inputType === "radio";
}

function labelFromAriaLabelledBy(el) {
  const labelledBy = el.getAttribute("aria-labelledby");
  if (!labelledBy) return "";
  const parts = labelledBy
    .split(/\s+/)
    .map((id) => document.getElementById(id))
    .filter(Boolean)
    .map((n) => firstCleanLine(n.innerText || n.textContent || ""))
    .filter(Boolean);
  return parts.length ? parts.join(" ").slice(0, 90) : "";
}

function labelFromHtmlLabels(el) {
  if (el.labels && el.labels.length > 0) {
    for (const lbl of el.labels) {
      const txt = firstCleanLine(lbl.innerText || lbl.textContent || "");
      if (txt) return txt;
    }
  }
  const wrap = el.closest("label");
  if (!wrap) return "";
  return firstCleanLine(wrap.innerText || wrap.textContent || "");
}

function labelFromCheckboxRow(el) {
  if (!isCheckOrRadio(el)) return "";
  const row =
    el.closest("li, [class*='FormControl'], [class*='Checkbox'], [class*='item'], [class*='row']") ||
    el.parentElement;
  if (!row) return "";
  const lblNode = row.querySelector("label, strong, [class*='label'], span") || row;
  return firstCleanLine(lblNode.innerText || lblNode.textContent || "");
}

function labelFromAssociated(el) {
  return labelFromAriaLabelledBy(el) || labelFromHtmlLabels(el) || labelFromCheckboxRow(el);
}

function buttonInputValue(el, tag, inputType) {
  if (tag !== "input") return "";
  if (inputType !== "button" && inputType !== "submit" && inputType !== "reset") return "";
  return cleanText(el.value);
}

function isFormValueTag(tag) {
  return tag === "input" || tag === "textarea" || tag === "select";
}

function cleanLabel(el) {
  const tag = el.tagName.toLowerCase();
  const inputType = (el.getAttribute("type") || "").toLowerCase();
  // Never read user-entered values from inputs/textareas (especially passwords/secrets).
  if (tag === "input" && inputType === "password") return "";

  const aria = cleanAttr(el, "aria-label");
  if (aria) return aria;

  const assoc = labelFromAssociated(el);
  if (assoc) return assoc;

  const buttonVal = buttonInputValue(el, tag, inputType);
  if (buttonVal) return buttonVal;

  if (!isFormValueTag(tag)) {
    const txt = firstCleanLine(el.innerText || el.textContent || "");
    if (txt) return txt;
  }

  return cleanAttr(el, "placeholder") || cleanAttr(el, "title");
}

function inputRoleOf(el) {
  const t = (el.getAttribute("type") || "").toLowerCase();
  if (t === "checkbox" || t === "radio") return t;
  if (t === "submit" || t === "button") return "button";
  return "input";
}

function roleOf(el) {
  const r = (el.getAttribute("role") || "").toLowerCase();
  if (r) return r;
  const tag = el.tagName.toLowerCase();
  if (tag === "a") return "link";
  if (tag === "button" || tag === "summary") return "button";
  if (tag === "input") return inputRoleOf(el);
  if (tag === "textarea" || tag === "select") return "input";
  return "dom";
}

function isRectInViewport(rect) {
  if (!rect || rect.width < 4 || rect.height < 4) return false;
  if (rect.bottom < 0 || rect.right < 0) return false;
  return rect.top <= window.innerHeight && rect.left <= window.innerWidth;
}

function isVisible(el, rect) {
  if (!isRectInViewport(rect)) return false;
  const cs = window.getComputedStyle(el);
  if (!cs || cs.visibility === "hidden" || cs.display === "none") return false;
  return parseFloat(cs.opacity) >= 0.05;
}

function isFloatingOverlayNode(node) {
  const cs = window.getComputedStyle(node);
  if (!cs) return false;
  if (cs.position !== "fixed" && cs.position !== "absolute") return false;
  const z = parseInt(cs.zIndex || "0", 10);
  if (Number.isNaN(z) || z < 10) return false;
  const r = node.getBoundingClientRect();
  if (r.width < 100 || r.height < 60) return false;
  return r.width <= window.innerWidth * 0.65 && r.height <= window.innerHeight * 0.85;
}

function findOverlayContainer(el) {
  try {
    const container = el.closest(OVERLAY_SELECTOR);
    if (container && container !== document.body && container !== document.documentElement) {
      const r = container.getBoundingClientRect();
      if (r.width >= 60 && r.height >= 40) return container;
    }
    // Generic floating popover/menu detection: fixed or absolute ancestor with z-index >= 10
    // that is smaller than 65% of the viewport (works on GitHub Primer, Radix, MUI, Linear, etc.).
    let cur = el.parentElement;
    for (let depth = 0; cur && cur !== document.body && depth < 10; depth += 1) {
      if (isFloatingOverlayNode(cur)) return cur;
      cur = cur.parentElement;
    }
  } catch {}
  return null;
}

function overlayTitleOf(container) {
  if (!container) return "";
  const aria = (container.getAttribute("aria-label") || "").trim();
  if (aria) return aria.slice(0, 60);
  const heading = container.querySelector("h1,h2,h3,h4,[role='heading'],header,[class*='title' i],[class*='header' i]");
  if (!heading) return "";
  return firstCleanLine(heading.innerText || heading.textContent || "").slice(0, 60);
}

function clickableBoxFor(el, rect) {
  if (!isCheckOrRadio(el)) return rect;
  const lbl = (el.labels && el.labels[0]) || el.closest("label") || el.parentElement;
  if (!lbl) return rect;
  const lr = lbl.getBoundingClientRect();
  const coversInput = lr.width >= rect.width && lr.height >= rect.height;
  const reasonableSize = lr.width <= 520 && lr.height <= 90;
  return coversInput && reasonableSize ? lr : rect;
}

function isControlSelected(el) {
  if (el.getAttribute("aria-current") === "page") return true;
  if (el.getAttribute("aria-selected") === "true") return true;
  return el.classList.contains("selected") || el.classList.contains("active");
}

function checkedStateOf(el) {
  if (isCheckOrRadio(el)) return !!el.checked;
  const ariaChecked = el.getAttribute("aria-checked");
  if (ariaChecked === "true") return true;
  if (ariaChecked === "false") return false;
  return null;
}

function buildControlItem(el, label, box, inOverlay) {
  seq += 1;
  const domRef = `${PAGE_TOKEN}-g${snapshotGen}-b${seq}`;
  refMap.set(domRef, el);
  return {
    domRef,
    label,
    role: roleOf(el),
    x: Math.round(box.left),
    y: Math.round(box.top),
    w: Math.round(box.width),
    h: Math.round(box.height),
    href: el.getAttribute("href") || "",
    selected: isControlSelected(el),
    checked: checkedStateOf(el),
    inOverlay,
    enabled: !el.disabled && el.getAttribute("aria-disabled") !== "true"
  };
}

function collectControlEntry(el, seen) {
  const rect = el.getBoundingClientRect();
  if (!isVisible(el, rect)) return null;
  const label = cleanLabel(el);
  if (!label) return null;

  const overlayBox = findOverlayContainer(el);
  const inOverlay = !!overlayBox;
  const box = clickableBoxFor(el, rect);
  const key = `${inOverlay ? "O" : "P"}:${label.toLowerCase()}@${Math.round(box.left / 12)}x${Math.round(box.top / 12)}`;
  if (seen.has(key)) return null;
  seen.add(key);

  return {
    item: buildControlItem(el, label, box, inOverlay),
    overlayBox
  };
}

function collectSnapshot() {
  refMap = new Map();
  snapshotGen += 1;
  seq = 0;
  const overlayControls = [];
  const pageControls = [];
  const seen = new Set();
  let activeOverlayTitle = "";

  for (const el of document.querySelectorAll(SELECTOR)) {
    const entry = collectControlEntry(el, seen);
    if (!entry) continue;
    if (entry.overlayBox) {
      if (!activeOverlayTitle) activeOverlayTitle = overlayTitleOf(entry.overlayBox);
      overlayControls.push(entry.item);
    } else {
      pageControls.push(entry.item);
    }
  }

  // Always place open modal/popover/menu controls FIRST so they are never truncated by the cap.
  const controls = overlayControls.concat(pageControls).slice(0, 200);
  return {
    type: "dom_snapshot",
    pageToken: PAGE_TOKEN,
    url: location.href,
    title: document.title,
    hasSecretField: !!document.querySelector(SECRET_FIELD_SELECTOR),
    activeOverlay: activeOverlayTitle || (overlayControls.length > 0 ? "popup" : ""),
    viewportW: window.innerWidth,
    viewportH: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
    controls
  };
}

function sendSnapshotMessage(snap) {
  try {
    chrome.runtime.sendMessage(snap, () => {
      void chrome.runtime.lastError;
    });
  } catch {}
}

function pushSnapshot() {
  if (document.visibilityState !== "visible") return;
  sendSnapshotMessage(collectSnapshot());
}

function schedulePush(delayMs = 110) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    pushSnapshot();
  }, delayMs);
}

function flashRing(el) {
  const lbl = el.tagName.toLowerCase() === "input" ? ((el.labels && el.labels[0]) || el.closest("label") || el) : el;
  const rect = lbl.getBoundingClientRect();
  const ring = document.createElement("div");
  ring.style.cssText = [
    "position:fixed",
    `left:${Math.max(0, rect.left - 4)}px`,
    `top:${Math.max(0, rect.top - 4)}px`,
    `width:${rect.width + 8}px`,
    `height:${rect.height + 8}px`,
    "border:2px solid #FF7A1A",
    "border-radius:8px",
    "box-shadow:0 0 16px rgba(255,122,26,0.62)",
    "pointer-events:none",
    "z-index:2147483647",
    "transition:opacity 260ms ease-out, transform 260ms ease-out",
    "opacity:1",
    "transform:scale(1)"
  ].join(";");
  document.documentElement.appendChild(ring);
  requestAnimationFrame(() => {
    ring.style.opacity = "0";
    ring.style.transform = "scale(1.06)";
  });
  setTimeout(() => ring.remove(), 300);
}

function resolveDomTarget(msg) {
  const el = refMap.get(msg.domRef);
  if (!el || !el.isConnected) return { error: "stale_dom_ref" };
  if (msg.expectedLabel) {
    const liveLabel = cleanLabel(el).toLowerCase();
    const expLabel = String(msg.expectedLabel).trim().toLowerCase();
    if (expLabel && liveLabel !== expLabel) return { error: "dom_label_changed" };
  }
  return { el };
}

function captureActivationState(el) {
  const snapBefore = collectSnapshot();
  return {
    alreadySelected:
      el.getAttribute("aria-current") === "page" ||
      el.getAttribute("aria-selected") === "true",
    urlBefore: location.href,
    titleBefore: document.title,
    checkedBefore: el.checked,
    ariaCheckedBefore: el.getAttribute("aria-checked"),
    expandedBefore: el.getAttribute("aria-expanded"),
    countBefore: snapBefore.controls.length,
    overlayBefore: snapBefore.activeOverlay
  };
}

function didControlStateChange(el, before, snapAfter) {
  if (before.alreadySelected) return true;
  if (location.href !== before.urlBefore || document.title !== before.titleBefore) return true;
  if (el.checked !== before.checkedBefore) return true;
  if (el.getAttribute("aria-checked") !== before.ariaCheckedBefore) return true;
  if (el.getAttribute("aria-expanded") !== before.expandedBefore) return true;
  if (snapAfter.activeOverlay !== before.overlayBefore) return true;
  if (Math.abs(snapAfter.controls.length - before.countBefore) >= 1) return true;
  return el.getAttribute("aria-current") === "page" || el.getAttribute("aria-selected") === "true";
}

function handleActivateDom(msg, sendResponse) {
  const resolved = resolveDomTarget(msg);
  if (resolved.error) {
    sendResponse({ ok: false, error: resolved.error });
    return true;
  }
  const el = resolved.el;
  const before = captureActivationState(el);

  let replied = false;
  const finish = (extra = {}) => {
    if (replied) return;
    replied = true;
    window.removeEventListener("beforeunload", onUnload);
    sendResponse({
      ok: true,
      alreadySelected: before.alreadySelected,
      urlBefore: before.urlBefore,
      urlAfter: location.href,
      titleAfter: document.title,
      ...extra
    });
  };
  const onUnload = () => finish({ verified: true, navigated: true });
  window.addEventListener("beforeunload", onUnload, { once: true });

  try {
    flashRing(el);
    el.focus({ preventScroll: true });
    el.click();
  } catch (err) {
    window.removeEventListener("beforeunload", onUnload);
    sendResponse({ ok: false, error: String(err) });
    return true;
  }

  setTimeout(() => {
    const snapAfter = collectSnapshot();
    const verified = didControlStateChange(el, before, snapAfter);
    // Immediately send fresh snapshot so any newly opened modal/dropdown is indexed right away.
    sendSnapshotMessage(snapAfter);
    finish({ verified, checkedAfter: el.checked, activeOverlay: snapAfter.activeOverlay });
  }, 170);
  return true;
}

function handleMessage(msg, _sender, sendResponse) {
  if (!msg || typeof msg !== "object") return false;
  if (msg.cmd === "get_snapshot") {
    sendResponse(collectSnapshot());
    return true;
  }
  if (msg.cmd === "activate_dom") {
    return handleActivateDom(msg, sendResponse);
  }
  return false;
}

function initContentScript() {
  if (window.__brontesDiveContentLoaded) return;
  window.__brontesDiveContentLoaded = true;

  chrome.runtime.onMessage.addListener(handleMessage);
  const mo = new MutationObserver(() => schedulePush(140));
  mo.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["open", "aria-expanded", "aria-hidden", "hidden"]
  });
  window.addEventListener("scroll", () => schedulePush(180), { passive: true });
  window.addEventListener("resize", () => schedulePush(200), { passive: true });
  window.addEventListener("focus", () => schedulePush(80), { passive: true });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") schedulePush(80);
  });
  schedulePush(120);
}

initContentScript();
