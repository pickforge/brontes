import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

/** False only when the path is known to be missing. */
export function mayExist(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch (error) {
    return !["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

export { findOnPath } from "@pickforge/lab-core";

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return delay(ms, undefined, { signal });
}
