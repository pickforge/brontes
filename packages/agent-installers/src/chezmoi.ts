import fs from "node:fs";
import path from "node:path";
import { runCommand, type EnvLike } from "@pickforge/lab-core";
import { pickforgeLabMcpServerEntries, renderTomlSnippet } from "./snippet.js";
import type { ChangeResult, LinkOptions } from "./types.js";

/**
 * Chezmoi drift guard (#661): when an agent config file is managed by chezmoi,
 * installers print a copy-ready snippet targeting the chezmoi source instead
 * of mutating the rendered home file directly.
 */

export interface ChezmoiCheckResult {
  managed: boolean;
  sourcePath?: string;
}

export function findChezmoiBinary(env: EnvLike = process.env): string | undefined {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    const candidate = path.join(dir, "chezmoi");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

/** Check whether `targetPath` is managed by chezmoi in `env`. */
export async function checkChezmoiManaged(
  targetPath: string,
  env: EnvLike = process.env,
): Promise<ChezmoiCheckResult> {
  const bin = findChezmoiBinary(env);
  if (bin === undefined) return { managed: false };
  const resolved = path.resolve(targetPath);
  const res = await runCommand(bin, ["source-path", "--", resolved], {
    env,
    timeoutMs: 2_000,
  }).catch(() => undefined);
  if (!res?.ok) return { managed: false };
  const sourcePath = res.stdout.trim();
  if (sourcePath === "") return { managed: false };
  return { managed: true, sourcePath };
}

/** Build a non-mutating `ChangeResult` with a copy-ready snippet for chezmoi-managed configs. */
export async function maybeChezmoiSnippetResult(
  configPath: string,
  format: "json" | "toml",
  env: EnvLike | undefined,
  opts: LinkOptions = {},
): Promise<ChangeResult | undefined> {
  if (env === undefined) return undefined;
  const check = await checkChezmoiManaged(configPath, env);
  if (!check.managed) return undefined;
  const snippet =
    format === "toml"
      ? renderTomlSnippet(undefined, opts)
      : `${JSON.stringify({ mcpServers: pickforgeLabMcpServerEntries(opts) }, null, 2)}\n`;
  const sourceNote = check.sourcePath ? ` (${check.sourcePath})` : "";
  return {
    changed: false,
    configPath,
    instructions:
      `Config file ${configPath} is managed by chezmoi${sourceNote}; ` +
      `update your chezmoi source instead of editing the target directly:\n\n${snippet}`,
  };
}
