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
import { registerPeerTools } from "./tools/peer.js";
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
  if (profile === "all") {
    registerLearnTools(server, ctx);
    registerPeerTools(server, ctx);
  }
  registerUnslopTools(server, ctx);
  registerUserTools(server);
}

const COMPACT_PROFILE_INSTRUCTIONS = [
  "Compact Brontes MCP profile loaded (7 target-polymorphic verbs + request_user_input).",
  "Map standard workflow steps onto these exact tools:",
  '- Session lifecycle: brontes_session({action: "create"|"use"|"status"|"title"|"destroy"|"profiles", params})',
  "- One call for the person's phone, their PC or an isolated computer: action \"use\". pc only when the person asked for their own PC; auto takes their phone for phone-app.",
  '- Observe desktop/android: brontes_observe({target: "desktop"|"android", kind: "screenshot"|"region"|"windows"|"ui_tree"|"logcat", params})',
  '- Act on desktop/android: brontes_act({target: "desktop"|"android", action: "...", params})',
  '- Visual wait (desktop): brontes_wait({target: "desktop", params})',
  '- Human takeover: brontes_takeover({action: "request"|"status"|"wait", params})',
  '- Evidence & acceptance: brontes_evidence({action: "list"|"report"|"outcome", params})',
  "- Measured UI/UX Unslop checks: brontes_unslop({...})",
  "- Human input blocker: request_user_input({...})",
  "",
  "Do not call unregistered desktop_*, android_*, session_*, takeover_* or artifact_* tool names in compact mode.",
].join("\n");

export function createMcpServer(
  opts: CreateMcpServerOptions = {},
): McpServer {
  const ctx = resolveContext(opts);
  const profile = parseMcpProfile(readPickforgeEnv(ctx.env, "MCP_PROFILE"));
  const instructions =
    profile === "all"
      ? DEVICE_PASS_SUMMARY
      : profile === "compact"
        ? COMPACT_PROFILE_INSTRUCTIONS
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
