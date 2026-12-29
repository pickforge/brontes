import fs from "node:fs";
import net from "node:net";
import { once } from "node:events";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { EnvLike } from "./paths.js";
import { sessionDataDir } from "./session.js";
import { askPageBridge, hasLiveAgentPermit, withAgentPermit } from "./takeover.js";

/**
 * Keeps a password or code that `browser secret-fill` wrote out of agent captures.
 *
 * The marker file says that a secret was written in this session at some point.
 * Only the page knows whether it is still there, so a capture asks the extension.
 * No answer counts as "still there". The marker holds no value and no site.
 *
 * A fill and a capture never overlap. The fill takes its lock and writes the
 * marker, and only then looks for running agent actions. A capture takes its
 * agent permit, and only then looks for the marker and the lock. Whoever comes
 * second sees the other one and gives up.
 */
const MARKER = "secret-fill.marker";
const DRAIN_MS = 3_000;

export class SecretShownError extends Error {
  readonly code = "secret_shown";
  constructor() {
    super("A password or code that was filled in is still on this page. Snapshots and screenshots work again " +
      "when its field is gone or the page changes.");
    this.name = "SecretShownError";
  }
}

const markerPath = (sessionId: string, env: EnvLike) => path.join(sessionDataDir(sessionId, env), MARKER);
/** An abstract socket. Linux releases it when its process ends, also on SIGKILL. */
const lockName = (sessionId: string) => `\0brontes-secret-${process.getuid?.()}-${sessionId}`;

async function fillIsRunning(sessionId: string): Promise<boolean> {
  const socket = net.connect(lockName(sessionId));
  try {
    await once(socket, "connect");
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ECONNREFUSED";
  } finally {
    socket.destroy();
  }
}

/** Whether a filled secret may still be on the screen. Everything that is not a clear "no" is a yes. */
export async function secretMayBeShown(sessionId: string, env: EnvLike = process.env): Promise<boolean> {
  const marker = markerPath(sessionId, env);
  try {
    await fs.promises.lstat(marker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (await fillIsRunning(sessionId)) return true;
  const answer = await askPageBridge(sessionDataDir(sessionId, env), "secret.shown").catch(() => undefined);
  return answer?.result?.shown !== false;
}

/** `withAgentPermit` for an action that shows an agent what is on the screen or in the page. */
export async function withCapturePermit<T>(sessionId: string, env: EnvLike, action: () => Promise<T>): Promise<T> {
  return withAgentPermit(sessionId, env, async () => {
    if (await secretMayBeShown(sessionId, env)) throw new SecretShownError();
    // No fill can begin while this permit is live, so an old marker can go.
    await fs.promises.rm(markerPath(sessionId, env), { force: true });
    return action();
  });
}

/** Runs `fill` while no capture can run. Returns undefined, without running it, when an agent action or another fill does not end. */
export async function withSecretFill<T>(sessionId: string, env: EnvLike, fill: () => Promise<T>): Promise<T | undefined> {
  const lock = net.createServer((socket) => socket.destroy());
  try {
    lock.listen(lockName(sessionId));
    await once(lock, "listening");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return undefined;
    throw error;
  }
  try {
    await fs.promises.writeFile(markerPath(sessionId, env), "", { mode: 0o600 });
    for (const deadline = Date.now() + DRAIN_MS; await hasLiveAgentPermit(sessionId, env); await delay(50)) {
      if (Date.now() >= deadline) return undefined;
    }
    // A capture that began before the lock may have removed the marker.
    await fs.promises.writeFile(markerPath(sessionId, env), "", { mode: 0o600 });
    return await fill();
  } finally {
    lock.close();
  }
}
