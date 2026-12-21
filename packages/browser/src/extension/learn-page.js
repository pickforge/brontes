// Lexical block permits repeated injection into the same isolated world.
{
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
  function cleanLabelText(lbl) {
    const clone = lbl.cloneNode(true);
    clone.querySelectorAll("input, select, textarea, button, option").forEach((n) => n.remove());
    return (clone.textContent || "").trim();
  }
  function getLabel(el) {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria.trim();
    if (el.id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      const txt = lbl ? cleanLabelText(lbl) : "";
      if (txt) return txt;
    }
    const parentLabel = el.closest("label");
    if (parentLabel) {
      const txt = cleanLabelText(parentLabel);
      if (txt) return txt;
    }
    if (el.placeholder) return el.placeholder.trim();
    const tag = el.tagName.toLowerCase();
    // Never read prefilled form values (textarea/input/select textContent) as labels (A4).
    if (tag === "input" || tag === "textarea" || tag === "select") return (el.name || "").trim();
    return (el.innerText || el.textContent || "").trim();
  }
  function getLandmark(el) {
    const sec = el.closest("form, section, main, [role='region'], [role='dialog'], dialog");
    if (!sec) return undefined;
    const h = sec.querySelector("h1, h2, h3, legend");
    return h ? (h.textContent || "").trim() : (sec.getAttribute("aria-label") || undefined);
  }
  const SENSITIVE_RE = /password|passwd|senha|otp|2fa|mfa|cvv|cvc|credit.?card|token|secret|cart[aã]o|login|sign.?in|entrar|oauth|permiss|autorizar\s+pagamento|pagar|checkout|excluir\s+conta|delete\s+account/i;
  function isSensitive(el, label) {
    const t = (el.type || "").toLowerCase();
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (t === "password" || /password|one-time-code|cc-/.test(ac)) return true;
    const container = el.closest("form, [role='dialog'], dialog");
    const hasPwdInForm = Boolean(container?.querySelector("input[type='password']"));
    const formAction = container?.getAttribute("action") ?? "";
    const ctxText = container ? formAction + " " + (container.querySelector("h1,h2,h3,legend")?.textContent || "") + " " + (container.getAttribute("aria-label") || "") : "";
    return hasPwdInForm || SENSITIVE_RE.test(label + " " + (el.name || "") + " " + (el.id || "") + " " + ctxText);
  }
  function buildTarget(el, label) {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role") || (tag === "button" || el.type === "submit" ? "button" : tag === "select" ? "combobox" : tag === "a" ? "link" : "textbox");
    const opts = tag === "select" ? Array.from(el.options || []).map(o => (o.textContent || o.value || "").trim()).filter(Boolean) : undefined;
    return {
      role, name: label, label,
      placeholder: el.placeholder || undefined,
      landmark: getLandmark(el),
      fieldType: el.type || tag,
      autocomplete: el.getAttribute("autocomplete") || undefined,
      options: opts
    };
  }
  function readOutcome() {
    const node = document.querySelector("[role='status'], [role='alert'], [data-status], .confirmation, .result, .status-banner");
    return node ? (node.textContent || "").trim() : undefined;
  }
  function observeTab(mode, token) {
    if (mode === "cleanup" || globalThis[STATE_KEY]?.token !== token) {
      const cur = globalThis[STATE_KEY];
      if (cur) {
        if (mode === "cleanup" && cur.token !== token) return;
        window.removeEventListener("pagehide", cur.onHide);
        document.removeEventListener("change", cur.onChange, true);
        document.removeEventListener("click", cur.onClick, true);
        document.removeEventListener("submit", cur.onSubmit, true);
        delete globalThis[STATE_KEY];
      }
      setBadge("", false, false);
      if (mode === "cleanup") return true;
    }
    function emit(payload) {
      if (globalThis[STATE_KEY]?.token !== token || globalThis[STATE_KEY].paused) return;
      chrome.runtime.sendMessage({ learnToken: token, payload }).catch(() => {});
    }
    const onChange = (ev) => {
      const st = globalThis[STATE_KEY];
      if (!st || st.paused) return;
      const el = ev.target;
      if (!el || !el.tagName) return;
      const label = getLabel(el);
      if (isSensitive(el, label)) {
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
      if (isSensitive(el, label)) {
        emit({ kind: "sensitive-blocked", url: location.href, pageTitle: document.title, target: { role: "button", label }, blockedReason: "Ação sensível bloqueada na aba selecionada" });
        return;
      }
      const click = { kind: "click", url: location.href, pageTitle: document.title, target: buildTarget(el, label) };
      st.pending.add(click);
      setTimeout(() => {
        if (st.pending.delete(click)) emit({ ...click, outcomeHint: readOutcome() });
      }, 80);
    };
    const onSubmit = (ev) => {
      const st = globalThis[STATE_KEY];
      if (!st || st.paused) return;
      const form = ev.target;
      if (isSensitive(form, "")) return;
      setTimeout(() => {
        const out = readOutcome();
        if (out) emit({ kind: "verify", url: location.href, pageTitle: document.title, target: { role: "status", label: getLandmark(form) || "Resultado" }, outcomeHint: out });
      }, 120);
    };
    const startPaused = mode === "pause";
    if (globalThis[STATE_KEY]) {
      globalThis[STATE_KEY].paused = startPaused;
    } else {
      const pending = new Set();
      const onHide = () => {
        for (const click of pending) emit(click);
        pending.clear();
        observeTab("cleanup", token);
      };
      window.addEventListener("pagehide", onHide);
      globalThis[STATE_KEY] = { token, paused: startPaused, pending, onHide, onChange, onClick, onSubmit };
      document.addEventListener("change", onChange, true);
      document.addEventListener("click", onClick, true);
      document.addEventListener("submit", onSubmit, true);
    }
    setBadge(startPaused ? "Brontes Aprender · Pausado" : "Brontes Aprender · Gravando", true, startPaused);

    return true;
  }

  function executeStep(step, value) {
    function norm(s) {
      return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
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
    return applyAction(el, label);
    function applyAction(el, label) {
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
    }

  }

  globalThis.brontesLearnPage = { observeTab, executeStep };
}
