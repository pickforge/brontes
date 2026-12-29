// The seals of the forms, and the sending. They end with the document.
(() => {
  if (globalThis.brontesForms) return;
  const { get, all, root } = globalThis.brontesFormDom;
  const [read, person, MOST_FORMS] = [globalThis.brontesFormRead, globalThis.brontesFormPerson, 50];

  /** Every seal that was given, with all that it stands for. */
  let seals = [];
  /** `turn` changes when a person takes control, and no older seal fits then. */
  const stateOf = (form, { what, more }, who, turn) => ({ form, turn, text: JSON.stringify([what, more, who.seal]) });
  const same = (one, two) => one.form === two.form && one.turn === two.turn && one.text === two.text;
  function sealFor(state) {
    const known = seals.find((one) => same(one, state));
    if (known) return known.id;
    const id = crypto.randomUUID();
    seals.push({ ...state, id });
    return id;
  }
  const here = (origin) => location.protocol === "https:" && self.origin === origin && location.origin === origin;
  const loading = () => get(Document.prototype, "readyState").call(document) === "loading";

  function look(origin, turn) {
    if (!here(origin)) return { answer: "wrong_site" };
    if (loading()) return { answer: "busy" };
    const who = person();
    const forms = all("form").slice(0, MOST_FORMS).map((form) => {
      const it = read(form);
      return { id: sealFor(stateOf(form, it, who, turn)), ...it.what };
    });
    return { answer: "seen", ...(who.account && { account: who.account }), forms };
  }

  /** The name and value of each one that leaves, or nothing when what was given does not fit the form. */
  function entriesOf({ fields, buttons }, { button, values }) {
    const given = new Map(values.map((one) => [one.field, one.value]));
    const key = buttons.find((one) => one.id === button);
    if (given.size !== values.length || [...given.keys()].some((id) => !fields.some((field) => field.id === id))) return undefined;
    if (button === undefined ? buttons.length > 0 : !key) return undefined;
    const leaving = fields.filter((field) => given.has(field.id));
    if (!leaving.every((field) => fits(field, given.get(field.id)))) return undefined;
    const entries = leaving.map((field) => [field.name, given.get(field.id), field]);
    // A box that is not ticked is not sent. That is how the web says "no".
    return { key, entries: entries.filter(([, value, field]) => value !== "" || !field.choices || field.type === "select") };
  }
  function fits({ type, choices, value: now, fixed, most }, value) {
    // Nobody sees a hidden one, so it leaves as the page has it.
    if (type === "hidden" || fixed) return value === now;
    if (choices) return value === "" || choices.some((one) => one.value === value);
    return (type === "textarea" || !/[\r\n]/.test(value)) && !(most && value.length > most);
  }
  function whyNotTo(origin, to, method) {
    if (!to) return "script";
    const url = new URL(to);
    if (url.origin !== origin || url.username || url.password) return "other_site";
    return method === "post" ? undefined : "not_post";
  }
  function leave({ to, encoding, charset, entries }) {
    // A form of our own, where no script of the page can reach. The one of the page is not touched and hears nothing.
    const form = document.createElement("form");
    for (const [name, value] of Object.entries({ action: to, method: "post", enctype: encoding, "accept-charset": charset })) form.setAttribute(name, value);
    // All at once: after it, a field called "append" or "submit" takes the place of the real one.
    form.append(...entries.map(([name, value]) => {
      const input = document.createElement("input");
      Object.assign(input, { type: "hidden", name, value });
      return input;
    }));
    const host = document.createElement("div");
    host.attachShadow({ mode: "closed" }).append(form);
    root.append(host);
    globalThis.brontesQuiet();
    seals = [];
    HTMLFormElement.prototype.submit.call(form);
    host.remove();
  }
  /** What would leave, or why nothing may. */
  function prepare(origin, { what, keys, more: [charset] }, given) {
    const { key, entries } = entriesOf(what, given) ?? {};
    const [to, method] = [key?.to ?? what.to, key?.method ?? what.method];
    const why = what.refused ?? (entries ? whyNotTo(origin, to, method) : "values");
    if (why) return { why };
    if (key) entries.push(...pressed(key, keys[Number(key.id) - 1]));
    return { to: to.replace(/#.*/s, ""), encoding: key?.encoding ?? what.encoding, charset, entries };
  }
  function pressed({ name, value }, node) {
    // A picture sends where it was pressed. From a keyboard that is 0,0.
    if (node.type === "image") return ["x", "y"].map((axis) => [name ? `${name}.${axis}` : axis, "0"]);
    return name ? [[name, value]] : [];
  }
  function check(origin, turn, seal, given) {
    if (!here(origin)) return { answer: "wrong_site" };
    const known = seals.find((one) => one.id === seal);
    if (!known || !get(Node.prototype, "isConnected").call(known.form) || !globalThis.brontesQuiet) return { answer: "changed" };
    const it = read(known.form);
    if (!same(known, stateOf(known.form, it, person(), turn))) return { answer: "changed" };
    const { why, ...ready } = prepare(origin, it, given);
    if (why) return { answer: "refused", why };
    return { answer: "fits", ...ready };
  }
  /** Where it would go. Nothing leaves. */
  function plan(...args) {
    const { answer, why, to } = check(...args);
    return { answer, ...(why && { why }), ...(to && { to }) };
  }
  /** All in one step, with nothing to wait for, so no script of the page runs between the look at the seal and the sending. */
  function send(origin, turn, seal, given, to) {
    const { answer, why, ...ready } = check(origin, turn, seal, given);
    if (answer !== "fits") return { answer, ...(why && { why }) };
    if (ready.to !== to) return { answer: "changed" };
    leave(ready);
    return { answer: "left" };
  }
  globalThis.brontesForms = { look, plan, send };
})();
