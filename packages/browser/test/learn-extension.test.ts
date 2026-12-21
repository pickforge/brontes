import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { requireLearnSession } from "@pickforge/lab-core";
import { extensionRequest } from "../src/extension-client.js";
import { BrowserLearnObserver } from "../src/learn-browser.js";
import { expect, it, vi } from "vitest";

it("scopes Learn events to the selected main frame and expires abandoned observers", async () => {
  const onMessage = vi.fn();
  const onCommitted = vi.fn();
  const onRemoved = vi.fn();
  const executeScript = vi.fn(async ({ target }) => [{ result: true, documentId: target.documentIds?.[0] ?? "doc" }]);
  vi.stubGlobal("chrome", {
    runtime: { id: "extension", onMessage: { addListener: onMessage } },
    tabs: { get: async () => ({ url: "https://example.org/" }), onRemoved: { addListener: onRemoved } },
    webNavigation: { onCommitted: { addListener: onCommitted } },
    scripting: { executeScript },
  });
  vi.useFakeTimers();
  try {
    const script = "../src/extension/learn.js";
    await import(script);
    const { handleLearn } = globalThis as unknown as {
      handleLearn: (method: string, params: Record<string, unknown>) => Promise<unknown>;
    };
    const params = { tabId: 7, token: "demo" };
    const send = onMessage.mock.calls[0][0];
    const nav = onCommitted.mock.calls[0][0];
    const sender = { id: "extension", tab: { id: 7 }, frameId: 0 };
    const event = { learnToken: "demo", payload: { kind: "click" } };
    await handleLearn("learn.start", params);
    expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({
      world: "ISOLATED", target: { tabId: 7, documentIds: ["doc"] }, func: expect.any(Function),
    }));
    send(event, { ...sender, tab: { id: 8 } });
    send(event, { ...sender, frameId: 9 });
    send(event, { ...sender, id: "other" });
    send({ ...event, learnToken: "stale" }, sender);
    send(event, sender);
    expect(await handleLearn("learn.pause", params)).toEqual([event.payload]);
    send(event, sender);
    const navigation = { tabId: 7, frameId: 0, url: "https://example.org/", documentId: "next" };
    nav(navigation);
    expect(await handleLearn("learn.resume", params)).toEqual([]);
    nav({ ...navigation, tabId: 8 });
    nav(navigation);
    expect(await handleLearn("learn.poll", params)).toEqual([{ kind: "navigate", url: navigation.url }]);
    await handleLearn("learn.step", { tabId: 7, step: { action: "click" }, value: "", documentId: "next" });
    expect(executeScript).toHaveBeenLastCalledWith(expect.objectContaining({
      target: { tabId: 7, documentIds: ["next"] }, args: [{ action: "click" }, ""],
    }));
    // A handoff while the isolated helper loads must prevent the actual click.
    const interrupted = handleLearn("learn.step", { tabId: 7, step: { action: "click" }, value: "", documentId: "next" });
    const aborted = handleLearn("learn.abort", {});
    await expect(interrupted).rejects.toThrow(/Human control/);
    await aborted;
    await expect(handleLearn("learn.poll", params)).rejects.toThrow(/closed/);
    await handleLearn("learn.start", params);
    await vi.advanceTimersByTimeAsync(10_001);
    await expect(handleLearn("learn.poll", params)).rejects.toThrow(/closed/);
    expect(executeScript).toHaveBeenLastCalledWith(expect.objectContaining({ args: ["cleanup", "demo"] }));
  } finally {
    Reflect.deleteProperty(globalThis, "handleLearn");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

vi.mock("../src/extension-client.js", () => ({ extensionRequest: vi.fn() }));

it("persists only validated moments and pauses the demonstration after losing the extension", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "learn-offline-"));
  const env = { HOME: tmp, PICKFORGE_HOME: path.join(tmp, "pf") };
  const request = vi.mocked(extensionRequest);
  request.mockResolvedValueOnce([{ id: 7, title: "Portal", url: "https://example.org/?query=private" }])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([
      null, { kind: "malformed" },
      { kind: "fill", target: { label: "Senha", fieldType: "password" }, valueSample: "private" },
      { kind: "click", target: { label: "Abrir" }, timestampMs: 42, framePath: "private" },
    ])
    .mockRejectedValue(new Error("Human control is active"));
  try {
    const obs = await BrowserLearnObserver.start({ sessionId: "brow-test", env });
    await obs.flush();
    await vi.waitFor(async () => {
      const state = await requireLearnSession(obs.demoId, env);
      expect(state.status).toBe("paused");
      expect(state.moments.map(m => m.kind)).toEqual(["navigate", "sensitive-blocked", "click"]);
      expect(state.moments.at(-1)?.timestampMs).not.toBe(42);
      expect(JSON.stringify(state)).not.toContain("private");
    }, { timeout: 3000 });
    await expect(obs.resume()).rejects.toThrow(/closed/);
    await obs.cancel();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
