import fs from "node:fs";
import path from "node:path";
import { runCommand, type EnvLike } from "@pickforge/lab-core";
import { pickforgeLabMcpServerEntries, renderTomlSnippet } from "./snippet.js";
import type { ChangeResult, LinkOptions } from "./types.js";

/**
 * Chezmoi drift guard (#661): when an agent config file is managed by chezmoi
 * (or chezmoi is installed but its management status cannot be verified),
 * installers print non-mutating instructions targeting the chezmoi source
 * instead of overwriting the rendered home file directly.
 */

export type ChezmoiCheckStatus = "unavailable" | "managed" | "unmanaged" | "indeterminate";

export interface ChezmoiCheckResult {
  managed: boolean;
  status: ChezmoiCheckStatus;
  sourcePath?: string;
  reason?: string;
}

const UNMANAGED_RE = /not in source state|not in destination directory|not managed/i;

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

/** Check whether `targetPath` is managed by chezmoi in `env` (fails safe on probe errors). */
export async function checkChezmoiManaged(
  targetPath: string,
  env: EnvLike = process.env,
): Promise<ChezmoiCheckResult> {
  const bin = findChezmoiBinary(env);
  if (bin === undefined) return { managed: false, status: "unavailable" };
  const resolved = path.resolve(targetPath);
  const res = await runCommand(bin, ["source-path", "--", resolved], {
    env,
    timeoutMs: 2_000,
  }).catch(() => undefined);
  if (res === undefined) {
    return { managed: true, status: "indeterminate", reason: "chezmoi probe failed to execute" };
  }
  if (res.ok) {
    const sourcePath = res.stdout.trim();
    if (sourcePath !== "") return { managed: true, status: "managed", sourcePath };
    return { managed: true, status: "indeterminate", reason: "chezmoi returned an empty source path" };
  }
  const combined = `${res.stderr}\n${res.stdout}`;
  if (!res.timedOut && UNMANAGED_RE.test(combined)) {
    return { managed: false, status: "unmanaged" };
  }
  return {
    managed: true,
    status: "indeterminate",
    reason: res.timedOut ? "chezmoi probe timed out" : `chezmoi exited ${res.code ?? "unknown"}`,
  };
}

function describeChezmoiReason(configPath: string, check: ChezmoiCheckResult): string {
  if (check.status === "managed") {
    const sourceNote = check.sourcePath ? ` (${check.sourcePath})` : "";
    return `Config file ${configPath} is managed by chezmoi${sourceNote}`;
  }
  return `Unable to confirm whether ${configPath} is unmanaged by chezmoi (${check.reason ?? "probe error"}); refusing to overwrite it`;
}

/** Build a non-mutating `ChangeResult` with a copy-ready snippet for chezmoi-managed configs. */
export async function maybeChezmoiSnippetResult(
  configPath: string,
  format: "json" | "toml",
  env: EnvLike = process.env,
  opts: LinkOptions = {},
): Promise<ChangeResult | undefined> {
  const check = await checkChezmoiManaged(configPath, env);
  if (!check.managed) return undefined;
  const snippet =
    format === "toml"
      ? renderTomlSnippet(undefined, opts)
      : `${JSON.stringify({ mcpServers: pickforgeLabMcpServerEntries(opts) }, null, 2)}\n`;
  return {
    changed: false,
    configPath,
    instructions:
      `${describeChezmoiReason(configPath, check)}; ` +
      `update your chezmoi source instead of editing the target directly:\n\n${snippet}`,
  };
}

/** Build a non-mutating `ChangeResult` when unlinking a chezmoi-managed config. */
export async function maybeChezmoiUnlinkResult(
  configPath: string,
  env: EnvLike = process.env,
): Promise<ChangeResult | undefined> {
  const check = await checkChezmoiManaged(configPath, env);
  if (!check.managed) return undefined;
  return {
    changed: false,
    configPath,
    instructions:
      `${describeChezmoiReason(configPath, check)}; ` +
      `remove the Brontes MCP entry from your chezmoi source and run \`chezmoi apply\`.`,
  };
}
