import { execFileSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  acquireHumanLease, releaseHumanLease, sessionDataDir, withAgentPermit, withCapturePermit, withSecretFill, type EnvLike,
} from "@pickforge/lab-core";
import { findOnPath } from "@pickforge/lab-desktop-linux";
import {
  createBrowserSession, destroyBrowserSession, detectChromeBinary, fillSecret, runProjectDevtoolsMcp,
  type BrowserSessionHandle, type SecretKind,
} from "../src/index.js";
import { extensionRequest } from "../src/extension-client.js";

const ready = findOnPath("Xvfb") !== null && detectChromeBinary() !== null && findOnPath("openssl") !== null;
/** Invented, and looked for in everything that the session leaves. */
const MARKER = "zebra-Quartz-93-marker";

const login = (action = "/in") => `<form method="post" action="${action}"><input name="email" autocomplete="username"><input type="password" name="p"><button>Go</button></form>`;
const PAGES: Record<string, string> = {
  "/login": login(),
  "/away": login("https://other.test/in"),
  "/two": `<form><input type="password" name="a"><input type="password" name="b"></form>`,
  "/needs": `<form method="post" action="/in"><input name="shop" required><input type="password" name="p"><button>Go</button></form>`,
  "/get": `<form action="/in"><input type="password" name="p"><button>Go</button></form>`,
  "/names": `<form><input name="a" autocomplete="username"><input name="b" autocomplete="username"><input type="password" name="p"></form>`,
  "/news": `<input type="email" name="email" placeholder="Newsletter">`,
  "/code": `<input autocomplete="one-time-code" name="otp" oninput="this.value=this.value.replace('-',' - ')"><p></p><script>onpageshow=()=>document.querySelector("p").textContent="holds:"+document.querySelector("input").value</script>`,
  "/returns": "<p>Turning</p><script>onload=()=>setTimeout(()=>history.back(),50)</script>",
  "/both": `<input type="password" name="p"><input autocomplete="one-time-code" oninput="this.value=''">`,
  "/late": `<form method="post" action="/in"><input type="password" name="p" oninput="setTimeout(()=>document.querySelector('button').disabled=false,150)"><button disabled>Go</button></form>`,
  "/draws": `<form method="post" action="/in" onsubmit="if(!event.submitter)event.preventDefault()"><input type="password" name="p" oninput="setTimeout(()=>this.after(document.createElement('button')),150)"></form>`,
  "/shows": `<main><input type="password" name="p" oninput="const t=document.createElement('input');t.value=this.value;this.replaceWith(t);document.querySelector('p').textContent=t.value"><p></p></main>`,
  // One page for both steps, with no form: only its own script sends.
  "/steps": `<header><button>Entrar</button></header><main><input name="text" autocomplete="username"><button onclick="next()">Avan&ccedil;ar</button><button style="opacity:0">Entrar</button><button>Entrar com Google</button></main><script>
    const post = (body) => fetch("/in", { method: "POST", body });
    async function next() {
      await post("user=" + document.querySelector("input").value);
      document.querySelector("main").innerHTML = '<input disabled value="ana"><input type="password" name="p" oninput="setTimeout(()=>this.nextSibling.disabled=false,150)"><button disabled onclick="enter(this)">Entrar</button>';
    }
    const enter = (key) => post("pass=" + key.previousSibling.value);</script>`,
  "/twokeys": `<main><input type="password" name="p"><button>Entrar</button><button>Continuar</button></main>`,
  "/otherkey": `<main><input type="password" name="p"><button>Entrar com Google</button></main><form><button>Entrar</button></form>`,
  "/dialog": `<main><input type="password" name="p"></main><div role="dialog"><button onclick="fetch('/in',{method:'POST'})">Continuar</button></div>`,
  "/far": `<main><input type="password" name="p"></main><p style="height:600px"></p><button onclick="fetch('/in',{method:'POST'})">Continue</button>`,
  "/notice": `<main><input type="password" name="p"><button>Submit</button></main><div><button onclick="fetch('/in',{method:'POST'})">Continue</button></div>`,
  "/icon": `<main><input type="password" name="p"><button value="next" onclick="fetch('/in',{method:'POST'})"><svg width="9" height="9"></svg></button><form><b role="button" onclick="fetch('/in',{method:'POST'})">Entrar</b></form></main>`,
  "/lends": `<main><input type="password" name="p"><button form="other">Continuar</button></main><form id="other" method="post" action="/in"></form>`,
  "/stops": `<form method="post" action="/in" onsubmit="event.stopPropagation()"><input type="password" name="p"><button formmethod="">Go</button></form>`,
  "/hides": `<main><input type="password" name="p" oninput="this.hidden=true"><button onclick="fetch('/in',{method:'POST'})">Entrar</button></main>`,
  "/address": `<form method="post" action="/in"><input type="password" name="p"><button formmethod="">Go</button></form>`,
  // It sends the code by itself, and the button is for who does not see that.
  "/verifies": `<main><input autocomplete="one-time-code" oninput="fetch('/in',{method:'POST',body:'code'})"><button onclick="fetch('/in',{method:'POST',body:'again'})">Continuar</button></main>`,
  "/sleeps": `<main><input type="password" name="p" oninput="setTimeout(()=>document.querySelector('button').disabled=false,700)"><button disabled onclick="fetch('/in',{method:'POST'})">Entrar</button></main>`,
  "/in": "<p>Welcome</p>",
};

