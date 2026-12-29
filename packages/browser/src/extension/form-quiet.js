// Runs before every script of the page, so what it stops never gets to one of them.
// Chromium gives a page the content of a form in "navigate" before the request leaves, and lets it stop the request.
(() => {
  /** The address that our form goes to, until its "navigate" was heard. */
  let going;
  /** Only the one warning that belongs to it. Any later one is for the work of a person that was not saved. */
  let leaving = false;
  let timer;
  navigation.addEventListener("navigate", (event) => {
    if (going === undefined) return;
    event.stopImmediatePropagation();
    if (event.formData && event.destination.url === going) going = undefined;
  }, true);
  addEventListener("beforeunload", (event) => {
    if (!leaving) return;
    event.stopImmediatePropagation();
    leaving = false;
  }, true);
  globalThis.brontesQuiet = (to) => {
    [going, leaving] = [to, true];
    clearTimeout(timer);
    // The browser may never begin, such as when a rule of the page forbids it.
    timer = setTimeout(() => { [going, leaving] = [undefined, false]; }, 5_000);
  };
})();
