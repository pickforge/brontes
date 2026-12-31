/* global chrome, recording, formTurn */
// Writes a password, a user name or a code for `browser secret-fill`. No page tool reaches this.
/** An error page of the browser, or a closed tab. */
const NO_PAGE = /showing error page|No tab with id/i;

async function inDocuments(target, func, args) {
  await chrome.scripting.executeScript({ target, world: "ISOLATED", files: ["fill-send.js", "fill-page.js"] });
  return chrome.scripting.executeScript({ target, world: "ISOLATED", func, args });
}

/** The one document that has the field, or why there is none. The secret is not sent to any page for this. */
async function findDocument(tabId, origin, kind) {
  let frames;
  try {
    frames = await inDocuments({ tabId, allFrames: true }, (...args) => globalThis.brontesSecret?.look(...args), [origin, kind]);
  } catch (error) {
    if (NO_PAGE.test(error?.message)) return { answer: "no_field" };
    throw error;
  }
  if (!frames.find((frame) => frame.frameId === 0)?.result?.here) return { answer: "wrong_site" };
  // A second field may be on its way.
  if (frames.some((frame) => frame.result?.here && frame.result.loading)) return { answer: "busy" };
  const withField = frames.filter((frame) => frame.result?.field);
  const fits = withField.filter((frame) => frame.result.here);
  if (fits.length === 1) return { documentId: fits[0].documentId };
  return { answer: fits.length === 0 && withField.length > 0 ? "wrong_site" : "no_field" };
}

/** Bound to one document. After a navigation there is none with this ID, and nothing is done: that is `gone`. */
async function inOne({ tabId, documentId }, name, gone, ...args) {
  try {
    const [done] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] }, world: "ISOLATED", func: (what, ...all) => globalThis.brontesSecret[what](...all), args: [name, ...args],
    });
    if (done?.result) return done.result;
  } catch (error) {
    if (/^No document with id/i.test(error?.message)) return gone;
    throw error;
  }
  throw new Error("The page left before it answered");
}

async function fillSecret({ origin, kind, value }) {
  if (recording) return { answer: "busy" };
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || tab.pendingUrl) return { answer: "busy" };
  if (!tab.url?.startsWith("https:")) return { answer: "wrong_site" };
  const { answer, documentId } = await findDocument(tab.id, origin, kind);
  if (!documentId) return { answer };
  const at = { tabId: tab.id, documentId, turn: formTurn };
  return { answer: await inOne(at, "write", "no_field", origin, kind, value), at };
}

/** A tab that cannot be read is a yes, except an error page of the browser, which has no field. */
async function secretShown(tab) {
  if (!tab.url?.startsWith("https:")) return false;
  try {
    const frames = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true }, world: "ISOLATED", func: () => globalThis.brontesSecret?.shown() ?? false,
    });
    return frames.some((frame) => frame.result !== false);
  } catch (error) {
    return !NO_PAGE.test(error?.message);
  }
}

globalThis.handleSecret = async (method, params) => {
  if (method === "secret.fill") return fillSecret(params);
  // Also a person who took the control since, and gave it back, ends it.
  if (method === "secret.send") return { answer: recording || params.at.turn !== formTurn ? "filled" : await inOne(params.at, "send", "filled", params.origin, params.last) };
  if (method === "secret.shown") {
    const tabs = await Promise.all((await chrome.tabs.query({})).map(secretShown));
    return { shown: tabs.includes(true) };
  }
  throw new Error("Unknown page operation");
};