describe.skipIf(!ready)("browser secret-fill in a real Chromium", () => {
  let tmp: string;
  let env: EnvLike;
  let projectDir: string;
  let session: BrowserSessionHandle;
  let server: https.Server;
  let port: number;
  const posted: string[] = [];
  const at = (host: string) => `https://${host}:${port}`;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-secret-fill-"));
    projectDir = path.join(tmp, "project");
    fs.mkdirSync(projectDir);
    env = { PICKFORGE_HOME: path.join(tmp, "home") };
    const [key, cert] = [path.join(tmp, "key.pem"), path.join(tmp, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2",
      "-subj", "/CN=shop.test", "-keyout", key, "-out", cert], { stdio: "ignore" });
    server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (req, res) => {
      const url = new URL(req.url ?? "/", "https://any.test");
      let body = "";
      req.on("data", (part) => { body += part; });
      req.on("end", () => {
        if (req.method === "POST") posted.push(`${req.headers.host} ${body}`);
        const frame = url.searchParams.get("frame");
        res.setHeader("Content-Type", "text/html");
        res.end(frame ? `<iframe src="${frame}" ${url.searchParams.has("sandbox") ? 'sandbox="allow-scripts"' : ""}></iframe>` : PAGES[url.pathname] ?? "");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
    session = await createBrowserSession({
      projectDir, registryEnv: env, env: { ...process.env }, readyTimeoutMs: 120_000, startUrl: `${at("shop.test")}/login`,
      extraArgs: ["--ignore-certificate-errors", "--host-resolver-rules=MAP *.test 127.0.0.1"],
    });
  }, 150_000);

  afterAll(async () => {
    if (session) await destroyBrowserSession(session.id, env);
    server?.closeAllConnections();
    server?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }, 60_000);

  async function open(address: string) {
    const [tab] = await extensionRequest(session.id, env, "tabs.list");
    await extensionRequest(session.id, env, "tabs.navigate", { tabId: tab.id, url: address });
  }
  const fill = (kind: SecretKind, origin = at("shop.test"), submit = false) =>
    fillSecret({ sessionId: session.id, origin, kind, value: MARKER, submit, env });
  const capture = () => withCapturePermit(session.id, env, async () => "seen");
  /** What an agent gets from the page tools. */
  async function snapshot() {
    const [input, output] = [new PassThrough(), new PassThrough()];
    input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "take_snapshot", arguments: {} } })}\n`);
    await runProjectDevtoolsMcp({ projectDir, env, input, output, diagnostics: new PassThrough() });
    return String(output.read());
  }

  it("fills the account and the password, sends them once, and only then lets an agent look", { timeout: 60_000 }, async () => {
    await open(`${at("shop.test")}/login`);
    expect(await fill("user")).toBe("filled");
    expect(await capture()).toBe("seen");
    expect(await fill("password")).toBe("filled");
    await expect(capture()).rejects.toThrow("still on this page");
    expect(await snapshot()).toContain("still on this page");
    expect(await fill("password", at("shop.test"), true)).toBe("sent");
    await vi.waitFor(() => expect(posted).toEqual([`shop.test:${port} email=${MARKER}&p=${MARKER}`]), { timeout: 5_000 });
    await vi.waitFor(async () => expect(await snapshot()).toContain("Welcome"), { timeout: 5_000 });
    for (const [nth, page] of ["/late", "/draws"].entries()) {
      await open(at("shop.test") + page);
      expect(await fill("password", at("shop.test"), true), page).toBe("sent");
      await vi.waitFor(() => expect(posted).toHaveLength(nth + 2), { timeout: 5_000 });
    }
    await open(`${at("shop.test")}/steps`);
    expect(await fill("user", at("shop.test"), true)).toBe("sent");
    await vi.waitFor(async () => expect(await fill("password")).toBe("filled"), { timeout: 5_000 });
    expect(await fill("password", at("shop.test"), true)).toBe("sent");
    await vi.waitFor(() => expect(posted.slice(3)).toEqual([`shop.test:${port} user=${MARKER}`, `shop.test:${port} pass=${MARKER}`]), { timeout: 5_000 });
  });

  it("writes nothing for another site, a look-alike, http, another port or a foreign frame", { timeout: 60_000 }, async () => {
    const [shop, evil] = [at("shop.test"), at("evil.test")];
    for (const origin of [shop.replace("https", "http"), `${shop}/`, `${shop}/login`, "https://ѕhop.test", "shop.test", `https://a:b@shop.test:${port}`]) {
      await expect(fill("password", origin)).rejects.toThrow("exact https origin");
    }
    await open(`${shop}/login`);
    expect(await fill("password", "https://shop.test")).toBe("wrong_site");
    expect(await fill("password", at("test"))).toBe("wrong_site");
    for (const page of [`${at("shop.test.evil.test")}/login`, `${at("login.shop.test")}/login`, `${evil}/?frame=${shop}/login`, `${shop}/?frame=${evil}/login`]) {
      await open(page);
      expect(await fill("password"), page).toBe("wrong_site");
    }
    await open(`${shop}/?sandbox&frame=${shop}/login`);
    expect(await fill("password")).toBe("wrong_site");
    await open(`${shop}/?frame=${shop}/login`);
    expect(await fill("password")).toBe("filled");
  });

  it("takes no guess, and sends no form to another site", { timeout: 60_000 }, async () => {
    const shop = at("shop.test");
    const before = posted.length;
    for (const [page, kind] of [["/two", "password"], ["/names", "user"], ["/news", "user"], ["/login", "code"], ["/in", "password"]] as const) {
      await open(shop + page);
      expect(await fill(kind), page).toBe("no_field");
    }
    for (const page of ["/away", "/needs", "/get", "/address", "/twokeys", "/otherkey", "/dialog", "/far", "/notice", "/icon", "/lends", "/stops", "/hides"]) {
      await open(shop + page);
      expect(await fill("password", shop, true), page).toBe("filled");
      expect((await extensionRequest(session.id, env, "tabs.list"))[0].url, page).toBe(shop + page);
    }
    await open(`${shop}/code`);
    expect(await fill("code")).toBe("filled");
    await expect(capture()).rejects.toThrow("still on this page");
    // A password and a code on one page: the page empties one, and the other is still there.
    await open(`${shop}/both`);
    expect(await fill("password")).toBe("filled");
    expect(await fillSecret({ sessionId: session.id, origin: shop, kind: "code", value: "123456", env })).toBe("filled");
    await expect(capture()).rejects.toThrow("still on this page");
    await open(`${shop}/code`);
    expect(await fill("code")).toBe("filled");
    expect(posted).toHaveLength(before);
    // "Back" brings the page without the code.
    await open(`${shop}/returns`);
    await vi.waitFor(async () => expect(await snapshot()).toMatch(/holds:(?!zebra)/), { timeout: 5_000 });
    // The page put it in another field, and in its text.
    await open(`${shop}/shows`);
    expect(await fill("password")).toBe("filled");
    expect(await snapshot()).not.toContain(MARKER);
    await open(`${shop}/verifies`);
    expect(await fill("code", shop, true)).toBe("filled");
    await vi.waitFor(() => expect(posted.slice(before)).toEqual([`shop.test:${port} code`]), { timeout: 5_000 });
  });

  it("never meets a capture or a person, and leaves the value nowhere", { timeout: 60_000 }, async () => {
    await open(`${at("shop.test")}/login`);
    let [began, done] = [() => {}, () => {}];
    const started = new Promise<void>((resolve) => { began = resolve; });
    const looking = withAgentPermit(session.id, env, () => new Promise<void>((resolve) => { done = resolve; began(); }));
    await started;
    expect(await fill("password")).toBe("busy");
    done();
    await looking;
    await withSecretFill(session.id, env, true, async () => {
      await expect(capture()).rejects.toThrow("still on this page");
      expect(await fill("password")).toBe("busy");
    });
    expect(await capture()).toBe("seen");
    expect(await fill("password")).toBe("filled");
    const lease = await acquireHumanLease(session.id, env);
    expect(await fill("password")).toBe("busy");
    await releaseHumanLease(session.id, lease.leaseId, env);
    // They take it while the button still sleeps. It wakes, and nobody presses it.
    await open(`${at("shop.test")}/sleeps`);
    const before = posted.length;
    const waiting = fill("password", at("shop.test"), true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const taken = await acquireHumanLease(session.id, env);
    // Giving it back at once changes nothing.
    await releaseHumanLease(session.id, taken.leaseId, env);
    expect(await waiting).toBe("filled");
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(posted).toHaveLength(before);
    const left = [path.join(tmp, "home"), projectDir].flatMap((dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile() && !path.join(entry.parentPath, entry.name).startsWith(path.join(sessionDataDir(session.id, env), "profile")));
    expect(left.length).toBeGreaterThan(0);
    for (const entry of left) expect(fs.readFileSync(path.join(entry.parentPath, entry.name)).includes(MARKER), entry.name).toBe(false);
  });
});
