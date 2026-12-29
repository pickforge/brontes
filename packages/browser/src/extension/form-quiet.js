// Runs before every script of the page, so what it stops never gets to one of them.
// Chromium gives a page the content of a form in "navigate" before the request leaves, and lets it stop the request.
(() => {
  let quiet = false;
  const hush = (event) => { if (quiet) event.stopImmediatePropagation(); };
  navigation.addEventListener("navigate", hush, true);
  addEventListener("beforeunload", hush, true);
  globalThis.brontesQuiet = () => {
    quiet = true;
    // An answer with no page, such as 204, leaves this one here.
    setTimeout(() => { quiet = false; }, 5_000);
  };
})();
