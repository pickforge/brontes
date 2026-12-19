import { describe, expect, it } from "vitest";
import {
  BRONTES_SRC_ATTRIBUTE,
  DEFAULT_UNSLOP_MATRIX,
  detectDeadControl,
  evaluateUnslopSnapshot,
  formatBrontesSourceAttr,
  measureContrastFromRgba,
  parseBrontesSourceAttr,
  parseFlutterRuntimeError,
  parseFlutterSummaryTree,
  type LosslessRgbaFrame,
  type UnslopNode,
} from "../src/index.js";

function makeSolidStripFrame(
  width: number,
  height: number,
  bg: [number, number, number],
  fg: [number, number, number],
  alpha = 255,
): LosslessRgbaFrame {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      const useFg = y >= Math.floor(height * 0.4) && y < Math.floor(height * 0.6);
      const [r, g, b] = useFg ? fg : bg;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = useFg ? alpha : 255;
    }
  }
  return { width, height, rgba, lossless: true };
}

describe("Brontes Unslop engine (#660)", () => {
  it("measures full-precision WCAG contrast and rejects transparent or malformed frames", () => {
    const high = makeSolidStripFrame(40, 40, [255, 255, 255], [17, 17, 17]);
    const borderline = makeSolidStripFrame(40, 40, [255, 255, 255], [110, 121, 120]);
    const transparent = makeSolidStripFrame(40, 40, [255, 255, 255], [0, 0, 0], 0);
    expect(measureContrastFromRgba(high, { x: 0, y: 0, width: 40, height: 40 })).toBeGreaterThan(15);
    expect(measureContrastFromRgba(transparent, { x: 0, y: 0, width: 40, height: 40 })).toBeNull();
    expect(
      measureContrastFromRgba({ width: 4, height: 4, rgba: new Uint8Array(16), lossless: true }, { x: 0, y: 0, width: 4, height: 4 }),
    ).toBeNull();

    const node: UnslopNode = {
      ref: "n1",
      role: "button",
      label: "Save",
      bounds: { x: 0, y: 0, width: 40, height: 40 },
      clickable: true,
      framework: "flutter",
      source: { file: "lib/save.dart", line: 42, confidence: "exact" },
    };
    const borderReport = evaluateUnslopSnapshot({
      viewport: { width: 390, height: 844 },
      nodes: [node],
      frame: borderline,
    });
    expect(borderReport.checks.find((c) => c.name === "unslop:contrast")?.status).toBe("failed");

    const logicalNoRatio = evaluateUnslopSnapshot({
      viewport: { width: 390, height: 844 },
      boundsUnit: "logical",
      nodes: [node],
      frame: high,
    });
    expect(logicalNoRatio.checks.find((c) => c.name === "unslop:contrast")?.status).toBe("unknown");
  });

  it("reports unknown on empty snapshots, checks all 4 overflow edges, skips nested clickables, and validates dead controls", () => {
    const empty = evaluateUnslopSnapshot({ viewport: { width: 390, height: 844 }, nodes: [] });
    expect(empty.passed).toBe(false);
    expect(empty.counts.passed).toBe(0);
    expect(empty.counts.unknown).toBe(7);

    const nodes: UnslopNode[] = [
      { ref: "card", role: "button", label: "Card", bounds: { x: 10, y: 10, width: 200, height: 80 }, clickable: true, framework: "react" },
      { ref: "inner", role: "button", label: "Edit", bounds: { x: 150, y: 20, width: 48, height: 48 }, clickable: true, framework: "react" },
      { ref: "leftClip", role: "text", label: "Clipped", bounds: { x: -20, y: 120, width: 60, height: 24 }, framework: "react" },
      { ref: "scrollItem", role: "text", label: "Below fold", bounds: { x: 10, y: 1200, width: 100, height: 40 }, inScrollable: true, framework: "react" },
    ];
    const report = evaluateUnslopSnapshot({ viewport: { width: 390, height: 844 }, boundsUnit: "logical", nodes, runtimeErrors: [] });
    expect(report.checks.find((c) => c.name === "unslop:overlap")?.status).toBe("passed");
    expect(report.findings.map((f) => f.nodeRef)).toEqual(["leftClip"]);
    expect(DEFAULT_UNSLOP_MATRIX.length).toBe(8);

    // Coincident identical buttons must still fail overlap detection.
    const coincident = evaluateUnslopSnapshot({
      viewport: { width: 390, height: 844 },
      boundsUnit: "logical",
      nodes: [
        { ref: "dup1", role: "button", label: "Buy", bounds: { x: 20, y: 20, width: 100, height: 48 }, clickable: true, framework: "react" },
        { ref: "dup2", role: "button", label: "Sell", bounds: { x: 20, y: 20, width: 100, height: 48 }, clickable: true, framework: "react" },
      ],
    });
    expect(coincident.checks.find((c) => c.name === "unslop:overlap")?.status).toBe("failed");

    expect(
      detectDeadControl({
        node: { ...nodes[0]!, enabled: false },
        beforeTreeDigest: "abc",
        afterTreeDigest: "abc",
        beforeFrameDigest: "def",
        afterFrameDigest: "def",
      }),
    ).toBeNull();
    expect(
      detectDeadControl({
        node: nodes[0]!,
        beforeTreeDigest: "",
        afterTreeDigest: "",
        beforeFrameDigest: "",
        afterFrameDigest: "",
      }),
    ).toBeNull();
  });

  it("extracts descendant Flutter labels, sanitizes external paths, and supports Next.js React paths", () => {
    const nodes = parseFlutterSummaryTree(
      {
        valueId: "btn-1",
        widgetRuntimeType: "ElevatedButton",
        creationLocation: { file: "file:///workspace/app/lib/home.dart", line: 42, column: 12 },
        bounds: { x: 10, y: 20, width: 120, height: 48 },
        properties: [{ name: "onPressed", description: "null" }],
        children: [{ valueId: "txt-1", widgetRuntimeType: "Text", textPreview: "Salvar" }],
      },
      { projectRoot: "/workspace/app" },
    );
    expect(nodes[0]?.label).toBe("Salvar");
    expect(nodes[0]?.enabled).toBe(false);
    expect(nodes[0]?.source?.file).toBe("lib/home.dart");

    const err = parseFlutterRuntimeError(
      "A RenderFlex overflowed by 48 pixels on the right at package:flutter/src/widgets/framework.dart:5000:12 and file:///outside/secret/app.dart:30:2 and package:myapp/home.dart:55:7",
      "/workspace/app",
      { appPackageName: "myapp" },
    );
    expect(err.kind).toBe("overflow");
    expect(err.source).toEqual({ file: "lib/home.dart", line: 55, column: 7, confidence: "exact" });
    expect(err.message).not.toContain("/outside/secret/app.dart");

    const fileFrame = parseFlutterRuntimeError(
      "Exception at (file:///Users/john.doe/app/lib/main.dart:42:7)",
      "/Users/john.doe/app",
    );
    expect(fileFrame.source).toEqual({ file: "lib/main.dart", line: 42, column: 7, confidence: "exact" });

    const pubCacheErr = parseFlutterRuntimeError(
      "Error at (file:///home/dev/.pub-cache/hosted/foo/lib/x.dart:3:1)",
      "/workspace/app",
    );
    expect(pubCacheErr.source).toBeUndefined();
    expect(pubCacheErr.message).not.toContain("pub-cache");
    expect(pubCacheErr.message).not.toContain("foo/lib/x.dart");

    const spacedExternal = parseFlutterRuntimeError(
      "Error at file:///home/user/My Project/lib/main.dart:42:7",
      "/workspace/app",
    );
    expect(spacedExternal.source).toBeUndefined();
    expect(spacedExternal.message).not.toContain("Project/lib/main.dart");

    const spacedNoRoot = parseFlutterRuntimeError("Error at file:///home/user/My Project/lib/main.dart:42:7");
    expect(spacedNoRoot.source).toBeUndefined();
    expect(spacedNoRoot.message).not.toContain("Project/lib/main.dart");

    const noRootErr = parseFlutterRuntimeError("Error at /home/dev/secret/x.dart:3");
    expect(noRootErr.message).not.toContain("/home/dev/secret/x.dart");

    const colonMsgErr = parseFlutterRuntimeError("Error at file:///home/dev/private/lib/main.dart: error", "/workspace/app");
    expect(colonMsgErr.message).toBe("Error at <external-path>: error");
    expect(colonMsgErr.source).toBeUndefined();

    expect(BRONTES_SRC_ATTRIBUTE).toBe("data-brontes-src");
    const nextAttr = formatBrontesSourceAttr("app/(auth)/[slug]/page.tsx", 12, 4);
    expect(nextAttr).toBe("app/(auth)/[slug]/page.tsx:12:4");
    expect(parseBrontesSourceAttr(nextAttr)?.file).toBe("app/(auth)/[slug]/page.tsx");
    expect(formatBrontesSourceAttr("src/../../other.tsx", 12)).toBeUndefined();
    expect(formatBrontesSourceAttr("/etc/passwd", 1, undefined, "/workspace/app")).toBeUndefined();
  });
});
