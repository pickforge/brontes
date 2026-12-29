/* global chrome, recording */
// Reads the forms of a page for `browser form-look`, and sends one for `browser form-send`. No page tool reaches this.
const [KEEP_OUT, LET_IN, LET_POST] = [1, 2, 3];
const LONGEST_SEND = 18_000;

/** Another one each time a person takes control, and each time this worker begins. */
let formTurn = crypto.randomUUID();
globalThis.formsChangeTurn = () => { formTurn = crypto.randomUUID(); };

/** The rules live longer than this worker. */
const freeTab = () => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [KEEP_OUT, LET_IN, LET_POST] });
void freeTab();
/** Any other address is shut already. This is for a site that sends the post back to the very same one, and takes a moment to be in force. */
const noMorePosts = () => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [LET_POST] });
/** Until it is freed, this tab posts only to this address, and goes nowhere but to this origin, also when a site sends it on. */
function keepTab(tabId, origin, to) {
  const rule = (id, type, more) => ({ id, priority: id, action: { type }, condition: { tabIds: [tabId], resourceTypes: ["main_frame"], ...more } });
  return chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [KEEP_OUT, LET_IN, LET_POST],
    addRules: [
      rule(KEEP_OUT, "block", {}),
      rule(LET_IN, "allow", { urlFilter: `|${origin}/`, requestMethods: ["get"] }),
      // These two have a meaning in a filter. A star stands for them.
      rule(LET_POST, "allow", { urlFilter: `|${to.replace(/[|^]/g, "*")}|`, isUrlFilterCaseSensitive: true, requestMethods: ["post"] }),
    ],
  });
}

/** Follows the one POST of this tab to its last answer. `end()` says what is known of it until then. */
function watchSend(tabId, origin) {
  const { webRequest } = chrome;
  const filter = { urls: ["https://*/*", "http://*/*"], tabId, types: ["main_frame"] };
  let request;
  let away;
  let tell;
  const done = new Promise((resolve) => { tell = resolve; });
  const mine = (event) => event.requestId === request;
  const listeners = {
    onBeforeRequest: (event) => {
      if (event.method !== "POST" || request !== undefined) return;
      request = event.requestId;
      void noMorePosts();
    },
    onBeforeRedirect: (event) => {
      if (!mine(event)) return;
      const { statusCode: status, redirectUrl } = event;
      // The site wants the same post once more. Nobody knows what it did with this one.
      if (status === 307 || status === 308) away = { answer: "unknown", why: "asked_again" };
      else if (new URL(redirectUrl).origin !== origin) away = { answer: "sent", status, stopped: "other_site" };
    },
    onCompleted: (event) => { if (mine(event)) tell({ answer: "sent", status: event.statusCode }); },
    onErrorOccurred: (event) => { if (mine(event)) tell(away ?? { answer: "unknown" }); },
  };
  for (const [name, listener] of Object.entries(listeners)) webRequest[name].addListener(listener, filter);
  // A worker of the site took the request. What it did with it is not seen here.
  const landed = (event) => { if (event.tabId === tabId && event.frameId === 0 && request === undefined) tell({ answer: "unknown" }); };
  chrome.webNavigation.onCommitted.addListener(landed);
  setTimeout(() => tell({ answer: "unknown" }), LONGEST_SEND);
  function stop() {
    chrome.webNavigation.onCommitted.removeListener(landed);
    for (const [name, listener] of Object.entries(listeners)) webRequest[name].removeListener(listener);
  }
  return { done, stop };
}

/** So that who asks finds the page of the answer there. */
async function settled(tabId) {
  for (let n = 0; n < 40; n++) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab || (tab.status === "complete" && !tab.pendingUrl)) return;
    await new Promise((resolve) => setTimeout(resolve, 75));
  }
}

const readForms = (target) => chrome.scripting.executeScript({ target, world: "ISOLATED", files: ["form-dom.js", "form-read.js", "form-person.js", "form-page.js"] });
const GONE = /showing error page|No tab with id|^No document with id/i;
async function askForms(target, name, args) {
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target, world: "ISOLATED", func: (what, all) => globalThis.brontesForms[what](...all), args: [name, args],
  });
  return result;
}

/** The document that is in front now, or why there is none. */
async function formDocument(origin) {
  if (recording) return { answer: "busy" };
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || tab.pendingUrl) return { answer: "busy" };
  if (!tab.url?.startsWith(`${origin}/`)) return { answer: "wrong_site" };
  const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
  return frame?.documentId ? { tabId: tab.id, target: { tabId: tab.id, documentIds: [frame.documentId] } } : { answer: "busy" };
}

async function lookAtForms({ origin }) {
  const { answer, target } = await formDocument(origin);
  if (answer) return { answer };
  try {
    await readForms(target);
    return await askForms(target, "look", [origin, formTurn]);
  } catch (error) {
    if (GONE.test(error?.message)) return { answer: "wrong_site" };
    throw error;
  }
}

async function sendSealed({ origin, form, given }) {
  const { answer, tabId, target } = await formDocument(origin);
  if (answer) return { answer };
  const turn = formTurn;
  const args = [origin, turn, form, given];
  let plan;
  try {
    await readForms(target);
    plan = await askForms(target, "plan", args);
  } catch (error) {
    if (GONE.test(error?.message)) return { answer: "changed" };
    throw error;
  }
  if (plan.answer !== "fits") return plan;
  await keepTab(tabId, origin, plan.to);
  const watch = watchSend(tabId, origin);
  try {
    // A person who took control meanwhile has another turn, and the page is not asked.
    if (turn !== formTurn) return { answer: "busy" };
    // The page may be gone before it answers. Then only the watch knows.
    const said = await askForms(target, "send", [...args, plan.to]).catch((error) => (
      GONE.test(error?.message) ? { answer: "changed" } : undefined));
    if (said && said.answer !== "left") return said;
    const end = await watch.done;
    if (end.answer === "sent") await settled(tabId);
    return end;
  } finally {
    watch.stop();
    await freeTab();
  }
}

globalThis.handleForm = async (method, params) => {
  if (method === "form.look") return lookAtForms(params);
  if (method === "form.send") return sendSealed(params);
  throw new Error("Unknown page operation");
};
