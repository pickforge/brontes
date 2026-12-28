import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  recordEvidenceOutcome, writeEvidenceReport, appendAction, createRun, isProcessGroupAlive,
  appendLearnMoment, approveLearnDraft, createLearnSession, finishLearnSession, requireLearnSession, toLearnContractSnapshot,
} from "@pickforge/lab-core";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { imageContent } from "../src/context.js";
import { createMcpServer } from "../src/index.js";
import {
  connectLab,
  makeLabDirs,
  parseToolJson,
  PLANTED_TOKEN,
  removeLabDirs,
  MINI_PNG,
  writeDesktopSessionRecord,
  writeScript,
  writeSyntheticRun,
  type ConnectedLab,
  type LabDirs,
} from "./helpers.js";

const EXPECTED_TOOLS = [
  "peer_files",
  "peer_get",
  "peer_inbox",
  "peer_list",
  "peer_send",
  "profile_list",
  "session_create",
  "use_place",
  "session_status",
  "session_title",
  "session_destroy",
  "desktop_windows",
  "desktop_focus",
  "desktop_launch",
  "desktop_exec",
  "desktop_screenshot",
  "desktop_wait",
  "desktop_region",
  "desktop_sequence",
  "desktop_steer",
  "desktop_click",
  "desktop_move",
  "desktop_scroll",
  "desktop_drag",
  "desktop_double_click",
  "desktop_type",
  "desktop_key",
  "desktop_record_start",
  "desktop_record_stop",
  "android_start",
  "android_install_apk",
  "android_launch_app",
  "android_screenshot",
  "android_tap",
  "android_swipe",
  "android_type",
  "android_back",
  "android_home",
  "android_get_ui_tree",
  "android_logcat",
  "android_run_adb",
  "android_device_state",
  "android_sequence",
  "artifact_list",
  "artifact_report",
  "evidence_outcome",
  "takeover_status",
  "takeover_wait",
  "request_takeover",
  "learn_start",
  "learn_control",
  "learn_import_video",
  "learn_status",
  "learn_edit",
  "learn_undo",
  "learn_export",
  "brontes_unslop",
  "request_user_input",
];

let dirs: LabDirs;
let lab: ConnectedLab;

beforeEach(async () => {
  dirs = makeLabDirs();
  lab = await connectLab({
    projectDir: dirs.projectDir,
    env: { PICKFORGE_HOME: dirs.home, PATH: dirs.binDir },
  });
});

afterEach(async () => {
  await lab.close();
  removeLabDirs(dirs);
});

describe("tool inventory", () => {
  it.each(["desktop", "android"])("loads only the %s workflow and shared tools", async (profile) => {
    const scoped = await connectLab({
      projectDir: dirs.projectDir, env: { PICKFORGE_HOME: dirs.home, BRONTES_MCP_PROFILE: profile },
    });
    try {
      const names = (await scoped.client.listTools()).tools.map(t => t.name);
      expect(names).toContain("session_destroy");
      expect(names).toContain(`${profile}_screenshot`);
      expect(names).not.toContain(profile === "desktop" ? "android_tap" : "desktop_click");
      expect(names).not.toContain("learn_start");
      expect(names).toContain("request_takeover");
      const prompts = (await scoped.client.listPrompts()).prompts.map(p => p.name);
      expect(prompts.includes("debug-android-apk")).toBe(profile === "android");
      expect(prompts.includes("preview-flutter-component")).toBe(profile === "desktop");
    } finally {
      await scoped.close();
    }
  });

  it("lists every Pickforge tool with an input schema and description", async () => {
    const { tools } = await lab.client.listTools();
    const names = tools.map((tool) => tool.name);
    for (const expected of EXPECTED_TOOLS) {
      expect(names).toContain(expected);
    }
    expect(names).toHaveLength(EXPECTED_TOOLS.length);
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.description).toBeTruthy();
    }
  });
});

