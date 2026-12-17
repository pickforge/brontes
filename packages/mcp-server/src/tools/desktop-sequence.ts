import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { encodePng, encodeRgbPng, HUMAN_LEASE_FILE, sessionDataDir, withAgentPermit } from "@pickforge/lab-core";
import {
  captureX11RgbDigest, guardedPointerInput, verifyOwnedDisplayTarget, type CaptureRegion, type OwnedDisplayIdentity,
} from "@pickforge/lab-desktop-linux";
import {
  requireDisplay, resolveSessionRecord, runTool, type ServerContext, type ToolReport,
} from "../context.js";
import { withMcpEvidence } from "../evidence.js";
import { digest, id, minimumSide, region, visualInput, visualResolver } from "./desktop-visual.js";
import { registerDesktopPriority } from "./desktop-priority.js";
import type { withTrackedInput } from "./desktop.js";

const coord = z.number().int().min(0).max(32767);
const step = z.strictObject({
  id, region, before: digest, after: digest,
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("click"), x: coord, y: coord }),
    z.strictObject({ kind: z.literal("drag"), fromX: coord, fromY: coord, toX: coord, toY: coord,
      durationMs: z.number().int().min(0).max(2000).optional() }),
  ]),
});
type Step = z.infer<typeof step>;
const session = z.string().min(1);
const change = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("stop") }),
  z.strictObject({ kind: z.literal("first"), id }),
  z.strictObject({ kind: z.literal("only"), id }),
  z.strictObject({ kind: z.literal("later"), step }),
]);
type Change = z.infer<typeof change>;
interface Target {
  ctx: ServerContext;
  sessionId: string;
  display: string;
}

async function targetFor(ctx: ServerContext, sessionId: string): Promise<Target> {
  const record = await resolveSessionRecord(ctx, "desktop", sessionId);
  if (record.type !== "desktop") throw new Error("Use an isolated desktop session");
  return { ctx, sessionId: record.id, display: requireDisplay(record) };
}

async function sample(target: Target, area: CaptureRegion, signal: AbortSignal, rgb?: Buffer) {
  const { ctx, sessionId, display } = target;
  return withAgentPermit(sessionId, ctx.env, async () => {
    signal.throwIfAborted();
    const identity = await verifyOwnedDisplayTarget(sessionId, display, ctx.env);
    if (!identity) throw new Error("Unverified display");
    const hash = await captureX11RgbDigest(display, { region: area, signal, rgb, timeoutMs: 1000 });
    if (!hash) throw new Error("Region unavailable or outside this display");
    signal.throwIfAborted();
    return { hash, identity };
  });
}

function preview(area: CaptureRegion, rgb: Buffer) {
  const pixels = Buffer.alloc(area.width * area.height * 4, 255);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    pixels[j] = rgb[i];
    pixels[j + 1] = rgb[i + 1];
    pixels[j + 2] = rgb[i + 2];
  }
  return encodePng({ ...area, pixels }).toString("base64");
}

function registerRegion(server: McpServer, ctx: ServerContext): void {
  server.registerTool("desktop_region", {
    title: "Observe a desktop region",
    description: "Read a fresh cursor-free region in full display pixels. Supply known to omit unchanged PNGs. " +
      "Inline only, never use on sensitive screens. Add the region origin to local coordinates.",
    inputSchema: { session, region, known: digest.optional(), inline: z.boolean().optional() },
  }, (args, extra) => runTool(async () => {
    const target = await targetFor(ctx, args.session);
    return withMcpEvidence(ctx, { sessionId: target.sessionId, tool: "desktop_region" }, async (): Promise<ToolReport> => {
      const area = args.region;
      const rgb = args.inline === false ? undefined : Buffer.alloc(area.width * area.height * 3);
      const { hash } = await sample(target, area, extra.mcpReq.signal, rgb);
      const unchanged = hash === args.known;
      return {
        data: { sessionId: target.sessionId, region: area, digest: hash, unchanged },
        extraContent: !rgb || unchanged ? [] : [{ type: "image", mimeType: "image/png", data: preview(area, rgb) }],
      };
    });
  }));
}

function validateStep(item: Step): void {
  const { action, region: r } = item;
  const inside = (x: number, y: number) =>
    x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
  const covered = action.kind === "click" ? inside(action.x, action.y) :
    inside(action.fromX, action.fromY) && inside(action.toX, action.toY);
  if (!covered || item.before === item.after) {
    throw new Error("Each region must cover the input and have distinct before and after digests");
  }
}

// Each plan belongs to one MCP connection and session. Always verify live pixels.
type ResolveVisual = (identity: OwnedDisplayIdentity, signal: AbortSignal) =>
  ReturnType<ReturnType<typeof visualResolver>>;

