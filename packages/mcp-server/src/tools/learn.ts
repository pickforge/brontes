import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  approveLearnDraft,
  cancelLearnSession,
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
} from "@pickforge/lab-core";
import { resolveProjectPath, runTool, type ServerContext } from "../context.js";

async function confineExportDir(ctx: ServerContext, outDir: string | undefined): Promise<string> {
  return outDir === undefined
    ? path.join(ctx.projectDir, ".brontes-skills")
    : resolveProjectPath(ctx, outDir);
}

function registerLearnCaptureTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "learn_start",
    {
      title: "Brontes Learn start",
      description:
        "Explicitly start a Brontes Learn by Demonstration session on one selected browser tab or desktop window. " +
        "No passive monitoring, raw keystrokes, clipboard, login/sensitive capture, or automatic microphone.",
      inputSchema: {
        sourceKind: z.enum(["browser-tab", "desktop-window"]).describe("Selected capture surface"),
        session: z.string().min(1).optional().describe("Brontes Lab session id"),
        targetId: z.string().min(1).optional().describe("Selected tab id or window id"),
        title: z.string().min(1).max(120).optional().describe("Human title for the demonstration"),
        url: z.string().min(1).max(400).optional().describe("Selected tab URL (sanitized before storage)"),
        goalHint: z.string().min(1).max(240).optional().describe("Optional goal description"),
        redemoId: z.string().min(1).optional().describe("Existing demo id to re-demonstrate into a new version"),
      },
    },
    (args) =>
      runTool(async () => {
        const selectedTarget = {
          kind: args.sourceKind,
          ...(args.targetId ? { targetId: args.targetId } : {}),
          ...(args.title ? { title: args.title } : {}),
          ...(args.url ? { url: args.url } : {}),
        };
        const record = args.redemoId
          ? await startRedemonstration(args.redemoId, { selectedTarget, goalHint: args.goalHint }, ctx.env)
          : await createLearnSession(
              {
                sourceKind: args.sourceKind,
                sourceSessionId: args.session,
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
      description: "Pause, resume, finish (synthesize editable draft), or cancel (purge capture) an active Brontes Learn session.",
      inputSchema: {
        demoId: z.string().min(1).describe("Learn demonstration id"),
        action: z.enum(["pause", "resume", "finish", "cancel"]).describe("Control action"),
        title: z.string().min(1).max(120).optional().describe("Optional title when finishing"),
        goalHint: z.string().min(1).max(240).optional().describe("Optional goal when finishing"),
      },
    },
    (args) =>
      runTool(async () => {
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

  server.registerTool(
    "learn_import_video",
    {
      title: "Brontes Learn import local video",
      description:
        "Import a local video file inside the project directory, extract timestamped keyframes and local OCR semantics, block sensitive frames, and build an editable draft without uploading video.",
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
      description: "Read one Brontes Learn demonstration contract snapshot (brontes.learn.v1) or list all local demonstrations.",
      inputSchema: {
        demoId: z.string().min(1).optional().describe("Demonstration id (omit to list all)"),
      },
    },
    (args) =>
      runTool(async () => {
        if (args.demoId !== undefined) {
          const record = await requireLearnSession(args.demoId, ctx.env);
          return { data: { ...toLearnContractSnapshot(record, ctx.env) } };
        }
        const sessions = await listLearnSessions(ctx.env);
        return { data: { sessions: sessions.map((s) => toLearnContractSnapshot(s, ctx.env)) } };
      }),
  );

  server.registerTool(
    "learn_edit",
    {
      title: "Brontes Learn edit draft",
      description: "Edit a learned draft version (title, intent, steps, parameter mode, doubts, success criteria). Creates a new version and invalidates prior approval.",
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
      description: "Revert a learned draft to its previous version.",
      inputSchema: { demoId: z.string().min(1) },
    },
    (args) =>
      runTool(async () => {
        const record = await undoLearnDraft(args.demoId, ctx.env);
        return { data: { ...toLearnContractSnapshot(record, ctx.env) } };
      }),
  );

  server.registerTool(
    "learn_approve",
    {
      title: "Brontes Learn owner approve",
      description: "Record explicit owner approval on the current audited draft version before portable export or activation.",
      inputSchema: {
        demoId: z.string().min(1),
        ownerNote: z.string().min(1).max(200).optional(),
      },
    },
    (args) =>
      runTool(async () => {
        const record = await approveLearnDraft(args.demoId, { ownerNote: args.ownerNote }, ctx.env);
        return { data: { ...toLearnContractSnapshot(record, ctx.env) } };
      }),
  );

  server.registerTool(
    "learn_export",
    {
      title: "Brontes Learn export portable SKILL.md",
      description: "Export an owner-approved portable Agent Skills SKILL.md package inside the project directory (refuses unapproved drafts and global profile directories).",
      inputSchema: {
        demoId: z.string().min(1),
        outDir: z.string().min(1).optional().describe("Output directory inside projectDir (default: .brontes-skills)"),
      },
    },
    (args) =>
      runTool(async () => {
        const targetDir = await confineExportDir(ctx, args.outDir);
        const exported = await exportLearnSkill(args.demoId, targetDir, ctx.env);
        return { data: { ...exported } };
      }),
  );
}

export function registerLearnTools(server: McpServer, ctx: ServerContext): void {
  registerLearnCaptureTools(server, ctx);
  registerLearnReviewTools(server, ctx);
}
