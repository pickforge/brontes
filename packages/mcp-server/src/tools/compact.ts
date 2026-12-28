import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { reportResult, type ServerContext } from "../context.js";
import { registerAndroidTools } from "./android.js";
import { registerArtifactTools } from "./artifacts.js";
import { registerDesktopTools } from "./desktop.js";
import { registerSessionTools } from "./session.js";
import { registerTakeoverTools } from "./takeover.js";

/**
 * Compact target-polymorphic MCP surface (`BRONTES_MCP_PROFILE=compact`, #661).
 *
 * Collapses the full-profile Brontes tools into 7 compact verbs
 * (`brontes_session`, `brontes_observe`, `brontes_act`, `brontes_wait`,
 * `brontes_takeover`, `brontes_evidence`, `brontes_unslop`) plus
 * `request_user_input`, while validating every forwarded payload through the
 * canonical tool's exact Zod schema and executing the exact canonical handler.
 * This guarantees zero drift in HumanLease, bounds, redaction, or evidence
 * invariants.
 */

export interface CapturedTool {
  schema: Record<string, z.ZodTypeAny>;
  handler: (args: Record<string, unknown>, extra: unknown) => Promise<CallToolResult> | CallToolResult;
}

const SESSION_MAP: Record<string, string> = {
  create: "session_create",
  use: "use_place",
  status: "session_status",
  title: "session_title",
  destroy: "session_destroy",
  profiles: "profile_list",
};

const OBSERVE_MAP: Record<"desktop" | "android", Record<string, string>> = {
  desktop: {
    screenshot: "desktop_screenshot",
    region: "desktop_region",
    windows: "desktop_windows",
  },
  android: {
    screenshot: "android_screenshot",
    ui_tree: "android_get_ui_tree",
    logcat: "android_logcat",
  },
};

const ACT_MAP: Record<"desktop" | "android", Record<string, string>> = {
  desktop: {
    click: "desktop_click",
    double_click: "desktop_double_click",
    move: "desktop_move",
    drag: "desktop_drag",
    scroll: "desktop_scroll",
    type: "desktop_type",
    key: "desktop_key",
    focus: "desktop_focus",
    launch: "desktop_launch",
    exec: "desktop_exec",
    sequence: "desktop_sequence",
    steer: "desktop_steer",
    record_start: "desktop_record_start",
    record_stop: "desktop_record_stop",
  },
  android: {
    start: "android_start",
    tap: "android_tap",
    swipe: "android_swipe",
    type: "android_type",
    back: "android_back",
    home: "android_home",
    install_apk: "android_install_apk",
    launch_app: "android_launch_app",
    device_state: "android_device_state",
    run_adb: "android_run_adb",
  },
};

const TAKEOVER_MAP: Record<string, string> = {
  request: "request_takeover",
  status: "takeover_status",
  wait: "takeover_wait",
};

const EVIDENCE_MAP: Record<string, string> = {
  list: "artifact_list",
  report: "artifact_report",
  outcome: "evidence_outcome",
};

/** Return every canonical tool name referenced by the compact dispatch maps. */
export function listMappedCanonicalTools(): string[] {
  return [
    ...Object.values(SESSION_MAP),
    ...Object.values(OBSERVE_MAP.desktop),
    ...Object.values(OBSERVE_MAP.android),
    ...Object.values(ACT_MAP.desktop),
    ...Object.values(ACT_MAP.android),
    "desktop_wait",
    ...Object.values(TAKEOVER_MAP),
    ...Object.values(EVIDENCE_MAP),
  ];
}

export function captureCanonicalTools(ctx: ServerContext): Map<string, CapturedTool> {
  const captured = new Map<string, CapturedTool>();
  const proxy = {
    registerTool(
      name: string,
      config: { inputSchema?: Record<string, z.ZodTypeAny> },
      handler: CapturedTool["handler"],
    ): void {
      captured.set(name, {
        schema: config.inputSchema ?? {},
        handler,
      });
    },
  } as unknown as McpServer;

  registerSessionTools(proxy, ctx);
  registerDesktopTools(proxy, ctx);
  registerAndroidTools(proxy, ctx);
  registerArtifactTools(proxy, ctx);
  registerTakeoverTools(proxy, ctx);
  return captured;
}

async function dispatchCaptured(
  captured: ReadonlyMap<string, CapturedTool>,
  canonicalName: string | undefined,
  rawParams: Record<string, unknown> | undefined,
  extra: unknown,
  unsupportedMessage: string,
): Promise<CallToolResult> {
  if (canonicalName === undefined) {
    return reportResult({ errors: [unsupportedMessage] });
  }
  const tool = captured.get(canonicalName);
  if (tool === undefined) {
    return reportResult({ errors: [`Canonical tool "${canonicalName}" is unavailable in this build`] });
  }
  const parsed = z.object(tool.schema).strict().safeParse(rawParams ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const pathLabel = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return reportResult({
      errors: [`Invalid params for ${canonicalName}: ${pathLabel}${issue?.message ?? "validation failed"}`],
    });
  }
  return tool.handler(parsed.data, extra);
}

const paramsField = z
  .record(z.string(), z.unknown())
  .optional()
  .describe("Action-specific arguments validated against the canonical tool schema");

