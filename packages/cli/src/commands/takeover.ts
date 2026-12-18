import { setTimeout as delay } from "node:timers/promises";
import { restoreCdpBrowser } from "@pickforge/lab-browser";
import { checkHumanLeaseBusy, getTakeoverStatus, resolveDesktopCapableSession } from "@pickforge/lab-core";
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

export async function takeoverStatus(
  opts: TakeoverStatusOptions,
): Promise<CommandResult> {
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
  const record = await resolveDesktopCapableSession(opts.session, {
    projectDir: resolveProjectDir(opts),
  });
  const timeoutMs = opts.timeout === undefined ? 600_000 : parseIntArg(opts.timeout, "--timeout");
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
  const browser = record.type === "browser" && since !== undefined ? { browserRelaunched: true } : {};
  return {
    data: { sessionId: record.id, outcome: "returned", heldMs, ...browser },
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
    beforeRelease: async (sessionId) => {
      await restoreCdpBrowser(sessionId, process.env);
    },
  });
  return 0;
}
