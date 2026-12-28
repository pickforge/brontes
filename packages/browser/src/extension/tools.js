/* global chrome */
function publicUrl(value) {
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return undefined;
    return url;
  } catch { return undefined; }
}

function registerDiagnostics() {
  const requests = [];
  const errors = [];
  // A request keeps the class it got when it started, through every redirect: true is recorded,
  // false belongs to a human or to the time before the last handoff.
  const live = new Map();
  // Uncommitted navigations per frame, true when a human started them. Chrome can continue one under
  // a new request ID, for example when a service worker answers with a redirect.
  const navigations = new Map();
  let nextRequest = 1;
  let nextError = 1;
  let collectingSince = Infinity;
  globalThis.setHumanControl = (active) => {
    if (active) {
      collectingSince = Infinity;
      requests.length = errors.length = 0;
      for (const id of live.keys()) live.set(id, false);
      for (const frame of navigations.keys()) navigations.set(frame, true);
    } else if (collectingSince === Infinity) {
      // Date.now() drops the fraction that event times keep.
      collectingSince = Date.now() + 1;
    }
  };

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab) return;
    if (!(message?.timestamp >= collectingSince) || !publicUrl(sender.url)) return;
    if (!["error", "unhandledrejection"].includes(message.scriptFailure)) return;
    errors.push({
      tabId: sender.tab.id, msgid: nextError++, type: "error",
      text: message.scriptFailure === "error" ? "Uncaught script error" : "Unhandled promise rejection",
    });
    if (errors.length > 100) errors.shift();
  });
  const frameKey = ({ tabId, frameId }) => `${tabId}:${frameId}`;
  function remember(map, key, value) {
    map.delete(key); // The newest entry goes last, and the oldest one is dropped first.
    map.set(key, value);
    if (map.size > 4096) map.delete(map.keys().next().value);
  }
  function recordRequest(event) {
    const collected = live.get(event.requestId);
    live.delete(event.requestId);
    if (!collected) return;
    const url = publicUrl(event.url);
    if (!url) return;
    requests.push({
      reqid: nextRequest++, tabId: event.tabId, method: event.method,
      url: url.origin + url.pathname, status: event.statusCode ?? "failed", resourceType: event.type,
    });
    if (requests.length > 500) requests.shift();
  }
  const filter = { urls: ["http://*/*", "https://*/*"] };
  chrome.webRequest.onBeforeRequest.addListener((event) => {
    if (event.tabId < 0 || live.has(event.requestId)) return;
    const human = ["main_frame", "sub_frame"].includes(event.type) && navigations.get(frameKey(event));
    remember(live, event.requestId, !human && event.timeStamp >= collectingSince);
  }, filter);
  chrome.webRequest.onBeforeRedirect.addListener((event) => {
    // A redirect away from HTTP ends the request with no other event.
    if (!/^https?:/i.test(event.redirectUrl)) live.delete(event.requestId);
    else if (event.tabId >= 0) remember(live, event.requestId, live.get(event.requestId) ?? false);
  }, filter);
  chrome.webRequest.onCompleted.addListener(recordRequest, filter);
  chrome.webRequest.onErrorOccurred.addListener(recordRequest, filter);
  chrome.webNavigation.onBeforeNavigate.addListener((event) => {
    remember(navigations, frameKey(event), !(event.timeStamp >= collectingSince));
  });
  for (const end of [chrome.webNavigation.onCommitted, chrome.webNavigation.onErrorOccurred]) {
    end.addListener((event) => navigations.delete(frameKey(event)));
  }
  chrome.tabs.onRemoved.addListener((id) => {
    for (const frame of navigations.keys()) if (frame.startsWith(`${id}:`)) navigations.delete(frame);
    for (const buffer of [requests, errors]) {
      for (let i = buffer.length - 1; i >= 0; i--) if (buffer[i].tabId === id) buffer.splice(i, 1);
    }
  });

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
  return diagnostics;
}

const diagnostics = registerDiagnostics();

function metadata(tab) {
  const url = publicUrl(tab.url);
  return url && { pageId: tab.id, url: url.origin + url.pathname, title: tab.title, selected: tab.active };
}

// tabs.update/reload can resolve while the previous document still
// reports complete. Wait for a top-level commit or same-document change.
const commits = new Map();
function committed({ tabId, frameId }) {
  if (frameId === 0) commits.set(tabId, (commits.get(tabId) ?? 0) + 1);
}
chrome.webNavigation.onCommitted.addListener(committed);
chrome.webNavigation.onHistoryStateUpdated.addListener(committed);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(committed);
chrome.tabs.onRemoved.addListener(id => commits.delete(id));

async function loaded(pageId, since) {
  const tab = await chrome.tabs.get(pageId);
  if ((commits.get(pageId) ?? 0) === since || tab.pendingUrl || tab.status !== "complete") {
    return { loadingPage: pageId, since };
  }
  return metadata(tab) || { error: "Select a loaded HTTP(S) page" };
}

// The size requested by resize_page is the page viewport in CSS pixels.
async function resize(tab, {width, height}) {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= 16384)) {
    return { error: "Viewport dimensions must be between 1 and 16384" };
  }
  function measure() {
    return {width: innerWidth, height: innerHeight, deviceScaleFactor: devicePixelRatio,
      colorScheme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"};
  }
  const window = await chrome.windows.get(tab.windowId);
  if (window.state !== "normal") return { error: "Restore the browser window before resizing" };
  const before = await execute(tab, measure, []);
  if (before.error) return before;
  await chrome.windows.update(tab.windowId, {
    width: window.width + width - before.width,
    height: window.height + height - before.height,
  });
  for (let n = 0; n < 20; n++) {
    await new Promise(resolve => setTimeout(resolve, 40));
    const actual = await execute(tab, measure, []);
    if (actual.width === width && actual.height === height) return actual;
  }
  return { error: "Window limits prevented the requested viewport size" };
}

