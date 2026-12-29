import fs from "node:fs";
import net from "node:net";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
  checkHumanLeaseBusy, getSession, HumanControlActiveError, isSessionInputClosed,
  listSessions, processIdentityMatches, sanitizeErrorText, SecretShownError, withCapturePermit,
  type EnvLike, type SessionRecord,
} from "@pickforge/lab-core";
import { screenshot } from "@pickforge/lab-desktop-linux";
import { extensionRequest } from "./extension-client.js";
import { getBrowserSessionStatus, type BrowserSessionStatus } from "./session.js";
import { createDevtoolsEvidenceRecorder, redactStructuredValue, type DevtoolsEvidenceRecorder } from "./devtools-evidence.js";
import { createDevtoolsPermitGate } from "./devtools-permits.js";
import {
  JsonRpcNdjsonBuffer, serializeJsonRpcMessage, writeWithBackpressure,
  type JsonRpcIntercept, type JsonRpcMessage,
} from "./ndjson.js";
import {
  SESSION_CHECK_FAILED_ERROR_CODE,
  SESSION_ENDED_ERROR_CODE,
  TAKEOVER_BUSY_ERROR_CODE,
  jsonRpcRequestId,
  relayErrorResponse,
} from "./devtools-errors.js";
export {
  SESSION_CHECK_FAILED_ERROR_CODE,
  SESSION_ENDED_ERROR_CODE,
  TAKEOVER_BUSY_ERROR_CODE,
} from "./devtools-errors.js";

export function createTakeoverBusyIntercept(
  sessionId: string,
  env: EnvLike | undefined,
): JsonRpcIntercept {
  return async (message) => {
    if (message.method !== "tools/call") return undefined;
    const id = jsonRpcRequestId(message);
    if (id === undefined) return undefined;
    const lease = await checkHumanLeaseBusy(sessionId, env);
    if (lease === undefined) return undefined;
    return relayErrorResponse(id, TAKEOVER_BUSY_ERROR_CODE);
  };
}

type BrowserLeg = NonNullable<SessionRecord["browser"]>;

function sameBrowser(browser: BrowserLeg | undefined, pinned: BrowserLeg): boolean {
  return (
    browser?.browserPid === pinned.browserPid &&
    browser.browserStartTimeTicks === pinned.browserStartTimeTicks
  );
}

async function isRelaySessionCurrent(
  session: LiveBrowserSession,
  env: EnvLike,
): Promise<boolean> {
  const pinned = session.record.browser;
  const record = await getSession(session.record.id, env);
  if (pinned === undefined || record?.status !== "running") return false;
  if (record.browser?.transport !== "extension" || record.projectDir !== session.record.projectDir) return false;
  if (!sameBrowser(record.browser, pinned)) return false;
  if (await isSessionInputClosed(record.id, env)) return false;
  return processIdentityMatches({
    pid: pinned.browserPid,
    startTicks: pinned.browserStartTimeTicks,
  });
}

