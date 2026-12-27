import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  autoCloseWatcherAlive,
  findOnPath,
  listSessions,
  readAutoCloseState,
  recordAutoCloseWatcher,
  runCommand,
  runtimeExecArgs,
  setAutoCloseMode,
  watchSession,
  type AutoCloseMode,
  type EnvLike,
} from "@pickforge/lab-core";
import { isDesktopSessionObserved } from "@pickforge/lab-desktop-linux";

/** A busy destroy waits up to 305 s for input and then stops each process. */
const DESTROY_TIMEOUT_MS = 600_000;

/** The built entry, whichever bundle or chunk this module ends up in. */
function cliCommand(env: EnvLike): { binary: string; args: string[] } {
  for (const candidate of ["./pickforge-lab.js", "../../dist/pickforge-lab.js"]) {
    const entry = fileURLToPath(new URL(candidate, import.meta.url));
    if (fs.existsSync(entry)) return { binary: process.execPath, args: [...runtimeExecArgs(), entry] };
  }
  // An update can delete the build that started this watcher.
  const installed = findOnPath("brontes-lab", env) ?? findOnPath("pickforge-lab", env);
  if (installed === null) throw new Error("brontes-lab is not installed");
  return { binary: installed, args: [] };
}

/** A relative home override would mean another directory for the watcher. */
function absoluteHome(env: EnvLike): EnvLike {
  return Object.fromEntries(["BRONTES_HOME", "PICKFORGE_HOME", "PICKLAB_HOME"].flatMap((name) =>
    env[name] ? [[name, path.resolve(env[name])]] : []));
}

async function startWatcher(id: string, env: EnvLike): Promise<void> {
  const { binary, args } = cliCommand(env);
  const child = spawn(binary, [...args, "internal", "session-watch", "--session", id], {
    // Not the caller's directory, which can be a worktree that is deleted later.
    cwd: "/", detached: true, env: { ...env, ...absoluteHome(env) }, stdio: "ignore",
  });
  child.on("error", () => {});
  child.unref();
  if (child.pid !== undefined) await recordAutoCloseWatcher(id, child.pid, env);
}

/** Applies the mode to sessions, starts their watchers, and replaces any watcher that died. */
export async function applyAutoClose(
  ids: readonly string[], mode: AutoCloseMode, env: EnvLike = process.env,
): Promise<AutoCloseMode | "off"> {
  let applied: AutoCloseMode | "off" = mode;
  for (const id of ids) applied = await setAutoCloseMode(id, mode, env);
  for (const { id } of await listSessions(env)) {
    const state = await readAutoCloseState(id, env).catch(() => undefined);
    if (state?.mode === "auto" && !autoCloseWatcherAlive(state)) await startWatcher(id, env);
  }
  return applied;
}

/** Internal command: watches one session until it closes. */
export async function runSessionWatch(opts: { session: string }): Promise<number> {
  await watchSession(opts.session, {
    // A phone has no viewer or recording here. Its commands hold agent permits, which count as use.
    inUse: async (record) => record.type !== "phone" && await isDesktopSessionObserved(record),
    destroy: async (id) => {
      const { binary, args } = cliCommand(process.env);
      await runCommand(binary, [...args, "session", "destroy", id], { check: true, timeoutMs: DESTROY_TIMEOUT_MS });
    },
  });
  return 0;
}
