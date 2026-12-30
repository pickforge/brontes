// Sends the field that was just filled, for `fill-page.js`: its form, or with no form the button that goes on.
(() => {
  if (globalThis.brontesSend) return;
  function buttonOf(form) {
    return [...form.elements].find((node) => ["submit", "image"].includes(node.type) && node.getClientRects().length > 0);
  }
  function goesTo(form, button) {
    return new URL(button?.getAttribute("formaction") || form.getAttribute("action") || location.href, document.baseURI).origin;
  }
  /** One that is there and empty is a "get", also in a form that says "post". */
  const isPost = (form, button) => (button?.getAttribute("formmethod") ?? form.getAttribute("method") ?? "").toLowerCase() === "post";
  function sendForm(form, button, origin) {
    if (goesTo(form, button) !== origin) return false;
    // True when the page was told to send. A page that sends by script cancels the event, sent or not.
    // The browser says nothing when another field of the form is empty or wrong and it does not send.
    let sent = false;
    const begins = (event) => { sent ||= event.target === form; };
    // After the page heard it. What the page sends by itself is its own; what the browser would send is looked at again.
    const leaves = (event) => {
      if (event.target !== form || event.defaultPrevented) return;
      // A form without "post" would write the secret in the address.
      if (isPost(form, button) && goesTo(form, button) === origin) return;
      event.preventDefault();
      sent = false;
    };
    // A page may keep the event from going up to where it is looked at.
    const stops = (event) => { if (event.cancelBubble) leaves(event); };
    addEventListener("submit", begins, true);
    addEventListener("submit", leaves);
    form.addEventListener("submit", stops);
    HTMLFormElement.prototype.requestSubmit.call(form, button);
    removeEventListener("submit", begins, true);
    removeEventListener("submit", leaves);
    form.removeEventListener("submit", stops);
    return sent;
  }
  /** All that is written on it, so "Entrar com Google" is another one. In English and Portuguese. */
  const GOES_ON = /^(avan[cç]ar|pr[oó]xim[oa]|continuar|entrar|acessar|fazer login|iniciar sess[aã]o|next|continue|log[- ]?in|sign[- ]?in)$/i;
  const written = (node) => ((node.localName === "input" ? node.value : node.innerText) || node.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
  const PLACES = "dialog,[role=dialog],[role=alertdialog],[aria-modal=true],header,nav,footer,aside,form";
  /** The part of the page that a thing is in. What floats over the page, such as a notice, is one too. */
  function placeOf(node) {
    let place = node.parentElement;
    while (place && !place.matches(PLACES) && getComputedStyle(place).position !== "fixed") place = place.parentElement;
    return place;
  }
  /** Pixels between the field and its button. "Continue" further away is about something else. */
  const [DOWN, ASIDE] = [400, 200];
  /** Under the field or beside it, never above. */
  function isNear(node, one) {
    const [field, key] = [node.getBoundingClientRect(), one.getBoundingClientRect()];
    const aside = Math.max(key.left - field.right, field.left - key.right);
    return key.bottom > field.top && key.top - field.bottom < DOWN && aside < ASIDE;
  }
  const isShown = (node) => node.getClientRects().length > 0 && node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  /** A button may send a form that it is not in. */
  const isBeside = (node, one) => !one.form && isNear(node, one) && placeOf(one) === placeOf(node);
  const goesOn = (node, one) => GOES_ON.test(written(one)) && isShown(one) && isBeside(node, one);
  /** With no form around the field: the one button that goes on, in the nearest part that has any. The whole page is no such part. */
  function keyOf(node) {
    for (let part = node.parentElement; part && part !== document.body; part = part.parentElement) {
      const keys = [...part.querySelectorAll("button,[role=button],input[type=button],input[type=submit]")].filter((one) => goesOn(node, one));
      if (keys.length > 0) return keys.length === 1 ? keys[0] : undefined;
    }
  }
  function press(node, last) {
    const key = keyOf(node);
    if (!key || key.disabled || key.getAttribute("aria-disabled") === "true") return last ? false : undefined;
    // The page sends by its own script then, and that is its own.
    key.click();
    return true;
  }
  /** Whether it was sent, or nothing while its button is not there or still asleep. `last`: it is not asked again. */
  globalThis.brontesSend = (node, origin, last) => {
    const { form } = node;
    if (!form) return press(node, last);
    const button = buttonOf(form);
    if (!last && (!button || button.disabled)) return undefined;
    return !button?.disabled && sendForm(form, button, origin);
  };
})();
