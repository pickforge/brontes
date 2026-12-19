import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  DEFAULT_UNSLOP_MATRIX,
  detectDeadControl,
  evaluateUnslopSnapshot,
  parseFlutterRuntimeError,
  parseFlutterSummaryTree,
  type FlutterInspectorNode,
  type UnslopFinding,
  type UnslopNode,
  type UnslopSourceLocation,
} from "@pickforge/lab-core";
import { z } from "zod";
import { runTool, type ServerContext } from "../context.js";

const boundsSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().nonnegative(),
  height: z.number().finite().nonnegative(),
});

const sourceSchema = z.object({
  file: z.string().min(1).max(260),
  line: z.number().int().positive(),
  column: z.number().int().positive().optional(),
  confidence: z.enum(["exact", "inferred"]),
});

const nodeSchema = z.object({
  ref: z.string().min(1).max(120),
  role: z.string().min(1).max(80),
  label: z.string().max(400).optional(),
  bounds: boundsSchema.optional(),
  clickable: z.boolean().optional(),
  enabled: z.boolean().optional(),
  focused: z.boolean().optional(),
  inScrollable: z.boolean().optional(),
  framework: z.enum(["flutter", "react", "react-native", "android", "web", "desktop"]),
  component: z.string().max(120).optional(),
  source: sourceSchema.optional(),
  tokens: z
    .object({
      color: z.string().max(64).optional(),
      backgroundColor: z.string().max(64).optional(),
      spacingPx: z.number().finite().optional(),
    })
    .optional(),
  textSizePx: z.number().finite().positive().optional(),
});

const deadControlSchema = z.object({
  targetRef: z.string().min(1).max(120),
  targetLabel: z.string().max(200).optional(),
  targetComponent: z.string().max(120).optional(),
  targetSource: sourceSchema.optional(),
  beforeTreeDigest: z.string().min(1).max(256),
  afterTreeDigest: z.string().min(1).max(256),
  beforeFrameDigest: z.string().min(1).max(256),
  afterFrameDigest: z.string().min(1).max(256),
});

function confineSourceLocation(
  source: UnslopSourceLocation | undefined,
  projectDir: string,
): UnslopSourceLocation | undefined {
  if (source === undefined) return undefined;
  const raw = source.file.trim().replaceAll("\\", "/");
  if (raw === "" || raw.split("/").some((seg) => seg === "..")) return undefined;
  const absRoot = path.resolve(projectDir);
  const absFile = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(absRoot, raw);
  const rel = path.relative(absRoot, absFile);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return { ...source, file: rel.split(path.sep).join("/") };
}

function collectNodes(
  nodes: readonly UnslopNode[] | undefined,
  flutterTree: Record<string, unknown> | undefined,
  projectDir: string,
): UnslopNode[] {
  const out: UnslopNode[] = (nodes ?? []).map((node) => {
    const confined = confineSourceLocation(node.source, projectDir);
    if (confined === undefined) {
      const { source: _dropped, ...rest } = node;
      return rest;
    }
    return { ...node, source: confined };
  });
  if (flutterTree !== undefined) {
    out.push(...parseFlutterSummaryTree(flutterTree as FlutterInspectorNode, { projectRoot: projectDir }));
  }
  return out;
}

function evaluateDeadControlInput(
  raw: z.infer<typeof deadControlSchema> | undefined,
  nodes: readonly UnslopNode[],
  projectDir: string,
): UnslopFinding | null {
  if (raw === undefined) return null;
  const confined = confineSourceLocation(raw.targetSource, projectDir);
  return detectDeadControl({
    node: {
      ref: raw.targetRef,
      role: "button",
      clickable: true,
      enabled: true,
      label: raw.targetLabel,
      component: raw.targetComponent,
      ...(confined === undefined ? {} : { source: confined }),
      framework: nodes[0]?.framework ?? "flutter",
    },
    beforeTreeDigest: raw.beforeTreeDigest,
    afterTreeDigest: raw.afterTreeDigest,
    beforeFrameDigest: raw.beforeFrameDigest,
    afterFrameDigest: raw.afterFrameDigest,
  });
}

export function registerUnslopTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "brontes_unslop",
    {
      title: "Evaluate UI snapshot for measured Unslop defects",
      description:
        "Run Brontes Unslop measured checks (overflow, overlap, touch targets, unlabeled clickables, token drift, runtime errors, dead controls) on a semantic tree snapshot and return findings with source file:line. Confines source paths to the project root and reports unknown whenever required measurements are absent.",
      inputSchema: {
        viewport: z.object({
          width: z.number().finite().positive(),
          height: z.number().finite().positive(),
        }),
        boundsUnit: z.enum(["physical", "logical"]).optional(),
        pixelRatio: z.number().finite().positive().optional(),
        densityDpi: z.number().finite().positive().nullable().optional(),
        nodes: z.array(nodeSchema).max(500).optional(),
        flutterSummaryTree: z.record(z.string(), z.unknown()).optional(),
        rawRuntimeErrors: z.array(z.string().max(4_000)).max(100).optional(),
        appPackageName: z.string().min(1).max(120).optional(),
        palette: z
          .object({
            colors: z.array(z.string().max(64)).max(200).optional(),
            spacingPx: z.array(z.number().finite().nonnegative()).max(64).optional(),
          })
          .optional(),
        deadControl: deadControlSchema.optional(),
        maxFindings: z.number().int().min(1).max(256).optional(),
        includeMatrix: z.boolean().optional(),
      },
    },
    (args) =>
      runTool(async () => {
        const nodes = collectNodes(args.nodes, args.flutterSummaryTree, ctx.projectDir);
        const runtimeErrors = args.rawRuntimeErrors?.map((raw) =>
          parseFlutterRuntimeError(
            raw,
            ctx.projectDir,
            args.appPackageName === undefined ? {} : { appPackageName: args.appPackageName },
          ),
        );
        const report = evaluateUnslopSnapshot({
          viewport: args.viewport,
          boundsUnit: args.boundsUnit,
          pixelRatio: args.pixelRatio,
          densityDpi: args.densityDpi,
          nodes,
          palette: args.palette,
          runtimeErrors,
          maxFindings: args.maxFindings,
        });
        const deadControl = evaluateDeadControlInput(args.deadControl, nodes, ctx.projectDir);
        const findings = deadControl === null ? report.findings : [...report.findings, deadControl];
        return {
          data: {
            passed: report.passed && deadControl === null,
            counts: report.counts,
            checks: report.checks,
            findings,
            totalFindings: report.totalFindings + (deadControl === null ? 0 : 1),
            truncated: report.truncated,
            ...(args.includeMatrix === true ? { matrix: DEFAULT_UNSLOP_MATRIX } : {}),
          },
        };
      }),
  );
}