class Sequence {
  readonly run = randomUUID();
  readonly pending: Step[] = [];
  readonly completed: string[] = [];
  private readonly stop = new AbortController();
  private readonly signal: AbortSignal;
  private readonly deadline = performance.now() + 45_000;
  private revision = 0;
  private readonly ids = new Set<string>();
  private current?: Step;

  constructor(steps: Step[], request: AbortSignal, private readonly resolveVisual?: ResolveVisual) {
    this.signal = AbortSignal.any([request, this.stop.signal, AbortSignal.timeout(45_000)]);
    for (const entry of steps) this.append(entry);
  }

  private append(entry: Step) {
    validateStep(entry);
    if (this.ids.size >= 24 || this.ids.has(entry.id)) throw new Error("Use up to 24 distinct step IDs");
    this.ids.add(entry.id);
    this.pending.push(entry);
  }

  status() {
    return {
      run: this.run, revision: this.revision, completed: [...this.completed], current: this.current?.id,
      pending: this.pending.map(s => s.id), stopping: this.signal.aborted,
    };
  }

  steer(edit: Change, revision?: number) {
    if (edit.kind === "stop") return this.stop.abort();
    this.signal.throwIfAborted();
    if (this.resolveVisual) throw new Error("Only stop is allowed during a visual action");
    if (revision !== this.revision) throw new Error("Queue changed. Read desktop_steer before editing.");
    this.apply(edit);
    this.revision++;
  }

  private apply(edit: Exclude<Change, { kind: "stop" }>) {
    if (edit.kind === "later") return this.append(edit.step);
    const next = this.pending.find(s => s.id === edit.id);
    if (!next && this.current?.id !== edit.id) throw new Error("Step is not outstanding");
    if (edit.kind === "only") {
      this.pending.splice(0, this.pending.length, ...(next ? [next] : []));
      // An interrupted drag may already have changed the application.
      // Return the remaining work for a fresh observation, never auto-retry it.
      if (next && this.current) this.stop.abort();
    } else if (next) {
      this.pending.splice(this.pending.indexOf(next), 1);
      this.pending.unshift(next);
    }
  }

  async execute(target: Target, track: typeof withTrackedInput): Promise<ToolReport> {
    const { signal } = this;
    const dir = sessionDataDir(target.sessionId, target.ctx.env);
    // Catch even a handoff that starts and ends between two observations.
    const watcher = watch(dir, (_, name) => {
      if (!name || name === HUMAN_LEASE_FILE) this.stop.abort();
    });
    watcher.on("error", () => this.stop.abort());
    try {
      const identity = await verifyOwnedDisplayTarget(target.sessionId, target.display, target.ctx.env);
      if (!identity) throw new Error("Unverified display");
      const selection = await this.resolveVisual?.(identity, signal);
      signal.throwIfAborted();
      if (selection?.step) this.append(selection.step);
      while (this.pending.length) {
        signal.throwIfAborted();
        const action = this.pending[0]!.action;
        const duration = action.kind === "drag" ? action.durationMs ?? 300 : 0;
        if (performance.now() + duration + 2000 >= this.deadline) {
          throw new Error("Insufficient time to start another step. Inspect pending work.");
        }
        this.current = this.pending.shift()!;
        await perform(target, this.current, track, signal, identity);
        this.completed.push(this.current.id);
        this.current = undefined;
      }
      selection?.confirm?.();
      return { data: { ...this.status(), ...selection?.data } };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const errors = signal.aborted
        ? ["Sequence interrupted. Inspect the screen before continuing.", message]
        : [message];
      return { data: this.status(), errors };
    } finally {
      watcher.close();
    }
  }
}

async function perform(
  target: Target, item: Step, track: typeof withTrackedInput, signal: AbortSignal, identity: OwnedDisplayIdentity,
) {
  const { ctx, sessionId, display } = target;
  const action = item.action;
  const points = action.kind === "click" ? { x: action.x, y: action.y } :
    { fromX: action.fromX, fromY: action.fromY, x: action.toX, y: action.toY };
  const result = await track(ctx, {
    sessionId, tool: "desktop_" + action.kind, target: points,
  }, async ({ record }) => {
    await guardedPointerInput({ sessionId, display, env: ctx.env, signal, ...action }, {
      region: item.region, digest: item.before, identity,
    });
    // The command returned. Observation errors must never be reported as a
    // pre-dispatch refusal, even if takeover now prevents the next read.
    record.inputState = "completed";
    const limit = performance.now() + 2000;
    let pause = 8;
    do {
      const observed = await sample(target, item.region, signal).catch(() => undefined);
      if (!observed || observed.identity.pid !== identity.pid || observed.identity.startTicks !== identity.startTicks) {
        throw new Error("Cannot verify the screen after input. Inspect the result before continuing.");
      }
      record.verifiedMapping = { coordinateSpace: "xvfb-root" };
      if (observed.hash === item.after) return {};
      await sleep(pause, undefined, { signal });
      pause = Math.min(pause * 2, 32);
    } while (performance.now() < limit);
    throw new Error("Unconfirmed input. Inspect the result before continuing. No retry was sent.");
  });
  if (result.errors?.length) throw new Error(result.errors[0]);
}

