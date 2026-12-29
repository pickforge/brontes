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
 * The marker file says that a secret was written in this session at some point,
 * and stays until the session ends, because "back" can bring the page again.
 * Only the page knows whether the secret is there now, so a capture asks the
 * extension. No answer counts as "there". The marker holds no value and no site.
 *
 * A fill and a capture never overlap. The fill takes its lock, and only then
 * looks for running agent actions. A capture takes its agent permit, and only
 * then looks for the lock. Whoever comes second sees the other one and gives up.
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

/** Holds the lock of the session during `action`. Returns undefined, without running it, when another one has it. */
async function withLock<T>(sessionId: string, action: () => Promise<T>): Promise<T | undefined> {
  const lock = net.createServer((socket) => socket.destroy());
  try {
    lock.listen(lockName(sessionId));
    await once(lock, "listening");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return undefined;
    throw error;
  }
  try {
    return await action();
  } finally {
    lock.close();
  }
}

/** Everything that is not a clear "no" is a yes. */
async function secretMayBeShown(sessionId: string, env: EnvLike): Promise<boolean> {
  try {
    await fs.promises.lstat(markerPath(sessionId, env));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const answer = await askPageBridge(sessionDataDir(sessionId, env), "secret.shown").catch(() => undefined);
  return answer?.result?.shown !== false;
}

/** `withAgentPermit` for an action that shows an agent what is on the screen or in the page. */
export async function withCapturePermit<T>(sessionId: string, env: EnvLike, action: () => Promise<T>): Promise<T> {
  return withAgentPermit(sessionId, env, async () => {
    if (await fillIsRunning(sessionId) || await secretMayBeShown(sessionId, env)) throw new SecretShownError();
    return action();
  });
}

/** For a capture that has no agent permit, such as the one at the end of human control. It keeps every fill away. */
export async function withCaptureLock<T>(sessionId: string, env: EnvLike, action: () => Promise<T>): Promise<T> {
  const done = await withLock(sessionId, async () => {
    if (await secretMayBeShown(sessionId, env)) throw new SecretShownError();
    return { value: await action() };
  });
  if (!done) throw new SecretShownError();
  return done.value;
}

/**
 * Runs `fill` while no capture can run. With `secret`, later captures look for it in the page.
 * Returns undefined, without running it, when an agent action or another fill does not end.
 */
export async function withSecretFill<T>(sessionId: string, env: EnvLike, secret: boolean, fill: () => Promise<T>): Promise<T | undefined> {
  return withLock(sessionId, async () => {
    for (const deadline = Date.now() + DRAIN_MS; await hasLiveAgentPermit(sessionId, env); await delay(50)) {
      if (Date.now() >= deadline) return undefined;
    }
    if (secret) await fs.promises.writeFile(markerPath(sessionId, env), "", { mode: 0o600 });
    return fill();
  });
}
