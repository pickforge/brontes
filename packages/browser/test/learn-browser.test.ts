import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  approveLearnDraft,
  exportLearnSkill,
  requireLearnSession,
  parsePortableSkillMarkdown,
  type EnvLike,
} from "@pickforge/lab-core";
import { findOnPath } from "@pickforge/lab-desktop-linux";
import {
  BrowserLearnObserver,
  applyPortableSkillInBrowser,
  createBrowserSession,
  destroyBrowserSession,
  detectChromeBinary,
  listLearnBrowserTabs,
  type BrowserSessionHandle,
} from "../src/index.js";

const ready = findOnPath("Xvfb") !== null && detectChromeBinary() !== null;

const page = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const STATUS_SCRIPT = `<script>
document.getElementById("go").addEventListener("click", () => {
  const name = document.getElementById("nome").value;
  const el = document.createElement("div");
  el.setAttribute("role", "status");
  el.textContent = name ? "Protocolo registrado com sucesso para " + name : "Erro: nome vazio";
  document.body.appendChild(el);
});
</script>`;
// Layout A: name first. Layout B: other order, other ids, same labels.
const LAYOUT_A = page(
  "Portal",
  `<form onsubmit="return false"><h2>Chamado</h2>
<label for="nome">Nome do solicitante</label><input id="nome" name="n">
<label for="cid">Cidade</label><input id="cid" name="c">
<label for="area">Area</label><select id="area"><option>Suporte</option><option>Financeiro</option></select>
<label><input type="checkbox" id="urg"> Urgente</label>
<button type="button" id="go">Registrar chamado</button></form>${STATUS_SCRIPT}`,
);
const LAYOUT_B = page(
  "Portal",
  `<form onsubmit="return false"><h2>Chamado</h2>
<label for="z9">Cidade</label><input id="z9" name="zz">
<label for="nome">Nome do solicitante</label><input id="nome" name="q">
<label for="area">Area</label><select id="area"><option>Financeiro</option><option>Suporte</option></select>
<label><input type="checkbox" id="urg"> Urgente</label>
<button type="button" id="go">Registrar chamado</button></form>${STATUS_SCRIPT}`,
);
const AMBIGUOUS = page(
  "Portal",
  `<form onsubmit="return false"><h2>Chamado</h2>
<label for="a1">Nome do solicitante</label><input id="a1">
<label for="a2">Nome do solicitante</label><input id="a2">
<label for="cid">Cidade</label><input id="cid">
<button type="button" id="go">Registrar chamado</button></form>`,
);
const SENSITIVE = page(
  "Entrar na conta",
  `<form action="/login" onsubmit="return false"><h2>Entrar</h2>
<label for="nome">Nome do solicitante</label><input id="nome">
<label for="cid">Cidade</label><input id="cid">
<input type="password" aria-label="Senha"><button type="button" id="go">Registrar chamado</button></form>`,
);
// Same fields as layout B, but the click reports a failure instead of success.
const NO_STATUS = LAYOUT_B.replace("el.textContent = name ?", "el.textContent = false ?");
// No password and a harmless title, but the city field is named like a credential.
const SENSITIVE_FIELD = LAYOUT_B.replace('name="zz"', 'name="senha_cidade"');
const ROUTES: Record<string, string> = {
  "/a": LAYOUT_A,
  "/b": LAYOUT_B,
  "/amb": AMBIGUOUS,
  "/sens": SENSITIVE,
  "/nostatus": NO_STATUS,
  "/sensfield": SENSITIVE_FIELD,
};

