import { createRequire } from "node:module";
import { DEVICE_PASS_SUMMARY } from "@pickforge/lab-core";
import { McpServer } from "@modelcontextprotocol/server";
import { resolveContext, type CreateMcpServerOptions } from "./context.js";
import { registerPrompts } from "./prompts.js";
import { registerResources } from "./resources.js";
import { registerAndroidTools } from "./tools/android.js";
import { registerArtifactTools } from "./tools/artifacts.js";
import { registerDesktopTools } from "./tools/desktop.js";
import { registerSessionTools } from "./tools/session.js";
import { registerTakeoverTools } from "./tools/takeover.js";
import { registerUserTools } from "./tools/user.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

export type { CreateMcpServerOptions, ServerContext, ViewerLauncher } from "./context.js";

export function createMcpServer(
  opts: CreateMcpServerOptions = {},
): McpServer {
  const ctx = resolveContext(opts);
  const key = opts.jevApiKey?.trim();
  if (key && !/^[!-~]+$/.test(key)) throw new Error("Invalid Jev key format");
  let instructions = key
    ? DEVICE_PASS_SUMMARY + "\nFor ambiguous priorities, desktop_suggest_priority can ask TypeSafe with " +
      "approved non-sensitive text. Check advice against the latest user request before steering. " +
      "Stop locally immediately, even with advice pending."
    : DEVICE_PASS_SUMMARY;
  if (key && opts.jevVision) {
    instructions += "\nUse desktop_visual_action for an approved reversible target in an inspected crop. " +
      "Reuse verified steps with desktop_sequence. Never share sensitive content or challenges.";
  }
  const server = new McpServer(
    { name: "pickforge-lab", version },
    { instructions, inputRequired: { roundTimeoutMs: 60_000 } },
  );
  registerSessionTools(server, ctx);
  registerDesktopTools(server, ctx, key ? { key, vision: opts.jevVision === true } : undefined);
  registerAndroidTools(server, ctx);
  registerArtifactTools(server, ctx);
  registerTakeoverTools(server, ctx);
  registerUserTools(server);
  registerResources(server, ctx);
  registerPrompts(server);
  return server;
}
