import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  cancelLearnSession,
  canonicalProjectPath,
  createLearnSession,
  editLearnDraft,
  exportLearnSkill,
  finishLearnSession,
  importLocalVideoForLearn,
  listLearnSessions,
  pauseLearnSession,
  requireLearnSession,
  resumeLearnSession,
  startRedemonstration,
  toLearnContractSnapshot,
  undoLearnDraft,
  type LearnSessionRecord,
} from "@pickforge/lab-core";
import { resolveProjectPath, runTool, type ServerContext } from "../context.js";

async function confineExportDir(ctx: ServerContext, outDir: string | undefined): Promise<string> {
  return outDir === undefined
    ? path.join(ctx.projectDir, ".brontes-skills")
    : resolveProjectPath(ctx, outDir);
}

/** Enforce project boundary on all MCP learn operations (O13). */
async function requireProjectOwnedDemo(
  demoId: string,
  ctx: ServerContext,
): Promise<LearnSessionRecord> {
  const record = await requireLearnSession(demoId, ctx.env);
  const expectedProject = await canonicalProjectPath(ctx.projectDir);
  if (record.projectDir !== expectedProject) {
    throw new Error(`Demonstration ${demoId} does not belong to project ${ctx.projectDir}`);
  }
  return record;
}

function registerLearnCaptureTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "learn_start",
    {
      title: "Brontes Learn start",
      description:
        "Explicitly start a Brontes Learn demonstration for a selected Lab desktop window (use `brontes-lab watch --web` Aprender button for live browser-tab recording). " +
        "No passive monitoring, raw keystrokes, clipboard, login/sensitive capture, or automatic microphone.",
      inputSchema: {
        sourceKind: z.enum(["desktop-window"]).describe("Desktop window capture surface (browser-tab requires live Brontes Viewer)"),
        session: z.string().min(1).describe("Brontes Lab desktop session id"),
        targetId: z.string().min(1).describe("Selected window id inside the Lab desktop session"),
        title: z.string().min(1).max(120).optional().describe("Human title for the demonstration"),
        goalHint: z.string().min(1).max(240).optional().describe("Optional goal description"),
        redemoId: z.string().min(1).optional().describe("Existing demo id in this project to re-demonstrate into a new version"),
      },
    },
    (args) =>
      runTool(async () => {
        const selectedTarget = {
          kind: args.sourceKind,
          targetId: args.targetId,
          ...(args.title ? { title: args.title } : {}),
        };
        if (args.redemoId) {
          await requireProjectOwnedDemo(args.redemoId, ctx);
          const record = await startRedemonstration(args.redemoId, { selectedTarget, goalHint: args.goalHint }, ctx.env);
          return { data: { ...toLearnContractSnapshot(record, ctx.env) } };
        }
        const record = await createLearnSession(
          {
            sourceKind: args.sourceKind,
            sourceSessionId: args.session,
            projectDir: ctx.projectDir,
            selectedTarget,
            goalHint: args.goalHint,
          },
          ctx.env,
        );
        return { data: { ...toLearnContractSnapshot(record, ctx.env) } };
      }),
  );

  server.registerTool(
    "learn_control",
    {
      title: "Brontes Learn control",
      description: "Pause, resume, finish (synthesize editable draft), or cancel an active project-owned Brontes Learn session.",
      inputSchema: {
        demoId: z.string().min(1).describe("Learn demonstration id"),
        action: z.enum(["pause", "resume", "finish", "cancel"]).describe("Control action"),
        title: z.string().min(1).max(120).optional().describe("Optional title when finishing"),
        goalHint: z.string().min(1).max(240).optional().describe("Optional goal when finishing"),
      },
    },
    (args) =>
      runTool(async () => {
        await requireProjectOwnedDemo(args.demoId, ctx);
        const record =
          args.action === "pause"
            ? await pauseLearnSession(args.demoId, ctx.env)
            : args.action === "resume"
              ? await resumeLearnSession(args.demoId, ctx.env)
              : args.action === "finish"
                ? await finishLearnSession(args.demoId, { title: args.title, goalHint: args.goalHint }, ctx.env)
                : await cancelLearnSession(args.demoId, ctx.env);
        return { data: { ...toLearnContractSnapshot(record, ctx.env) } };
      }),
  );
}