describe("artifact report", () => {
  it("includes a deterministic redacted evidence timeline", async () => {
    const runId = "20260609-120000-evidence";
    const { dir } = writeSyntheticRun(dirs.projectDir, runId);
    const manifestPath = path.join(dir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.evidenceVersion = 1;
    manifest.actionLog = "actions.jsonl";
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    fs.writeFileSync(
      path.join(dir, "actions.jsonl"),
      [
        JSON.stringify({
          actionId: "second",
          source: "mcp",
          tool: "desktop_type",
          startedAt: "2026-06-09T12:00:04.000Z",
          status: "error",
          error: `Authorization: Bearer ${PLANTED_TOKEN}`,
        }),
        JSON.stringify({
          actionId: "first",
          source: "mcp",
          tool: "desktop_click",
          startedAt: "2026-06-09T12:00:03.000Z",
          status: "ok",
        }),
        "",
      ].join("\n"),
    );

    const result = await lab.client.callTool({
      name: "artifact_report",
      arguments: { runId },
    });
    expect(result.isError).toBeFalsy();
    const report = parseToolJson(result).report as string;
    expect(report.indexOf("Step 1: mcp / desktop_click")).toBeLessThan(
      report.indexOf("Step 2: mcp / desktop_type"),
    );
    expect(report).toContain("[REDACTED]");
    expect(report).not.toContain(PLANTED_TOKEN);
  });

  it("recovers orphan evidence through artifact_report in the configured write root", async () => {
    const run = await createRun(dirs.projectDir, "orphan", {
      evidence: true, sessionId: "brow-orphan",
    }, { PICKFORGE_HOME: dirs.home, PICKFORGE_STORAGE_MODE: "project-local" });
    await appendAction(run, {
      actionId: "mcp", source: "mcp", tool: "synthetic", status: "ok", startedAt: "2026-06-09T12:00:00.000Z",
    });
    const before = fs.readFileSync(path.join(run.dir, "actions.jsonl"));
    const result = await lab.client.callTool({
      name: "artifact_report", arguments: { runId: run.runId, finalizeOrphans: true },
    });
    expect(result.isError).toBeFalsy();
    const report = parseToolJson(result);
    expect(report.manifest.status).toBe("orphaned");
    expect(report.report).toContain("mcp / synthetic");
    expect(report.recovery.sessions[0].sessionId).toBe("brow-orphan");
    expect(fs.readFileSync(report.recovery.sessions[0].index, "utf8")).toContain(`${run.runId}/report.html`);
    expect(fs.readFileSync(path.join(run.dir, "actions.jsonl"))).toEqual(before);
  });

  it("fails closed for an unsafe evidence journal", async () => {
    const runId = "20260609-120000-unsafe-evidence";
    const { dir } = writeSyntheticRun(dirs.projectDir, runId);
    const manifestPath = path.join(dir, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.evidenceVersion = 1;
    manifest.actionLog = "actions.jsonl";
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    fs.symlinkSync(manifestPath, path.join(dir, "actions.jsonl"));

    const result = await lab.client.callTool({
      name: "artifact_report",
      arguments: { runId },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("Unsafe run catalog file");
  });
});

describe("desktop isolation tools", () => {
  it.each(["desktop_launch", "desktop_exec"])(
    "confines %s cwd to the project directory",
    async (tool) => {
      const id = writeDesktopSessionRecord(dirs.home, dirs.projectDir);
      for (const cwd of ["/etc", "../"]) {
        const result = await lab.client.callTool({
          name: tool,
          arguments: { session: id, command: "true", cwd },
        });
        expect(result.isError).toBe(true);
        expect(parseToolJson(result).errors.join("\n")).toContain(
          "working directory outside the project directory",
        );
      }
    },
  );

  it("executes a command as an argv array and waits for its client window", async () => {
    const id = writeDesktopSessionRecord(dirs.home, dirs.projectDir);
    const searchMarker = path.join(dirs.root, "xdotool-searched");
    writeScript(
      path.join(dirs.binDir, "xdotool"),
      'case "$1" in\n  search)\n' +
        `    if [ -f "${searchMarker}" ]; then echo 4242; else : > "${searchMarker}"; exit 1; fi ;;\n` +
        "  getwindowname) echo pickforge-mcp-window ;;\nesac",
    );
    const command = path.join(dirs.root, "mcp-exec");
    const capture = path.join(dirs.root, "mcp-exec.txt");
    writeScript(
      command,
      `printf 'DISPLAY=%s\\nGDK_BACKEND=%s\\nARG=%s\\nHOME=%s\\n' "$DISPLAY" "$GDK_BACKEND" "$1" "$HOME" > "${capture}"\nexec /bin/sleep 30`,
    );

    const result = await lab.client.callTool({
      name: "desktop_exec",
      arguments: {
        session: id,
        command,
        args: ["hello world"],
        windowTimeoutMs: 1000,
      },
    });
    const report = parseToolJson(result);
    try {
      expect(report.ok).toBe(true);
      expect(report.processGroupId).toBe(report.pid);
      expect(report.windowCount).toBe(1);
      expect(report.windows).toEqual([
        { id: "4242", name: "pickforge-mcp-window" },
      ]);
      expect(fs.readFileSync(capture, "utf8")).toBe(
        `DISPLAY=:987\nGDK_BACKEND=x11\nARG=hello world\nHOME=${path.join(dirs.home, "sessions", id, "runtime", "home")}\n`,
      );
    } finally {
      if (typeof report.pid === "number") {
        try {
          process.kill(-report.pid, "SIGTERM");
        } catch {
          // The test command has already exited.
        }
      }
    }
  });

  it("stops a possibly escaped command when no client window appears", async () => {
    const id = writeDesktopSessionRecord(dirs.home, dirs.projectDir);
    const pidFile = path.join(dirs.root, "windowless.pid");
    const command = path.join(dirs.root, "windowless-command");
    writeScript(path.join(dirs.binDir, "xdotool"), "exit 1");
    writeScript(command, `echo $$ > "${pidFile}"\nexec /bin/sleep 30`);

    const result = await lab.client.callTool({
      name: "desktop_exec",
      arguments: { session: id, command, windowTimeoutMs: 100 },
    });

    expect(result.isError).toBe(true);
    const report = parseToolJson(result);
    expect(report.errors.join("\n")).toContain("Pickforge stopped process group");
    expect(report.errors.join("\n")).toContain("--window-timeout");
    const processGroupId = Number(fs.readFileSync(pidFile, "utf8").trim());
    const deadline = Date.now() + 2_000;
    while (isProcessGroupAlive(processGroupId) && Date.now() < deadline) {
      await sleep(20);
    }
    expect(isProcessGroupAlive(processGroupId)).toBe(false);
  });

  it("screenshots without xdotool and returns only the missing-tool warning", async () => {
    const id = writeDesktopSessionRecord(dirs.home, dirs.projectDir);
    const fixture = path.join(dirs.root, "mini.png");
    fs.writeFileSync(fixture, MINI_PNG);
    writeScript(
      path.join(dirs.binDir, "import"),
      `for arg in "$@"; do out="$arg"; done\n/bin/cp "${fixture}" "$out"`,
    );

    const result = await lab.client.callTool({
      name: "desktop_screenshot",
      arguments: { session: id, out: "shot.png" },
    });
    const report = parseToolJson(result);
    expect(report.ok).toBe(true);
    expect(report.windowCount).toBeUndefined();
    expect(report.imageSize).toEqual({ width: 1, height: 1 });
    expect(report.displaySize).toEqual({ width: 1, height: 1 });
    expect(report.scale).toBe(1);
    expect(report.inputCoordinates).toBe("image-pixels");
    expect(report.warnings).toEqual([expect.stringContaining("xdotool")]);
    expect(report.warnings[0]).toContain("missing");
    expect(report.warnings[0]).not.toContain("escaped the lab");
  });

  it("reports a zero-window screenshot with the shared escape warning", async () => {
    const id = writeDesktopSessionRecord(dirs.home, dirs.projectDir);
    const fixture = path.join(dirs.root, "mini.png");
    fs.writeFileSync(fixture, MINI_PNG);
    writeScript(path.join(dirs.binDir, "xdotool"), "exit 1");
    writeScript(
      path.join(dirs.binDir, "import"),
      `for arg in "$@"; do out="$arg"; done\n/bin/cp "${fixture}" "$out"`,
    );

    const result = await lab.client.callTool({
      name: "desktop_screenshot",
      arguments: { session: id, out: "shot.png" },
    });
    const report = parseToolJson(result);
    expect(report.ok).toBe(true);
    expect(report.windowCount).toBe(0);
    expect(report.imageSize).toEqual({ width: 1, height: 1 });
    expect(report.warnings).toEqual([
      expect.stringContaining("may have escaped the lab"),
    ]);
    expect(report.warnings[0]).toContain("opened on your real desktop");
  });

  it("waits for a named window and times out a pixel wait", async () => {
    const id = writeDesktopSessionRecord(dirs.home, dirs.projectDir);
    const baseline = path.join(dirs.projectDir, "base.png");
    fs.writeFileSync(baseline, MINI_PNG);
    writeScript(
      path.join(dirs.binDir, "import"),
      `for arg in "$@"; do out="$arg"; done\n/bin/cp "${baseline}" "$out"`,
    );
    writeScript(
      path.join(dirs.binDir, "maim"),
      `for arg in "$@"; do out="$arg"; done\n/bin/cp "${baseline}" "$out"`,
    );
    writeScript(
      path.join(dirs.binDir, "xdotool"),
      'case "$1" in\n  search) echo 7 ;;\n  getwindowname) echo Ready Window ;;\nesac',
    );
    writeScript(path.join(dirs.binDir, "convert"), 'exec /usr/bin/convert "$@"');
    writeScript(path.join(dirs.binDir, "magick"), 'exec /usr/bin/magick "$@"');

    const named = parseToolJson(
      await lab.client.callTool({
        name: "desktop_wait",
        arguments: { session: id, window: "Ready", timeoutMs: 1000 },
      }),
    );
    expect(named.ok).toBe(true);
    expect(named.reason).toBe("window");
    expect(named.window).toEqual({ id: "7", name: "Ready Window" });
    expect(named.sampled).toBe(true);

    const timed = parseToolJson(
      await lab.client.callTool({
        name: "desktop_wait",
        arguments: { session: id, baseline: "base.png", timeoutMs: 200 },
      }),
    );
    expect(timed.ok).toBe(true);
    expect(timed.reason).toBe("timeout");

    const outside = await lab.client.callTool({
      name: "desktop_wait",
      arguments: { session: id, baseline: "/tmp/not-a-lab-screenshot.png" },
    });
    expect(outside.isError).toBe(true);
    expect(parseToolJson(outside).errors.join("\n")).toMatch(/project directory|verified run/);

    writeScript(
      path.join(dirs.binDir, "xdotool"),
      `case "$1" in\n  search) echo 8 ;;\n  getwindowname) echo token=${PLANTED_TOKEN} ;;\nesac`,
    );
    const leaked = parseToolJson(
      await lab.client.callTool({
        name: "desktop_wait",
        arguments: { session: id, window: "token", timeoutMs: 1000 },
      }),
    );
    expect(leaked.ok).toBe(true);
    expect(JSON.stringify(leaked)).not.toContain(PLANTED_TOKEN);
  });
});

describe("empty lab", () => {
  it("requires a session id or all flag for session_destroy", async () => {
    const result = await lab.client.callTool({
      name: "session_destroy",
      arguments: {},
    });
    expect(result.isError).toBe(true);
  });

  it("fails desktop tools with an actionable error when no session runs", async () => {
    const result = await lab.client.callTool({
      name: "desktop_click",
      arguments: { x: 1, y: 2 },
    });
    expect(result.isError).toBe(true);
    const report = parseToolJson(result);
    expect(report.errors[0]).toContain("No running desktop session");
    expect(report.errors[0]).toContain("session_create");
  });
});

describe("session title", () => {
  it("sets, shows and clears the title of a session", async () => {
    const id = writeDesktopSessionRecord(dirs.home, dirs.projectDir);
    const set = parseToolJson(await lab.client.callTool({
      name: "session_title",
      arguments: { sessionId: id, title: "  Pickforge\u202e GitHub issues " },
    }));
    expect(set).toMatchObject({ ok: true, sessionId: id, title: "Pickforge GitHub issues" });
    const status = parseToolJson(await lab.client.callTool({ name: "session_status", arguments: { sessionId: id } }));
    expect(status.sessions[0].title).toBe("Pickforge GitHub issues");
    const cleared = parseToolJson(await lab.client.callTool({ name: "session_title", arguments: { sessionId: id, title: "" } }));
    expect(cleared).toMatchObject({ ok: true, title: null });
  });
});

describe("inline image content", () => {
  it("reports a reason when the image cannot be inlined", async () => {
    const big = path.join(dirs.root, "big.png");
    fs.writeFileSync(big, Buffer.alloc(2 * 1024 * 1024 + 1));
    const image = await imageContent(big);
    expect(image.content).toEqual([]);
    expect(image.meta.inlineImage).toBe(false);
    expect(image.meta.inlineImageReason).toContain(`read it from ${big}`);
  });
});

describe("server context", () => {
  it("falls back to PICKFORGE_PROJECT_DIR from the environment", async () => {
    const projectDir = path.join(dirs.root, "env-project");
    const server = createMcpServer({
      env: {
        PICKFORGE_HOME: dirs.home,
        PATH: dirs.binDir,
        PICKFORGE_PROJECT_DIR: projectDir,
      },
    });
    const client = new Client({ name: "pickforge-lab-test", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const report = parseToolJson(
        await client.callTool({ name: "artifact_list", arguments: {} }),
      );
      expect(report.projectDir).toBe(projectDir);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

it("records acceptance outcomes through MCP with redaction and typed validation errors", async () => {
  const run = await createRun(dirs.projectDir, "acceptance", { evidence: true }, { PICKFORGE_HOME: dirs.home, PICKFORGE_STORAGE_MODE: "project-local" });
  const args = { runId: run.runId, scenario: `token=${PLANTED_TOKEN}`, notes: `token=${PLANTED_TOKEN}`, status: "pass", inspectedScreenshots: ["screenshots/accepted.png"] };
  const missing = parseToolJson(await lab.client.callTool({ name: "evidence_outcome", arguments: args }));
  expect(missing.ok).toBe(false);
  expect(missing.errors.join(" ")).toContain("screenshots/accepted.png");
  fs.writeFileSync(path.join(run.dir, "screenshots/accepted.png"), "png");
  const noInteraction = parseToolJson(await lab.client.callTool({ name: "evidence_outcome", arguments: args }));
  expect(noInteraction.ok).toBe(false);
  expect(noInteraction.errors.join(" ")).toContain("Recording alone");
  await appendAction(run, { actionId: "click", source: "mcp", tool: "desktop_click", status: "ok", startedAt: new Date().toISOString() });
  await run.finish();
  const result = await lab.client.callTool({ name: "evidence_outcome", arguments: args });
  expect(result.isError).toBeFalsy();
  expect(parseToolJson(result).outcome.status).toBe("pass");
  expect(JSON.stringify(result)).not.toContain(PLANTED_TOKEN);
  expect(fs.readFileSync(path.join(run.dir, "actions.jsonl"), "utf8")).not.toContain(PLANTED_TOKEN);
  expect(fs.readFileSync(path.join(run.dir, "report.html"), "utf8")).toContain('class="panel outcome s-pass"');
});

it("exposes report availability and journal acceptance through existing surfaces", async () => {
  const env = { PICKFORGE_HOME: dirs.home, PICKFORGE_STORAGE_MODE: "project-local" };
  const run = await createRun(dirs.projectDir, "exposure", { evidence: true, device: { kind: "desktop", platform: "linux" } }, env);
  const report = async () => parseToolJson(await lab.client.callTool({ name: "artifact_report", arguments: { runId: run.runId } }));
  expect(await report()).toMatchObject({ reportPath: null, shareReportPath: null, shareReportBytes: null, outcome: null, device: { kind: "desktop", platform: "linux" } });
  const reportPath = path.join(run.dir, "report.html");
  expect(fs.existsSync(reportPath)).toBe(false);
  await recordEvidenceOutcome(dirs.projectDir, run.runId, { scenario: "First", status: "fail", inspectedScreenshots: [] }, env);
  await recordEvidenceOutcome(dirs.projectDir, run.runId, { scenario: "Checkout", status: "blocked", inspectedScreenshots: [] }, env);
  await run.finish();
  await writeEvidenceReport(run);
  const shareReportPath = path.join(run.dir, "report-share.html");
  const shareReportBytes = fs.statSync(shareReportPath).size;
  expect(await report()).toMatchObject({ reportPath, shareReportPath, shareReportBytes, outcome: { status: "blocked", scenario: "Checkout" } });
  fs.renameSync(shareReportPath, path.join(run.dir, "saved-share.html"));
  fs.linkSync(path.join(run.dir, "saved-share.html"), shareReportPath);
  expect(await report()).toMatchObject({ shareReportPath: null, shareReportBytes: null });
  const runs = async () => parseToolJson(await lab.client.callTool({ name: "artifact_list", arguments: {} })).runs;
  expect((await runs()).find((item: { runId: string }) => item.runId === run.runId).outcome).toBe("blocked");
  fs.renameSync(reportPath, path.join(run.dir, "saved.html"));
  fs.symlinkSync("saved.html", reportPath);
  expect((await report()).reportPath).toBeNull();
  fs.appendFileSync(path.join(run.dir, "actions.jsonl"), "corrupt\n");
  expect((await runs()).find((item: { runId: string }) => item.runId === run.runId).outcome).toBeNull();
  const bare = await createRun(dirs.projectDir, "bare", { evidence: true }, env);
  await bare.finish();
  const bareReport = parseToolJson(await lab.client.callTool({ name: "artifact_report", arguments: { runId: bare.runId } }));
  expect(bareReport).toMatchObject({ device: null, reportPath: null, outcome: null });
});

describe("learn tools", () => {
  const learnEnv = (): Record<string, string> => ({ ...process.env, PICKFORGE_HOME: dirs.home }) as Record<string, string>;
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await lab.client.callTool({ name, arguments: args });
    return { isError: result.isError === true, json: parseToolJson(result) };
  };
  async function seed(projectDir: string): Promise<string> {
    const rec = await createLearnSession(
      { sourceKind: "browser-tab", sourceSessionId: "brow-1", projectDir, selectedTarget: { kind: "browser-tab", targetId: "t1", title: "Portal" } },
      learnEnv(),
    );
    await appendLearnMoment(rec.id, { kind: "click", target: { role: "button", label: "Enviar" } }, learnEnv());
    await finishLearnSession(rec.id, { title: "Enviar" }, learnEnv());
    return rec.id;
  }

  it("scopes status, edit, undo and control to the project and keeps approval out of MCP", async () => {
    const id = await seed(dirs.projectDir);
    const otherDir = path.join(dirs.root, "other");
    fs.mkdirSync(otherDir);
    const foreign = await seed(otherDir);

    const list = await call("learn_status", {});
    expect(list.json.sessions.map((s: { demoId: string }) => s.demoId)).toEqual([id]);
    expect((await call("learn_status", { demoId: id })).json.status).toBe("review");
    const refused = await call("learn_status", { demoId: foreign });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.json)).toMatch(/does not belong/);
    expect((await call("learn_edit", { demoId: foreign, title: "x" })).isError).toBe(true);
    expect((await call("learn_undo", { demoId: foreign })).isError).toBe(true);
    expect((await call("learn_control", { demoId: foreign, action: "cancel" })).isError).toBe(true);
    expect((await call("learn_start", { sourceKind: "desktop-window", session: "d", targetId: "w", redemoId: foreign })).isError).toBe(true);

    expect((await call("learn_edit", { demoId: id, title: "Novo Titulo" })).json.currentVersion).toBe(2);
    expect((await call("learn_undo", { demoId: id })).isError).toBe(false);
    const names = (await lab.client.listTools()).tools.map((t) => t.name);
    expect(names.some((n) => /approve/.test(n))).toBe(false);
  });

  it("starts and controls a demo, and confines export to the project", async () => {
    const started = await call("learn_start", { sourceKind: "desktop-window", session: "desk-1", targetId: "0x1", title: "Janela" });
    const demoId = started.json.demoId as string;
    expect(started.json.status).toBe("recording");
    expect((await call("learn_control", { demoId, action: "pause" })).json.status).toBe("paused");
    expect((await call("learn_control", { demoId, action: "resume" })).json.status).toBe("recording");
    expect((await call("learn_control", { demoId, action: "finish", title: "Fim" })).json.status).toBe("review");
    const redemo = await call("learn_start", { sourceKind: "desktop-window", session: "desk-1", targetId: "0x1", redemoId: demoId });
    expect(redemo.json.status).toBe("recording");
    expect((await call("learn_control", { demoId, action: "cancel" })).isError).toBe(false);

    const outside = await call("learn_export", { demoId, outDir: path.join(dirs.root, "outside") });
    expect(outside.isError).toBe(true);
    const unapproved = await call("learn_export", { demoId });
    expect(unapproved.isError).toBe(true);
    expect(JSON.stringify(unapproved.json)).toMatch(/approval/i);
  });

  it("exports an approved demo into the default project directory", async () => {
    const id = await seed(dirs.projectDir);
    const snap = toLearnContractSnapshot(await requireLearnSession(id, learnEnv()), learnEnv());
    await approveLearnDraft(id, { expectedVersion: snap.currentVersion, expectedDraftHash: snap.draftHash }, learnEnv());
    const exported = await call("learn_export", { demoId: id });
    expect(exported.isError).toBe(false);
    expect(fs.realpathSync(exported.json.skillMdPath)).toContain(fs.realpathSync(path.join(dirs.projectDir, ".brontes-skills")));
    const custom = await call("learn_export", { demoId: id, outDir: "skills-out" });
    expect(custom.isError).toBe(false);
  });

  it("rejects video imports outside the project", async () => {
    const outside = path.join(dirs.root, "demo.mp4");
    fs.writeFileSync(outside, "x");
    expect((await call("learn_import_video", { videoPath: outside })).isError).toBe(true);
    const bad = path.join(dirs.projectDir, "notes.txt");
    fs.writeFileSync(bad, "x");
    expect((await call("learn_import_video", { videoPath: "notes.txt", title: "t", goalHint: "g", maxFrames: 2 })).isError).toBe(true);
  });
});
