// Injected before the other form files, into the isolated world of the top document. The page cannot reach it.
(() => {
  if (globalThis.brontesForms) return;
  // A field called "elements" or a form called "querySelectorAll" takes the place of the real one, here too. These do not.
  const get = (proto, name) => Object.getOwnPropertyDescriptor(proto, name).get;
  const all = (selector) => [...Document.prototype.querySelectorAll.call(document, selector)];
  /** A picture called "createElement" does the same to the document. */
  const make = (name) => Document.prototype.createElement.call(document, name);
  const attr = (node, name) => Element.prototype.getAttribute.call(node, name) ?? "";
  const root = get(Document.prototype, "documentElement").call(document);
  const bodyText = () => get(Document.prototype, "body").call(document)?.innerText ?? "";
  const baseOf = () => get(Node.prototype, "baseURI").call(document);

  function inSight(node) {
    if (!node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    const { right, bottom, width, height } = node.getBoundingClientRect();
    return width > 1 && height > 1 && right + scrollX > 0 && bottom + scrollY > 0;
  }
  /** What a person reads there, without the choices of a list that is inside. */
  function textOf(node) {
    if (!node) return "";
    const words = [];
    const walk = Document.prototype.createTreeWalker.call(document, node, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) {
      const around = walk.currentNode.parentElement;
      if (!around.closest("select,textarea,script,style") && around.checkVisibility({ checkVisibilityCSS: true })) words.push(walk.currentNode.data);
    }
    return words.join(" ").replace(/\s+/g, " ").trim();
  }
  const spoken = (node) => attr(node, "aria-label") || attr(node, "placeholder") || attr(node, "title");
  const labelOf = (node) => textOf(node.labels?.[0]) || spoken(node);
  globalThis.brontesFormDom = { get, all, make, attr, root, bodyText, baseOf, inSight, textOf, spoken, labelOf };
})();
