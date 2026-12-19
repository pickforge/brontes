import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import {
  DEFAULT_UNSLOP_MATRIX,
  detectDeadControl,
  evaluateUnslopSnapshot,
  parseFlutterRuntimeError,
  parseFlutterSummaryTree,
  redactSecrets,
  resolveConfinedPath,
  type FlutterInspectorNode,
  type UnslopCheckSummary,
  type UnslopFinding,
  type UnslopNode,
  type UnslopSourceLocation,
} from "@pickforge/lab-core";
import { z } from "zod";
import { runTool, type ServerContext } from "../context.js";

const MAX_FLUTTER_DEPTH = 48;
const MAX_FLUTTER_VISITED = 2_000;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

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
  beforeTreeDigest: z.string().min(1).max(256),
  afterTreeDigest: z.string().min(1).max(256),
  beforeFrameDigest: z.string().min(1).max(256),
  afterFrameDigest: z.string().min(1).max(256),
});

function normalizeRawSourcePath(rawInput: string): string | undefined {
  let candidate = rawInput.trim();
  if (candidate === "") return undefined;
  if (candidate.startsWith("file://")) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol !== "file:") return undefined;
      candidate = decodeURIComponent(parsed.pathname);
    } catch {
      return undefined;
    }
  } else if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(candidate)) {
    return undefined;
  }
  const normalized = candidate.replaceAll("\\", "/");
  if (WINDOWS_DRIVE_RE.test(normalized) || normalized.includes("\0")) return undefined;
  if (normalized.split("/").some((seg) => seg === "..")) return undefined;
  return normalized;
}

async function confineSourceLocation(
  source: UnslopSourceLocation | undefined,
  projectDir: string,
  realProjectDir: string,
): Promise<UnslopSourceLocation | undefined> {
  if (source === undefined) return undefined;
  const normalized = normalizeRawSourcePath(source.file);
  if (normalized === undefined) return undefined;
  try {
    const resolved = await resolveConfinedPath({
      baseDir: projectDir,
      requestedPath: normalized,
      errorMessage: "outside project",
    });
    const rel = path.relative(realProjectDir, resolved);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    return { ...source, file: rel.split(path.sep).join("/") };
  } catch {
    return undefined;
  }
}

function asStr(v: unknown, max: number): string | undefined {
  return typeof v === "string" ? v.slice(0, max) : undefined;
}

