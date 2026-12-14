import { uninstall, update, type UpdateDeps } from "../update/install.js";
import { remember } from "../update/notice.js";
import { runReported, type CommandResult } from "./shared.js";

export interface UpdateCliOptions {
  check?: boolean;
  json?: boolean;
}

export async function runUpdate(
  opts: UpdateCliOptions,
  deps: UpdateDeps,
): Promise<number> {
  return runReported(opts, async (): Promise<CommandResult> => {
    const result = await update(deps, opts.check === true);
    remember(
      deps.env,
      Date.now(),
      result.status === "available" ? result.latest : undefined,
    );
    switch (result.status) {
      case "current":
        return {
          data: { ...result },
          lines: [`pickforge ${result.version} is up to date`],
        };
      case "available":
        return {
          data: { ...result },
          lines: [
            `pickforge ${result.latest} is available (this is ${result.current}); ` +
              (result.migration ? `migrate with ${result.migration}` : "run 'brontes update'"),
          ],
        };
      case "updated":
        return {
          data: { ...result },
          lines: [
            `updated pickforge ${result.from} to ${result.to}`,
            ...result.kept.map((file) => `the previous version is kept at ${file}`),
            ...result.skipped.map((file) => `left unrelated command ${file} untouched`),
          ],
        };
    }
  });
}

export function runUninstall(opts: { dryRun?: boolean; json?: boolean }, packageRoot: string): Promise<number> {
  return runReported(opts, async () => {
    const dryRun = opts.dryRun === true;
    const paths = uninstall(packageRoot, dryRun);
    return {
      data: { status: dryRun ? "planned" : "uninstalled", paths },
      lines: [...paths.map((file) => `${dryRun ? "Would remove" : "Removed"} ${file}`), "Data and agent settings are preserved."],
    };
  });
}
