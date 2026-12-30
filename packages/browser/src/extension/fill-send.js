// Sends the field that was just filled, for `fill-page.js`: its form, or with no form the button that goes on.
(() => {
  if (globalThis.brontesSend) return;
  function buttonOf(form) {
    return [...form.elements].find((node) => ["submit", "image"].includes(node.type) && node.getClientRects().length > 0);
  }
  function goesTo(form, button) {
    return new URL(button?.getAttribute("formaction") || form.getAttribute("action") || location.href, document.baseURI).origin;
  }
  function sendForm(form, button, origin) {
    if (button?.disabled || goesTo(form, button) !== origin) return false;
    // True when the page was told to send. A page that sends by script cancels the event, sent or not.
    // The browser says nothing when another field of the form is empty or wrong and it does not send.
    let sent = false;
    const begins = (event) => { sent ||= event.target === form; };
    // After the page heard it. What the page sends by itself is its own; what the browser would send is looked at again.
    const leaves = (event) => {
      if (event.target !== form || event.defaultPrevented) return;
      const method = button?.getAttribute("formmethod") || form.getAttribute("method") || "get";
      // A form without "post" would write the secret in the address.
      if (method.toLowerCase() === "post" && goesTo(form, button) === origin) return;
      event.preventDefault();
      sent = false;
    };
    addEventListener("submit", begins, true);
    addEventListener("submit", leaves);
    HTMLFormElement.prototype.requestSubmit.call(form, button);
    removeEventListener("submit", begins, true);
    removeEventListener("submit", leaves);
    return sent;
  }
  /** All that is written on it, so "Entrar com Google" is another one. */
  const GOES_ON = /^(avançar|pr[oó]xim[oa]|continuar|entrar|acessar|fazer login|iniciar sess[aã]o|confirmar|verificar|next|continue|log ?in|sign ?in|confirm|verify)$/i;
  const asleep = (node) => node.disabled || node.getAttribute("aria-disabled") === "true";
  const written = (node) => (node.innerText || node.value || node.getAttribute("aria-label") || "").trim();
  const goesOn = (node) => !node.form && node.getClientRects().length > 0 && GOES_ON.test(written(node));
  const isAfter = (node, one) => Boolean(node.compareDocumentPosition(one) & Node.DOCUMENT_POSITION_FOLLOWING);
  /** With no form around the field: the one button that goes on, in the nearest part of the page that has any. */
  function keyOf(node) {
    for (let part = node.parentElement; part; part = part.parentElement) {
      const keys = [...part.querySelectorAll("button,[role=button],input[type=button],input[type=submit]")].filter((one) => isAfter(node, one) && goesOn(one));
      if (keys.length > 0) return keys.length === 1 ? keys[0] : undefined;
    }
  }
  const nap = () => new Promise((resolve) => setTimeout(resolve, 50));
  /** Many pages wake or draw their button only after they heard the field. */
  async function awake(find) {
    for (let n = 0; n < 20 && (!find() || asleep(find())); n++) await nap();
    return find();
  }
  /** `still`: whether that very field, in that form, may be sent. The page had time to change. */
  globalThis.brontesSend = async (node, origin, still) => {
    const { form } = node;
    const button = await awake(() => (form ? buttonOf(form) : keyOf(node)));
    if (!still() || node.form !== form) return false;
    if (form) return sendForm(form, button, origin);
    if (!button || asleep(button)) return false;
    // The page sends by its own script then, and that is its own.
    button.click();
    return true;
  };
})();
