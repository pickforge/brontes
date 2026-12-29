// What ends a form, and where it goes, read as HTML does.
(() => {
  if (globalThis.brontesForms) return;
  const { get, all, attr, baseOf, inSight, textOf, spoken } = globalThis.brontesFormDom;

  const isButton = (node) => node.type === "submit" && ["button", "input"].includes(node.localName);
  function address(text) {
    try { return new URL(text, baseOf()).href; } catch { return undefined; }
  }
  const methodOf = (text) => (["post", "dialog"].includes(text.toLowerCase()) ? text.toLowerCase() : "get");
  const encodingOf = (text) => (["multipart/form-data", "text/plain"].includes(text.toLowerCase()) ? text.toLowerCase() : "application/x-www-form-urlencoded");
  const goesTo = (text) => address(text.trim() || get(Document.prototype, "URL").call(document));
  const isLost = (node) => isButton(node) && node.hasAttribute("formaction") && !goesTo(attr(node, "formaction"));
  function buttonOf(node, i) {
    // One that is there and empty is its own too. For an address that is the one of the document, and not of the form.
    const own = (name, read) => (node.hasAttribute(name) ? read(attr(node, name)) : undefined);
    const [to, method, encoding] = [own("formaction", goesTo), own("formmethod", methodOf), own("formenctype", encodingOf)];
    return {
      id: String(i + 1), name: node.name, value: node.value,
      label: node.localName === "input" && node.type === "submit" ? node.value || spoken(node) : textOf(node) || attr(node, "alt") || spoken(node),
      ...(to && { to }), ...(method && { method }), ...(encoding && { encoding }),
    };
  }
  /** The list of a form leaves these out. They send where they were pressed, as two values, which a button here cannot say. */
  const hasPicture = (form) => all("input[type=image]").some((node) => node.form === form && !node.matches(":disabled") && inSight(node));
  globalThis.brontesFormButton = { isButton, isLost, hasPicture, buttonOf, address, methodOf, encodingOf };
})();
