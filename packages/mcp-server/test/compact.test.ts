import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../src/index.js";
import { captureCanonicalTools, listMappedCanonicalTools } from "../src/tools/compact.js";
import { makeLabDirs, parseToolJson, removeLabDirs, type LabDirs } from "./helpers.js";

const COMPACT_EXPECTED_TOOLS = [
  "brontes_session",
  "brontes_observe",
  "brontes_act",
  "brontes_wait",
  "brontes_takeover",
  "brontes_evidence",
  "brontes_unslop",
  "request_user_input",
];

let dirs: LabDirs;

beforeEach(() => {
  dirs = makeLabDirs();
});

afterEach(() => {
  removeLabDirs(dirs);
});

async function connectCompact(envExtra: Record<string, string> = {}): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const server = createMcpServer({
    projectDir: dirs.projectDir,
    env: { PICKFORGE_HOME: dirs.home, BRONTES_MCP_PROFILE: "compact", ...envExtra },
  });
  const client = new Client({ name: "compact-test", version: "1.0.0" });
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  await server.connect(sT);
  await client.connect(cT);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("BRONTES_MCP_PROFILE=compact and brontes_unslop (#661)", () => {
  it("exposes 8 compact verbs, maps only live canonical tools, validates schemas, and uses compact prompts", async () => {
    const captured = captureCanonicalTools({ projectDir: dirs.projectDir, env: { PICKFORGE_HOME: dirs.home } });
    for (const canonical of listMappedCanonicalTools()) {
      expect(captured.has(canonical), `mapped tool ${canonical} missing`).toBe(true);
    }

    const conn = await connectCompact();
    try {
      const { tools } = await conn.client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...COMPACT_EXPECTED_TOOLS].sort());

      const { prompts } = await conn.client.listPrompts();
      expect(prompts.map((p) => p.name)).toEqual(["device_pass"]);
      const dp = await conn.client.getPrompt({ name: "device_pass", arguments: { scenario: "checkout" } });
      const promptText = JSON.stringify(dp.messages);
      expect(promptText).toContain("brontes_act");
      expect(promptText).not.toContain("desktop_click");
      expect(promptText).not.toContain("android_install_apk");

      const statusRes = await conn.client.callTool({
        name: "brontes_session",
        arguments: { action: "status", params: {} },
      });
      expect(parseToolJson(statusRes).ok).toBe(true);

      const invalidRes = await conn.client.callTool({
        name: "brontes_session",
        arguments: { action: "status", params: { unknownField: true } },
      });
      const invalidBody = parseToolJson(invalidRes);
      expect(invalidBody.ok).toBe(false);
      expect(String((invalidBody.errors as string[])[0])).toMatch(/Invalid params for session_status/);

      const badObserve = await conn.client.callTool({
        name: "brontes_observe",
        arguments: { target: "desktop", kind: "logcat" },
      });
      expect(parseToolJson(badObserve).ok).toBe(false);
    } finally {
      await conn.close();
    }
  });

  it("confines symlinks and file:// URIs, redacts metadata, checks real target state, and merges limits", async () => {
    const outsideFile = path.join(dirs.home, "outside.dart");
    fs.writeFileSync(outsideFile, "// secret\n", "utf8");
    const libDir = path.join(dirs.projectDir, "lib", "checkout");
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(path.join(libDir, "pay_button.dart"), "// ok\n", "utf8");
    fs.symlinkSync(outsideFile, path.join(libDir, "escape.dart"));

    const conn = await connectCompact();
    try {
      const res = await conn.client.callTool({
        name: "brontes_unslop",
        arguments: {
          viewport: { width: 390, height: 844 },
          boundsUnit: "logical",
          maxFindings: 2,
          includeMatrix: true,
          nodes: [
            {
              ref: "sym-node",
              role: "button",
              clickable: true,
              enabled: true,
              bounds: { x: 10, y: 10, width: 20, height: 20 },
              framework: "react",
              component: "PayBtn password=SUPER_SECRET_123",
              source: { file: "lib/checkout/escape.dart", line: 5, confidence: "exact" },
            },
            {
              ref: "uri-node",
              role: "button",
              clickable: true,
              enabled: false,
              bounds: { x: 10, y: 80, width: 48, height: 48 },
              label: "Disabled",
              framework: "react",
              source: { file: "file:///outside/secret.dart", line: 9, confidence: "exact" },
            },
          ],
          flutterSummaryTree: {
            valueId: { bad: "object" },
            widgetRuntimeType: "Column",
            children: [
              {
                valueId: "btn-1",
                widgetRuntimeType: "ElevatedButton",
                bounds: { x: 16, y: 120, width: 32, height: 32 },
                creationLocation: {
                  file: `file://${dirs.projectDir}/lib/checkout/pay_button.dart`,
                  line: 42,
                },
                children: [{ widgetRuntimeType: "Text", textPreview: "Pay" }],
              },
            ],
          },
          rawRuntimeErrors: [
            `A RenderFlex overflowed by 24.0 pixels on the right at (file://${dirs.projectDir}/lib/checkout/pay_button.dart:88:5)`,
          ],
          // Disabled target must NOT trigger a dead-control false positive.
          deadControl: {
            targetRef: "uri-node",
            beforeTreeDigest: "abc",
            afterTreeDigest: "abc",
            beforeFrameDigest: "def",
            afterFrameDigest: "def",
          },
        },
      });
      const body = parseToolJson(res);
      expect(body.ok).toBe(true);
      expect(body.passed).toBe(false);
      expect((body.findings as unknown[]).length).toBeLessThanOrEqual(2);
      expect(body.truncated).toBe(true);
      const checks = body.checks as Array<{ name: string; status: string }>;
      expect(checks.find((c) => c.name === "unslop:dead-control")?.status).toBe("passed");
      const serialized = JSON.stringify(body.findings);
      expect(serialized).not.toContain("SUPER_SECRET_123");
      expect(serialized).not.toContain("escape.dart");
      expect(serialized).not.toContain("/outside/secret.dart");

      // Active clickable target with unchanged digests reports dead-control check failure,
      // matching original refs before redaction so colliding redacted refs never mask an enabled control.
      const deadRes = await conn.client.callTool({
        name: "brontes_unslop",
        arguments: {
          viewport: { width: 390, height: 844 },
          boundsUnit: "logical",
          nodes: [
            {
              ref: "btn password=FIRST_SECRET",
              role: "button",
              label: "Disabled",
              clickable: true,
              enabled: false,
              bounds: { x: 16, y: 16, width: 64, height: 48 },
              framework: "flutter",
            },
            {
              ref: "btn password=SECOND_SECRET",
              role: "button",
              label: "Save",
              clickable: true,
              enabled: true,
              bounds: { x: 16, y: 80, width: 64, height: 48 },
              framework: "flutter",
            },
          ],
          deadControl: {
            targetRef: "btn password=SECOND_SECRET",
            beforeTreeDigest: "same",
            afterTreeDigest: "same",
            beforeFrameDigest: "same",
            afterFrameDigest: "same",
          },
        },
      });
      const deadBody = parseToolJson(deadRes);
      expect(deadBody.passed).toBe(false);
      expect((deadBody.counts as { failed: number }).failed).toBe(1);
      expect(
        (deadBody.checks as Array<{ name: string; status: string }>).find((c) => c.name === "unslop:dead-control")?.status,
      ).toBe("failed");
      expect(JSON.stringify(deadBody)).not.toContain("SECOND_SECRET");
    } finally {
      await conn.close();
    }
  });
});
