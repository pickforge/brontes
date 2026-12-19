import { createRequire } from "node:module";
import { DEVICE_PASS_SUMMARY, readPickforgeEnv } from "@pickforge/lab-core";
import { McpServer } from "@modelcontextprotocol/server";
import { resolveContext, type CreateMcpServerOptions, type ServerContext } from "./context.js";
import { registerPrompts } from "./prompts.js";
import { registerResources } from "./resources.js";
import { registerAndroidTools } from "./tools/android.js";
import { registerArtifactTools } from "./tools/artifacts.js";
import { registerCompactTools } from "./tools/compact.js";
import { registerDesktopTools } from "./tools/desktop.js";
import { registerLearnTools } from "./tools/learn.js";
import { registerSessionTools } from "./tools/session.js";
import { registerTakeoverTools } from "./tools/takeover.js";
import { registerUnslopTools } from "./tools/unslop.js";
import { registerUserTools } from "./tools/user.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

export type { CreateMcpServerOptions, ServerContext, ViewerLauncher } from "./context.js";

export type McpProfile = "all" | "desktop" | "android" | "compact";

function parseMcpProfile(raw: string | undefined): McpProfile {
  const profile = raw?.trim() || "all";
  if (profile === "all" || profile === "desktop" || profile === "android" || profile === "compact") {
    return profile;
  }
  throw new Error("Invalid MCP profile. Set BRONTES_MCP_PROFILE to all, desktop, android or compact");
}

function registerProfileTools(server: McpServer, ctx: ServerContext, profile: McpProfile): void {
  if (profile === "compact") {
    registerCompactTools(server, ctx);
    registerUnslopTools(server, ctx);
    registerUserTools(server);
    return;
  }
  registerSessionTools(server, ctx);
  if (profile !== "android") registerDesktopTools(server, ctx);
  if (profile !== "desktop") registerAndroidTools(server, ctx);
  registerArtifactTools(server, ctx);
  registerTakeoverTools(server, ctx);
  if (profile === "all") registerLearnTools(server, ctx);
  registerUnslopTools(server, ctx);
  registerUserTools(server);
}

export function createMcpServer(
  opts: CreateMcpServerOptions = {},
): McpServer {
  const ctx = resolveContext(opts);
  const profile = parseMcpProfile(readPickforgeEnv(ctx.env, "MCP_PROFILE"));
  const instructions =
    profile === "all"
      ? DEVICE_PASS_SUMMARY
      : profile === "compact"
        ? `Compact Brontes MCP profile loaded (7 target-polymorphic verbs + request_user_input). Pass action/target and canonical params.\n${DEVICE_PASS_SUMMARY}`
        : `Only the ${profile} tool profile is loaded. Use the available tools for ${profile} sessions.\n${DEVICE_PASS_SUMMARY}`;
  const server = new McpServer(
    { name: "pickforge-lab", version },
    { instructions, inputRequired: { roundTimeoutMs: 60_000 } },
  );
  registerProfileTools(server, ctx, profile);
  registerResources(server, ctx);
  registerPrompts(server, profile);
  return server;
}
