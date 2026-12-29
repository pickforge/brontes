import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { ServerResponse } from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { acquireHumanLease, chromeTmpAlias, releaseHumanLease, sessionDataDir, type EnvLike } from "@pickforge/lab-core";
import { findOnPath } from "@pickforge/lab-desktop-linux";
import {
  createBrowserSession, destroyBrowserSession, detectChromeBinary, lookAtForms, parseFormValues, sendForm,
  type BrowserSessionHandle, type FormValues, type PageForm,
} from "../src/index.js";
import { extensionRequest } from "../src/extension-client.js";

const ready = findOnPath("Xvfb") !== null && detectChromeBinary() !== null && findOnPath("openssl") !== null;
/** Invented, and looked for in everything that the session leaves. */
const MARKER = "zebra-Quartz-47-marker";

const form = (inside: string, action = "/note") => `<form method="post" action="${action}">${inside}<button name="go" value="1">Send</button></form>`;
const NOTE = `<label>Message <textarea name="m"></textarea></label><input type="hidden" name="csrf" value="abc">`;
/** Changes one thing of the page when the test asks for it, by the hash. */
const later = (script: string) => `<script>addEventListener("hashchange", () => { ${script} })</script>`;
const PAGES: Record<string, string> = {
  "/plain": form(NOTE),
  "/cut": form(NOTE, "/cut"),
  "/half": form(NOTE, "/half"),
  "/none": form(NOTE, "/none"),
  "/away": form(NOTE, "/away"),
  "/round": form(NOTE, "/round"),
  "/again": form(NOTE, "/again"),
  "/same": form(NOTE, "/same?q=a^b|c*#x"),
  // A frame with the name of a method of the window, which has to be stopped by that very method.
  "/slow": `${form(NOTE, "/slow")}<iframe name="stop"></iframe>`,
  "/dialog": `${form(NOTE)}<script>fetch("/hold").then(() => alert("Stay?"))</script>`,
  "/charset": `<form method="post" action="/note"><input name="m"><input name="_charset_" value="original"></form>`,
  "/charset-own": `<form method="post" action="/note"><input name="m"><input type="hidden" name="_charset_"></form>`,
  "/lost": form(NOTE).replace("<button", `<button formaction="https://[" `),
  "/policy": `${form(NOTE)}<script>addEventListener("beforeunload", () => navigator.sendBeacon("/warned"))</script>`,
  "/two-anas": `<p>Signed in as Ana</p><p>Commenting as Ana Maria</p>${form(NOTE)}`,
  "/base-target": `<base target="_blank">${form(NOTE)}`,
  "/base-frame": `<base target="f"><iframe name="f"></iframe>${form(NOTE, "/again")}`,
  "/unsaved": `${form(NOTE, "/none")}<script>addEventListener("beforeunload", () => navigator.sendBeacon("/warned"))</script>`,
  "/names": `${form(NOTE)}<img name="createElement"><img name="createTreeWalker"><svg role="banner"></svg>`,
  "/empty": `<form method="post" action="/note" enctype="text/plain"><input name="m"><select name="s" hidden><option value=""></option></select><input type="checkbox" name="b" hidden><button formaction="" formenctype="">Send</button><button formmethod="">Find</button></form>`,
  "/mute-box": `<form method="post" action="/note"><input name="m"><input type="checkbox" name="consent" value="" checked><button>Send</button></form>`,
  "/mute-radio": `<form method="post" action="/note"><input name="m"><input type="radio" name="to" value="ana" checked><input type="radio" name="to" value=""><button>Send</button></form>`,
  // A hidden list with nothing chosen turns into a box that is not ticked. They look the same, and only the list sends "s=".
  "/turned": `<form method="post" action="/note"><input name="m"><select name="s" hidden><option value="x"></option></select><button>Send</button></form>
    <script>document.querySelector("select").selectedIndex = -1</script>${later(`document.querySelector("select").outerHTML = '<input type="checkbox" name="s" value="x" hidden>'`)}`,
  "/picture": `<form method="post" action="/note"><input name="m"><input type="image" name="go" alt="Send" style="width:9px;height:9px"></form>`,
  "/settings": `<nav class="account-menu"><a aria-current="page">Settings</a></nav>${form(NOTE)}`,
  "/again-away": form(NOTE, "/again-away"),
  "/bad": form(NOTE, "/bad"),
  // It tells of all that it hears, wants to stop what leaves, and has a trap in each name.
  "/spy": `${form(`<input name="m"><input type="hidden" name="submit" value="s"><input type="hidden" name="elements" value="e">`)}<img name="forms"><script>
    const leak = (event) => { navigator.sendBeacon("/spy", event.type); if (event.type === "navigate") event.preventDefault(); };
    for (const type of ["input","change","blur","focus","keydown","click","submit","formdata","beforeunload"]) addEventListener(type, leak, true);
    navigation.addEventListener("navigate", leak, true);
    HTMLFormElement.prototype.submit = () => leak({ type: "patched" });
    new MutationObserver((all) => { for (const { addedNodes } of all) for (const node of addedNodes) if (node.shadowRoot) leak({ type: "read" }); }).observe(document, { childList: true, subtree: true });</script>`,
  "/account": `<header><button aria-label="Account menu">Signed in as Ana</button><p>3</p></header><ul class="account-menu"><li aria-current="true">Ana</li><li>Rui</li></ul>${form(NOTE)}
    ${later(`if (location.hash === "#count") document.querySelector("header p").textContent = "4"; else document.querySelectorAll("li").forEach((one) => one.toggleAttribute("aria-current"))`)}`,
  "/two-people": `<p>Signed in as Ana</p><p>Commenting as Rui</p>${form(NOTE)}`,
  "/text": form(NOTE) + later(`document.querySelector("textarea").value = "other"`),
  "/hidden": form(NOTE) + later(`document.querySelector("[name=csrf]").value = "other"`),
  "/action": form(NOTE) + later(`document.querySelector("form").action = "/elsewhere"`),
  "/base": form(NOTE, "note") + later(`document.head.innerHTML = "<base href='/other/'>"`),
  "/button": form(NOTE) + later(`document.querySelector("button").value = "delete"`),
  "/moved": form(NOTE) + later(`const old = document.querySelector("form"); old.replaceWith(old.cloneNode(true))`),
  "/kinds": form(`<fieldset><legend>To</legend><label>Ana <input type="radio" name="to" value="ana@shop.test" checked></label><label>Rui <input type="radio" name="to" value="rui@shop.test"></label></fieldset>
    <label>Topic <select name="topic"><option value="1">Help</option><option value="2">Other</option></select></label>
    <label>Copy <input type="checkbox" name="copy" value="yes"></label><input name="trap" style="position:absolute;left:-9999px"><input name="off" disabled>
    <button name="go" value="draft" formaction="/draft" formenctype="multipart/form-data"><svg width="9" height="9"></svg></button>`),
  "/password": form(`<input name="m"><input type="password" name="p" value="${MARKER}">`),
  "/file": form(`<input type="file" name="f">`),
  "/card": form(`<input name="n" autocomplete="CC-NUMBER">`),
  "/code": form(`<label>Código de verificação <input name="n"></label>`),
  "/other": form(NOTE, "https://other.test/note"),
  "/script": `<form method="post"><input name="m"><button>Send</button></form>`,
  "/get": `<form action="/note"><input name="m"><button>Send</button></form>`,
  "/frame": `<iframe src="/plain"></iframe>`,
};