async function openPage(action, args, tab) {
  const type = args.type ?? "url";
  const since = commits.get(tab.id) ?? 0;
  if (type === "url") {
    const url = typeof args.url === "string" && publicUrl(args.url);
    if (!url) return { error: "Expected an HTTP(S) URL without credentials" };
    if (action === "new_page") {
      const created = await chrome.tabs.create({ url: url.href, active: !args.background });
      return { loadingPage: created.id, since: 0 };
    }
    await chrome.tabs.update(tab.id, { url: url.href });
  } else if (!metadata(tab)) return { error: "Select an HTTP(S) page" };
  else if (type === "back") await chrome.tabs.goBack(tab.id);
  else if (type === "forward") await chrome.tabs.goForward(tab.id);
  else if (type === "reload") await chrome.tabs.reload(tab.id, { bypassCache: args.ignoreCache === true });
  else return { error: "Invalid navigation type" };
  return { loadingPage: tab.id, since };
}

globalThis.openBrowserPage = openPage;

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
    for (const name of ["aria-label", "alt", "placeholder"]) {
      const value = element.getAttribute(name);
      if (value) return value.trim();
    }
    const text = element.labels?.[0]?.innerText;
    if (text) return text.trim();
    return element.matches("button,a,summary") ? element.innerText.trim() : "";
  }
  // The address a link leads to, as the browser resolved it. One with a secret or too long is left out whole:
  // a cut address leads elsewhere.
  const secret = /token|secret|passw|passcode|pwd|api[_-]?key|bearer|credential|cookie|sess|csrf|xsrf|jwt|signature|hmac|(?<![a-z])(?:[th]?otp|sig)(?![a-z])|^(?:o?auth|authorization|code|sid|key)$/i;
  function address(element) {
    if (element.localName !== "a" || !element.hasAttribute("href")) return;
    try {
      const url = new URL(element.href);
      if (!["https:", "http:"].includes(url.protocol)) return;
      const names = [url.search, url.hash.replace(/^#[^=&]*\?|^#/, "")].flatMap((part) => [...new URLSearchParams(part).keys()]);
      if (names.some((name) => secret.test(name))) return;
      url.username = url.password = "";
      return url.href.length <= 2048 ? url.href : undefined;
    } catch { return; }
  }
  function describe(element) {
    const id = generation + "_" + (refs.size + 1);
    refs.set(id, element);
    const tag = element.localName;
    const role = element.getAttribute("role") || ({ a: "link", textarea: "textbox", select: "combobox" })[tag] ||
      (tag === "input" ? element.type : tag);
    const url = address(element);
    const flags = [url && "url=" + JSON.stringify(url), element.disabled && "disabled", element.checked && "checked",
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
    if (!node || sensitive(node) || typeof value !== "string") return false;
    if (node.disabled || node.readOnly) return false;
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
  if (action === "drag") return drag();
  function drag() {
    const from = resolve(args.from_uid);
    const to = resolve(args.to_uid);
    if (!from || !to || sensitive(from) || sensitive(to)) return { error: "Missing or protected drag target" };
    const dataTransfer = new DataTransfer();
    function send(node, type) {
      const rect = node.getBoundingClientRect();
      return node.dispatchEvent(new DragEvent(type, {
        bubbles: true, cancelable: true, dataTransfer,
        clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2,
      }));
    }
    if (!send(from, "dragstart")) return { error: "Page cancelled the drag" };
    send(to, "dragenter");
    const accepted = !send(to, "dragover");
    send(to, accepted ? "drop" : "dragleave");
    send(from, "dragend");
    return accepted ? { dispatched: true } : { error: "Target rejected the drop" };
  }
  if (action === "press_key") return press(document.activeElement, args.key);
  if (action === "scroll") return scroll();
  function scroll() {
    const target = args.uid === undefined ? window : resolve(args.uid);
    if (!target) return { error: "Stale element UID" };
    target.scrollBy({ left: args.x ?? 0, top: args.y ?? 0, behavior: "instant" });
    return { scrolled: true };
  }
  if (["fill", "fill_form", "type_text"].includes(action)) return fillFields();
  return pointer();

  function fillFields() {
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
  if (action === "loading") return loaded(args.pageId, args.since);
  if (action === "list_pages") return { pages: (await chrome.tabs.query({})).map(metadata).filter(Boolean) };
  if (["select_page", "close_page"].includes(action)) return changeTab(action, args);
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return { error: "No active tab" };
  if (action === "navigate_page" || action === "new_page") return openPage(action, args, tab);
  if (!metadata(tab) || tab.pendingUrl) return { error: "Select a loaded HTTP(S) page" };
  if (action === "resize_page") return resize(tab, args);
  if (["get_tab_id", "take_screenshot"].includes(action)) return { pageId: tab.id };
  if (action.includes("network_") || action.includes("console_")) return diagnostics(action, args, tab.id);
  const func = action === "take_snapshot" || action === "wait_for" ? snapshot : input;
  return execute(tab, func, [action, args]);
};
