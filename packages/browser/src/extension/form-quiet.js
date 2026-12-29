// Runs before every script of the page, so what it stops never gets to one of them.
// Chromium gives a page the content of a form in "navigate" before the request leaves, and lets it stop the request.
(() => {
  /** The address that our form goes to, until its "navigate" was heard. */
  let going;
  /** The warning of unsaved work that follows it at once. Any other one is for the page. */
  let leaving = false;
  let timer;
  navigation.addEventListener("navigate", (event) => {
    if (going === undefined || !event.formData || event.destination.url !== going) return;
    event.stopImmediatePropagation();
    [going, leaving] = [undefined, true];
    setTimeout(() => { leaving = false; }, 0);
  }, true);
  addEventListener("beforeunload", (event) => {
    if (leaving) event.stopImmediatePropagation();
    leaving = false;
  }, true);
  globalThis.brontesQuiet = (to) => {
    going = to;
    clearTimeout(timer);
    // The browser may never begin, such as when a rule of the page forbids it.
    timer = setTimeout(() => { going = undefined; }, 5_000);
  };
})();