function registerLearnImportVideoTool(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "learn_import_video",
    {
      title: "Brontes Learn import local video",
      description:
        "Import a local video file inside the project directory, extract timestamped keyframes across full duration, screen with fail-closed local OCR, block sensitive frames, and build an editable draft without uploading video.",
      inputSchema: {
        videoPath: z.string().min(1).describe("Local video path inside the project directory"),
        title: z.string().min(1).max(120).optional().describe("Draft title"),
        goalHint: z.string().min(1).max(240).optional().describe("Optional goal description"),
        maxFrames: z.number().int().min(1).max(24).optional().describe("Maximum keyframes to inspect locally (default 12)"),
      },
    },
    (args) =>
      runTool(async () => {
        const confined = await resolveProjectPath(ctx, args.videoPath);
        const imported = await importLocalVideoForLearn({
          videoPath: confined,
          title: args.title,
          goalHint: args.goalHint,
          maxFrames: args.maxFrames,
          projectDir: ctx.projectDir,
          env: ctx.env,
        });
        return {
          data: {
            ...toLearnContractSnapshot(imported.session, ctx.env),
            probe: imported.probe,
            extractedFrames: imported.extractedFrames,
            blockedFrames: imported.blockedFrames,
            ocrAvailable: imported.ocrAvailable,
          },
        };
      }),
  );
}

function registerLearnReviewTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "learn_status",
    {
      title: "Brontes Learn status",
      description: "Read one project-owned Brontes Learn contract snapshot (brontes.learn.v1) or list demonstrations for this project.",
      inputSchema: {
        demoId: z.string().min(1).optional().describe("Demonstration id (omit to list this project's demonstrations)"),
      },
    },
    (args) =>
      runTool(async () => {
        if (args.demoId !== undefined) {
          const record = await requireProjectOwnedDemo(args.demoId, ctx);
          return { data: { ...toLearnContractSnapshot(record, ctx.env) } };
        }
        const expectedProject = await canonicalProjectPath(ctx.projectDir);
        const sessions = (await listLearnSessions(ctx.env)).filter((s) => s.projectDir === expectedProject);
        return { data: { sessions: sessions.map((s) => toLearnContractSnapshot(s, ctx.env)) } };
      }),
  );

  server.registerTool(
    "learn_edit",
    {
      title: "Brontes Learn edit draft",
      description: "Edit a project-owned learned draft version. Creates a new version and resets approval so the owner must re-approve via Viewer or CLI.",
      inputSchema: {
        demoId: z.string().min(1),
        title: z.string().min(1).max(120).optional(),
        intent: z.string().min(1).max(300).optional(),
        trigger: z.string().min(1).max(300).optional(),
        removeStepIds: z.array(z.string().min(1)).optional(),
        addSuccessCriteria: z.array(z.string().min(1)).optional(),
        summary: z.string().min(1).max(160).optional(),
      },
    },
    (args) =>
      runTool(async () => {
        await requireProjectOwnedDemo(args.demoId, ctx);
        const record = await editLearnDraft(
          args.demoId,
          {
            title: args.title,
            intent: args.intent,
            trigger: args.trigger,
            removeStepIds: args.removeStepIds,
            addSuccessCriteria: args.addSuccessCriteria,
            summary: args.summary,
          },
          ctx.env,
        );
        return { data: { ...toLearnContractSnapshot(record, ctx.env) } };
      }),
  );

  server.registerTool(
    "learn_undo",
    {
      title: "Brontes Learn undo",
      description: "Revert a project-owned learned draft to its previous version.",
      inputSchema: { demoId: z.string().min(1) },
    },
    (args) =>
      runTool(async () => {
        await requireProjectOwnedDemo(args.demoId, ctx);
        const record = await undoLearnDraft(args.demoId, ctx.env);
        return { data: { ...toLearnContractSnapshot(record, ctx.env) } };
      }),
  );

  // NOTE (Council A7/O1): Owner approval is intentionally NOT exposed as an MCP tool.
  // Agents cannot self-approve drafts; the owner approves via the Brontes Viewer or CLI.
  server.registerTool(
    "learn_export",
    {
      title: "Brontes Learn export portable SKILL.md",
      description:
        "Export an owner-approved portable Agent Skills SKILL.md package inside the project directory. " +
        "Refuses unapproved drafts (the owner must approve via Brontes Viewer or `brontes-lab learn approve`) and global profile directories.",
      inputSchema: {
        demoId: z.string().min(1),
        outDir: z.string().min(1).optional().describe("Output directory inside projectDir (default: .brontes-skills)"),
      },
    },
    (args) =>
      runTool(async () => {
        await requireProjectOwnedDemo(args.demoId, ctx);
        const targetDir = await confineExportDir(ctx, args.outDir);
        const exported = await exportLearnSkill(args.demoId, targetDir, ctx.env);
        return { data: { ...exported } };
      }),
  );
}

export function registerLearnTools(server: McpServer, ctx: ServerContext): void {
  registerLearnCaptureTools(server, ctx);
  registerLearnImportVideoTool(server, ctx);
  registerLearnReviewTools(server, ctx);
}
