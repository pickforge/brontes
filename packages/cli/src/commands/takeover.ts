import { setTimeout as delay } from "node:timers/promises";
import { dropEndedPhoneSession, getPhoneTakeover, isPhoneSessionId, waitForPhoneReturn } from "@pickforge/lab-android";
import { checkHumanLeaseBusy, getSession, getTakeoverStatus, resolveDesktopCapableSession } from "@pickforge/lab-core";
import { runTakeoverWatchdogLoop } from "@pickforge/lab-desktop-linux";
import {
  parseIntArg,
  resolveProjectDir,
  runReported,
  type BaseCliOptions,
  type CommandResult,
} from "./shared.js";

export interface TakeoverStatusOptions extends BaseCliOptions {
  session?: string;
}

async function assertSession(id: string): Promise<void> {
  if (await getSession(id) === undefined) throw new Error(`Session not found: ${id}`);
}

async function phoneTakeoverStatus(id: string): Promise<CommandResult> {
  await assertSession(id);
  const state = await getPhoneTakeover(id);
  const holder = { none: "no longer has the phone", agent: "is agent-active", human: "is under human control" }[state.control];
  return { data: { sessionId: id, ...state }, lines: [`session ${id} ${holder}`] };
}

/** The phone itself knows when the person gives it back. No screenshot is taken, as nothing of a phone is kept. */
async function phoneTakeoverWait(id: string, timeoutMs: number): Promise<CommandResult> {
  await assertSession(id);
  const startedAt = Date.now();
  const returned = await waitForPhoneReturn(id, { timeoutMs }).catch(async (error: unknown) => {
    await dropEndedPhoneSession(id, process.env, error);
    throw error;
  });
  const data = { sessionId: id, outcome: returned ? "returned" : "timeout", waitedMs: Date.now() - startedAt, screenshot: null };
  return returned
    ? { data, lines: [`session ${id} is back under agent control`] }
    : { data, errors: [`session ${id} is still under human control after ${timeoutMs} ms`] };
}

export async function takeoverStatus(
  opts: TakeoverStatusOptions,
): Promise<CommandResult> {
  if (isPhoneSessionId(opts.session)) return phoneTakeoverStatus(opts.session);
  const record = await resolveDesktopCapableSession(opts.session, {
    projectDir: resolveProjectDir(opts),
  });
  const status = await getTakeoverStatus(record.id);
  const data: Record<string, unknown> = {
    sessionId: record.id,
    active: status.active,
  };
  if (status.stale === true) data.stale = true;
  if (status.lease !== undefined) {
    data.lease = {
      leaseId: status.lease.leaseId,
      ownerPid: status.lease.ownerPid,
      createdAt: status.lease.createdAt,
      expiresAt: status.lease.expiresAt,
      ...(status.lease.vncPort === undefined ? {} : { vncPort: status.lease.vncPort }),
    };
  }
  const line = status.active
    ? `session ${record.id} is under human control (lease ${status.lease?.leaseId}, since ${status.lease?.createdAt})`
    : status.stale === true
      ? `session ${record.id} has a stale human lease pending recovery (lease ${status.lease?.leaseId})`
      : `session ${record.id} is agent-active (no human lease)`;
  return { data, lines: [line] };
}

export async function runTakeoverStatus(opts: TakeoverStatusOptions): Promise<number> {
  return runReported(opts, () => takeoverStatus(opts));
}

export interface TakeoverWaitOptions extends TakeoverStatusOptions {
  timeout?: string;
}

/** Block until no human lease is active, so an agent resumes when control returns. */
export async function takeoverWait(opts: TakeoverWaitOptions): Promise<CommandResult> {
  const timeoutMs = opts.timeout === undefined ? 600_000 : parseIntArg(opts.timeout, "--timeout");
  if (isPhoneSessionId(opts.session)) return phoneTakeoverWait(opts.session, timeoutMs);
  const record = await resolveDesktopCapableSession(opts.session, {
    projectDir: resolveProjectDir(opts),
  });
  const deadline = Date.now() + timeoutMs;
  let since: number | undefined;
  let gap = 25;
  for (;;) {
    const lease = await checkHumanLeaseBusy(record.id);
    if (lease === undefined) break;
    since ??= Date.parse(lease.createdAt);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        data: { sessionId: record.id, outcome: "timeout" },
        errors: [`session ${record.id} is still under human control after ${timeoutMs} ms`],
      };
    }
    await delay(Math.min(gap, remaining));
    gap = Math.min(gap * 2, 250);
  }
  const heldMs = since === undefined ? 0 : Math.max(0, Date.now() - since);
  return {
    data: { sessionId: record.id, outcome: "returned", heldMs },
    lines: [`session ${record.id} is back under agent control`],
  };
}

export async function runTakeoverWait(opts: TakeoverWaitOptions): Promise<number> {
  return runReported(opts, () => takeoverWait(opts));
}

export interface TakeoverWatchdogOptions {
  session: string;
  lease: string;
  interval?: string;
  vncPid?: string;
  vncStartTicks?: string;
  vncPort?: string;
}

/**
 * Internal command, not part of the public CLI surface: the actively
 * polling half of the "writable VNC never outlives its lease" crash-recovery
 * path (pickforge/pickforge#21 P0-A). `pickforge-lab watch --control` spawns this as
 * a detached process alongside a takeover; it runs until the lease it is
 * watching ends, is superseded, or goes stale (in which case it reclaims the
 * writable VNC itself and exits) — see `runTakeoverWatchdogLoop`.
 */
export async function runTakeoverWatchdog(
  opts: TakeoverWatchdogOptions,
): Promise<number> {
  const unstoppedVnc =
    opts.vncPid !== undefined && opts.vncPort !== undefined
      ? {
          vncPid: parseIntArg(opts.vncPid, "--vnc-pid"),
          vncPort: parseIntArg(opts.vncPort, "--vnc-port"),
          ...(opts.vncStartTicks === undefined
            ? {}
            : { vncStartTimeTicks: parseIntArg(opts.vncStartTicks, "--vnc-start-ticks") }),
        }
      : undefined;
  await runTakeoverWatchdogLoop({
    sessionId: opts.session,
    leaseId: opts.lease,
    pollIntervalMs:
      opts.interval === undefined ? undefined : parseIntArg(opts.interval, "--interval"),
    ...(unstoppedVnc === undefined ? {} : { unstoppedVnc }),
  });
  return 0;
}
