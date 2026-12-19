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
      rgba[idx + 3] = 255;
    }
  }
  return { width, height, rgba, lossless: true };
}

describe("Brontes Unslop engine (#660)", () => {
  it("measures real WCAG contrast from lossless RGBA and reports unknown without a frame", () => {
    const high = makeSolidStripFrame(40, 40, [255, 255, 255], [17, 17, 17]);
    const low = makeSolidStripFrame(40, 40, [220, 220, 220], [180, 180, 180]);
    expect(measureContrastFromRgba(high, { x: 0, y: 0, width: 40, height: 40 })).toBeGreaterThan(15);
    expect(measureContrastFromRgba(low, { x: 0, y: 0, width: 40, height: 40 })).toBeLessThan(2);

    const node: UnslopNode = {
      ref: "n1",
      role: "button",
      label: "Save",
      bounds: { x: 0, y: 0, width: 40, height: 40 },
      clickable: true,
      framework: "flutter",
      source: { file: "lib/save.dart", line: 42, confidence: "exact" },
    };
    const withoutFrame = evaluateUnslopSnapshot({ viewport: { width: 390, height: 844 }, nodes: [node] });
    expect(withoutFrame.checks.find((c) => c.name === "unslop:contrast")?.status).toBe("unknown");

    const withLowFrame = evaluateUnslopSnapshot({
      viewport: { width: 390, height: 844 },
      nodes: [node],
      frame: low,
    });
    expect(withLowFrame.checks.find((c) => c.name === "unslop:contrast")?.status).toBe("failed");
    expect(withLowFrame.findings.some((f) => f.kind === "contrast" && f.source?.file === "lib/save.dart")).toBe(true);
  });

  it("detects overlap, overflow, small touch targets, unlabeled controls, token drift, and dead controls", () => {
    const nodes: UnslopNode[] = [
      {
        ref: "a",
        role: "button",
        label: "Pay",
        bounds: { x: 10, y: 10, width: 30, height: 30 },
        clickable: true,
        framework: "react",
        tokens: { color: "#ff00ff", spacingPx: 13 },
      },
      {
        ref: "b",
        role: "button",
        bounds: { x: 12, y: 12, width: 30, height: 30 },
        clickable: true,
        framework: "react",
      },
      {
        ref: "c",
        role: "text",
        label: "Overflowing title",
        bounds: { x: 350, y: 100, width: 120, height: 24 },
        framework: "react",
      },
    ];
    const report = evaluateUnslopSnapshot({
      viewport: { width: 390, height: 844 },
      densityDpi: 160,
      nodes,
      palette: { colors: ["#0b0d10", "#e85d2a"], spacingPx: [4, 8, 12, 16] },
    });
    expect(report.passed).toBe(false);
    const kinds = new Set(report.findings.map((f) => f.kind));
    expect(kinds.has("overlap")).toBe(true);
    expect(kinds.has("overflow")).toBe(true);
    expect(kinds.has("small-touch-target")).toBe(true);
    expect(kinds.has("unlabeled-clickable")).toBe(true);
    expect(kinds.has("token-drift")).toBe(true);
    expect(DEFAULT_UNSLOP_MATRIX.length).toBe(8);

    const dead = detectDeadControl({
      node: nodes[0]!,
      beforeTreeDigest: "abc",
      afterTreeDigest: "abc",
      beforeFrameDigest: "def",
      afterFrameDigest: "def",
    });
    expect(dead?.kind).toBe("dead-control");
  });

  it("parses Flutter VM trees/overflows and React 19 data-brontes-src while confining project paths", () => {
    const nodes = parseFlutterSummaryTree(
      {
        valueId: "inspector-1",
        widgetRuntimeType: "ElevatedButton",
        textPreview: "Salvar",
        creationLocation: { file: "file:///workspace/app/lib/home.dart", line: 42, column: 12 },
        bounds: { x: 10, y: 20, width: 120, height: 48 },
        children: [
          {
            valueId: "inspector-2",
            widgetRuntimeType: "Text",
            textPreview: "SDK widget",
            creationLocation: { file: "file:///opt/flutter/packages/text.dart", line: 99 },
          },
        ],
      },
      { projectRoot: "/workspace/app" },
    );
    expect(nodes[0]?.source).toEqual({ file: "lib/home.dart", line: 42, column: 12, confidence: "exact" });
    expect(nodes[1]?.source).toBeUndefined();

    const err = parseFlutterRuntimeError(
      "A RenderFlex overflowed by 48 pixels on the right in lib/home.dart:55:7",
      "/workspace/app",
    );
    expect(err.kind).toBe("overflow");
    expect(err.source?.file).toBe("lib/home.dart");
    expect(err.source?.line).toBe(55);

    expect(BRONTES_SRC_ATTRIBUTE).toBe("data-brontes-src");
    const attr = formatBrontesSourceAttr("/workspace/app/src/Button.tsx", 18, 4, "/workspace/app");
    expect(attr).toBe("src/Button.tsx:18:4");
    expect(parseBrontesSourceAttr(attr)).toEqual({
      file: "src/Button.tsx",
      line: 18,
      column: 4,
      confidence: "exact",
    });
    expect(formatBrontesSourceAttr("/etc/passwd", 1, undefined, "/workspace/app")).toBeUndefined();
    expect(parseBrontesSourceAttr("../secret.ts:10")).toBeUndefined();
  });
});
