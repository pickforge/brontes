import path from "node:path";
import type { EnvLike } from "@pickforge/lab-core";
import { maybeChezmoiSnippetResult, maybeChezmoiUnlinkResult } from "../chezmoi.js";
import {
  jsonFileMcpServerState,
  mergeMcpServerIntoJsonFile,
  removeMcpServerFromJsonFile,
} from "../jsonConfig.js";
import type {
  ChangeResult,
  LinkOptions,
  RegistrationState,
} from "../types.js";
import { homeDir } from "./home.js";

export function piConfigPath(env: EnvLike = process.env): string {
  return path.join(homeDir(env), ".config", "mcp", "mcp.json");
}

export async function piIsRegistered(
  configPath: string,
): Promise<RegistrationState> {
  return jsonFileMcpServerState(configPath);
}

export async function linkPi(
  configPath: string,
  env: EnvLike = process.env,
  opts: LinkOptions = {},
): Promise<ChangeResult> {
  const managed = await maybeChezmoiSnippetResult(configPath, "json", env, opts);
  if (managed !== undefined) return managed;
  return mergeMcpServerIntoJsonFile(configPath, {
    createIfMissing: true,
    browser: opts.browser,
  });
}

export async function unlinkPi(
  configPath: string,
  env: EnvLike = process.env,
): Promise<ChangeResult> {
  const managed = await maybeChezmoiUnlinkResult(configPath, env);
  if (managed !== undefined) return managed;
  return removeMcpServerFromJsonFile(configPath);
}
