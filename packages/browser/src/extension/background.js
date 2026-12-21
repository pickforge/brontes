/* global chrome, importScripts */
importScripts("learn.js", "tools.js");

async function navigate({tabId, url}) {
  const page = new URL(url);
  if (!["https:", "http:"].includes(page.protocol) || page.username || page.password) {
    throw new Error("Expected an HTTP(S) page");
  }
  await chrome.tabs.update(tabId, { url: page.href });
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete" && !tab.pendingUrl) return { id: tab.id };
    await new Promise((resolve) => setTimeout(resolve, 75));
  }
  throw new Error("Page load timed out");
}

async function dispatch(method, params) {
  if (method === "ping") return { version: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0] };
  if (method === "tabs.list") {
    return (await chrome.tabs.query({})).map(({ id, url, title, active }) => ({ id, url, title, active }));
  }
  if (method === "tabs.navigate") return navigate(params);
  if (method.startsWith("learn.")) return globalThis.handleLearn(method, params);
  if (method.startsWith("tool.")) return globalThis.handleTool(method, params);
  throw new Error("Unknown page operation");
}

let human = true;
function connect() {
  const port = chrome.runtime.connectNative("com.pickforge.brontes");
  port.onDisconnect.addListener(() => {
    human = true;
    globalThis.setHumanControl?.(true);
    void globalThis.handleLearn("learn.abort", {});
    void chrome.runtime.lastError;
    setTimeout(connect, 2000);
  });
  port.onMessage.addListener(async ({id, method, params}) => {
    try {
      if (method === "human.control") {
        human = params.active;
        globalThis.setHumanControl?.(human);
        if (human) await globalThis.handleLearn("learn.abort", {});
        port.postMessage({id, paused: human});
        return;
      }
      if (human) throw new Error("Human control is active");
      port.postMessage({id, result: await dispatch(method, params)});
    } catch (error) {
      try { port.postMessage({id, error: String(error.message).slice(0, 256)}); }
      catch { /* This session closed. Never retry a page action. */ }
    }
  });
  port.postMessage({hello: 1});
}
connect();
