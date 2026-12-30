// Injected into the isolated world of one document. The page cannot call it, and what it keeps ends with the document.
(() => {
  if (globalThis.brontesSecret) return;
  const visible = (node) => !node.disabled && !node.readOnly && node.getClientRects().length > 0
    && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const words = (node) => [node.autocomplete, node.id, node.name, node.placeholder, node.getAttribute("aria-label"), node.labels?.[0]?.innerText].join(" ");
  const tokens = (node) => node.autocomplete.toLowerCase().split(/\s+/);
  const only = (nodes) => (nodes.length === 1 ? nodes[0] : undefined);
  /** The one that the page itself names, and if it names none, the one that `next` finds. Two names are no answer. */
  const named = (nodes, name, next) => {
    const fits = nodes.filter((node) => tokens(node).includes(name));
    return fits.length > 0 ? only(fits) : next();
  };
  const ACCOUNT = /user|login|identifier|usu[aá]rio|e-?mail/i;
  const SIGN_IN = /log-?_?in|sign-?_?in|auth|sso|entrar|acess|session|account|conta/i;
  const CODE = /one.?time|otp|2fa|mfa|two.?factor|(verification|authenticat\w*).{0,6}code|c[oó]digo.{0,4}(verifica|autentica|acesso)/i;

  // Two fields that fit are as good as none. A guess could write the secret in the wrong one.
  const find = {
    password(inputs) {
      return only(inputs.filter((node) => node.type === "password" && !tokens(node).includes("new-password") && !CODE.test(words(node))));
    },
    code(inputs) {
      const fits = inputs.filter((node) => ["text", "tel", "number", "password"].includes(node.type));
      return named(fits, "one-time-code", () => only(fits.filter((node) => CODE.test(words(node)))));
    },
    user(inputs) {
      const fits = inputs.filter((node) => ["text", "email", "tel"].includes(node.type));
      return named(fits, "username", () => {
        const password = find.password(inputs);
        if (password) return only(fits.filter((node) => node.form === password.form && inputs.indexOf(node) < inputs.indexOf(password)
          // With no form around them, it may be the search field of the page.
          && (node.form || ACCOUNT.test(words(node)))));
        // With no password in sight, it may be the field of a newsletter.
        return only(fits.filter((node) => ACCOUNT.test(words(node)) && SIGN_IN.test([location.pathname, node.form?.id, node.form?.getAttribute("action")].join(" "))));
      });
    },
  };
  const field = (kind) => find[kind]([...document.querySelectorAll("input")].filter(visible));
  /** This document, and every one around it, is of that very origin. A sandboxed frame has none. */
  const here = (origin) => location.protocol === "https:" && [self.origin, location.origin, ...location.ancestorOrigins].every((one) => one === origin);

  /** A password and a code may be on one page. */
  let secrets = [];
  let last;
  function write(origin, kind, value) {
    if (!here(origin)) return "wrong_site";
    const node = field(kind);
    if (!node || (node.maxLength >= 0 && value.length > node.maxLength)) return "no_field";
    node.focus();
    // The page heard the focus, and may have put another field there.
    if (field(kind) !== node) return "no_field";
    const before = node.value;
    node.value = value;
    // The field takes only some characters.
    if (node.value !== value) {
      node.value = before;
      return "no_field";
    }
    if (kind !== "user") secrets.push({ node, value });
    node.dispatchEvent(new Event("input", { bubbles: true }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
    last = { node, value, kind, form: node.form };
    return "filled";
  }
  const isSame = (one) => Boolean(one) && one.node.isConnected && one.node.value === one.value && one.node.form === one.form;
  /** Sends what was just filled, as the person would, and only to that same origin. "later": its button is not there yet. */
  function send(origin, isLast) {
    if (!isSame(last) || !here(origin)) return "filled";
    // With no form nobody can tell whether the page sent it by itself: many do with a code, and hide or close the field then.
    if (!last.form && (last.kind === "code" || !visible(last.node))) return "filled";
    const sent = globalThis.brontesSend(last.node, origin, isLast);
    return { undefined: "later", true: "sent", false: "filled" }[sent];
  }
  /** Also a field that the page put in the place of the first one, as "show password" often does. */
  const holding = (value) => [...document.querySelectorAll("input:not([type=hidden]),textarea")].filter((node) => node.value.includes(value));
  function shown() {
    secrets = secrets.filter(({ node, value }) => (node.isConnected && node.value !== "") || holding(value).length > 0);
    return secrets.length > 0;
  }
  // "Back" must not bring the page with the secret in it.
  addEventListener("pagehide", () => {
    // Also when the page wrote a code as 123-456. Any other text, such as a draft with the same digits, stays.
    const bare = (text) => text.replace(/[\s.-]/g, "");
    for (const { value } of secrets) for (const node of holding("")) if (bare(node.value) === bare(value)) node.value = "";
  });
  const look = (origin, kind) => ({ here: here(origin), field: Boolean(field(kind)), loading: document.readyState === "loading" });
  globalThis.brontesSecret = { look, write, send, shown };
})();
