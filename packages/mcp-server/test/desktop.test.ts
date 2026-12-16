import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  listRuns,
  listSessions,
  readActions,
} from "@pickforge/lab-core";
import {
  detectScreenshotTool,
  destroyDesktopSession,
  findOnPath,
} from "@pickforge/lab-desktop-linux";
import {
  connectLab,
  makeLabDirs,
  parseToolJson,
  PNG_MAGIC,
  removeLabDirs,
  type ConnectedLab,
  type LabDirs,
} from "./helpers.js";

const hasDesktopStack =
  findOnPath("Xvfb") !== null &&
  findOnPath("xdotool") !== null &&
  detectScreenshotTool() !== null;

const TEST_TIMEOUT_MS = 60_000;

describe.skipIf(!hasDesktopStack)("desktop flow (real Xvfb)", () => {
  let dirs: LabDirs;
  let lab: ConnectedLab;
  let registryEnv: Record<string, string | undefined>;

  beforeAll(async () => {
    dirs = makeLabDirs();
    registryEnv = { ...process.env, PICKFORGE_HOME: dirs.home };
    lab = await connectLab({ projectDir: dirs.projectDir, env: registryEnv, jevApiKey: "fixture", jevVision: true });
  });

  afterAll(async () => {
    for (const record of await listSessions(registryEnv)) {
      await destroyDesktopSession(record.id, registryEnv).catch(() => {});
    }
    await lab.close();
    removeLabDirs(dirs);
  });

  it(
    "creates a session, screenshots, drives input, and destroys",
    async () => {
      const created = parseToolJson(
        await lab.client.callTool({
          name: "session_create",
          arguments: { type: "desktop", width: 800, height: 600 },
        }),
      );
      expect(created.ok).toBe(true);
      const session = created.sessions[0];
      expect(session.id).toMatch(/^desk-[0-9a-f]+$/);
      expect(session.display).toMatch(/^:\d+$/);

      const status = parseToolJson(
        await lab.client.callTool({
          name: "session_status",
          arguments: { sessionId: session.id },
        }),
      );
      expect(status.ok).toBe(true);
      expect(status.sessions[0].desktop.xvfbAlive).toBe(true);

      const launch = parseToolJson(
        await lab.client.callTool({
          name: "desktop_launch",
          arguments: { command: "sleep", args: ["30"] },
        }),
      );
      expect(launch.ok).toBe(true);
      expect(launch.pid).toBeGreaterThan(0);
      expect(fs.existsSync(launch.logPath as string)).toBe(true);

      const shotResult = await lab.client.callTool({
        name: "desktop_screenshot",
        arguments: {},
      });
      const shot = parseToolJson(shotResult);
      expect(shot.ok).toBe(true);
      expect(shot.sessionId).toBe(session.id);
      expect(shot.windowCount).toBe(0);
      expect(shot.imageSize).toEqual({ width: 800, height: 600 });
      expect(shot.displaySize).toEqual({ width: 800, height: 600 });
      expect(shot.scale).toBe(1);
      expect(shot.inputCoordinates).toBe("image-pixels");
      expect(shot.warnings).toEqual([
        expect.stringContaining("may have escaped the lab"),
      ]);
      expect(shot.runId).toBeDefined();
      expect(
        shot.path.startsWith(path.join(dirs.projectDir, ".picklab", "runs")),
      ).toBe(true);
      const png = fs.readFileSync(shot.path as string);
      expect(png.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)).toBe(true);
      const content = shotResult.content as Array<Record<string, any>>;
      const image = content.find((block) => block.type === "image");
      expect(image?.mimeType).toBe("image/png");

      const click = parseToolJson(
        await lab.client.callTool({
          name: "desktop_click",
          arguments: { x: 10, y: 10 },
        }),
      );
      expect(click.ok).toBe(true);

      const moved = parseToolJson(
        await lab.client.callTool({
          name: "desktop_move",
          arguments: { x: 100, y: 120 },
        }),
      );
      expect(moved.ok).toBe(true);
      expect(moved.x).toBe(100);
      expect(moved.y).toBe(120);

      const scrolled = parseToolJson(
        await lab.client.callTool({
          name: "desktop_scroll",
          arguments: { deltaX: -1, deltaY: 2, x: 200, y: 150 },
        }),
      );
      expect(scrolled.ok).toBe(true);
      expect(scrolled.deltaX).toBe(-1);
      expect(scrolled.deltaY).toBe(2);

      const zeroScroll = await lab.client.callTool({
        name: "desktop_scroll",
        arguments: { deltaX: 0, deltaY: 0 },
      });
      expect(zeroScroll.isError).toBe(true);
      expect(parseToolJson(zeroScroll).errors[0]).toContain("non-zero");

      const halfPosition = await lab.client.callTool({
        name: "desktop_scroll",
        arguments: { deltaX: 0, deltaY: 1, x: 10 },
      });
      expect(halfPosition.isError).toBe(true);
      expect(parseToolJson(halfPosition).errors[0]).toContain("both x and y");

      const dragged = parseToolJson(
        await lab.client.callTool({
          name: "desktop_drag",
          arguments: {
            fromX: 50,
            fromY: 50,
            toX: 250,
            toY: 200,
            durationMs: 200,
          },
        }),
      );
      expect(dragged.ok).toBe(true);
      expect(dragged.button).toBe(1);

      const doubleClicked = parseToolJson(
        await lab.client.callTool({
          name: "desktop_double_click",
          arguments: { x: 60, y: 60 },
        }),
      );
      expect(doubleClicked.ok).toBe(true);
      expect(doubleClicked.button).toBe(1);

      const typed = parseToolJson(
        await lab.client.callTool({
          name: "desktop_type",
          arguments: { text: "pickforge-lab" },
        }),
      );
      expect(typed.ok).toBe(true);

      const key = parseToolJson(
        await lab.client.callTool({
          name: "desktop_key",
          arguments: { key: "Return" },
        }),
      );
      expect(key.ok).toBe(true);

      const marker = "pf409-private-key-marker";
      const refused = await lab.client.callTool({
        name: "desktop_key",
        arguments: { key: `${marker}\u0000Tab` },
      });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused)).not.toContain(marker);

      const destroyed = parseToolJson(
        await lab.client.callTool({
          name: "session_destroy",
          arguments: { sessionId: session.id },
        }),
      );
      expect(destroyed.ok, JSON.stringify(destroyed.errors)).toBe(true);
      expect(destroyed.destroyed).toEqual([session.id]);
      expect(await listSessions(registryEnv)).toEqual([]);
      const [manifest] = await listRuns(dirs.projectDir);
      expect(manifest).toMatchObject({
        sessionId: session.id,
        status: "completed",
      });
      const actions = await readActions(
        path.join(
          dirs.projectDir,
          ".picklab",
          "runs",
          manifest!.runId,
        ),
      );
      const keyActions = actions.filter(
        (action) => "tool" in action && action.tool === "desktop_key",
      );
      expect(keyActions).toHaveLength(1);
      expect(keyActions[0]).toMatchObject({
        target: { length: 6, inputType: "other" },
      });
      expect(
        fs.existsSync(
          path.join(
            dirs.projectDir,
            ".picklab",
            "runs",
            `.active-${session.id}.json`,
          ),
        ),
      ).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  it("binds visual matching to approved pixels and checks the choice against the padded image", async () => {
    const created = parseToolJson(await lab.client.callTool({
      name: "session_create", arguments: { type: "desktop", width: 800, height: 600 },
    }));
    const session = created.sessions[0].id;
    const region = { x: 16, y: 20, width: 240, height: 140 };
    const reply = (choice: string, noul: number) => Response.json({ answers: {
      slot: { choice, confidence: 1 }, visible: { noul },
      location: { confidence: 0.95, box: { left: 0, right: 0.5, top: 0, bottom: 0.5 } },
    } });
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(reply("slot0", 0.1))
      .mockResolvedValueOnce(reply("slot1", 1)).mockResolvedValueOnce(reply("slot0", 1));
    try {
      const { digest } = parseToolJson(await lab.client.callTool({
        name: "desktop_region", arguments: { session, region, inline: false },
      }));
      const match = async (before: string, share: boolean) => parseToolJson(await lab.client.callTool({
        name: "desktop_visual_action", arguments: {
          session, region, before, share, target: "Report",
          controls: [
            { id: "local-action", bounds: { ...region, width: 140 } },
            { id: "other", bounds: { ...region, x: 156, width: 100 } },
          ],
        },
      }));
      expect((await match(digest, false)).ok).toBe(false);
      expect((await match("0".repeat(64), true)).ok).toBe(false);
      expect(fetch).not.toHaveBeenCalled();
      expect((await match(digest, true)).ok).toBe(false);
      expect((await match(digest, true)).ok).toBe(false);
      expect(await match(digest, true)).toMatchObject({
        ok: true, selected: "local-action", completed: [],
        suggestedStep: { id: "local-action", region, before: digest, action: { kind: "click", x: 86, y: 90 } },
      });
      const body = String(fetch.mock.calls[0]![1]?.body);
      for (const local of [session, digest, "fixture", "local-action"]) expect(body).not.toContain(local);
      const [asset] = Object.values(JSON.parse(body).assets) as { data_base64: string }[];
      const png = Buffer.from(asset!.data_base64, "base64");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([280, 280]);
    } finally {
      fetch.mockRestore();
      await lab.client.callTool({ name: "session_destroy", arguments: { sessionId: session } });
    }
  }, TEST_TIMEOUT_MS);

  it("rejects stale pixels and steers only the active desktop run", async () => {
    const created = parseToolJson(await lab.client.callTool({
      name: "session_create", arguments: { type: "desktop", width: 800, height: 600 },
    }));
    const session = created.sessions[0].id;
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      lab.client.callTool({ name, arguments: { session, ...args } });
    const region = { x: 4, y: 4, width: 60, height: 48 };
    try {
      const initial = await call("desktop_region", { region });
      const before = parseToolJson(initial).digest;
      expect(initial.content).toHaveLength(2);
      const same = await call("desktop_region", { region, known: before });
      expect(parseToolJson(same).unchanged).toBe(true);
      expect(same.content).toHaveLength(1);
      const item = { region, before, after: "0".repeat(64), id: "one", action: { kind: "click", x: 9, y: 9 } };
      const stale = await call("desktop_sequence", {
        steps: [{ ...item, before: item.after, after: before }],
      });
      expect(parseToolJson(stale).errors[0]).toContain("No input sent");
      const result = call("desktop_sequence", { steps: [item, { ...item, id: "two" }] });
      const status = async () => parseToolJson(await call("desktop_steer"));
      await expect.poll(async () => (await status()).current).toBe("one");
      const { run, revision } = await status();
      const steer = async (change: object, version = revision, token = run) =>
        parseToolJson(await call("desktop_steer", { run: token, revision: version, change }));
      expect((await call("desktop_click", { x: 9, y: 9 })).isError).toBe(true);
      expect((await steer({ kind: "stop" }, undefined, "old")).ok).toBe(false);
      let respond!: (response: Response) => void;
      const held = new Promise<Response>(resolve => { respond = resolve; });
      const fetch = vi.spyOn(globalThis, "fetch").mockReturnValue(held);
      try {
        const blind = await lab.client.callTool({
          name: "desktop_suggest_priority",
          arguments: { instruction: "prioritize report", tasks: [{ id: "two", label: "report" }] },
        });
        expect(parseToolJson(blind).errors[0]).toContain("Include active");
        expect(fetch).not.toHaveBeenCalled();
        const advice = lab.client.callTool({
          name: "desktop_suggest_priority", arguments: {
            active: { session, run, revision }, instruction: "prioritize report",
            tasks: [{ id: "two", label: "report" }],
          },
        });
        await expect.poll(() => fetch.mock.calls.length).toBe(1);
        const invalid = await lab.client.callTool({
          name: "desktop_suggest_priority", arguments: {
            active: { session, run, revision }, instruction: "prioritize report",
            tasks: [{ id: "two", label: "report" }, { id: "two", label: "chart" }],
          },
        });
        expect(parseToolJson(invalid).errors[0]).toContain("distinct");
        expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(false);
        expect((await steer({ kind: "later", step: { ...item, id: "three" } })).pending).toEqual(["two", "three"]);
        respond(Response.json({ answers: {
          intent: { choice: "first", confidence: 1 }, target: { choice: "task0", confidence: 1 },
        } }));
        expect(parseToolJson(await advice).errors[0]).toContain("Stale queue");
      } finally {
        fetch.mockRestore();
      }
      expect((await steer({ kind: "only", id: "two" })).ok).toBe(false);
      expect((await steer({ kind: "first", id: "three" }, revision + 1)).pending).toEqual(["three", "two"]);
      await steer({ kind: "only", id: "two" }, revision + 2);
      expect(parseToolJson(await result)).toMatchObject({
        ok: false, stopping: true, completed: [], current: "one", pending: ["two"],
      });
      expect((await status()).ok).toBe(false);
    } finally {
      await lab.client.callTool({ name: "session_destroy", arguments: { sessionId: session } });
    }
  }, TEST_TIMEOUT_MS);
});
