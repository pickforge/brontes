import type { EnvLike } from "./paths.js";
import { findOnPath } from "./path-lookup.js";
import { runCommand, type RunCommandResult } from "./proc.js";
import type { SessionType } from "./session.js";

/** Where a task can run: the person's own phone or PC, or a computer made for it. */
export const PLACES = ["auto", "phone", "pc", "isolated"] as const;
export type Place = (typeof PLACES)[number];

/** What the task needs, for a caller that lets Brontes pick. */
export const PLACE_TASKS = ["browser", "desktop-app", "phone-app"] as const;
export type PlaceTask = (typeof PLACE_TASKS)[number];

/** The separate tool that drives the person's PC and holds its limits. */
const PC_COMMAND = "brontes-use";
const PC_STATUS_TIMEOUT_MS = 10_000;

export type ChosenPlace =
  | { place: "phone" | "isolated"; type: SessionType }
  | { place: "pc"; mode: "helium" | "host" };

const ISOLATED_TYPES: Record<PlaceTask, SessionType> = {
  browser: "browser",
  "desktop-app": "desktop",
  "phone-app": "android",
};

/** Never picks the person's PC by itself: that needs their own words. */
export function choosePlace(place: Place = "auto", task: PlaceTask = "browser", url?: string): ChosenPlace {
  const chosen = matchPlace(place, task);
  if (url !== undefined && !(chosen.place === "isolated" && chosen.type === "browser")) {
    throw new Error("url only works with an isolated browser. Open the page after the place is ready");
  }
  return chosen;
}

function matchPlace(place: Place, task: PlaceTask): ChosenPlace {
  if (place === "phone" && task === "desktop-app") {
    throw new Error("The phone cannot run a desktop app. Use the PC, or an isolated computer");
  }
  if (place === "phone" || (place === "auto" && task === "phone-app")) return { place: "phone", type: "phone" };
  if (place !== "pc") return { place: "isolated", type: ISOLATED_TYPES[task] };
  if (task === "phone-app") throw new Error("The PC cannot run a phone app. Use the phone, or an isolated emulator");
  return { place: "pc", mode: task === "browser" ? "helium" : "host" };
}

export interface PcPlace {
  place: "pc";
  /** Runs one command on the PC, for example `brontes-use --mode helium snapshot`. */
  drive: { command: string; args: string[] };
}

/** Checks that the PC can be driven now. It takes nothing and opens no session. */
export async function usePc(
  mode: "helium" | "host",
  env: EnvLike = process.env,
  signal?: AbortSignal,
): Promise<PcPlace> {
  const binary = findOnPath(PC_COMMAND, env);
  if (binary === null) throw new Error(`${PC_COMMAND} is not installed, so Brontes cannot use this PC. Use an isolated computer`);
  const args = ["--mode", mode];
  const result = await runCommand(binary, [...args, "status"], { env, cleanEnv: true, signal, timeoutMs: PC_STATUS_TIMEOUT_MS });
  signal?.throwIfAborted();
  const problem = pcProblem(result, mode);
  if (problem !== undefined) throw new Error(`${problem}. Tell the person and offer an isolated computer`);
  return { place: "pc", drive: { command: PC_COMMAND, args } };
}

/** Only known flags are read. The rest of the status describes the person's PC and stays out of the answer. */
function pcProblem({ ok, stdout }: RunCommandResult, mode: "helium" | "host"): string | undefined {
  let status: Record<string, unknown> | null = null;
  try {
    status = JSON.parse(stdout);
  } catch {
    // Reported below as no answer.
  }
  if (ok && status?.ok === true) return undefined;
  if (mode === "host" || status === null) return "The Brontes service of this PC does not answer";
  if (status.policy_valid === false) return "The browser policy of this PC is broken";
  if (status.extension_connected === false) return "The browser of this PC is not connected to Brontes";
  if (status.extension_outdated === true) return "The Brontes extension in the browser of this PC is outdated and must be reloaded";
  return "The browser of this PC is not ready for Brontes";
}