// Only one writer on this MCP connection may drive a session at a time.
// Observations, cancellation and human takeover stay available throughout.
const writers = new WeakMap<ServerContext, Set<string>>();

export async function withDesktopWriter(
  ctx: ServerContext, sessionId: string, action: () => Promise<ToolReport>,
): Promise<ToolReport> {
  const busy = writers.get(ctx) ?? new Set<string>();
  if (busy.has(sessionId)) throw new Error("Desktop input already in progress on this session");
  writers.set(ctx, busy);
  busy.add(sessionId);
  try {
    return await action();
  } finally {
    busy.delete(sessionId);
  }
}

async function approvedCrop(
  target: Target, area: CaptureRegion, before: string, identity: OwnedDisplayIdentity, signal: AbortSignal, upload: boolean,
) {
  const rgb = upload ? Buffer.alloc(area.width * area.height * 3) : undefined;
  const frame = await sample(target, area, signal, rgb);
  if (frame.hash !== before || frame.identity.pid !== identity.pid || frame.identity.startTicks !== identity.startTicks) {
    throw new Error("The approved crop changed. Inspect it again.");
  }
  return rgb ? (await encodeRgbPng(rgb, area.width, area.height, minimumSide)).toString("base64") : "";
}

export function registerSequenceTools(
  server: McpServer, ctx: ServerContext, track: typeof withTrackedInput, jev?: { key: string; vision: boolean },
) {
  registerRegion(server, ctx);
  const active = new Map<string, Sequence>();
  const run = (target: Target, plan: Sequence) => withDesktopWriter(ctx, target.sessionId, async () => {
    active.set(target.sessionId, plan);
    try {
      return await plan.execute(target, track);
    } finally {
      active.delete(target.sessionId);
    }
  });
  if (jev) registerDesktopPriority(server, jev.key, active);
  if (jev?.vision) {
    const resolve = visualResolver(jev.key);
    server.registerTool("desktop_visual_action", {
      title: "Match an approved desktop control",
      description: "Use a fresh inspected desktop_region and its before digest. List reversible controls in one row " +
        "or column, in order, with absolute bounds. Target is the exact label. Share only user-approved, non-sensitive " +
        "crops with TypeSafe via share:true on a local miss. Never use for secrets, challenges or publishing. " +
        "Preview by default. Check suggestedStep, supply after and use desktop_sequence to avoid a second upload. " +
        "execute:true clicks a selected center and requires an expected after digest per control. " +
        "Stop via desktop_steer. Inspect errors, never retry uncertain input.",
      inputSchema: visualInput,
    }, (args, extra) => runTool(async () => {
      const target = await targetFor(ctx, args.session);
      return run(target, new Sequence([], extra.mcpReq.signal, (identity, signal) =>
        resolve(args, identity, signal, upload =>
          approvedCrop(target, args.region, args.before, identity, signal, upload))));
    }));
  }
  server.registerTool("desktop_sequence", {
    title: "Run a verified desktop sequence",
    description: "Run up to 24 known reversible UI steps serially. Use desktop_region digests from inspected " +
      "states. Each step checks before input and waits for the expected result. Stop on mismatch, never retry. " +
      "Steering needs concurrent calls. Use single actions on serial clients when priority may change. Never schedule publishing, credentials or challenges.",
    inputSchema: { session, steps: z.array(step).min(1).max(24) },
  }, (args, extra) => runTool(async () => {
    const target = await targetFor(ctx, args.session);
    return run(target, new Sequence(args.steps, extra.mcpReq.signal));
  }));
  server.registerTool("desktop_steer", {
    title: "Check or steer an active desktop sequence",
    description: "On the same connection, omit change to read the active run ID. Stop immediately, do a pending " +
      "step first after the current one, keep only one step, or append a validated step for later. " +
      "Send the current run ID and revision for edits. Stop requires only the run ID. An interrupted input requires inspection.",
    inputSchema: { session, run: z.string().optional(), revision: z.number().int().nonnegative().optional(), change: change.optional() },
  }, args => runTool(async () => {
    const plan = active.get(args.session);
    if (!plan) throw new Error("No active sequence on this connection");
    if (args.change) {
      if (args.run !== plan.run) throw new Error("Stale or missing run ID");
      plan.steer(args.change, args.revision);
    }
    return { data: plan.status() };
  }));
}
