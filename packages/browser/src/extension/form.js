/* global chrome, recording */
// Reads the forms of a page for `browser form-look`, and sends one for `browser form-send`. No page tool reaches this.
const [KEEP_OUT, LET_IN, LET_POST] = [1, 2, 3];
const LONGEST_SEND = 18_000;
/** A page that a dialog held for longer is not the one that was looked at. */
const LONGEST_HOLD = 5_000;

/** Another one each time a person takes control, the line to this worker falls, or the worker begins. */
let formTurn = crypto.randomUUID();
/** The one form that is on its way, until the browser has really ended with it. */
let sending;
/** The one that waits for the word to go. */
let planned;
globalThis.formsChangeTurn = () => {
  formTurn = crypto.randomUUID();
  // The person may want to go elsewhere, and the rules of the tab are in the way until this one ends.
  void sending?.giveUp();
};

/** The rules live longer than this worker. */
const freeTab = () => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [KEEP_OUT, LET_IN, LET_POST] });
void freeTab();
/** Any other address is shut already. This is for a site that sends the post back to the very same one, and takes a moment to be in force. */
const noMorePosts = () => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [LET_POST] });
/** An exact address. "*", "^" and "|" have a meaning in the simple filter, and the other one takes only a short address. */
const only = (to) => (/[*^|]/.test(to)
  ? { regexFilter: `^${to.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}$` } : { urlFilter: `|${to}|` });
/** Until it is freed, what this page begins in the tab posts only to this address, and goes nowhere but to this origin, also when a site sends it on. */
function keepTab(tabId, origin, to) {
  const rule = (id, type, more) => ({ id, priority: id, action: { type }, condition: { tabIds: [tabId], resourceTypes: ["main_frame"], ...more } });
  return chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [KEEP_OUT, LET_IN, LET_POST],
    addRules: [
      rule(KEEP_OUT, "block", { initiatorDomains: [new URL(origin).hostname] }),
      rule(LET_IN, "allow", { urlFilter: `|${origin}/`, requestMethods: ["get"] }),
      rule(LET_POST, "allow", { ...only(to), isUrlFilterCaseSensitive: true, requestMethods: ["post"] }),
    ],
  });
}

/** A promise that somebody else resolves. */
function later() {
  const it = {};
  it.promise = new Promise((resolve) => { it.resolve = resolve; });
  return it;
}
/** Follows the one POST of this tab. `answer` comes when it is known, and `over` when nothing more of it can leave. */
function watchSend(tabId, origin) {
  const { webRequest, webNavigation } = chrome;
  const filter = { urls: ["https://*/*", "http://*/*"], tabId, types: ["main_frame"] };
  let request;
  let away;
  const [answer, over] = [later(), later()];
  const mine = (event) => event.requestId === request;
  function end(said) {
    answer.resolve(away ?? said);
    over.resolve();
  }
  const listeners = {
    onBeforeRequest: (event) => {
      if (event.method !== "POST" || request !== undefined) return;
      request = event.requestId;
      void noMorePosts();
    },
    onBeforeRedirect: (event) => {
      if (!mine(event) || away) return;
      const { statusCode: status, redirectUrl } = event;
      // The site wants the same post once more. Nobody knows what it did with this one.
      if (status === 307 || status === 308) away = { answer: "unknown", why: "asked_again" };
      else if (new URL(redirectUrl).origin !== origin) away = { answer: "sent", status, stopped: "other_site" };
    },
    onCompleted: (event) => { if (mine(event)) end({ answer: "sent", status: event.statusCode }); },
    onErrorOccurred: (event) => { if (mine(event)) end({ answer: "unknown" }); },
  };
  for (const [name, listener] of Object.entries(listeners)) webRequest[name].addListener(listener, filter);
  const landed = (event) => {
    if (event.tabId !== tabId || event.frameId !== 0) return;
    // With no request, a worker of the site took it. What it did with it is not seen here.
    if (request === undefined) end({ answer: "unknown" });
    // A page that has begun is not sent on any more. Its status comes when all of it is here.
    over.resolve();
  };
  webNavigation.onCommitted.addListener(landed);
  void answer.promise.then(() => over.promise).then(() => {
    webNavigation.onCommitted.removeListener(landed);
    for (const [name, listener] of Object.entries(listeners)) webRequest[name].removeListener(listener);
  });
  return { answer: answer.promise, over: over.promise, begun: () => request !== undefined, end, tell: answer.resolve };
}

