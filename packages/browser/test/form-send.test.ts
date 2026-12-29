import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { acquireHumanLease, releaseHumanLease, sessionDataDir, type EnvLike } from "@pickforge/lab-core";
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

describe.skipIf(!ready)("browser form-send in a real Chromium", () => {
  let tmp: string;
  let env: EnvLike;
  let session: BrowserSessionHandle;
  let server: https.Server;
  let shop: string;
  /** All that arrived, but the pages themselves. */
  const got: string[] = [];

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
        if (req.method === "POST" && where === "/cut") { req.socket.destroy(); return; }
        if (req.method === "POST" && where === "/half") {
          res.writeHead(200, { "Content-Type": "text/html", "Content-Length": 900 });
          res.write("<p>Tha", () => setTimeout(() => req.socket.destroy(), 100));
          return;
        }
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        if (req.method === "POST" && status) Object.assign(res, { statusCode: status }).setHeader("Location", to ?? "");
        else if (req.method === "POST") res.statusCode = { "/none": 204, "/bad": 422 }[where] ?? 200;
        // For its own address again, the browser has to hear that the first one left. No site answers faster than this.
        setTimeout(() => res.end(req.method === "POST" ? "<p>Thanks</p>" : `<!doctype html>${PAGES[where] ?? "<p>Done</p>"}`), where.startsWith("/same") ? 20 : 0);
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
    for (const page of ["/text", "/hidden", "/action", "/base", "/button", "/moved", "/account"]) {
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

  it("never posts a second time, whatever the site asks", { timeout: 60_000 }, async () => {
    for (const page of ["/again", "/again-away", "/same"]) {
      const one = await open(page);
      expect(await send(one), page).toEqual({ answer: "unknown", why: "asked_again" });
      expect(await send(one), page).toEqual({ answer: page === "/again-away" ? "wrong_site" : "changed" });
      await quiet();
      expect(got, page).toHaveLength(1);
    }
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
