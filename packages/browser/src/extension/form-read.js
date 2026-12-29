// One form, as facts: where it goes, and all that would leave with it.
(() => {
  if (globalThis.brontesForms) return;
  const { get, attr, baseOf, inSight, textOf, spoken, labelOf } = globalThis.brontesFormDom;
  const elementsOf = (form) => [...get(HTMLFormElement.prototype, "elements").call(form)];

  const [MOST_FIELDS, MOST_BUTTONS, MOST_CHOICES, MOST_TEXT] = [300, 50, 1_000, 100_000];
  const NOT_PLAIN = /password|one-time-code|(^|\s)(cc|transaction)-/i;
  const CODE = /one.?time|\b(otp|totp|2fa|mfa|pin)\b|two.?factor|(verification|security|authenticat\w*).{0,6}code|c[oó]digo.{0,4}(verifica|autentica|acesso|seguran|confirma)|passw(or)?d|passcode|\bsenha/i;
  const CARD = /card.?(num|no\b|holder|code|exp|cvv)|\bcc.?(num|exp|csc|cvv|name)|\b(cvv|cvc|csc)\d?\b|cart[aã]o.{0,4}(cr[eé]dito|d[eé]bito)|n[uú]mero.{0,4}cart[aã]o/i;

  const groupOf = (node) => textOf(node.closest("fieldset")?.querySelector("legend")) || attr(node.closest("[role=radiogroup]") ?? node, "aria-label");
  const isButton = (node) => ["submit", "image"].includes(node.type) && ["button", "input"].includes(node.localName);
  const leavesNothing = (node) => ["fieldset", "output", "object", "button"].includes(node.localName) || ["button", "reset"].includes(node.type);

  function secretOf(node) {
    if (node.type === "password") return "password";
    if (node.type === "file") return "file";
    if (NOT_PLAIN.test(attr(node, "autocomplete"))) return "secret";
    const words = [node.name, ...(node.type === "hidden" ? [] : [node.id, labelOf(node), spoken(node)])].join(" ").replace(/_/g, " ");
    return CODE.test(words) || CARD.test(words) ? "secret" : undefined;
  }
  const choice = (node, label) => ({ value: node.value, label });
  function choicesOf(node, type) {
    if (type.startsWith("select")) return [...node.options].filter((one) => !one.matches(":disabled")).map((one) => choice(one, one.label));
    return type === "checkbox" || type === "radio" ? [choice(node, labelOf(node))] : undefined;
  }
  function fieldOf(node, id) {
    const type = node.type === "select-one" ? "select" : node.type;
    const box = type === "checkbox" || type === "radio";
    // A box is often drawn by its label, with the real one out of sight.
    const seen = inSight(node) || (box && [...(node.labels ?? [])].some(inSight));
    const choices = choicesOf(node, type);
    return {
      id, name: node.name, label: type === "radio" ? groupOf(node) : labelOf(node), type: seen ? type : "hidden",
      autocomplete: attr(node, "autocomplete"),
      value: secretOf(node) || (box && !node.checked) ? "" : node.value,
      ...(choices && { choices }), must: Boolean(node.required), fixed: Boolean(node.readOnly),
      ...(node.maxLength > 0 && { most: node.maxLength }),
    };
  }
  function fieldsOf(nodes) {
    const fields = [];
    const groups = new Map();
    for (const node of nodes) {
      const field = fieldOf(node, String(fields.length + 1));
      const group = node.type === "radio" ? groups.get(node.name) : undefined;
      if (!group) {
        fields.push(field);
        if (node.type === "radio") groups.set(node.name, field);
        continue;
      }
      group.choices.push(...field.choices);
      group.must ||= field.must;
      if (field.type === "radio") group.type = "radio";
      if (node.checked) group.value = node.value;
    }
    return fields;
  }

  function address(text) {
    try { return new URL(text, baseOf()).href; } catch { return undefined; }
  }
  const methodOf = (text) => (["post", "dialog"].includes(text.toLowerCase()) ? text.toLowerCase() : "get");
  const encodingOf = (text) => (["multipart/form-data", "text/plain"].includes(text.toLowerCase()) ? text.toLowerCase() : "application/x-www-form-urlencoded");
  function buttonOf(node, i) {
    const own = (name, read) => (attr(node, name) ? read(attr(node, name)) : undefined);
    const [to, method, encoding] = [own("formaction", address), own("formmethod", methodOf), own("formenctype", encodingOf)];
    return {
      id: String(i + 1), name: node.name, value: node.value,
      label: node.localName === "input" && node.type === "submit" ? node.value || spoken(node) : textOf(node) || attr(node, "alt") || spoken(node),
      ...(to && { to }), ...(method && { method }), ...(encoding && { encoding }),
    };
  }

  function whyNot(parts, fields, buttons) {
    const secret = parts.map(secretOf).find(Boolean);
    if (secret) return secret;
    // What these add is not in any attribute that can be read here.
    if (parts.some((node) => node.localName.includes("-") || node.type === "select-multiple" || attr(node, "dirname"))) return "unreadable";
    const big = fields.length > MOST_FIELDS || buttons.length > MOST_BUTTONS
      || fields.some((field) => field.choices?.length > MOST_CHOICES || field.value.length > MOST_TEXT);
    return big ? "too_big" : undefined;
  }
  function read(form) {
    const nodes = elementsOf(form).filter((node) => !node.matches(":disabled") && !node.closest("datalist"));
    const parts = nodes.filter((node) => !isButton(node) && !leavesNothing(node));
    const fields = fieldsOf(parts.filter((node) => node.name && !node.localName.includes("-")));
    const keys = nodes.filter((node) => isButton(node) && inSight(node));
    const buttons = keys.map(buttonOf);
    const to = attr(form, "action") ? address(attr(form, "action")) : undefined;
    const refused = whyNot(parts, fields, buttons);
    const shown = refused === "too_big" ? { fields: [], buttons: [] } : { fields, buttons };
    const what = { ...(to && { to }), method: methodOf(attr(form, "method")), encoding: encodingOf(attr(form, "enctype")), ...shown, ...(refused && { refused }) };
    return { what, keys, more: [attr(form, "accept-charset"), refused && parts.map((node) => node.value)] };
  }
  globalThis.brontesFormRead = read;
})();