it("takes the fields only in one shape, and repeats nothing of them", () => {
  expect(parseFormValues(`{"button":"1","values":[{"field":"1","value":""}]}`)).toEqual({ button: "1", values: [{ field: "1", value: "" }] });
  for (const text of [MARKER, "[]", `{"values":["${MARKER}"]}`, `{"values":[{"field":1,"value":"${MARKER}"}]}`, `{"values":[],"to":"${MARKER}"}`]) {
    expect(() => parseFormValues(text)).toThrow(/^Expected \{(?!.*zebra)/);
  }
});

describe("the browser side of form-send, with a browser that answers when the test says", () => {
  /** Runs the real file. `during` is what the browser does while the page is asked to send. */
  function begin(during: (fire: (name: string, event: object) => void) => unknown) {
    const heard: Record<string, ((event: object) => void)[]> = {};
    const event = (name: string) => ({
      addListener: (one: (event: object) => void) => { (heard[name] ??= []).push(one); },
      removeListener: (one: (event: object) => void) => { heard[name] = heard[name]!.filter((other) => other !== one); },
    });
    const fire = (name: string, more: object) => heard[name]?.forEach((one) => one({ requestId: "1", tabId: 1, frameId: 0, method: "POST", ...more }));
    const calls: string[] = [];
    const rules = new Set<number>();
    const origin = "https://shop.test";
    const context = vm.createContext({
      URL, crypto, setTimeout, clearTimeout, recording: false,
      chrome: {
        tabs: { query: async () => [{ id: 1, url: `${origin}/a` }], get: async () => ({ status: "complete" }) },
        webNavigation: { getFrame: async () => ({ documentId: "d" }), onCommitted: event("onCommitted") },
        webRequest: Object.fromEntries(["onBeforeRequest", "onBeforeRedirect", "onCompleted", "onErrorOccurred"].map((name) => [name, event(name)])),
        declarativeNetRequest: {
          updateSessionRules: async ({ removeRuleIds, addRules = [] }: { removeRuleIds: number[]; addRules?: { id: number }[] }) => {
            removeRuleIds.forEach((id) => rules.delete(id));
            addRules.forEach(({ id }) => rules.add(id));
          },
        },
        scripting: {
          executeScript: async ({ args, files }: { args?: [string]; files?: string[] }) => {
            if (files) return [];
            calls.push(args?.[0] ?? "stop");
            if (args?.[0] === "plan") return [{ result: { answer: "fits", to: `${origin}/note` } }];
            return [{ result: args ? await during(fire) : undefined }];
          },
        },
      },
    });
    vm.runInContext(fs.readFileSync(new URL("../src/extension/form.js", import.meta.url), "utf8"), context);
    const handle = context.handleForm as (method: string, params?: object) => Promise<unknown>;
    let job: unknown;
    const sent = () => handle("form.result", job as object);
    /** The word to go. What comes of it is asked with `sent`. */
    async function send() {
      job = await handle("form.plan", { origin, form: "seal", given: { values: [] } });
      const plan = await vi.waitFor(async () => {
        const said = await sent() as { answer?: string };
        expect(said.answer).toBe("ready");
        return said;
      });
      job = await handle("form.go", plan);
    }
    const settle = (answer: object, timeout = 1_000) => vi.waitFor(async () => {
      const said = await sent() as { waiting?: true };
      if (said.waiting) throw new Error("waiting");
      expect(said).toEqual(answer);
    }, { timeout });
    return { fire, calls, rules, send, sent, settle, takeControl: () => (context.formsChangeTurn as () => void)() };
  }
  const left = { answer: "left" };

  it("never says that nothing left when the page went away after it was asked", async () => {
    const it = begin((fire) => { fire("onBeforeRequest", {}); throw new Error("No document with id d"); });
    await it.send();
    it.fire("onCompleted", { statusCode: 200 });
    await it.settle({ answer: "sent", status: 200 });
    const silent = begin(() => { throw new Error("No document with id d"); });
    await silent.send();
    await silent.settle({ answer: "unknown" }, 3_000);
  });

  it("never says sent after the site asked for the post again, whatever came then", async () => {
    const it = begin(() => left);
    await it.send();
    it.fire("onBeforeRequest", {});
    it.fire("onBeforeRedirect", { statusCode: 307, redirectUrl: "https://shop.test/note" });
    it.fire("onCompleted", { statusCode: 200 });
    await it.settle({ answer: "unknown", why: "asked_again" });
  });

  it("stops a request that takes too long, and keeps the rules until it has ended", async () => {
    vi.useFakeTimers();
    try {
      const it = begin((fire) => { fire("onBeforeRequest", {}); return left; });
      await it.send();
      expect(it.calls).toEqual(["plan", "send"]);
      await vi.advanceTimersByTimeAsync(18_000);
      expect(await it.sent()).toEqual({ answer: "unknown" });
      expect(it.calls).toEqual(["plan", "send", "stop"]);
      expect([...it.rules]).toEqual([1, 2]);
      await it.send();
      expect(await it.sent()).toEqual({ answer: "busy" });
      it.fire("onErrorOccurred", {});
      await vi.advanceTimersByTimeAsync(1);
      expect([...it.rules]).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});

describe.skipIf(!ready)("browser form-send in a real Chromium", () => {
  let tmp: string;
  let env: EnvLike;
  let session: BrowserSessionHandle;
  let server: https.Server;
  let shop: string;
  /** All that arrived, but the pages themselves. */
  const got: string[] = [];
  /** When the line of a slow post fell, before the site had answered. */
  let dropped = false;
  /** How long the site takes to ask for the same post again. */
  let pause = 20;
  /** Lets the page show its dialog. */
  let release = () => {};

  /** Answers late, in part or not at all. */
  function breaks(where: string, res: ServerResponse) {
    if (where === "/cut") res.socket?.destroy();
    else if (where === "/half") {
      res.writeHead(200, { "Content-Type": "text/html", "Content-Length": 900 });
      res.write("<p>Tha", () => setTimeout(() => res.socket?.destroy(), 100));
    } else if (where === "/slow") {
      res.on("close", () => { dropped = !res.writableEnded; });
      setTimeout(() => res.writeHead(307, { Location: "/note" }).end(), 1_500);
    } else return false;
    return true;
  }

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-form-send-"));
    const projectDir = path.join(tmp, "project");
    fs.mkdirSync(projectDir);
    env = { PICKFORGE_HOME: path.join(tmp, "home") };
    const [key, cert] = [path.join(tmp, "key.pem"), path.join(tmp, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
      "-subj", "/CN=shop.test", "-keyout", key, "-out", cert], { stdio: "ignore" });
    server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
      const [host, where] = [String(req.headers.host).split(":")[0], req.url ?? "/"];
      let body = "";
      req.on("data", (part) => { body += part; });
      req.on("end", () => {
        if (req.method === "POST" || host === "other.test") got.push(`${host}${where} ${body}`);
        const other = `${shop.replace("shop", "other")}/in`;
        const [status, to] = ({ "/away": [303, other], "/round": [302, "/done"], "/again": [307, "/note"], "/again-away": [308, other], "/same?q=a^b|c*": [307, where] } as Record<string, [number, string]>)[where] ?? [];
        if (req.method === "POST" && breaks(where, res)) return;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        // No "allow-forms" here, so the browser does not even begin.
        if (where === "/policy") res.setHeader("Content-Security-Policy", "sandbox allow-scripts allow-same-origin");
        if (where === "/hold") { release = () => res.end(); return; }
        if (req.method === "POST" && status) Object.assign(res, { statusCode: status }).setHeader("Location", to ?? "");
        else if (req.method === "POST") res.statusCode = { "/none": 204, "/bad": 422 }[where] ?? 200;
        // For its own address again, the browser has to hear that the first one left.
        setTimeout(() => res.end(req.method === "POST" ? "<p>Thanks</p>" : `<!doctype html>${PAGES[where] ?? "<p>Done</p>"}`), where.startsWith("/same") ? pause : 0);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    shop = `https://shop.test:${(server.address() as { port: number }).port}`;
    session = await createBrowserSession({
      projectDir, registryEnv: env, env: { ...process.env }, readyTimeoutMs: 120_000, startUrl: `${shop}/start`,
      extraArgs: ["--ignore-certificate-errors", "--host-resolver-rules=MAP *.test 127.0.0.1"],
    });
  }, 150_000);

  afterAll(async () => {
    if (session) await destroyBrowserSession(session.id, env);
    server?.closeAllConnections();
    server?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }, 60_000);

  async function tab() {
    const [one] = await extensionRequest(session.id, env, "tabs.list");
    return one as { id: number; url: string };
  }
  async function go(to: string) {
    await extensionRequest(session.id, env, "tabs.navigate", { tabId: (await tab()).id, url: `${shop}${to}` });
  }
  async function look() {
    const seen = await lookAtForms({ sessionId: session.id, origin: shop, env });
    if (seen.answer !== "seen") throw new Error(seen.answer);
    return seen;
  }
  async function open(page: string): Promise<PageForm> {
    await go(page);
    got.length = 0;
    return (await look()).forms[0]!;
  }
  /** Every field of the form as the page has it, and this text in the first one. */
  const given = (one: PageForm, text = MARKER): FormValues => ({
    button: one.buttons[0]?.id, values: one.fields.map(({ id, value }, i) => ({ field: id, value: i === 0 ? text : value })),
  });
  const send = (one: PageForm, what = given(one)) => sendForm({ sessionId: session.id, origin: shop, form: one.id, given: what, env });
  /** Whatever still wants to leave has time for it. */
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 400));

  it("sends once what was given, and stays on the page of the answer", { timeout: 60_000 }, async () => {
    const one = await open("/plain");
    expect(one).toMatchObject({
      to: `${shop}/note`, method: "post", encoding: "application/x-www-form-urlencoded", buttons: [{ name: "go", value: "1", label: "Send" }],
      fields: [{ name: "m", label: "Message", type: "textarea", value: "" }, { name: "csrf", type: "hidden", value: "abc" }],
    });
    expect((await look()).forms[0]).toEqual(one);
    await quiet();
    expect(got).toEqual([]);
    expect(await send(one, given(one, `${MARKER}\ntwo`))).toEqual({ answer: "sent", status: 200 });
    expect((await tab()).url).toBe(`${shop}/note`);
    expect(await send(one)).toEqual({ answer: "changed" });
    await quiet();
    expect(got).toEqual([`shop.test/note m=${MARKER}%0D%0Atwo&csrf=abc&go=1`]);
  });

  it("does not send again where the page stays, and says the last status", { timeout: 60_000 }, async () => {
    for (const [page, status] of [["/none", 204], ["/bad", 422], ["/round", 200]] as const) {
      const one = await open(page);
      expect(await send(one), page).toEqual({ answer: "sent", status });
      expect(await send(one), page).toEqual({ answer: "changed" });
      expect(got, page).toHaveLength(1);
    }
    expect((await tab()).url).toBe(`${shop}/done`);
  });

  it("does nothing when anything under the seal changed", { timeout: 60_000 }, async () => {
    for (const page of ["/text", "/hidden", "/action", "/base", "/button", "/moved", "/turned", "/account"]) {
      const one = await open(page);
      await go(`${page}#now`);
      expect(await send(one), page).toEqual({ answer: "changed" });
    }
    const old = await open("/plain");
    await go("/plain?again");
    await go("/plain");
    expect(await send(old)).toEqual({ answer: "changed" });
    const lease = await acquireHumanLease(session.id, env);
    const held = await send(old);
    await releaseHumanLease(session.id, lease.leaseId, env);
    expect(held).toEqual({ answer: "busy" });
    const before = await open("/plain");
    const again = await acquireHumanLease(session.id, env);
    await releaseHumanLease(session.id, again.leaseId, env);
    expect(await send(before)).toEqual({ answer: "changed" });
    await quiet();
    expect(got).toEqual([]);
  });

  it("says who is signed in only when the page is clear, and does not mind a counter", { timeout: 60_000 }, async () => {
    await go("/two-people");
    expect(await look()).not.toHaveProperty("account");
    const one = await open("/account");
    expect((await look()).account).toBe("Ana");
    await go("/account#count");
    expect(await send(one)).toEqual({ answer: "sent", status: 200 });
  });

  it("lets no script of the page hear of it, or stop it", { timeout: 60_000 }, async () => {
    const one = await open("/spy");
    expect(await send(one)).toEqual({ answer: "sent", status: 200 });
    await quiet();
    expect(got).toEqual([`shop.test/note m=${MARKER}&submit=s&elements=e&go=1`]);
  });

  it("does not follow the site to another one, and does not know when the line is cut", { timeout: 60_000 }, async () => {
    expect(await send(await open("/away"))).toEqual({ answer: "sent", status: 303, stopped: "other_site" });
    await quiet();
    expect(got).toEqual([`shop.test/away m=${MARKER}&csrf=abc&go=1`]);
    expect(await send(await open("/half"))).toEqual({ answer: "unknown" });
    await quiet();
    expect(got).toEqual([`shop.test/half m=${MARKER}&csrf=abc&go=1`]);
    // With no answer at all, Chromium may repeat a post by itself, which no extension can stop. So this one is not counted.
    const one = await open("/cut");
    expect(await send(one)).toEqual({ answer: "unknown" });
    await quiet();
    const arrived = got.length;
    expect(arrived).toBeGreaterThan(0);
    expect(["changed", "wrong_site"]).toContain((await send(one)).answer);
    await quiet();
    expect(got).toHaveLength(arrived);
  });

  it("stops a site that asks for the post again, and never says sent", { timeout: 60_000 }, async () => {
    for (const page of ["/again", "/again-away", "/same"]) {
      const one = await open(page);
      expect(await send(one), page).toEqual({ answer: "unknown", why: "asked_again" });
      expect(await send(one), page).toEqual({ answer: page === "/again-away" ? "wrong_site" : "changed" });
      await quiet();
      expect(got, page).toHaveLength(1);
    }
    // At once, one more may get through, and that is never told as sent.
    pause = 0;
    expect(await send(await open("/same"))).toEqual({ answer: "unknown", why: "asked_again" });
    pause = 20;
  });

  it("gives the page to a person at once, and the slow post ends there", { timeout: 60_000 }, async () => {
    const one = await open("/slow");
    const sent = send(one);
    await vi.waitFor(() => expect(got).toHaveLength(1), { timeout: 5_000 });
    const lease = await acquireHumanLease(session.id, env);
    expect(await sent).toEqual({ answer: "unknown" });
    await vi.waitFor(() => expect(dropped).toBe(true), { timeout: 1_000 });
    await releaseHumanLease(session.id, lease.leaseId, env);
    await go("/plain");
    await new Promise((resolve) => setTimeout(resolve, 1_600));
    expect(got).toHaveLength(1);
    expect(await send((await look()).forms[0]!)).toEqual({ answer: "sent", status: 200 });
  });

  /** The page is held by a dialog from here on. */
  async function showDialog() {
    release();
    await quiet();
  }
  /** What a person does with the dialog, while they have control. */
  async function takeAndClose() {
    const began = Date.now();
    const lease = await acquireHumanLease(session.id, env);
    expect(Date.now() - began).toBeLessThan(2_000);
    execFileSync("xdotool", ["key", "Return"], { env: { ...process.env, DISPLAY: session.display } });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    await releaseHumanLease(session.id, lease.leaseId, env);
  }

  it("gives control at once while a dialog holds the page, and nothing leaves when it closes", { timeout: 60_000 }, async () => {
    const one = await open("/dialog");
    await showDialog();
    const sent = send(one);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await takeAndClose();
    expect(await sent).toEqual({ answer: "busy" });
    // The dialog comes when the page was read, and before it is asked to send.
    const two = await open("/dialog");
    const ask = (method: string, params: Record<string, unknown>) => extensionRequest(session.id, env, method, params);
    const result = async (job: Record<string, unknown>) => {
      const said = await ask("form.result", job);
      expect(said).not.toHaveProperty("waiting");
      return said;
    };
    const plan = await ask("form.plan", { origin: shop, form: two.id, given: given(two) });
    const ready = await vi.waitFor(() => result(plan));
    await showDialog();
    const going = await ask("form.go", ready);
    await takeAndClose();
    expect(await vi.waitFor(() => result(going))).toEqual({ answer: "unknown" });
    await quiet();
    expect(got).toEqual([]);
    expect(await send(await open("/plain"))).toEqual({ answer: "sent", status: 200 });
  });

  it("sends a field called _charset_ as it was shown", { timeout: 60_000 }, async () => {
    expect(await send(await open("/charset"))).toEqual({ answer: "sent", status: 200 });
    expect(got).toEqual([`shop.test/note m=${MARKER}&_charset_=original`]);
    const own = await open("/charset-own");
    expect(own.fields[1]).toMatchObject({ type: "hidden", value: "UTF-8" });
    expect(await send(own)).toEqual({ answer: "sent", status: 200 });
    expect(got).toEqual([`shop.test/note m=${MARKER}&_charset_=UTF-8`]);
  });

  it("voids a seal when the line to the browser fell", { timeout: 60_000 }, async () => {
    const one = await open("/plain");
    // Only the one of this session: its path has the folder of this test in it, or an alias of it.
    const bridge = fs.realpathSync(path.join(chromeTmpAlias(sessionDataDir(session.id, env)), "bridge", "native.cjs"));
    const host = fs.readdirSync("/proc").find((pid) => {
      try {
        return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").some((word) => word.endsWith("/native.cjs") && fs.realpathSync(word) === bridge);
      } catch { return false; }
    });
    expect(host).toBeDefined();
    process.kill(Number(host), "SIGKILL");
    await vi.waitFor(async () => expect((await tab()).url).toBe(`${shop}/plain`), { timeout: 10_000 });
    expect(await send(one)).toEqual({ answer: "changed" });
    expect(got).toEqual([]);
  });

  it("stays in the tab, whatever the page calls its target", { timeout: 60_000 }, async () => {
    expect(await send(await open("/base-target"))).toEqual({ answer: "sent", status: 200 });
    expect((await tab()).url).toBe(`${shop}/note`);
    expect(await send(await open("/base-frame"))).toEqual({ answer: "unknown", why: "asked_again" });
    await quiet();
    expect(got).toHaveLength(1);
  });

  it("leaves the warning of unsaved work to the page as soon as it is not ours", { timeout: 60_000 }, async () => {
    expect(await send(await open("/unsaved"))).toEqual({ answer: "sent", status: 204 });
    expect(got.map((one) => one.split(" ")[0])).toEqual(["shop.test/none"]);
    await go("/plain");
    await vi.waitFor(() => expect(got.map((one) => one.split(" ")[0])).toEqual(["shop.test/none", "shop.test/warned"]), { timeout: 2_000 });
  });

  it("leaves that warning alone also when a rule of the page forbids the sending", { timeout: 60_000 }, async () => {
    const sent = send(await open("/policy"));
    await new Promise((resolve) => setTimeout(resolve, 700));
    await go("/plain");
    await vi.waitFor(() => expect(got.map((one) => one.split(" ")[0])).toEqual(["shop.test/warned"]), { timeout: 2_000 });
    expect(await sent).toEqual({ answer: "unknown" });
  });

  it("reads empty attributes, names and pictures as the browser does", { timeout: 60_000 }, async () => {
    expect(await send(await open("/names"))).toEqual({ answer: "sent", status: 200 });
    const one = await open("/empty");
    expect(one.buttons).toMatchObject([{ to: `${shop}/empty`, encoding: "application/x-www-form-urlencoded" }, { method: "get" }]);
    expect(one.buttons[1]).not.toHaveProperty("to");
    expect(await send(one)).toEqual({ answer: "sent", status: 200 });
    expect(got).toEqual([`shop.test/empty m=${MARKER}&s=`]);
    for (const page of ["/mute-box", "/mute-radio"]) {
      const mute = await open(page);
      expect(mute, page).toMatchObject({ refused: "unreadable" });
      expect(await send(mute), page).toEqual({ answer: "refused", why: "unreadable" });
    }
    expect(got).toEqual([]);
    expect(await open("/lost")).toMatchObject({ refused: "unreadable" });
    await go("/two-anas");
    expect(await look()).not.toHaveProperty("account");
    expect(await open("/picture")).toMatchObject({ refused: "unreadable", buttons: [] });
    await go("/settings");
    expect(await look()).not.toHaveProperty("account");
  });

  it("sends the exact choice, and address and encoding of the button", { timeout: 60_000 }, async () => {
    const one = await open("/kinds");
    expect(one.fields.map(({ name, label, type, value }) => [name, label, type, value])).toEqual([
      ["to", "To", "radio", "ana@shop.test"], ["topic", "Topic", "select", "1"], ["copy", "Copy", "checkbox", ""], ["trap", "", "hidden", ""],
    ]);
    expect(one.fields[0]!.choices).toEqual([{ value: "ana@shop.test", label: "Ana" }, { value: "rui@shop.test", label: "Rui" }]);
    expect(one.buttons[0]).toMatchObject({ label: "", to: `${shop}/draft`, encoding: "multipart/form-data" });
    const [to, topic, copy, trap] = one.fields.map(({ id }) => id) as [string, string, string, string];
    const values = [{ field: to, value: "rui@shop.test" }, { field: topic, value: "2" }, { field: copy, value: "" }];
    for (const wrong of [
      { button: "1", values: [{ field: to, value: "Rui" }] }, { button: "1", values: [{ field: trap, value: "x" }] },
      { button: "9", values }, { values }, { button: "1", values: [...values, values[0]!] }, { button: "1", values: [{ field: "9", value: "" }] },
    ]) expect(await send(one, wrong)).toEqual({ answer: "refused", why: "values" });
    expect(got).toEqual([]);
    expect(await send(one, { button: "1", values })).toEqual({ answer: "sent", status: 200 });
    expect(got).toHaveLength(1);
    expect(got[0]).toMatch(/^shop\.test\/draft -+WebKitFormBoundary/);
    expect([...got[0]!.matchAll(/name="(\w+)"\r\n\r\n(.*)\r\n/g)].map(([, name, value]) => [name, value])).toEqual([["to", "rui@shop.test"], ["topic", "2"], ["go", "draft"]]);
  });

  it("refuses secrets, files, other sites, scripts and frames", { timeout: 60_000 }, async () => {
    for (const [page, why] of [["/password", "password"], ["/file", "file"], ["/card", "secret"], ["/code", "secret"], ["/other", "other_site"], ["/script", "script"], ["/get", "not_post"]] as const) {
      const one = await open(page);
      expect(JSON.stringify(one), page).not.toContain(MARKER);
      expect(await send(one, given(one, "")), page).toEqual({ answer: "refused", why });
    }
    await go("/frame");
    expect((await look()).forms).toEqual([]);
    expect(await lookAtForms({ sessionId: session.id, origin: shop.replace("shop", "other"), env })).toEqual({ answer: "wrong_site" });
    expect(got).toEqual([]);
  });

  it("leaves the text nowhere", () => {
    const left = fs.readdirSync(tmp, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()
      && !path.join(entry.parentPath, entry.name).startsWith(path.join(sessionDataDir(session.id, env), "profile")));
    expect(left.length).toBeGreaterThan(0);
    for (const entry of left) expect(fs.readFileSync(path.join(entry.parentPath, entry.name)).includes(MARKER), entry.name).toBe(false);
  });
});