export function createSessionEndedIntercept(
  session: LiveBrowserSession,
  env: EnvLike = process.env,
): JsonRpcIntercept {
  let ended = false;
  return async (message) => {
    if (message.method !== "tools/call") return undefined;
    const id = jsonRpcRequestId(message);
    if (id === undefined) return undefined;
    if (!ended) {
      let current: boolean;
      try {
        current = await isRelaySessionCurrent(session, env);
      } catch {
        // A read error refuses only this call; it does not prove the end.
        return relayErrorResponse(id, SESSION_CHECK_FAILED_ERROR_CODE);
      }
      ended = !current;
    }
    if (!ended) return undefined;
    return relayErrorResponse(id, SESSION_ENDED_ERROR_CODE);
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface LiveBrowserSession {
  record: SessionRecord;
}

export interface ResolveLiveBrowserSessionOptions {
  projectDir: string;
  env?: EnvLike;
  list?: (env: EnvLike) => Promise<SessionRecord[]>;
  status?: (id: string, env: EnvLike) => Promise<BrowserSessionStatus>;
}

export async function resolveLiveBrowserSession(
  opts: ResolveLiveBrowserSessionOptions,
): Promise<LiveBrowserSession> {
  const env = opts.env ?? process.env;
  const projectDir = path.resolve(opts.projectDir);
  const records = await (opts.list ?? listSessions)(env);
  const projectBrowsers = records.filter(
    (record) =>
      record.status === "running" &&
      record.browser !== undefined &&
      path.resolve(record.projectDir) === projectDir,
  );
  const found: SessionRecord[] = [];
  for (const record of projectBrowsers) {
    const status = await (opts.status ?? getBrowserSessionStatus)(record.id, env);
    if (status.alive) found.push(record);
  }
  const [record] = found;
  if (!record) throw new Error("No live browser session for this project; create one with: pickforge-lab session create --type browser");
  if (found.length > 1) {
    throw new Error(`Multiple live browser sessions for this project (${found.map((item) => item.id).join(", ")}); destroy all but one`);
  }
  if (record.browser?.transport !== "extension") {
    throw new Error(`Browser session ${record.id} does not support the Chrome extension; create a new Chromium session`);
  }
  return { record };
}

export interface RelayExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface RunProjectDevtoolsMcpOptions {
  projectDir: string;
  env?: EnvLike;
  input?: Readable;
  output?: Writable;
  diagnostics?: Writable;
  maxRecordBytes?: number;
}

function reportProjectEvidenceFailure(
  destination: Writable,
  error: unknown,
): void {
  const detail = sanitizeErrorText(
    error instanceof Error ? error.message : String(error),
  );
  void writeWithBackpressure(
    destination,
    Buffer.from(`[pickforge-lab evidence] chrome-devtools: ${detail}\n`),
  ).catch(() => {});
}

const string = { type: "string" };
const integer = { type: "integer" };
const boolean = { type: "boolean" };
const uid = { type: "string", pattern: "^[0-9]+_[0-9]+$" };
const pageId = { type: "integer", minimum: 1 };
const page = { pageSize: integer, pageIdx: integer };
const field = {
  type: "object", properties: { uid, value: string }, required: ["uid", "value"], additionalProperties: false,
};
function tool(name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) {
  return { name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } };
}

const tools = [
  tool("list_pages", "List HTTP(S) tabs and their page IDs."),
  tool("get_tab_id", "Get the selected HTTP(S) tab ID."),
  tool("new_page", "Open an HTTP(S) URL.", { url: string, background: boolean }, ["url"]),
  tool("select_page", "Activate a tab by page ID.", { pageId, bringToFront: boolean }, ["pageId"]),
  tool("close_page", "Close a tab by page ID.", { pageId }, ["pageId"]),
  tool("navigate_page", "Navigate the selected tab.", {
    type: { enum: ["url", "back", "forward", "reload"] }, url: string, ignoreCache: boolean,
  }),
  tool("resize_page", "Resize the browser viewport in CSS pixels and report its measured size.", {
    width: integer, height: integer,
  }, ["width", "height"]),
  tool("drag", "Send HTML drag and drop events between snapshot elements.", { from_uid: uid, to_uid: uid }, ["from_uid", "to_uid"]),
  tool("take_snapshot", "Read visible text, control roles with UIDs and link addresses for the current document.", { verbose: boolean }),
  tool("take_screenshot", "Capture the isolated browser display as an inline PNG."),
  tool("click", "Click a snapshot element.", { uid, dblClick: boolean }, ["uid"]),
  tool("click_at", "Click at viewport coordinates.", { x: integer, y: integer }, ["x", "y"]),
  tool("hover", "Send pointer over events to a snapshot element.", { uid }, ["uid"]),
  tool("fill", "Set a non-sensitive field or select an option.", { uid, value: string }, ["uid", "value"]),
  tool("fill_form", "Set non-sensitive fields.", { elements: { type: "array", items: field } }, ["elements"]),
  tool("type_text", "Insert text in the focused non-sensitive field.", { text: string }, ["text"]),
  tool("press_key", "Send a synthetic key or chord to the focused element.", { key: string }, ["key"]),
  tool("scroll", "Scroll the viewport or an element by pixel offsets.", { x: integer, y: integer, uid }),
  tool("wait_for", "Wait for any of the supplied strings in visible page text.", {
    text: { type: "array", items: string, minItems: 1 }, timeout: integer,
  }, ["text"]),
  tool("list_network_requests", "List recent HTTP(S) request metadata without headers or bodies.", {
    ...page, resourceTypes: { type: "array", items: string },
  }),
  tool("get_network_request", "Get request metadata by ID.", { reqid: integer }, ["reqid"]),
  tool("list_console_messages", "List uncaught errors without console arguments.", page),
  tool("get_console_message", "Get error metadata by ID.", { msgid: integer }, ["msgid"]),
];

async function displayCapture(record: SessionRecord, env: EnvLike) {
  const desktop = record.desktop;
  if (!desktop?.xvfbPid || desktop.xvfbStartTimeTicks === undefined) throw new Error("No display");
  const identity = { pid: desktop.xvfbPid, startTicks: desktop.xvfbStartTimeTicks };
  return withCapturePermit(record.id, env, async () => {
    const guard = async () => {
      if (!processIdentityMatches(identity)) {
        throw new Error("Display stopped");
      }
      const tab = await extensionRequest(record.id, env, "tool.take_screenshot");
      if (!Number.isSafeInteger(tab?.pageId)) throw new Error("No active page");
      return tab.pageId;
    };
    const before = await guard();
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "brontes-screen-"));
    try {
      const outPath = path.join(dir, "display.png");
      await screenshot({ display: desktop.display, outPath, env, timeoutMs: 4_000, countWindows: false });
      if (await guard() !== before) throw new Error("Tab changed");
      const data = await fs.promises.readFile(outPath, "base64");
      return { content: [{ type: "image", mimeType: "image/png", data }] };
    } finally {
      await fs.promises.rm(dir, { force: true, recursive: true });
    }
  });
}

