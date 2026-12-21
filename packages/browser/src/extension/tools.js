/* global chrome */
(() => {
  const requests = [];
  const errors = [];
  const pending = new Set();
  let nextRequest = 1;
  let nextError = 1;
  let collectingSince = Infinity;
  globalThis.setHumanControl = (active) => {
    if (active) {
      collectingSince = Infinity;
      requests.length = errors.length = 0;
      pending.clear();
    } else if (collectingSince === Infinity) {
      collectingSince = Date.now();
    }
  };

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab ||
        !(message?.timestamp >= collectingSince) || !publicUrl(sender.url)) return;
    if (!["error", "unhandledrejection"].includes(message.scriptFailure)) return;
    errors.push({
      tabId: sender.tab.id, msgid: nextError++, type: "error",
      text: message.scriptFailure === "error" ? "Uncaught script error" : "Unhandled promise rejection",
    });
    if (errors.length > 100) errors.shift();
  });
  function publicUrl(value) {
    try {
      const url = new URL(value);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return undefined;
      return url;
    } catch { return undefined; }
  }

  function recordRequest(event) {
    if (!pending.delete(event.requestId)) return;
    const url = publicUrl(event.url);
    if (!url || event.tabId < 0) return;
    requests.push({
      reqid: nextRequest++, tabId: event.tabId, method: event.method,
      url: url.origin + url.pathname, status: event.statusCode ?? "failed", resourceType: event.type,
    });
    if (requests.length > 500) requests.shift();
  }
  const filter = { urls: ["http://*/*", "https://*/*"] };
  chrome.webRequest.onBeforeRequest.addListener((event) => {
    if (event.tabId >= 0 && event.timeStamp >= collectingSince) {
      pending.add(event.requestId);
      if (pending.size > 4096) pending.delete(pending.values().next().value);
    }
  }, filter);
  chrome.webRequest.onCompleted.addListener(recordRequest, filter);
  chrome.webRequest.onErrorOccurred.addListener(recordRequest, filter);
  chrome.tabs.onRemoved.addListener((id) => {
    for (const buffer of [requests, errors]) {
      for (let i = buffer.length - 1; i >= 0; i--) if (buffer[i].tabId === id) buffer.splice(i, 1);
    }
  });

  function metadata(tab) {
    const url = publicUrl(tab.url);
    return url && { pageId: tab.id, url: url.origin + url.pathname, title: tab.title, selected: tab.active };
  }

  async function loaded(pageId) {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const tab = await chrome.tabs.get(pageId);
      if (!tab.pendingUrl && tab.status === "complete" && metadata(tab)) return metadata(tab);
      await new Promise((resolve) => setTimeout(resolve, 75));
    }
    return { error: "Page did not finish loading" };
  }

  async function openPage(action, args, tab) {
    const type = args.type ?? "url";
    if (type === "url") {
      const url = typeof args.url === "string" && publicUrl(args.url);
      if (!url) return { error: "Expected an HTTP(S) URL without credentials" };
      if (action === "new_page") {
        const created = await chrome.tabs.create({ url: url.href, active: !args.background });
        return loaded(created.id);
      }
      await chrome.tabs.update(tab.id, { url: url.href });
    } else if (!metadata(tab)) return { error: "Select an HTTP(S) page" };
    else if (type === "back") await chrome.tabs.goBack(tab.id);
    else if (type === "forward") await chrome.tabs.goForward(tab.id);
    else if (type === "reload") await chrome.tabs.reload(tab.id, { bypassCache: args.ignoreCache === true });
    else return { error: "Invalid navigation type" };
    return loaded(tab.id);
  }

  async function changeTab(action, args) {
    if (!Number.isSafeInteger(args.pageId)) return { error: "Expected a page ID" };
    const target = await chrome.tabs.get(args.pageId);
    if (!metadata(target)) return { error: "Select an HTTP(S) page" };
    if (action === "close_page") {
      if ((await chrome.tabs.query({})).length === 1) return { error: "Cannot close the last tab" };
      await chrome.tabs.remove(target.id);
      return { closed: target.id };
    }
    await chrome.windows.update(target.windowId, { focused: true });
    return metadata(await chrome.tabs.update(target.id, { active: true }));
  }

  function diagnostics(action, args, tabId) {
    const network = action.endsWith("network_request") || action.endsWith("network_requests");
    const entries = (network ? requests : errors).filter((item) => item.tabId === tabId);
    const key = network ? "networkRequests" : "consoleMessages";
    if (action.startsWith("get_")) {
      const id = network ? "reqid" : "msgid";
      const item = entries.find((entry) => entry[id] === args[id]);
      return item ? { [key]: [item] } : { error: "No matching record" };
    }
    const size = Math.min(100, Math.max(1, args.pageSize ?? 100));
    const offset = Math.max(0, args.pageIdx ?? 0) * size;
    const filtered = Array.isArray(args.resourceTypes)
      ? entries.filter((entry) => args.resourceTypes.includes(entry.resourceType)) : entries;
    return { [key]: filtered.slice(offset, offset + size), total: filtered.length };
  }

  // Injected into the isolated world. UIDs refer to nodes, never selectors,
  // and expire on each new snapshot or document.
  function snapshot(action, args) {
    if (!/^https?:$/.test(location.protocol)) return { error: "Expected an HTTP(S) document" };
    const refs = new Map();
    const generation = crypto.getRandomValues(new Uint32Array(1))[0];
    const lines = [];
    const interactive = "a[href],button,input,select,textarea,[role],[tabindex],summary,[contenteditable]";
    const hidden = "script,style,noscript,template,[hidden],[aria-hidden=true],textarea,select,[contenteditable]";
    function label(element) {
      const text = element.getAttribute("aria-label") || element.getAttribute("alt") ||
        element.getAttribute("placeholder") || element.labels?.[0]?.innerText ||
        (element.matches("button,a,summary") ? element.innerText : "");
      return text.trim();
    }
    function describe(element) {
      const id = generation + "_" + (refs.size + 1);
      refs.set(id, element);
      const tag = element.localName;
      const role = element.getAttribute("role") || ({ a: "link", textarea: "textbox", select: "combobox" })[tag] ||
        (tag === "input" ? element.type : tag);
      const flags = [element.disabled && "disabled", element.checked && "checked",
        document.activeElement === element && "focused"].filter(Boolean);
      return "uid=" + id + " " + role + " " + JSON.stringify(label(element)) + " " + flags.join(" ");
    }
    function lineFor(node) {
      const element = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
      if (!element) return;
      const excluded = element.closest(hidden);
      if (excluded && !(excluded === node && element.matches("textarea,select,[contenteditable]") &&
          !element.closest("[hidden],[aria-hidden=true]"))) return;
      if (!element.getClientRects().length || getComputedStyle(element).visibility !== "visible") return;
      if (node !== element) return node.textContent.trim();
      if (action === "wait_for") return;
      if (element.matches(interactive) || args.verbose && element.matches("img,h1,h2,h3,main,nav")) return describe(element);
    }
    if (!document.body) return { error: "Document is not ready" };
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let bytes = 0;
    for (let node = walker.nextNode(); node && lines.length < 3000; node = walker.nextNode()) {
      const line = lineFor(node);
      if (!line) continue;
      bytes += line.length;
      if (bytes > 150_000) { lines.push("[snapshot truncated]"); break; }
      lines.push(line);
    }
    const text = lines.join("\n");
    if (action === "wait_for") {
      if (!Array.isArray(args.text) || !args.text.length) return { error: "Expected a list of strings" };
      return { found: args.text.some((item) => typeof item === "string" && item && text.includes(item)) };
    }
    globalThis.brontesRefs = refs;
    return { snapshot: text };
  }

  function input(action, args) {
    if (!/^https?:$/.test(location.protocol)) return { error: "Expected an HTTP(S) document" };
    function resolve(uid) {
      const node = globalThis.brontesRefs?.get(uid);
      return node?.isConnected && node.ownerDocument === document ? node : null;
    }
    function sensitive(node) {
      return node.matches("input[type=password],input[type=file],input[type=hidden]") ||
        /password|passcode|passwd|senha|one.time.code|otp|cvv|cvc|cc-|secret|token/i.test(
          [node.autocomplete, node.id, node.name, node.getAttribute("aria-label")].join(" "));
    }
    function fill(node, value, insert) {
      if (!node || sensitive(node) || node.disabled || node.readOnly || typeof value !== "string") return false;
      if (!node.matches("input,textarea,select") && !node.isContentEditable) return false;
      node.focus();
      if (node.isContentEditable) {
        if (!insert) node.textContent = "";
        return document.execCommand("insertText", false, value);
      }
      if (insert && node.selectionStart != null) node.setRangeText(value, node.selectionStart, node.selectionEnd, "end");
      else node.value = value;
      node.dispatchEvent(new Event("input", { bubbles: true }));
      node.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    function press(node, chord) {
      if (sensitive(node) || typeof chord !== "string" || !chord) return { error: "Invalid key or protected field" };
      const keys = chord.split("+");
      const key = keys.pop();
      const init = { key, bubbles: true, cancelable: true, altKey: keys.includes("Alt"), ctrlKey: keys.includes("Control"),
        shiftKey: keys.includes("Shift"), metaKey: keys.includes("Meta") };
      if (node.dispatchEvent(new KeyboardEvent("keydown", init)) && !keys.length) {
        if (key === "Enter" && node.matches("input") && node.form) node.form.requestSubmit();
        else if (key === "Enter" && node.matches("button,a")) node.click();
        else if (key.length === 1) fill(node, key, true);
      }
      node.dispatchEvent(new KeyboardEvent("keyup", init));
      return { dispatched: true };
    }
    if (action === "press_key") return press(document.activeElement, args.key);
    if (action === "scroll") return scroll();
    function scroll() {
      const target = args.uid === undefined ? window : resolve(args.uid);
      if (!target) return { error: "Stale element UID" };
      target.scrollBy({ left: args.x ?? 0, top: args.y ?? 0, behavior: "instant" });
      return { scrolled: true };
    }
    if (["fill", "fill_form", "type_text"].includes(action)) {
      const fields = action === "fill_form" ? args.elements : [args];
      if (!Array.isArray(fields) || !fields.length) return { error: "Expected form fields" };
      for (const field of fields) {
        const insert = action === "type_text";
        if (!fill(insert ? document.activeElement : resolve(field.uid), insert ? args.text : field.value, insert)) {
          return { error: "Field is stale, protected or not editable" };
        }
      }
      return { filled: fields.length };
    }
    return pointer();
    function pointer() {
      const node = action === "click_at" ? document.elementFromPoint(args.x, args.y) : resolve(args.uid);
      if (!node || node.disabled) return { error: "Element unavailable. Take a new snapshot." };
      node.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (action === "hover") {
        node.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
        node.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      } else if (action === "click" || action === "click_at") {
        node.focus();
        node.click();
        if (args.dblClick) {
          node.click();
          node.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
        }
      } else return { error: "Unknown action" };
      return { dispatched: true };
    }
  }

  async function execute(tab, func, args) {
    const [frame] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "ISOLATED", func, args });
    return frame?.result ?? { error: "Page changed while executing the action" };
  }

  globalThis.handleTool = async (method, args) => {
    const action = method.slice(5);
    if (action === "list_pages") return { pages: (await chrome.tabs.query({})).map(metadata).filter(Boolean) };
    if (action === "select_page" || action === "close_page") return changeTab(action, args);
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab) return { error: "No active tab" };
    if (action === "navigate_page" || action === "new_page") return openPage(action, args, tab);
    if (!metadata(tab) || tab.pendingUrl) return { error: "Select a loaded HTTP(S) page" };
    if (["get_tab_id", "take_screenshot"].includes(action)) return { pageId: tab.id };
    if (action.includes("network_") || action.includes("console_")) return diagnostics(action, args, tab.id);
    const func = action === "take_snapshot" || action === "wait_for" ? snapshot : input;
    return execute(tab, func, [action, args]);
  };
})();
