/* global chrome */
// Treat page signals as advisory. Do not accept payloads or commands.
(() => {
  let remaining = 100;
  for (const scriptFailure of ["error", "unhandledrejection"]) {
    window.addEventListener("brontes-" + scriptFailure, () => {
      if (remaining-- <= 0) return;
      chrome.runtime.sendMessage({ scriptFailure, timestamp: Date.now() }).catch(() => {});
    });
  }
})();