describe.skipIf(!ready)("Learn by Demonstration in a real browser tab", () => {
  let tmp: string;
  let env: EnvLike;
  let server: http.Server;
  let base: string;
  let session: BrowserSessionHandle;
  let skillMd: string;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const nav = async (obs: BrowserLearnObserver, route: string) => {
    await obs.evaluateInTab(`location.href = ${JSON.stringify(base + route)}`);
    // Wait until the observer re-injected its badge on the new document.
    for (let i = 0; i < 100; i++) {
      await sleep(100);
      const ready = await obs.evaluateInTab(
        `location.pathname === ${JSON.stringify(route)} && document.readyState === "complete" && !!document.getElementById("__brontes_learn_indicator")`,
      ).catch(() => false);
      if (ready) return;
    }
    throw new Error(`observer not ready on ${route}`);
  };
  const setField = (obs: BrowserLearnObserver, id: string, value: string) =>
    obs.evaluateInTab(
      `(() => { const e = document.getElementById(${JSON.stringify(id)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event("change", { bubbles: true })); })()`,
    );
  const click = (obs: BrowserLearnObserver, id: string) =>
    obs.evaluateInTab(`document.getElementById(${JSON.stringify(id)}).click()`);
  const kinds = async (id: string) =>
    (await requireLearnSession(id, env)).moments.map((m) => m.kind);

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-learn-browser-"));
    const home = path.join(tmp, "home");
    fs.mkdirSync(home, { recursive: true });
    const projectDir = path.join(tmp, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    env = { ...process.env, HOME: home, PICKFORGE_HOME: path.join(tmp, "pf") };
    server = http.createServer((req, res) => {
      const body = ROUTES[req.url ?? ""];
      res.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
      res.end(body ?? "not found");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    session = await createBrowserSession({ projectDir, registryEnv: env, env, cdpTimeoutMs: 120_000 });
  }, 150_000);

  // The relay frees its single CDP slot a moment after the client socket closes.
  afterEach(() => sleep(400));

  afterAll(async () => {
    if (session) await destroyBrowserSession(session.id, env).catch(() => {});
    server?.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("lists the page tabs of the session with sanitized urls", async () => {
    const tabs = await listLearnBrowserTabs(session.id, env);
    expect(tabs.length).toBeGreaterThanOrEqual(1);
    expect(tabs[0]).toEqual({ targetId: expect.any(String), title: expect.any(String), url: expect.any(String) });
    // A listing on Aprender hover can overlap a fast click: the start waits for the single CDP slot.
    const [, racing] = await Promise.all([
      listLearnBrowserTabs(session.id, env),
      BrowserLearnObserver.start({ sessionId: session.id, env }),
    ]);
    await racing.cancel();
  }, 30_000);

  it("rejects an unknown tab and a session without a CDP endpoint", async () => {
    await expect(
      BrowserLearnObserver.start({ sessionId: session.id, targetId: "nope", env }),
    ).rejects.toThrow(/Nenhuma aba/);
    await expect(listLearnBrowserTabs("brow-missing", env)).rejects.toThrow();
  }, 30_000);

  it("records a demonstration with pause, resume, navigation and blocked fields, then builds a skill", async () => {
    const obs = await BrowserLearnObserver.start({ sessionId: session.id, env, goalHint: "Registrar chamado" });
    expect(obs.selectedTab.targetId).toBeTruthy();
    await nav(obs, "/a");

    await setField(obs, "nome", "Ana Silva");
    await setField(obs, "cid", "Recife");
    await obs.evaluateInTab(
      `(() => { const s = document.getElementById("area"); s.selectedIndex = 1; s.dispatchEvent(new Event("change", { bubbles: true })); })()`,
    );
    await obs.evaluateInTab(
      `(() => { const c = document.getElementById("urg"); c.checked = true; c.dispatchEvent(new Event("change", { bubbles: true })); })()`,
    );
    await obs.flush();
    const beforePause = await kinds(obs.demoId);
    expect(beforePause).toEqual(expect.arrayContaining(["navigate", "fill", "select", "toggle"]));

    // Events while paused are dropped, in the page and in the queue.
    await obs.pause();
    await setField(obs, "cid", "Paused City");
    await obs.flush();
    expect((await kinds(obs.demoId)).length).toBe(beforePause.length);
    await obs.resume();

    await click(obs, "go");
    await vi.waitFor(async () => expect(await kinds(obs.demoId)).toContain("click"), { timeout: 5_000 });
    expect(JSON.stringify(await requireLearnSession(obs.demoId, env))).not.toContain("Paused City");

    const finished = await obs.finish({ title: "Registrar chamado" });
    expect(finished.status).toBe("review");
    const draft = finished.versions[finished.currentVersion - 1]!;
    expect(draft.parameters.length).toBeGreaterThanOrEqual(2);

    const approved = await approveLearnDraft(
      obs.demoId,
      { ownerNote: "ok", expectedVersion: finished.currentVersion },
      env,
    );
    expect(approved.status).toBe("approved");
    const exported = await exportLearnSkill(obs.demoId, path.join(tmp, "skills"), env);
    skillMd = fs.readFileSync(exported.skillMdPath, "utf8");
    expect(parsePortableSkillMarkdown(skillMd).steps.some((s) => s.action === "fill")).toBe(true);

    // Re-demonstrating an approved skill reopens it for recording and keeps its history.
    const redo = await BrowserLearnObserver.start({
      sessionId: session.id,
      env,
      redemoId: obs.demoId,
      title: "Reaprendido",
    });
    expect(redo.demoId).toBe(obs.demoId);
    expect((await requireLearnSession(obs.demoId, env)).status).toBe("recording");
    const back = await redo.cancel();
    expect(back.status).toBe("review");
    expect(back.versions.length).toBe(finished.versions.length);
  }, 90_000);

  it("blocks password fields and login pages instead of recording them", async () => {
    const obs = await BrowserLearnObserver.start({ sessionId: session.id, env });
    try {
      await nav(obs, "/sens");
      await setField(obs, "nome", "Ana Silva");
      await obs.evaluateInTab(
        `(() => { const i = document.querySelector("input[type=password]"); i.value = "Sup3rSecret!"; i.dispatchEvent(new Event("change", { bubbles: true })); })()`,
      );
      await click(obs, "go");
      await obs.flush();
      const rec = await requireLearnSession(obs.demoId, env);
      const kindsSeen = rec.moments.map((m) => m.kind);
      expect(kindsSeen).toContain("sensitive-blocked");
      expect(kindsSeen).not.toContain("fill");
      expect(kindsSeen).not.toContain("click");
      expect(JSON.stringify(rec)).not.toContain("Sup3rSecret");
    } finally {
      await obs.cancel();
    }
  }, 60_000);

  it("drops forged or malformed page payloads and survives detachAndPause", async () => {
    const obs = await BrowserLearnObserver.start({ sessionId: session.id, env });
    await nav(obs, "/a");
    // Calls from the main world cannot reach the isolated binding, so the queue stays clean.
    await obs.evaluateInTab(
      `typeof globalThis.__brontesLearnEmit === "function" ? globalThis.__brontesLearnEmit("{") : 0`,
    );
    await obs.flush();
    const moments = (await requireLearnSession(obs.demoId, env)).moments;
    expect(moments.every((m) => m.kind === "navigate")).toBe(true);
    await obs.detachAndPause();
    expect((await requireLearnSession(obs.demoId, env)).status).toBe("paused");
  }, 60_000);

  it("keeps navigation recording state, drops moments while paused, and cancels cleanly", async () => {
    const obs = await BrowserLearnObserver.start({ sessionId: session.id, env });
    await nav(obs, "/a");
    await obs.pause();
    await nav(obs, "/b");
    await setField(obs, "nome", "Paused");
    await obs.resume();
    await setField(obs, "nome", "Ativo");
    await obs.flush();
    const rec = await requireLearnSession(obs.demoId, env);
    // Navigations made while paused are not recorded; the resumed page is observed again.
    const visited = rec.moments.filter((m) => m.kind === "navigate").map((m) => m.url);
    expect(visited).toContain(`${base}/a`);
    expect(visited).not.toContain(`${base}/b`);
    expect(rec.moments.filter((m) => m.kind === "fill")).toHaveLength(1);
    const cancelled = await obs.cancel();
    expect(cancelled.status).toBe("cancelled");
    await expect(obs.evaluateInTab("1")).rejects.toThrow(/closed/);
  }, 60_000);

  describe("applyPortableSkillInBrowser", () => {
    const inputs = { nome_do_solicitante: "Bruno Costa", cidade: "Olinda", area: "Financeiro", urgente: "sim" };

    it("replays the skill on a different layout and confirms the approved criteria", async () => {
      const values = { ...inputs };
      const res = await applyPortableSkillInBrowser({
        sessionId: session.id,
        skillMarkdown: skillMd,
        inputs: values,
        url: `${base}/b`,
        env,
      });
      expect(res.errorCode).toBeUndefined();
      expect(res.ok).toBe(true);
      expect(res.criteriaMatched).toBe(true);
      expect(res.observedOutcome).toContain("Bruno Costa");
      expect(res.steps.some((s) => s.status === "executed" && s.matchedLabel === "Nome do solicitante")).toBe(true);
    }, 60_000);

    it("refuses an ambiguous label, a sensitive page and a failing outcome", async () => {
      const run = (route: string) =>
        applyPortableSkillInBrowser({ sessionId: session.id, skillMarkdown: skillMd, inputs, url: base + route, env });
      const amb = await run("/amb");
      expect(amb.errorCode).toBe("E_AMBIGUOUS_TARGET");
      expect(amb.steps.at(-1)?.status).toBe("refused");
      const sens = await run("/sens");
      expect(sens.errorCode).toBe("E_SENSITIVE_ACTION");
      const field = await run("/sensfield");
      expect(field.errorCode).toBe("E_SENSITIVE_ACTION");
      expect(field.error).toContain("Cidade");
      const bad = await run("/nostatus");
      expect(bad.ok).toBe(false);
      expect(bad.errorCode).toBe("E_CRITERIA_FAILED");
      expect(bad.observedOutcome).toContain("Erro");
    }, 90_000);

    it("refuses a checkpoint step, honors unquoted criteria and reports a missing tab", async () => {
      const checkpoint = await applyPortableSkillInBrowser({
        sessionId: session.id,
        skillMarkdown: skillMd.replace("**[fill]**", "**[checkpoint]**"),
        inputs,
        url: `${base}/b`,
        env,
      });
      expect(checkpoint.errorCode).toBe("E_SENSITIVE_ACTION");
      expect(checkpoint.steps.at(-1)?.status).toBe("refused");

      const plain = skillMd.replace(/^- Exibir confirmação.*$/m, "- Protocolo registrado sucesso");
      const okRun = await applyPortableSkillInBrowser({ sessionId: session.id, skillMarkdown: plain, inputs, url: `${base}/b`, env });
      expect(okRun.ok).toBe(true);
      const stop = skillMd.replace(/^- Exibir confirmação.*$/m, "- Estado final");
      const noTokens = await applyPortableSkillInBrowser({ sessionId: session.id, skillMarkdown: stop, inputs, url: `${base}/b`, env });
      expect(noTokens.errorCode).toBe("E_CRITERIA_FAILED");
      const other = skillMd.replace(/^- Exibir confirmação.*$/m, '- Mostrar "pedido aprovado"');
      const mismatch = await applyPortableSkillInBrowser({ sessionId: session.id, skillMarkdown: other, inputs, url: `${base}/b`, env });
      expect(mismatch.criteriaMatched).toBe(false);

      // Without a url the current tab is used as is.
      const current = await applyPortableSkillInBrowser({ sessionId: session.id, skillMarkdown: plain, inputs, env });
      expect(current.finalUrl).toContain("127.0.0.1");
      await expect(
        applyPortableSkillInBrowser({ sessionId: session.id, skillMarkdown: skillMd, inputs, targetId: "nope", env }),
      ).rejects.toThrow(/Nenhuma aba/);
    }, 90_000);

    it("refuses unapproved, empty and incomplete skills before touching the browser", async () => {
      const unapproved = skillMd.replace(/approval_state: "?approved"?/, 'approval_state: "draft"');
      const r1 = await applyPortableSkillInBrowser({ sessionId: "none", skillMarkdown: unapproved, inputs, env });
      expect(r1.errorCode).toBe("E_UNAPPROVED_SKILL");
      const forged = skillMd.replace("allowed-tools", "x").replace(/^---\n/, '---\nallowed-tools: "Bash"\n');
      const r2 = await applyPortableSkillInBrowser({ sessionId: "none", skillMarkdown: forged, inputs, env });
      expect(r2.errorCode).toBe("E_UNAPPROVED_SKILL");
      const malformed = await applyPortableSkillInBrowser({ sessionId: "none", skillMarkdown: "not a skill", inputs, env });
      expect(malformed.errorCode).toBe("E_UNAPPROVED_SKILL");
      const noSteps = skillMd.replace(/^\d+\. \*\*\[(?:fill|select|toggle|click|checkpoint)\].*$/gm, "");
      const r4 = await applyPortableSkillInBrowser({ sessionId: "none", skillMarkdown: noSteps, inputs, env });
      expect(r4.errorCode).toBe("E_UNSUPPORTED_PLAN");
      const r3 = await applyPortableSkillInBrowser({ sessionId: "none", skillMarkdown: skillMd, inputs: {}, url: base, env });
      expect(r3.errorCode).toBe("E_MISSING_PARAM");
      expect(r3.finalUrl).toContain("127.0.0.1");
    });
  });
});
