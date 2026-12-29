// Who the page says is signed in.
(() => {
  if (globalThis.brontesForms) return;
  const { all, attr, bodyText, textOf } = globalThis.brontesFormDom;

  const PERSON = /account|profile|avatar|user.?(menu|name|info|nav|login)|current.?user|(signed|logged).?in|\bconta\b|perfil|usu[aá]rio/i;
  const AS = /(?:signed in|logged in|sign in|commenting|comment|posting|post|replying|reply|conectad[oa]|logad[oa]|comentando|comentar|publicando|publicar|respondendo|responder|enviando) (?:as|como):? +(.{2,80})$/i;
  const HELLO = /^(?:ol[aá]|oi|hello|hi|welcome|bem-?vind[oa])\b.{2,80}$/i;
  const NAMED = ["id", "class", "title", "aria-label", "data-testid"];
  const TELLS = [...NAMED, "alt", "src", "href", "content", "aria-current", "aria-checked", "aria-selected", "aria-pressed"];
  /** Without what only counts or tells the time. A new message is not another person. */
  const lines = (text) => text.split("\n").map((line) => line.trim()).filter((line) => line && !/^[\d\s:.,+%/-]+$/.test(line));
  /** All that may say who is signed in, and the name, if there is exactly one that says so in clear. */
  function person() {
    const near = all(NAMED.map((name) => `[${name}]`).join(","))
      .filter((node) => !(node instanceof HTMLFormElement) && PERSON.test(NAMED.map((name) => attr(node, name)).join(" ")));
    const metas = all("meta[name]").filter((node) => /user.?(login|name|id)|current.?user/i.test(attr(node, "name")));
    const page = lines(bodyText());
    // One that has the whole page in it says nothing by its text.
    const small = near.filter((node) => (node.innerText ?? "").length <= 300);
    const inside = small.flatMap((node) => [...node.querySelectorAll("*")]);
    const marks = [...new Set([...metas, ...near, ...inside])].slice(0, 2_000).map((node) => TELLS.map((name) => attr(node, name)));
    const active = inside.filter((node) => ["aria-current", "aria-checked", "aria-selected"].some((name) => ["true", "page"].includes(attr(node, name)))).map(textOf);
    const told = (texts) => texts.map((text) => AS.exec(text.trim())?.[1]);
    const clear = [
      ...metas.filter((node) => /login|name/i.test(attr(node, "name"))).map((node) => attr(node, "content")),
      ...active, ...told(small.map((node) => node.innerText ?? "")),
    ];
    // A line may have more in it than the name. One that begins with a name that is known says nothing new.
    const rest = told(page).filter((name) => !clear.some((one) => one && name?.startsWith(one.trim())));
    const names = new Set([...clear, ...rest].map((name) => name?.trim()).filter(Boolean));
    const seal = [marks, small.flatMap((node) => lines(node.innerText ?? "")), all("header,nav,[role=banner]").flatMap((node) => lines(node.innerText)), page.filter((line) => AS.test(line) || HELLO.test(line))];
    return { account: names.size === 1 ? [...names][0] : undefined, seal };
  }
  globalThis.brontesFormPerson = person;
})();
