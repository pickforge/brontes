/* global chrome, importScripts */
importScripts("learn.js", "tools.js", "fill.js", "form.js", "passkeys.js");

async function dispatch(method, params) {
  if (method === "ping") return { version: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0], refusesPasskeys: await globalThis.refusesPasskeys };
  if (method === "tabs.list") {
    return (await chrome.tabs.query({})).map(({ id, url, title, active }) => ({ id, url, title, active }));
  }
  if (method === "tabs.navigate") {
    const tab = await chrome.tabs.get(params.tabId);
    return globalThis.openBrowserPage("navigate_page", params, tab);
  }
  if (method.startsWith("learn.")) return globalThis.handleLearn(method, params);
  if (method.startsWith("tool.")) return globalThis.handleTool(method, params);
  if (method.startsWith("secret.")) return globalThis.handleSecret(method, params);
  if (method.startsWith("form.")) return globalThis.handleForm(method, params);
  throw new Error("Unknown page operation");
}

let human = true;
function connect() {
  const port = chrome.runtime.connectNative("com.pickforge.brontes");
  port.onDisconnect.addListener(() => {
    human = true;
    globalThis.setHumanControl?.(true);
    void globalThis.handleLearn("learn.abort", {});
    // A person may be there while nobody can say so.
    globalThis.formsChangeTurn();
    void chrome.runtime.lastError;
    setTimeout(connect, 2000);
  });
  port.onMessage.addListener(async ({id, method, params}) => {
    try {
      if (method === "human.control") {
        human = params.active;
        globalThis.setHumanControl?.(human);
        // Abort clears the queue and revokes the observer synchronously.
        // DOM badge removal may wait behind a dialog that the human must close.
        if (human) {
          void globalThis.handleLearn("learn.abort", {});
          globalThis.formsChangeTurn();
        }
        port.postMessage({id, paused: human});
        return;
      }
      if (human) throw new Error("Human control is active");
      port.postMessage({id, result: await dispatch(method, params)});
    } catch (error) {
      // Browser errors may quote URLs, form values or page text.
      const reason = ["Human control is active", "Browser observer closed", "A browser demonstration is already active"]
        .includes(error?.message) ? error.message : "Browser operation failed";
      try { port.postMessage({id, error: reason}); }
      catch { /* This session closed. Never retry a page action. */ }
    }
  });
  port.postMessage({hello: 1});
}
connect();
