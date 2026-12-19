import path from "node:path";
import type { EnvLike } from "@pickforge/lab-core";
import { maybeChezmoiSnippetResult, maybeChezmoiUnlinkResult } from "../chezmoi.js";
import {
  removeTomlMarkerBlock,
  tomlFileHasMcpServer,
  upsertTomlMarkerBlock,
} from "../tomlConfig.js";
import type { ChangeResult, LinkOptions } from "../types.js";
import { homeDir } from "./home.js";

export function codexConfigPath(env: EnvLike = process.env): string {
  const codexHome = env.CODEX_HOME;
  if (codexHome !== undefined && codexHome !== "") {
    return path.join(codexHome, "config.toml");
  }
  return path.join(homeDir(env), ".codex", "config.toml");
}

export async function codexIsRegistered(configPath: string): Promise<boolean> {
  return tomlFileHasMcpServer(configPath);
}

export async function linkCodex(
  configPath: string,
  env: EnvLike = process.env,
  opts: LinkOptions = {},
): Promise<ChangeResult> {
  const managed = await maybeChezmoiSnippetResult(configPath, "toml", env, opts);
  if (managed !== undefined) return managed;
  return upsertTomlMarkerBlock(configPath, undefined, opts);
}

export async function unlinkCodex(
  configPath: string,
  env: EnvLike = process.env,
): Promise<ChangeResult> {
  const managed = await maybeChezmoiUnlinkResult(configPath, env);
  if (managed !== undefined) return managed;
  return removeTomlMarkerBlock(configPath);
}