function toolError(text: string) {
  return { isError: true, content: [{ type: "text", text }] };
}

/** An address with a part redacted leads elsewhere, so a snapshot does not show it. */
function withoutCutAddresses(result: unknown) {
  if (!isObject(result) || typeof result.snapshot !== "string") return result;
  return { ...result, snapshot: result.snapshot.replace(/ url="[^"\n]*\[REDACTED\][^"\n]*"/g, " ") };
}

/** These give an agent text of the page. A page may repeat there what was typed. */
const READS_PAGE = new Set(["take_snapshot", "wait_for"]);

async function invokeTool(record: SessionRecord, env: EnvLike, name: string, args: Record<string, unknown>) {
  if (name === "take_screenshot") return displayCapture(record, env);
  const timeout = typeof args.timeout === "number" ? Math.max(0, Math.min(args.timeout, 60_000)) : 10_000;
  const deadline = Date.now() + timeout;
  for (;;) {
    const ask = () => extensionRequest(record.id, env, `tool.${name}`, args);
    const response = await (READS_PAGE.has(name) ? withCapturePermit(record.id, env, ask) : ask());
    if (!isObject(response)) return toolError("Invalid extension response");
    if (typeof response.error === "string") return toolError(sanitizeErrorText(response.error));
    if (name !== "wait_for" || response.found === true) {
      const structuredContent = withoutCutAddresses(redactStructuredValue(response));
      return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
    }
    if (Date.now() >= deadline) return toolError("Timed out waiting for visible text");
    await delay(150);
  }
}

function protocolResponse(message: JsonRpcMessage, id: string | number, params: Record<string, unknown>): JsonRpcMessage {
  const success = (result: unknown): JsonRpcMessage => ({ jsonrpc: "2.0", id, result });
  if (message.method === "initialize") {
    const version = String(params.protocolVersion);
    return success({
      protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(version) ? version : "2025-11-25",
      capabilities: { tools: {} }, serverInfo: { name: "brontes-browser", version: "1.0.0" },
    });
  }
  if (message.method === "ping") return success({});
  if (message.method === "tools/list") return success({ tools });
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
}

function matchesObject(value: unknown, schema: Record<string, unknown>): boolean {
  const properties = schema.properties;
  if (!isObject(value) || !isObject(properties) || !Array.isArray(schema.required)) return false;
  return schema.required.every((key) => Object.hasOwn(value, key))
    && Object.entries(value).every(([key, item]) => Object.hasOwn(properties, key) && matchesSchema(item, properties[key]));
}

// Validate the same small schema subset that tools/list advertises.
function matchesSchema(value: unknown, schema: unknown): boolean {
  if (!isObject(schema)) return false;
  if (Array.isArray(schema.enum)) return schema.enum.includes(value);
  switch (schema.type) {
    case "integer":
      return Number.isSafeInteger(value) && (typeof schema.minimum !== "number" || Number(value) >= schema.minimum);
    case "string":
      return typeof value === "string" && (typeof schema.pattern !== "string" || new RegExp(schema.pattern).test(value));
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value) && (typeof schema.minItems !== "number" || value.length >= schema.minItems)
        && value.every((item) => matchesSchema(item, schema.items));
    case "object":
      return matchesObject(value, schema);
    default:
      return false;
  }
}

