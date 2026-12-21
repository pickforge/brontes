import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeExecArgs } from "@pickforge/lab-core";

export interface SupervisedBrowserCommand {
  command: string;
  args: string[];
}

/**
 * Locate the supervisor script. Both builds copy `supervisor-main.js` next to
 * the bundled module, and a source checkout runs the same file from `src`.
 */
export function resolveSupervisorScript(moduleUrl: string = import.meta.url): string {
  const script = path.join(path.dirname(fileURLToPath(moduleUrl)), "supervisor-main.js");
  if (!fs.existsSync(script)) {
    throw new Error(`Browser supervisor script is missing: ${script}`);
  }
  return script;
}

export function buildSupervisedBrowserCommand(
  nodePath: string,
  binaryPath: string,
  browserArgs: string[],
  scriptPath: string = resolveSupervisorScript(),
): SupervisedBrowserCommand {
  if (nodePath === "") {
    throw new Error("Browser supervisor requires a Node.js executable path");
  }
  if (binaryPath === "") {
    throw new Error("Browser supervisor requires a browser binary path");
  }
  return {
    command: nodePath,
    args: [...runtimeExecArgs(), scriptPath, binaryPath, ...browserArgs],
  };
}
