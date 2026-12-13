import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  MAX_RECORDING_MIB,
  MAX_RECORDING_SECONDS,
  startDesktopRecording,
  stopDesktopRecording,
} from "@pickforge/lab-desktop-linux";
import { resolveSessionRecord, runTool, type ServerContext } from "../context.js";

const NO_SECRETS = "Video cannot be redacted; never record screens that show secrets.";

export function registerDesktopRecordingTools(server: McpServer, ctx: ServerContext): void {
  server.registerTool(
    "desktop_record_start",
    {
      title: "Desktop record start",
      description:
        "Start a capped ffmpeg video of the desktop session's own Xvfb display, after verifying the display belongs to the session. " +
        `Fails with busy during human control. A takeover stops the recording; start again explicitly afterward. ${NO_SECRETS}`,
      inputSchema: {
        session: z.string().min(1).optional().describe("Desktop session id (default: the single running session)"),
        maxSeconds: z.number().int().min(1).max(MAX_RECORDING_SECONDS).optional()
          .describe(`Duration cap in seconds (default 60, max ${MAX_RECORDING_SECONDS})`),
        maxMiB: z.number().int().min(1).max(MAX_RECORDING_MIB).optional()
          .describe(`File size cap in MiB (default 50, max ${MAX_RECORDING_MIB}); the file can pass it by about one second of video`),
      },
    },
    (args) =>
      runTool(async () => {
        const record = await resolveSessionRecord(ctx, "desktop", args.session);
        const started = await startDesktopRecording({
          sessionId: record.id, env: ctx.env, maxSeconds: args.maxSeconds, maxMiB: args.maxMiB,
        });
        return { data: { ...started } };
      }),
  );

  server.registerTool(
    "desktop_record_stop",
    {
      title: "Desktop record stop",
      description:
        "Stop the session's recording and store the MP4 in the session's evidence run, or in a one-shot run when evidence is off or the session ended. " +
        "endedBy says what ended it: request, duration-cap, size-cap, takeover, session-ended or exited. Works after the session ended.",
      inputSchema: {
        session: z.string().min(1).optional().describe("Desktop session id (default: the single running session)"),
      },
    },
    (args) =>
      runTool(async () => {
        const sessionId = args.session ?? (await resolveSessionRecord(ctx, "desktop", undefined)).id;
        const stopped = await stopDesktopRecording({ sessionId, projectDir: ctx.projectDir, env: ctx.env, source: "mcp" });
        const { warnings, ...data } = stopped;
        return { data: warnings.length > 0 ? { ...data, warnings } : data };
      }),
  );
}
