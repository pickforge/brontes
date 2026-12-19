import { processIdentityMatches, sessionDataDir, type EnvLike } from "@pickforge/lab-core";
import { startAndroidDaemonServer } from "@pickforge/lab-android";

export interface AndroidDaemonInternalOptions {
  session: string;
  serial: string;
  ownerPid?: string;
  ownerStartTicks?: string;
  sdk?: string;
}

const OWNER_POLL_MS = 1_000;

function parseOptionalInt(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

export async function runAndroidDaemonInternal(
  opts: AndroidDaemonInternalOptions,
  env: EnvLike = process.env,
): Promise<number> {
  const socketDir = sessionDataDir(opts.session, env);
  const ownerPid = parseOptionalInt(opts.ownerPid);
  const ownerStartTicks = parseOptionalInt(opts.ownerStartTicks);
  const handle = await startAndroidDaemonServer({
    sessionId: opts.session,
    serial: opts.serial,
    socketDir,
    env,
    sdk: opts.sdk,
    ...(ownerPid === undefined ? {} : { ownerPid }),
    ...(ownerStartTicks === undefined ? {} : { ownerStartTicks }),
  });

  return new Promise<number>((resolve) => {
    let finished = false;
    let pollTimer: NodeJS.Timeout | undefined;
    const shutdown = (): void => {
      if (finished) return;
      finished = true;
      if (pollTimer !== undefined) clearInterval(pollTimer);
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void handle.close().finally(() => resolve(0));
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    void handle.closed.then(shutdown);
    if (ownerPid !== undefined && ownerStartTicks !== undefined) {
      pollTimer = setInterval(() => {
        if (!processIdentityMatches({ pid: ownerPid, startTicks: ownerStartTicks })) {
          shutdown();
        }
      }, OWNER_POLL_MS);
      pollTimer.unref();
    }
  });
}