function registerCompactCoreVerbs(
  server: McpServer,
  captured: ReadonlyMap<string, CapturedTool>,
): void {
  server.registerTool(
    "brontes_session",
    {
      title: "Manage Brontes sessions",
      description:
        "Session lifecycle. Actions: create ({type, title?, width?, height?, avdName?, url?, profile?}; type phone takes the person's own phone), use ({place?: auto|phone|isolated|pc, task?: browser|desktop-app|phone-app, title?, url?}) names the place it uses: auto takes the person's phone for phone-app and an isolated computer for the rest, pc only when the person asked for their own PC, status ({sessionId?}), title ({sessionId, title}), destroy ({sessionId}), profiles ({}).",
      inputSchema: {
        action: z.enum(["create", "use", "status", "title", "destroy", "profiles"]),
        params: paramsField,
      },
    },
    (args, extra) =>
      dispatchCaptured(
        captured,
        SESSION_MAP[args.action],
        args.params,
        extra,
        `Unsupported session action: ${args.action}`,
      ),
  );

  server.registerTool(
    "brontes_observe",
    {
      title: "Observe a Brontes target",
      description:
        "Inspect desktop: screenshot ({session?, out?, runSlug?, inline?}), region ({session?, x, y, width, height}), windows ({session?}). Inspect android: screenshot ({session?, serial?, out?, runSlug?}), ui_tree ({session?, serial?, maxChars?, meanwhile?}), logcat ({session?, serial?, clear?, lines?}).",
      inputSchema: {
        target: z.enum(["desktop", "android"]),
        kind: z.enum(["screenshot", "region", "windows", "ui_tree", "logcat"]),
        params: paramsField,
      },
    },
    (args, extra) =>
      dispatchCaptured(
        captured,
        OBSERVE_MAP[args.target][args.kind],
        args.params,
        extra,
        `Unsupported observation kind "${args.kind}" for target "${args.target}"`,
      ),
  );

  server.registerTool(
    "brontes_wait",
    {
      title: "Wait for a Brontes visual condition",
      description:
        "Wait for a desktop display to change or settle. Params: {session?, mode?, timeoutMs?, baseline?, intervalMs?}.",
      inputSchema: {
        target: z.enum(["desktop"]).default("desktop"),
        params: paramsField,
      },
    },
    (args, extra) =>
      dispatchCaptured(
        captured,
        "desktop_wait",
        args.params,
        extra,
        `Unsupported wait target: ${args.target}`,
      ),
  );
}

function registerCompactActAndMetaVerbs(
  server: McpServer,
  captured: ReadonlyMap<string, CapturedTool>,
): void {
  server.registerTool(
    "brontes_act",
    {
      title: "Act on a Brontes target",
      description:
        "Desktop actions: click/double_click/move: {session?, x, y}; drag: {session?, fromX, fromY, toX, toY}; scroll: {session?, deltaX?, deltaY?, x?, y?}; type: {session?, text}; key: {session?, key}; focus: {session?, windowId}; launch: {session?, command, args?, waitWindow?}; exec: {session?, command, args?}; sequence: {session?, steps}; steer: {session?, ...}; record_start/record_stop: {session?}. Android actions: start: {avdName?}; tap: {session?, serial?, x, y, confirmed?, asked?, meanwhile?}; swipe: {session?, serial?, fromX, fromY, toX, toY, durationMs?, confirmed?, meanwhile?}; type: {session?, serial?, text}; back/home: {session?, serial?}; install_apk: {session?, serial?, apkPath}; launch_app: {session?, serial?, packageName, meanwhile?}; device_state: {session?, serial?, ...}; run_adb: {session?, serial?, args}.",
      inputSchema: {
        target: z.enum(["desktop", "android"]),
        action: z.enum([
          "click",
          "double_click",
          "move",
          "drag",
          "scroll",
          "type",
          "key",
          "focus",
          "launch",
          "exec",
          "sequence",
          "steer",
          "record_start",
          "record_stop",
          "start",
          "tap",
          "swipe",
          "back",
          "home",
          "install_apk",
          "launch_app",
          "device_state",
          "run_adb",
        ]),
        params: paramsField,
      },
    },
    (args, extra) =>
      dispatchCaptured(
        captured,
        ACT_MAP[args.target][args.action],
        args.params,
        extra,
        `Unsupported action "${args.action}" for target "${args.target}"`,
      ),
  );

  server.registerTool(
    "brontes_takeover",
    {
      title: "Coordinate human takeover",
      description:
        "Human control handoff. Actions: request ({session?, message, timeoutMs?}), status ({session?}), wait ({session?, timeoutMs?}).",
      inputSchema: {
        action: z.enum(["request", "status", "wait"]),
        params: paramsField,
      },
    },
    (args, extra) =>
      dispatchCaptured(
        captured,
        TAKEOVER_MAP[args.action],
        args.params,
        extra,
        `Unsupported takeover action: ${args.action}`,
      ),
  );

  server.registerTool(
    "brontes_evidence",
    {
      title: "Inspect or record Brontes evidence",
      description:
        "Evidence runs. Actions: list ({runId?}), report ({runId}), outcome ({runId, verdict, summary, inspectedScreenshots?, checks?}).",
      inputSchema: {
        action: z.enum(["list", "report", "outcome"]),
        params: paramsField,
      },
    },
    (args, extra) =>
      dispatchCaptured(
        captured,
        EVIDENCE_MAP[args.action],
        args.params,
        extra,
        `Unsupported evidence action: ${args.action}`,
      ),
  );
}

export function registerCompactTools(server: McpServer, ctx: ServerContext): void {
  const captured = captureCanonicalTools(ctx);
  registerCompactCoreVerbs(server, captured);
  registerCompactActAndMetaVerbs(server, captured);
}
