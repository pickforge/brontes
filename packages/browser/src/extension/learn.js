function observeTab(mode, token) {
  return globalThis.brontesLearnPage.observeTab(mode, token);
}

function executeStep(step, value) {
  return globalThis.brontesLearnPage.executeStep(step, value);
}

function inspectPage() {
  return {
    url: location.href,
    title: document.title,
    hasPassword: Boolean(document.querySelector('input[type="password"]')),
    dialogText: Array.from(document.querySelectorAll('dialog[open], [role="dialog"]'))
      .map(d => (d.textContent || "").trim()).join(" "),
  };
}

function finalOutcome() {
  const node = document.querySelector("[role='status'], [role='alert'], [data-status], .confirmation, .result, .status-banner");
  return { url: location.href, status: (node?.textContent || "").trim() };
}

// The queue lives only in this session's worker. No page data goes to extension storage.
let recording;
let controlEpoch = 0;

// Recording state can change while the isolated script loads.
function refreshObserverMode(args) {
  if (args[0] === "cleanup") return;
  if (!recording || recording.token !== args[1]) throw new Error("Browser observer closed");
  args[0] = recording.paused ? "pause" : "start";
}

async function runLearnFunction(tabId, func, args = [], documentId) {
  const target = documentId ? { tabId, documentIds: [documentId] } : { tabId };
  if (func === observeTab || func === executeStep) {
    const epoch = controlEpoch;
    const [loaded] = await chrome.scripting.executeScript({ target, world: "ISOLATED", files: ["learn-page.js"] });
    if (func === executeStep && epoch !== controlEpoch) throw new Error("Human control interrupted Learn");
    if (func === observeTab) refreshObserverMode(args);
    target.documentIds = [loaded.documentId];
  }
  const [result] = await chrome.scripting.executeScript({ target, world: "ISOLATED", func, args });
  if (result?.result == null) throw new Error("Learn could not inspect the selected document");
  return result;
}

function stopLearning(rec) {
  if (recording !== rec) return;
  recording = undefined;
  clearTimeout(rec.timer);
  return runLearnFunction(rec.tabId, observeTab, ["cleanup", rec.token]).catch(() => {});
}

function renewRecording(rec) {
  clearTimeout(rec.timer);
  rec.timer = setTimeout(() => void stopLearning(rec), 10000);
}

function queueLearnEvent(rec, event) {
  if (rec.paused) return;
  if (rec.events.length >= 256) {
    void stopLearning(rec);
    return;
  }
  rec.events.push(event);
}

chrome.runtime.onMessage.addListener((message, sender) => {
  const rec = recording;
  if (!rec || sender.id !== chrome.runtime.id || sender.tab?.id !== rec.tabId || sender.frameId !== 0) return;
  if (message?.learnToken === rec.token) queueLearnEvent(rec, message.payload);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (recording?.tabId === tabId) void stopLearning(recording);
});

chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, url, documentId }) => {
  const rec = recording;
  if (!rec || tabId !== rec.tabId || frameId !== 0) return;
  if (url === "about:blank") {
    rec.documentId = documentId;
    queueLearnEvent(rec, { kind: "navigate", url });
    return;
  }
  if (!/^https?:\/\//i.test(url)) {
    void stopLearning(rec);
    return;
  }
  queueLearnEvent(rec, { kind: "navigate", url });
  rec.documentId = documentId;
  void runLearnFunction(tabId, observeTab, [rec.paused ? "pause" : "start", rec.token], documentId)
    .catch(() => {
      if (rec.documentId === documentId) void stopLearning(rec);
    });
});

async function recordLearnEvents(mode, tabId, token) {
  if (!token) throw new Error("Missing demonstration identifier");
  if (mode === "start") {
    if (recording) throw new Error("A browser demonstration is already active");
    recording = { tabId, token, events: [], paused: false };
  }
  const rec = recording;
  if (rec?.tabId !== tabId || rec.token !== token) throw new Error("Browser observer closed");
  renewRecording(rec);
  if (mode === "cleanup") {
    await stopLearning(rec);
  } else if (mode !== "poll") {
    rec.paused = mode === "pause";
    try {
      // A fresh lab opens about:blank. Its first HTTP(S) commit installs the observer.
      const tab = await chrome.tabs.get(tabId);
      if (tab.url !== "about:blank") await runLearnFunction(tabId, observeTab, [mode, token]);
    } catch (err) {
      await stopLearning(rec);
      throw err;
    }
  }
  return mode === "start" ? [] : rec.events.splice(0);
}

globalThis.handleLearn = async (method, params) => {
  if (method === "learn.abort") {
    controlEpoch++;
    if (recording) {
      recording.events.length = 0;
      await stopLearning(recording);
    }
    return [];
  }
  const { tabId, token, step, value, documentId } = params;
  if (!Number.isInteger(tabId)) throw new Error("Missing browser tab");
  switch (method) {
    case "learn.inspect": {
      const page = await runLearnFunction(tabId, inspectPage);
      return { ...page.result, documentId: page.documentId };
    }
    case "learn.step":
      if (!documentId) throw new Error("Missing inspected document");
      return (await runLearnFunction(tabId, executeStep, [step, value], documentId)).result;
    case "learn.outcome":
      return (await runLearnFunction(tabId, finalOutcome)).result;
    case "learn.start":
    case "learn.poll":
    case "learn.pause":
    case "learn.resume":
    case "learn.cleanup":
      return recordLearnEvents(method.slice(6), tabId, token);
    default:
      throw new Error("Unsupported Learn command");
  }
};