function asFinite(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeFlutterLocation(raw: unknown): FlutterInspectorNode["creationLocation"] {
  if (!isPlainRecord(raw)) return undefined;
  return { file: asStr(raw.file, 512), line: asFinite(raw.line), column: asFinite(raw.column) };
}

function sanitizeFlutterBounds(raw: unknown): FlutterInspectorNode["bounds"] {
  if (!isPlainRecord(raw)) return undefined;
  return { x: asFinite(raw.x), y: asFinite(raw.y), width: asFinite(raw.width), height: asFinite(raw.height) };
}

function sanitizeFlutterProperties(raw: unknown): FlutterInspectorNode["properties"] {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .slice(0, 64)
    .filter(isPlainRecord)
    .map((p) => ({ name: asStr(p.name, 80), description: asStr(p.description, 160) }));
}

function sanitizeFlutterNode(
  raw: unknown,
  depth: number,
  counter: { visited: number },
): FlutterInspectorNode | undefined {
  if (depth > MAX_FLUTTER_DEPTH || counter.visited >= MAX_FLUTTER_VISITED) return undefined;
  counter.visited += 1;
  if (!isPlainRecord(raw)) return undefined;
  const out: FlutterInspectorNode = {
    valueId: asStr(raw.valueId, 120),
    description: asStr(raw.description, 400),
    widgetRuntimeType: asStr(raw.widgetRuntimeType, 120),
    textPreview: asStr(raw.textPreview, 400),
    creationLocation: sanitizeFlutterLocation(raw.creationLocation),
    bounds: sanitizeFlutterBounds(raw.bounds),
    properties: sanitizeFlutterProperties(raw.properties),
  };
  if (depth < MAX_FLUTTER_DEPTH && Array.isArray(raw.children)) {
    const kids: FlutterInspectorNode[] = [];
    for (const child of raw.children) {
      if (counter.visited >= MAX_FLUTTER_VISITED) break;
      const clean = sanitizeFlutterNode(child, depth + 1, counter);
      if (clean !== undefined) kids.push(clean);
    }
    if (kids.length > 0) out.children = kids;
  }
  return out;
}

function redactDirectNode(node: UnslopNode): UnslopNode {
  return {
    ...node,
    ref: redactSecrets(node.ref).slice(0, 120),
    ...(node.label === undefined ? {} : { label: redactSecrets(node.label).slice(0, 400) }),
    ...(node.component === undefined ? {} : { component: redactSecrets(node.component).slice(0, 120) }),
  };
}

interface CollectedNodeEntry {
  rawRef: string;
  node: UnslopNode;
}

async function confineNodes(
  nodes: readonly UnslopNode[],
  projectDir: string,
  realProjectDir: string,
): Promise<CollectedNodeEntry[]> {
  const out: CollectedNodeEntry[] = [];
  for (const rawNode of nodes) {
    const node = redactDirectNode(rawNode);
    const confined = await confineSourceLocation(node.source, projectDir, realProjectDir);
    if (confined === undefined) {
      const { source: _dropped, ...rest } = node;
      out.push({ rawRef: rawNode.ref, node: rest });
    } else {
      out.push({ rawRef: rawNode.ref, node: { ...node, source: confined } });
    }
  }
  return out;
}

async function collectNodes(
  nodes: readonly UnslopNode[] | undefined,
  flutterTree: Record<string, unknown> | undefined,
  projectDir: string,
  realProjectDir: string,
): Promise<CollectedNodeEntry[]> {
  const combined: UnslopNode[] = nodes === undefined ? [] : [...nodes];
  if (flutterTree !== undefined) {
    const cleanTree = sanitizeFlutterNode(flutterTree, 0, { visited: 0 });
    if (cleanTree !== undefined) {
      combined.push(...parseFlutterSummaryTree(cleanTree, { projectRoot: projectDir }));
    }
  }
  return confineNodes(combined, projectDir, realProjectDir);
}

function redactFinding(finding: UnslopFinding): UnslopFinding {
  return {
    ...finding,
    ...(finding.nodeRef === undefined ? {} : { nodeRef: redactSecrets(finding.nodeRef).slice(0, 120) }),
    ...(finding.component === undefined ? {} : { component: redactSecrets(finding.component).slice(0, 120) }),
    message: redactSecrets(finding.message).slice(0, 240),
  };
}

function evaluateDeadControlCheck(
  raw: z.infer<typeof deadControlSchema> | undefined,
  entries: readonly CollectedNodeEntry[],
): { check: UnslopCheckSummary; finding: UnslopFinding | null } {
  if (raw === undefined) {
    return {
      check: { name: "unslop:dead-control", status: "unknown", summary: "no activation before/after digests supplied" },
      finding: null,
    };
  }
  const safeRef = redactSecrets(raw.targetRef).slice(0, 120);
  const matched = entries.find((e) => e.rawRef === raw.targetRef);
  if (matched === undefined) {
    return {
      check: { name: "unslop:dead-control", status: "unknown", summary: `target node ${safeRef} not found in snapshot` },
      finding: null,
    };
  }
  const target = matched.node;
  if (target.clickable !== true) {
    return {
      check: { name: "unslop:dead-control", status: "unknown", summary: `target node ${safeRef} is not marked clickable` },
      finding: null,
    };
  }
  if (target.enabled === false) {
    return {
      check: { name: "unslop:dead-control", status: "passed", summary: `target node ${safeRef} is disabled` },
      finding: null,
    };
  }
  const finding = detectDeadControl({
    node: target,
    beforeTreeDigest: raw.beforeTreeDigest,
    afterTreeDigest: raw.afterTreeDigest,
    beforeFrameDigest: raw.beforeFrameDigest,
    afterFrameDigest: raw.afterFrameDigest,
  });
  return {
    check: {
      name: "unslop:dead-control",
      status: finding === null ? "passed" : "failed",
      summary: finding === null ? "target activation produced observable change" : "target activation caused no tree or pixel change",
    },
    finding,
  };
}

async function resolveRealProjectDir(projectDir: string): Promise<string> {
  try {
    return await fs.promises.realpath(projectDir);
  } catch {
    return path.resolve(projectDir);
  }
}

export function registerUnslopTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "brontes_unslop",
    {
      title: "Evaluate UI snapshot for measured Unslop defects",
      description:
        "Run Brontes Unslop measured checks (overflow, overlap, touch targets, unlabeled clickables, token drift, runtime errors, dead controls) on a semantic tree snapshot and return findings with project-confined source file:line.",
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
        const realProjectDir = await resolveRealProjectDir(ctx.projectDir);
        const collected = await collectNodes(args.nodes, args.flutterSummaryTree, ctx.projectDir, realProjectDir);
        const nodes = collected.map((entry) => entry.node);
        const runtimeErrors =
          args.rawRuntimeErrors === undefined
            ? undefined
            : await Promise.all(
                args.rawRuntimeErrors.map(async (raw) => {
                  const parsed = parseFlutterRuntimeError(
                    raw,
                    ctx.projectDir,
                    args.appPackageName === undefined ? {} : { appPackageName: args.appPackageName },
                  );
                  const confined = await confineSourceLocation(parsed.source, ctx.projectDir, realProjectDir);
                  return confined === undefined
                    ? { kind: parsed.kind, message: parsed.message }
                    : { kind: parsed.kind, message: parsed.message, source: confined };
                }),
              );
        const limit = args.maxFindings ?? 64;
        const report = evaluateUnslopSnapshot({
          viewport: args.viewport,
          boundsUnit: args.boundsUnit,
          pixelRatio: args.pixelRatio,
          densityDpi: args.densityDpi,
          nodes,
          palette: args.palette,
          runtimeErrors,
          maxFindings: limit,
        });
        const dead = evaluateDeadControlCheck(args.deadControl, collected);
        const checks = [...report.checks, dead.check];
        const counts = {
          passed: checks.filter((c) => c.status === "passed").length,
          failed: checks.filter((c) => c.status === "failed").length,
          unknown: checks.filter((c) => c.status === "unknown").length,
        };
        const merged = (dead.finding === null ? report.findings : [...report.findings, dead.finding]).map(redactFinding);
        const totalFindings = report.totalFindings + (dead.finding === null ? 0 : 1);
        return {
          data: {
            passed: counts.failed === 0 && counts.passed > 0,
            counts,
            checks,
            findings: merged.slice(0, limit),
            totalFindings,
            truncated: totalFindings > limit,
            ...(args.includeMatrix === true ? { matrix: DEFAULT_UNSLOP_MATRIX } : {}),
          },
        };
      }),
  );
}
