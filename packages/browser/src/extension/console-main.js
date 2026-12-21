// Script exceptions belong to the page's world. Forward only a fixed signal.
// A page may imitate it. No message, argument or URL crosses the boundary.
(() => {
  for (const kind of ["error", "unhandledrejection"]) {
    window.addEventListener(kind, (event) => {
      if (event.isTrusted) window.dispatchEvent(new Event("brontes-" + kind));
    });
  }
})();
