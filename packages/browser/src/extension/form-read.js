// One form, as facts: where it goes, and all that would leave with it.
(() => {
  if (globalThis.brontesForms) return;
  const { get, all, attr, baseOf, inSight, textOf, spoken, labelOf } = globalThis.brontesFormDom;
  const elementsOf = (form) => [...get(HTMLFormElement.prototype, "elements").call(form)];

  const [MOST_FIELDS, MOST_BUTTONS, MOST_CHOICES, MOST_TEXT] = [300, 50, 1_000, 100_000];
  const NOT_PLAIN = /password|one-time-code|(^|\s)(cc|transaction)-/i;
  const CODE = /one.?time|\b(otp|totp|2fa|mfa|pin)\b|two.?factor|(verification|security|authenticat\w*).{0,6}code|c[oó]digo.{0,4}(verifica|autentica|acesso|seguran|confirma)|passw(or)?d|passcode|\bsenha/i;
  const CARD = /card.?(num|no\b|holder|code|exp|cvv)|\bcc.?(num|exp|csc|cvv|name)|\b(cvv|cvc|csc)\d?\b|cart[aã]o.{0,4}(cr[eé]dito|d[eé]bito)|n[uú]mero.{0,4}cart[aã]o/i;

  const groupOf = (node) => textOf(node.closest("fieldset")?.querySelector("legend")) || attr(node.closest("[role=radiogroup]") ?? node, "aria-label");
  const isButton = (node) => node.type === "submit" && ["button", "input"].includes(node.localName);
  const isBox = (node) => node.type === "checkbox" || node.type === "radio";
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
    return isBox(node) ? [choice(node, labelOf(node))] : undefined;
  }
  function fieldOf(node, id) {
    const type = node.type === "select-one" ? "select" : node.type;
    const box = isBox(node);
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
  /** One more choice of the same group. */
  function join(group, field, node) {
    group.choices.push(...field.choices);
    group.must ||= field.must;
    if (field.type === "radio") group.type = "radio";
    if (node.checked) group.value = field.value;
  }
  function fieldsOf(nodes) {
    const fields = [];
    /** What is not ticked is not sent. An empty list is, also a hidden one, and only the node tells them apart. */
    const boxes = [];
    const groups = new Map();
    for (const node of nodes) {
      const field = fieldOf(node, String(fields.length + 1));
      const group = node.type === "radio" ? groups.get(node.name) : undefined;
      if (group) {
        join(group, field, node);
        continue;
      }
      fields.push(field);
      if (isBox(node)) boxes.push(field.id);
      if (node.type === "radio") groups.set(node.name, field);
    }
    return { fields, boxes };
  }

  function address(text) {
    try { return new URL(text, baseOf()).href; } catch { return undefined; }
  }
  const methodOf = (text) => (["post", "dialog"].includes(text.toLowerCase()) ? text.toLowerCase() : "get");
  const encodingOf = (text) => (["multipart/form-data", "text/plain"].includes(text.toLowerCase()) ? text.toLowerCase() : "application/x-www-form-urlencoded");
  function buttonOf(node, i) {
    // One that is there and empty is its own too. For an address that is the one of the document, and not of the form.
    const own = (name, read) => (node.hasAttribute(name) ? read(attr(node, name)) : undefined);
    const [to, method, encoding] = [own("formaction", (text) => address(text.trim() || get(Document.prototype, "URL").call(document))), own("formmethod", methodOf), own("formenctype", encodingOf)];
    return {
      id: String(i + 1), name: node.name, value: node.value,
      label: node.localName === "input" && node.type === "submit" ? node.value || spoken(node) : textOf(node) || attr(node, "alt") || spoken(node),
      ...(to && { to }), ...(method && { method }), ...(encoding && { encoding }),
    };
  }

  /** The list of a form leaves these out. They send where they were pressed, as two values, which a button here cannot say. */
  const hasPicture = (form) => all("input[type=image]").some((node) => node.form === form && !node.matches(":disabled") && inSight(node));
  function whyNot(form, parts, fields, buttons) {
    const secret = parts.map(secretOf).find(Boolean);
    if (secret) return secret;
    // What these add is not in any attribute that can be read here.
    if (hasPicture(form) || parts.some((node) => node.localName.includes("-") || node.type === "select-multiple" || attr(node, "dirname"))) return "unreadable";
    const big = fields.length > MOST_FIELDS || buttons.length > MOST_BUTTONS
      || fields.some((field) => field.choices?.length > MOST_CHOICES || field.value.length > MOST_TEXT);
    return big ? "too_big" : undefined;
  }
  function read(form) {
    const nodes = elementsOf(form).filter((node) => !node.matches(":disabled") && !node.closest("datalist"));
    const parts = nodes.filter((node) => !isButton(node) && !leavesNothing(node));
    const { fields, boxes } = fieldsOf(parts.filter((node) => node.name && !node.localName.includes("-")));
    const buttons = nodes.filter((node) => isButton(node) && inSight(node)).map(buttonOf);
    const to = attr(form, "action") ? address(attr(form, "action")) : undefined;
    const refused = whyNot(form, parts, fields, buttons);
    const shown = refused === "too_big" ? { fields: [], buttons: [] } : { fields, buttons };
    const what = { ...(to && { to }), method: methodOf(attr(form, "method")), encoding: encodingOf(attr(form, "enctype")), ...shown, ...(refused && { refused }) };
    return { what, boxes, more: [attr(form, "accept-charset"), refused && parts.map((node) => node.value)] };
  }
  globalThis.brontesFormRead = read;
})();