function failureText(error: unknown): string {
  if (error instanceof SecretShownError) return error.message;
  return error instanceof Error && error.message === "Extension unavailable"
    ? "Brontes extension unavailable. Use desktop input or create a Chromium session."
    : "Browser action failed. Check the active tab and extension connection.";
}

function createHandler(session: LiveBrowserSession, env: EnvLike, evidence?: DevtoolsEvidenceRecorder) {
  const ended = createSessionEndedIntercept(session, env);
  const busy = createTakeoverBusyIntercept(session.record.id, env);
  const permits = createDevtoolsPermitGate(session.record.id, env);
  async function handle(message: JsonRpcMessage): Promise<JsonRpcMessage | undefined> {
    const id = jsonRpcRequestId(message);
    if (id === undefined || !message.method) return undefined;
    const params = isObject(message.params) ? message.params : {};
    if (message.method !== "tools/call") return protocolResponse(message, id, params);
    const { name, arguments: args = {} } = params;
    const spec = tools.find((item) => item.name === name);
    if (!spec || !isObject(args) || !matchesSchema(args, spec.inputSchema)) {
      return { jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown browser tool or invalid arguments" } };
    }
    try {
      const refused = await ended(message) ?? await busy(message) ?? await permits.intercept(message);
      if (refused) return refused;
    } catch {
      return relayErrorResponse(id, SESSION_CHECK_FAILED_ERROR_CODE);
    }
    return call(message, id, spec.name, args);
  }
  async function call(message: JsonRpcMessage, id: string | number, name: string, args: Record<string, unknown>) {
    const success = (result: unknown): JsonRpcMessage => ({ jsonrpc: "2.0", id, result });
    let response: JsonRpcMessage;
    try {
      await evidence?.beforeForward({ ...message, params: { name, arguments: args } });
      response = success(await invokeTool(session.record, env, name, args));
    } catch (error) {
      if (error instanceof HumanControlActiveError || (error instanceof Error && error.message === "Human control is active")) {
        response = relayErrorResponse(id, TAKEOVER_BUSY_ERROR_CODE);
      } else {
        response = await ended(message) ?? success(toolError(failureText(error)));
      }
    } finally {
      await permits.release(success({}));
    }
    await evidence?.afterResponse(response);
    return response;
  }
  return { handle, close: () => permits.close() };
}

export async function runProjectDevtoolsMcp(opts: RunProjectDevtoolsMcpOptions): Promise<RelayExit> {
  const env = opts.env ?? process.env;
  const session = await resolveLiveBrowserSession({ projectDir: opts.projectDir, env });
  // Linux releases this abstract socket on process exit, even on SIGKILL.
  // Only one MCP client may own the page selection and snapshot references.
  const lock = net.createServer(socket => socket.destroy());
  try {
    lock.listen(`\0brontes-mcp-${process.getuid?.()}-${session.record.id}`);
    await once(lock, "listening");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    throw new Error(`Browser session ${session.record.id} is already attached to another DevTools relay; stop that relay first`);
  }
  try {
    return await serveSession(opts, env, session);
  } finally { lock.close(); }
}

async function serveSession(opts: RunProjectDevtoolsMcpOptions, env: EnvLike, session: LiveBrowserSession): Promise<RelayExit> {
  const reportFailure = (error: unknown) => reportProjectEvidenceFailure(opts.diagnostics ?? process.stderr, error);
  const evidence = await createDevtoolsEvidenceRecorder({
    projectDir: opts.projectDir, sessionId: session.record.id, env, reportFailure,
  }).catch((error: unknown) => { reportFailure(error); return undefined; });
  const handler = createHandler(session, env, evidence);
  const decoder = new JsonRpcNdjsonBuffer(opts.maxRecordBytes);
  try {
    // Preserve action order and backpressure. Notifications never execute browser actions.
    for await (const chunk of opts.input ?? process.stdin) {
      for (const { message } of decoder.push(Buffer.from(chunk))) {
        const response = await handler.handle(message);
        if (response) await writeWithBackpressure(opts.output ?? process.stdout, serializeJsonRpcMessage(response));
      }
    }
    decoder.end();
    return { code: 0, signal: null };
  } finally {
    await handler.close();
    await evidence?.flushPending();
  }
}
