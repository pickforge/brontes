import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createMcpServer } from "../src/index.js";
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
  it("exposes exactly the 8 compact target-polymorphic verbs and validates canonical schemas", async () => {
    const conn = await connectCompact();
    try {
      const { tools } = await conn.client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual([...COMPACT_EXPECTED_TOOLS].sort());

      // Dispatches brontes_session(action="status") cleanly through canonical session_status.
      const statusRes = await conn.client.callTool({
        name: "brontes_session",
        arguments: { action: "status", params: {} },
      });
      const statusBody = parseToolJson(statusRes);
      expect(statusBody.ok).toBe(true);
      expect(Array.isArray(statusBody.sessions)).toBe(true);

      // Strict canonical Zod validation rejects unknown/malformed params.
      const invalidRes = await conn.client.callTool({
        name: "brontes_session",
        arguments: { action: "status", params: { unknownField: true } },
      });
      const invalidBody = parseToolJson(invalidRes);
      expect(invalidBody.ok).toBe(false);
      expect(String((invalidBody.errors as string[])[0])).toMatch(/Invalid params for session_status/);

      // Rejects unsupported target+kind combinations cleanly.
      const badObserve = await conn.client.callTool({
        name: "brontes_observe",
        arguments: { target: "desktop", kind: "logcat" },
      });
      const badObserveBody = parseToolJson(badObserve);
      expect(badObserveBody.ok).toBe(false);
      expect(String((badObserveBody.errors as string[])[0])).toMatch(/Unsupported observation kind/);
    } finally {
      await conn.close();
    }
  });

  it("evaluates Flutter summary trees, confines source paths to projectDir, and detects dead controls", async () => {
    const conn = await connectCompact();
    try {
      const res = await conn.client.callTool({
        name: "brontes_unslop",
        arguments: {
          viewport: { width: 390, height: 844 },
          boundsUnit: "logical",
          includeMatrix: true,
          flutterSummaryTree: {
            valueId: "root",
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
              {
                valueId: "btn-ext",
                widgetRuntimeType: "IconButton",
                bounds: { x: 16, y: 200, width: 48, height: 48 },
                creationLocation: {
                  file: "file:///outside/secret/other.dart",
                  line: 10,
                },
              },
            ],
          },
          rawRuntimeErrors: [
            `A RenderFlex overflowed by 24.0 pixels on the right at (file://${dirs.projectDir}/lib/checkout/pay_button.dart:88:5)`,
            "Unhandled error at file:///outside/private/leak.dart:7:1",
          ],
          deadControl: {
            targetRef: "btn-1",
            targetLabel: "Pay",
            targetSource: { file: "../../etc/passwd", line: 1, confidence: "exact" },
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
      expect(Array.isArray(body.matrix)).toBe(true);
      const findings = body.findings as Array<{ kind: string; source?: { file: string }; message: string }>;
      expect(findings.some((f) => f.kind === "small-touch-target" && f.source?.file === "lib/checkout/pay_button.dart")).toBe(true);
      expect(findings.some((f) => f.kind === "overflow" && f.source?.file === "lib/checkout/pay_button.dart")).toBe(true);
      expect(findings.some((f) => f.kind === "dead-control" && f.source === undefined)).toBe(true);
      const serialized = JSON.stringify(findings);
      expect(serialized).not.toContain("/outside/secret");
      expect(serialized).not.toContain("/outside/private");
      expect(serialized).not.toContain("etc/passwd");
    } finally {
      await conn.close();
    }
  });
});