/** The request may have left already. This only keeps the browser from going on with it. */
function stopPage(target) {
  return chrome.scripting.executeScript({ target, world: "ISOLATED", injectImmediately: true, func: () => window.stop() }).catch(() => {});
}
function beginSend(tabId, target, origin) {
  const watch = watchSend(tabId, origin);
  async function giveUp() {
    watch.tell({ answer: "unknown" });
    // A dialog of the page may hold our script. If it still runs when the dialog is gone, what it sends is stopped here.
    await noMorePosts();
    await stopPage(target);
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (!watch.begun()) watch.end({ answer: "unknown" });
  }
  const timer = setTimeout(giveUp, LONGEST_SEND);
  const one = { ...watch, giveUp };
  void watch.answer.then(() => clearTimeout(timer));
  // Not before: as long as the request lives, the site may still ask for another.
  one.freed = watch.over.then(freeTab).finally(() => { if (sending === one) sending = undefined; });
  return one;
}

/** So that who asks finds the page of the answer there. */
async function settled(tabId) {
  for (let n = 0; n < 40; n++) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab || (tab.status === "complete" && !tab.pendingUrl)) return;
    await new Promise((resolve) => setTimeout(resolve, 75));
  }
}

const readForms = (target) => chrome.scripting.executeScript({ target, world: "ISOLATED", files: ["form-dom.js", "form-button.js", "form-read.js", "form-person.js", "form-page.js"] });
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

/** All that has to fit before anything may leave. `ready` waits for the word to go. */
async function planSend({ origin, form, given }) {
  const { answer, tabId, target } = await formDocument(origin);
  if (answer) return { answer };
  const args = [origin, formTurn, form, given];
  try {
    await readForms(target);
    const { to, ...said } = await askForms(target, "plan", args);
    if (said.answer !== "fits") return said;
    planned = { ticket: crypto.randomUUID(), tabId, target, args, to };
    return { answer: "ready", ticket: planned.ticket };
  } catch (error) {
    if (GONE.test(error?.message)) return { answer: "changed" };
    throw error;
  }
}
async function sendPlanned({ ticket }) {
  if (planned?.ticket !== ticket || sending) return { answer: "busy" };
  const { tabId, target, args: [origin, turn, ...more], to } = planned;
  planned = undefined;
  const one = beginSend(tabId, target, origin);
  sending = one;
  /** Only while the page was not asked, or when it says so itself. */
  async function nothingLeft(said) {
    one.end(said);
    await one.freed;
    return said;
  }
  // An address that is too long for a rule.
  if (!await keepTab(tabId, origin, to).then(() => true, () => false)) return nothingLeft({ answer: "refused", why: "too_big" });
  // A person who took control meanwhile has another turn, and the page is not asked.
  if (turn !== formTurn) return nothingLeft({ answer: "busy" });
  void askForms(target, "send", [origin, turn, ...more, to, Date.now() + LONGEST_HOLD]).catch(() => undefined).then((said) => {
    if (said && said.answer !== "left") return one.end(said);
    // The page went away before it answered. It may have left, whatever the error says, so only the watch knows.
    if (!said) setTimeout(() => { if (!one.begun()) one.end({ answer: "unknown" }); }, 1_000);
  });
  const said = await one.answer;
  if (said.answer === "sent") await settled(tabId);
  else if (said.answer !== "unknown") await one.freed;
  return said;
}

/**
 * The page may hold any of these for long, with a dialog or a slow site. So each begins at once, and who asked comes
 * back for the result. A person who takes control then never waits for one of them.
 */
const jobs = new Map();
function begin(work) {
  const [id, job] = [crypto.randomUUID(), { said: undefined }];
  jobs.set(id, job);
  setTimeout(() => jobs.delete(id), 60_000);
  void work.then((said) => { job.said = said; }, () => { job.said = { answer: "failed" }; });
  return { job: id };
}
function resultOf(id) {
  const job = jobs.get(id);
  if (!job) return { answer: "failed" };
  if (job.said) jobs.delete(id);
  return job.said ?? { waiting: true };
}

globalThis.handleForm = async (method, params) => {
  if (method === "form.look") return begin(lookAtForms(params));
  if (method === "form.plan") return begin(planSend(params));
  if (method === "form.go") return begin(sendPlanned(params));
  if (method === "form.result") return resultOf(params.job);
  throw new Error("Unknown page operation");
};
