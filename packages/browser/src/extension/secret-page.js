// Injected into the isolated world of one document. The page cannot call it, and what it keeps ends with the document.
(() => {
  const visible = (node) => !node.disabled && !node.readOnly && node.getClientRects().length > 0
    && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const words = (node) => [node.autocomplete, node.id, node.name, node.placeholder, node.getAttribute("aria-label"), node.labels?.[0]?.innerText].join(" ");
  const only = (nodes) => (nodes.length === 1 ? nodes[0] : undefined);
  const ACCOUNT = /user|login|identifier|usu[aá]rio|e-?mail/i;
  const SIGN_IN = /log-?_?in|sign-?_?in|auth|sso|entrar|acess|session|account|conta/i;
  const CODE = /one.?time|otp|2fa|mfa|two.?factor|(verification|authenticat\w*).{0,6}code|c[oó]digo.{0,4}(verifica|autentica|acesso)/i;

  // Two fields that fit are as good as none. A guess could write the secret in the wrong one.
  const find = {
    password(inputs) {
      return only(inputs.filter((node) => node.type === "password" && node.autocomplete !== "new-password" && !CODE.test(words(node))));
    },
    code(inputs) {
      const fits = inputs.filter((node) => ["text", "tel", "number", "password"].includes(node.type));
      return only(fits.filter((node) => node.autocomplete === "one-time-code")) ?? only(fits.filter((node) => CODE.test(words(node))));
    },
    user(inputs) {
      const fits = inputs.filter((node) => ["text", "email", "tel"].includes(node.type));
      const named = only(fits.filter((node) => /\busername\b/.test(node.autocomplete)));
      if (named) return named;
      const password = find.password(inputs);
      if (password) return fits.filter((node) => node.form === password.form && inputs.indexOf(node) < inputs.indexOf(password)).at(-1);
      // With no password in sight, it may be the field of a newsletter.
      return only(fits.filter((node) => ACCOUNT.test(words(node)) && SIGN_IN.test([location.pathname, node.form?.id, node.form?.getAttribute("action")].join(" "))));
    },
  };
  const field = (kind) => find[kind]([...document.querySelectorAll("input")].filter(visible));
  /** This document, and every one around it, is of that very origin. A sandboxed frame has none. */
  const here = (origin) => location.protocol === "https:" && [self.origin, location.origin, ...location.ancestorOrigins].every((one) => one === origin);

  let secret;
  let last;
  function write(origin, kind, value) {
    if (!here(origin)) return "wrong_site";
    const node = field(kind);
    if (!node || (node.maxLength >= 0 && value.length > node.maxLength)) return "no_field";
    node.focus();
    // The page heard the focus, and may have put another field there.
    if (field(kind) !== node) return "no_field";
    if (kind !== "user") secret = { node, value };
    node.value = value;
    if (node.value !== value) {
      node.value = "";
      return "no_field";
    }
    last = { node, value };
    node.dispatchEvent(new Event("input", { bubbles: true }));
    node.dispatchEvent(new Event("change", { bubbles: true }));
    return "filled";
  }
  function buttonOf(form) {
    return [...form.elements].find((node) => ["submit", "image"].includes(node.type) && node.getClientRects().length > 0);
  }
  function goesTo(form, button) {
    return new URL(button?.getAttribute("formaction") || form.getAttribute("action") || location.href, document.baseURI).origin;
  }
  /** Sends the form of the field that was just filled, as the Enter key would, and only to that same origin. */
  async function submit(origin) {
    const form = last?.node.form;
    if (!form) return false;
    // Many pages wake their button only after they heard the field.
    for (let n = 0; n < 20 && buttonOf(form)?.disabled; n++) await new Promise((resolve) => setTimeout(resolve, 50));
    const button = buttonOf(form);
    const same = last.node.isConnected && last.node.form === form && last.node.value === last.value;
    if (!same || button?.disabled || !here(origin) || goesTo(form, button) !== origin) return false;
    HTMLFormElement.prototype.requestSubmit.call(form, button);
    return true;
  }
  /** Also in a field that the page put in the place of the first one, as "show password" often does. */
  function shown() {
    if (!secret) return false;
    const here = secret.node.isConnected && secret.node.value !== ""
      || [...document.querySelectorAll("input:not([type=hidden]),textarea")].some((node) => node.value.includes(secret.value));
    if (!here) secret = undefined;
    return here;
  }
  globalThis.brontesSecret ??= { look: (origin, kind) => ({ here: here(origin), field: Boolean(field(kind)) }), write, submit, shown };
})();
