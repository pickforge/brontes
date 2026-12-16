const HOST_NAME = "com.pickforge.brontes_dive";

let port = null;
let reconnectTimer = null;

function postNative(msg) {
  if (!port) connectNative();
  if (!port) return;
  try {
    port.postMessage(msg);
  } catch {
    port = null;
    scheduleReconnect();
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectNative();
  }, 2000);
}

async function pushTabsSnapshot() {
  try {
    const tabs = await chrome.tabs.query({});
    postNative({
      type: "tabs_snapshot",
      tabs: tabs.map((t) => ({
        tabId: t.id,
        windowId: t.windowId,
        title: (t.title || "").slice(0, 90),
        url: (t.url || "").slice(0, 160),
        active: !!t.active
      }))
    });
  } catch {}
}

async function refreshActiveDom() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab || !tab.id || !/^https?:\/\//.test(tab.url || "")) return;
    const reqTabId = tab.id;
    const reqWinId = tab.windowId;
    chrome.tabs.sendMessage(reqTabId, { cmd: "get_snapshot" }, (snap) => {
      if (chrome.runtime.lastError || !snap) return;
      // Recheck focus asynchronously so a delayed reply from window A never overwrites window B.
      chrome.windows.getLastFocused({ populate: false }, (win) => {
        if (chrome.runtime.lastError || !win || !win.focused || win.id !== reqWinId) return;
        chrome.tabs.get(reqTabId, (cur) => {
          if (chrome.runtime.lastError || !cur || !cur.active || cur.windowId !== reqWinId) return;
          snap.tabId = reqTabId;
          snap.windowId = reqWinId;
          postNative(snap);
        });
      });
    });
  } catch {}
}

function scheduleRefresh(delayMs) {
  setTimeout(() => {
    pushTabsSnapshot();
    refreshActiveDom();
  }, delayMs);
}

async function rpcActivateTab(reqId, tabId) {
  const tab = await chrome.tabs.update(Number(tabId), { active: true });
  if (tab && tab.windowId != null) {
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  }
  postNative({ type: "rpc_reply", reqId, ok: true, verified: true, tabId });
  scheduleRefresh(120);
}

async function rpcOpenUrl(reqId, url) {
  const tab = await chrome.tabs.create({ url: String(url), active: true });
  postNative({ type: "rpc_reply", reqId, ok: true, verified: true, tabId: tab.id });
  setTimeout(pushTabsSnapshot, 200);
}

async function resolveTargetTabId(tabId) {
  if (tabId != null) return tabId;
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return active ? active.id : null;
}

async function verifyDomNavigation(reqId, tabId, urlBefore, errMsg) {
  // If the click triggered an immediate full-page navigation, the message channel closes
  // before the delayed content-script reply arrives; verify navigation instead of failing.
  const afterTab = await chrome.tabs.get(Number(tabId)).catch(() => null);
  const urlChanged = !!(afterTab && afterTab.url && afterTab.url !== urlBefore);
  const navigated = !!(afterTab && (afterTab.status === "loading" || urlChanged));
  if (!navigated) {
    postNative({ type: "rpc_reply", reqId, ok: false, error: errMsg });
    return;
  }
  postNative({
    type: "rpc_reply",
    reqId,
    ok: true,
    verified: true,
    navigated: true,
    urlAfter: afterTab.url || ""
  });
  scheduleRefresh(300);
}

async function rpcActivateDom(reqId, msg) {
  const tabId = await resolveTargetTabId(msg.tabId);
  if (tabId == null) {
    postNative({ type: "rpc_reply", reqId, ok: false, error: "no_active_tab" });
    return;
  }
  const beforeTab = await chrome.tabs.get(Number(tabId)).catch(() => null);
  const urlBefore = beforeTab ? beforeTab.url || "" : "";
  chrome.tabs.sendMessage(
    Number(tabId),
    { cmd: "activate_dom", domRef: msg.domRef, expectedLabel: msg.expectedLabel || "" },
    async (reply) => {
      if (chrome.runtime.lastError || !reply) {
        const errMsg = (chrome.runtime.lastError && chrome.runtime.lastError.message) || "no_reply";
        await verifyDomNavigation(reqId, tabId, urlBefore, errMsg);
        return;
      }
      postNative({ type: "rpc_reply", reqId, ...reply });
    }
  );
}

async function handleRpc(msg) {
  const reqId = msg.reqId;
  const cmd = msg.cmd;
  try {
    if (cmd === "resync") {
      await pushTabsSnapshot();
      await refreshActiveDom();
      return;
    }
    if (cmd === "activate_tab" && msg.tabId != null) {
      await rpcActivateTab(reqId, msg.tabId);
      return;
    }
    if (cmd === "open_url" && msg.url) {
      await rpcOpenUrl(reqId, msg.url);
      return;
    }
    if (cmd === "activate_dom" && msg.domRef) {
      await rpcActivateDom(reqId, msg);
      return;
    }
    postNative({ type: "rpc_reply", reqId, ok: false, error: `unknown_cmd:${cmd}` });
  } catch (err) {
    postNative({ type: "rpc_reply", reqId, ok: false, error: String(err) });
  }
}

function connectNative() {
  if (port) return;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
    port.onMessage.addListener((msg) => {
      if (msg && msg.type === "rpc") handleRpc(msg);
    });
    port.onDisconnect.addListener(() => {
      port = null;
      scheduleReconnect();
    });
    postNative({ type: "hello", version: "1.0.0" });
    pushTabsSnapshot();
    refreshActiveDom();
  } catch {
    port = null;
    scheduleReconnect();
  }
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg && msg.type === "dom_snapshot") {
    // Only forward snapshots from the active tab of the currently focused browser window
    // so a background window cannot overwrite foreground page controls.
    if (!sender || !sender.tab || !sender.tab.active || sender.tab.windowId == null) return;
    chrome.windows.get(sender.tab.windowId, (win) => {
      if (chrome.runtime.lastError || !win || !win.focused) return;
      msg.tabId = sender.tab.id;
      msg.windowId = sender.tab.windowId;
      postNative(msg);
    });
  }
});

chrome.tabs.onActivated.addListener(() => {
  pushTabsSnapshot();
  setTimeout(refreshActiveDom, 90);
});
chrome.tabs.onUpdated.addListener((_id, changeInfo) => {
  if (changeInfo.status === "complete" || changeInfo.title) {
    pushTabsSnapshot();
    refreshActiveDom();
  }
});
chrome.tabs.onRemoved.addListener(() => pushTabsSnapshot());
chrome.windows.onFocusChanged.addListener((winId) => {
  if (winId === chrome.windows.WINDOW_ID_NONE) return;
  pushTabsSnapshot();
  refreshActiveDom();
});

connectNative();
