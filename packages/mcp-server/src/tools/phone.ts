import fs from "node:fs";
import path from "node:path";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import {
  callPhone,
  dropEndedPhoneSession,
  getPhoneScreenshot,
  getPhoneTakeover,
  getPhoneUiTree,
  isPhoneSessionId,
  type PhoneActivity,
  PhoneError,
  waitForPhoneReturn,
  withPhoneSession,
} from "@pickforge/lab-android";
import { getSession } from "@pickforge/lab-core";
import {
  inlineImage,
  resolveScreenshotTarget,
  resolveSessionRecord,
  runTool,
  type ServerContext,
  type ToolReport,
} from "../context.js";
import { observeUiTree, uiTreeReport, type UiTreeArgs } from "./ui-tree.js";

// Nothing here goes through withMcpEvidence: a phone session keeps no pictures, screen text or
// typed text. See docs/phone-control.md.

interface PhoneToolArgs extends UiTreeArgs {
  session: string;
  serial?: string;
  out?: string;
  runSlug?: string;
  inline?: boolean;
  maxInlineDimension?: number;
  x?: number;
  y?: number;
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
  durationMs?: number;
  confirmed?: string;
  asked?: string;
  meanwhile?: PhoneActivity;
  text?: string;
  packageName?: string;
  activity?: string;
}

interface PhoneCall {
  ctx: ServerContext;
  session: string;
  args: PhoneToolArgs;
  signal: AbortSignal;
}

type PhoneTool = (call: PhoneCall) => Promise<ToolReport>;

/** Sends an input. `fields` go to the phone and into the report, the rest only to the phone. */
async function sendInput(
  { ctx, session, args, signal }: PhoneCall,
  op: string,
  fields: Record<string, unknown> = {},
): Promise<ToolReport> {
  await callPhone(op, { session, ...fields, confirmed: args.confirmed, asked: args.asked, meanwhile: args.meanwhile }, { env: ctx.env, signal });
  return { data: { sessionId: session, ...fields } };
}

async function phoneType({ ctx, session, args, signal }: PhoneCall): Promise<ToolReport> {
  const text = args.text ?? "";
  await callPhone("type", { session, text }, { env: ctx.env, signal });
  return { data: { sessionId: session, length: text.length } };
}

async function phoneLaunch({ ctx, session, args, signal }: PhoneCall): Promise<ToolReport> {
  const { packageName, activity } = args;
  await callPhone("launch", { session, package: packageName, activity, meanwhile: args.meanwhile }, { env: ctx.env, signal });
  return { data: { sessionId: session, packageName, ...(activity === undefined ? {} : { activity }) } };
}

async function phoneUiTree({ ctx, session, args, signal }: PhoneCall): Promise<ToolReport> {
  const tree = await getPhoneUiTree(session, { env: ctx.env, signal, meanwhile: args.meanwhile });
  const target = { sessionId: session, package: tree.package };
  return uiTreeReport(observeUiTree(tree.xml, tree.density, args), target, tree.density, { known: args.known });
}

async function phoneScreenshot({ ctx, session, args, signal }: PhoneCall): Promise<ToolReport> {
  if (args.runSlug !== undefined) {
    throw new Error('A phone session keeps no run. Pass "out" to save the screenshot to a file');
  }
  const outPath = args.out === undefined
    ? undefined
    : (await resolveScreenshotTarget(ctx, { out: args.out }, "phone")).outPath;
  const png = await getPhoneScreenshot(session, { env: ctx.env, signal });
  if (outPath !== undefined) {
    await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
    await fs.promises.writeFile(outPath, png);
  }
  const image = inlineImage(png, {
    inline: args.inline,
    maxInlineDimension: args.maxInlineDimension,
    repeatKey: `phone:${session}`,
  }, outPath);
  return {
    data: { sessionId: session, ...(outPath === undefined ? {} : { path: outPath }), ...image.meta },
    extraContent: image.content,
  };
}

/** Every other android_* tool needs ADB and is refused. */
const PHONE_TOOLS: Record<string, PhoneTool> = {
  android_tap: (call) => sendInput(call, "tap", { x: call.args.x, y: call.args.y }),
  android_swipe: (call) => {
    const { fromX, fromY, toX, toY, durationMs } = call.args;
    return sendInput(call, "swipe", { fromX, fromY, toX, toY, durationMs });
  },
  android_back: (call) => sendInput(call, "back"),
  android_home: (call) => sendInput(call, "home"),
  android_type: phoneType,
  android_launch_app: phoneLaunch,
  android_get_ui_tree: phoneUiTree,
  android_screenshot: phoneScreenshot,
};

async function runPhoneTool(ctx: ServerContext, name: string, args: PhoneToolArgs, signal: AbortSignal): Promise<ToolReport> {
  if (args.serial !== undefined) throw new Error('Pass either "session" or "serial", not both');
  const tool = PHONE_TOOLS[name];
  if (tool === undefined) throw new PhoneError("unsupported_on_phone");
  const { id } = await resolveSessionRecord(ctx, "phone", args.session);
  return withPhoneSession(id, ctx.env, () => tool({ ctx, session: id, args, signal }));
}

type ToolHandler = (args: PhoneToolArgs, extra: { mcpReq: { signal: AbortSignal } }) => Promise<CallToolResult>;

/** Sends calls that name a phone session to the phone, before a tool can look for an ADB device. */
export function withPhoneSessions(server: McpServer, ctx: ServerContext): McpServer {
  const registerTool = (name: string, config: never, handler: ToolHandler): unknown =>
    server.registerTool(name, config, ((args: PhoneToolArgs, extra: Parameters<ToolHandler>[1]) =>
      isPhoneSessionId(args.session)
        ? runTool(() => runPhoneTool(ctx, name, args, extra.mcpReq.signal))
        : handler(args, extra)) as never);
  return { registerTool } as unknown as McpServer;
}

/** Watching control does not count as using the session. */
async function assertSession(ctx: ServerContext, session: string): Promise<void> {
  if (await getSession(session, ctx.env) === undefined) throw new Error(`Session not found: ${session}`);
}

export async function phoneTakeoverStatus(ctx: ServerContext, session: string): Promise<ToolReport> {
  await assertSession(ctx, session);
  return { data: { sessionId: session, ...await getPhoneTakeover(session, { env: ctx.env }) } };
}

export async function phoneTakeoverWait(
  ctx: ServerContext,
  session: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ToolReport> {
  await assertSession(ctx, session);
  const startedAt = Date.now();
  const report = (outcome: string, extra: Record<string, unknown> = {}): ToolReport =>
    ({ data: { sessionId: session, outcome, waitedMs: Date.now() - startedAt, screenshot: null, ...extra } });
  try {
    if (!await waitForPhoneReturn(session, { env: ctx.env, signal, timeoutMs })) return report("timeout");
  } catch (error) {
    if (signal.aborted) return report("cancelled");
    await dropEndedPhoneSession(session, ctx.env, error);
    throw error;
  }
  try {
    const { data, extraContent } = await phoneScreenshot({ ctx, session, signal, args: { session, inline: true } });
    return { ...report("returned", { screenshot: data }), extraContent };
  } catch (error) {
    // The person did give the phone back, even if the screen now open cannot be captured.
    if (!(error instanceof PhoneError)) throw error;
    return report("returned", { screenshotError: error.code });
  }
}

export async function phoneTakeoverRequest(): Promise<ToolReport> {
  throw new PhoneError(
    "unsupported_on_phone",
    "There is no request on a phone: the person takes over by touching its screen. Ask them in your conversation, then use takeover_wait.",
  );
}
