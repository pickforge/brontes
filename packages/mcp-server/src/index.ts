import { createRequire } from "node:module";
import { DEVICE_PASS_SUMMARY, readPickforgeEnv } from "@pickforge/lab-core";
import { McpServer } from "@modelcontextprotocol/server";
import { resolveContext, type CreateMcpServerOptions } from "./context.js";
import { registerPrompts } from "./prompts.js";
import { registerResources } from "./resources.js";
import { registerAndroidTools } from "./tools/android.js";
import { registerArtifactTools } from "./tools/artifacts.js";
import { registerDesktopTools } from "./tools/desktop.js";
import { registerLearnTools } from "./tools/learn.js";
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
  const profile = readPickforgeEnv(ctx.env, "MCP_PROFILE")?.trim() || "all";
  if (profile !== "all" && profile !== "desktop" && profile !== "android") {
    throw new Error("Invalid MCP profile. Set BRONTES_MCP_PROFILE to all, desktop or android");
  }
  const instructions = profile === "all" ? DEVICE_PASS_SUMMARY :
    `Only the ${profile} tool profile is loaded. Use the available tools for ${profile} sessions.\n${DEVICE_PASS_SUMMARY}`;
  const server = new McpServer(
    { name: "pickforge-lab", version },
    { instructions, inputRequired: { roundTimeoutMs: 60_000 } },
  );
  registerSessionTools(server, ctx);
  if (profile !== "android") registerDesktopTools(server, ctx);
  if (profile !== "desktop") registerAndroidTools(server, ctx);
  registerArtifactTools(server, ctx);
  if (profile !== "android") registerTakeoverTools(server, ctx);
  if (profile === "all") registerLearnTools(server, ctx);
  registerUserTools(server);
  registerResources(server, ctx);
  registerPrompts(server, profile);
  return server;
}
