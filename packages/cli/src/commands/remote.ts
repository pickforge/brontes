import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  HUMAN_LEASE_FILE,
  isHumanLeaseStale,
  pickforgeHome,
  processIdentityMatches,
  legacyPickforgeHomes,
  readHumanLease,
  sessionsDir,
  startDaemon,
  stopProcessGroupVerified,
  type EnvLike,
  type HumanLease,
} from "@pickforge/lab-core";
import {
  currentRemoteBuild,
  DEFAULT_REMOTE_PORT,
  detectT3Environment,
  isSameRemoteBuild,
  REMOTE_EMBED_MODES,
  REMOTE_HOST,
  remoteStatePath,
  SESSION_ID_RE,
  type RemoteEmbedMode,
  type RemoteHubBuild,
  type RemoteHubStateRecord,
} from "../remote/contract.js";
import {
  removeRemoteStateFile,
  startRemoteHub,
  writeRemoteStateFile,
} from "../remote/hub.js";
import { parseIntArg, runReported, type BaseCliOptions } from "./shared.js";

export interface RemoteStartOptions extends BaseCliOptions {
  port?: string;
  daemon?: boolean;
}

export interface RemoteStopOptions extends BaseCliOptions {
  ifStale?: boolean;
}

export interface RemoteUrlOptions extends BaseCliOptions {
  session?: string;
  ensure?: boolean;
  port?: string;
  embed?: string;
  control?: boolean;
}

function isValidBuild(build: unknown): build is RemoteHubBuild {
  if (typeof build !== "object" || build === null) return false;
  const { version, id } = build as Partial<RemoteHubBuild>;
  return typeof version === "string" && version.length <= 128 && /^[a-f0-9]{12}$/.test(String(id));
}

function isValidRemoteState(parsed: Partial<RemoteHubStateRecord>): parsed is RemoteHubStateRecord {
  if (typeof parsed.pid !== "number" || typeof parsed.startTicks !== "number") return false;
  if (typeof parsed.port !== "number" || parsed.port <= 0 || parsed.port > 65_535) return false;
  return typeof parsed.token === "string" && parsed.token.length >= 32;
}

function readRawRemoteState(env: EnvLike = process.env): RemoteHubStateRecord | undefined {
  const filePath = remoteStatePath(env);
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) return undefined;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<RemoteHubStateRecord>;
    if (!isValidRemoteState(parsed)) return undefined;
    // An unknown build format counts as another build; the hub record stays usable.
    if (!isValidBuild(parsed.build)) delete parsed.build;
    return parsed;
  } catch {
    return undefined;
  }
}

function readRemoteState(env: EnvLike = process.env): RemoteHubStateRecord | undefined {
  const parsed = readRawRemoteState(env);
  if (parsed === undefined) return undefined;
  return processIdentityMatches({ pid: parsed.pid, startTicks: parsed.startTicks }) ? parsed : undefined;
}

function hubHttpRequest(
  state: RemoteHubStateRecord,
  method: "GET" | "POST",
  route: string,
  body?: Record<string, unknown>,
  timeoutMs = 3_000,
): Promise<{ status: number; json?: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        hostname: REMOTE_HOST,
        port: state.port,
        path: route,
        method,
        headers: {
          Host: `${REMOTE_HOST}:${state.port}`,
          Authorization: `Bearer ${state.token}`,
          ...(payload === undefined
            ? {}
            : {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload),
              }),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> | undefined;
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("Hub request timed out"));
    });
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function probeLiveHub(env: EnvLike = process.env): Promise<RemoteHubStateRecord | undefined> {
  const state = readRemoteState(env);
  if (state === undefined) return undefined;
  try {
    const res = await hubHttpRequest(state, "GET", "/api/health", undefined, 1_500);
    return res.status === 200 && res.json?.ok === true ? state : undefined;
  } catch {
    return undefined;
  }
}

function buildLabel(build: RemoteHubBuild | undefined): string {
  return build === undefined ? "desconhecida" : `${build.version} (${build.id})`;
}

/** Session directories that hold a human lease file. Orphaned directories without one are skipped. */
async function leaseSessionIdsIn(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const ids = names.filter((id) => SESSION_ID_RE.test(id) && !id.includes(".."));
  // Only a missing file means no lease; any other error fails the check.
  const hasLease = (id: string): Promise<boolean> =>
    fsp.lstat(path.join(dir, id, HUMAN_LEASE_FILE)).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
      throw error;
    });
  const present = await Promise.all(ids.map(hasLease));
  return ids.filter((_, i) => present[i]);
}

function ownsLiveLease(lease: HumanLease | undefined, state: RemoteHubStateRecord): boolean {
  if (lease === undefined || lease.ownerPid !== state.pid || isHumanLeaseStale(lease)) return false;
  return lease.ownerStartTicks === undefined || lease.ownerStartTicks === state.startTicks;
}

/**
 * Sessions where a hub from before #672 holds live human control (HumanLease owned by its pid).
 * Reads the lease file of every session directory of every state root, each against its own
 * root, so a missing or unreadable session record cannot hide a lease. A lease file that
 * cannot be read fails the check.
 */
async function legacyHubHumanControl(state: RemoteHubStateRecord, env: EnvLike): Promise<string[]> {
  const held = new Set<string>();
  for (const home of [pickforgeHome(env), ...legacyPickforgeHomes(env)]) {
    const homeEnv: EnvLike = { ...env, BRONTES_HOME: home };
    for (const id of await leaseSessionIdsIn(sessionsDir(homeEnv))) {
      if (ownsLiveLease(await readHumanLease(id, homeEnv), state)) held.add(id);
    }
  }
  return [...held];
}

/**
 * Sessions under human control through this hub. A hub from #672 on also stops new
 * grants when it is idle, so the caller can stop it without dropping a person.
 */
async function hubHumanControlSessions(state: RemoteHubStateRecord, env: EnvLike): Promise<string[]> {
  if (state.build === undefined) return legacyHubHumanControl(state, env);
  const res = await hubHttpRequest(state, "POST", "/api/drain", {});
  if (res.status === 200 && res.json?.ok === true) return [];
  if (res.status === 409 && Array.isArray(res.json?.sessions)) return res.json.sessions.map(String);
  throw new Error(`Não foi possível confirmar que o Brontes Remote Hub (pid ${state.pid}) está sem controle humano (HTTP ${res.status}).`);
}

async function stopHub(state: RemoteHubStateRecord, env: EnvLike): Promise<string> {
  const stopRes = await stopProcessGroupVerified({ pid: state.pid, startTicks: state.startTicks });
  if (stopRes.outcome !== "terminated" && stopRes.outcome !== "already-dead") {
    throw new Error(`Não foi possível confirmar a parada do Brontes Remote Hub (pid ${state.pid}, status ${stopRes.outcome}).`);
  }
  // Keep a state file that a newer hub wrote meanwhile.
  const current = readRawRemoteState(env);
  if (current?.pid === state.pid && current.startTicks === state.startTicks) await removeRemoteStateFile(env);
  return stopRes.outcome;
}

/**
 * Return the live hub when it runs this build. Stop a live hub from another build,
 * unless it holds human control: then refuse and leave it running.
 */
async function liveCurrentHub(env: EnvLike): Promise<{ live?: RemoteHubStateRecord; replaced?: RemoteHubStateRecord }> {
  const live = await probeLiveHub(env);
  const installed = currentRemoteBuild();
  if (live === undefined || isSameRemoteBuild(live.build, installed)) return { live };
  const held = await hubHumanControlSessions(live, env);
  if (held.length > 0) {
    throw new Error(
      `O Brontes Remote Hub em execução (pid ${live.pid}) é de outra build (${buildLabel(live.build)}; ` +
        `instalada ${buildLabel(installed)}) e está com controle humano em ${held.join(", ")}. ` +
        "Devolva o controle e rode o comando de novo.",
    );
  }
  await stopHub(live, env);
  return { replaced: live };
}

/** Validate `--port` before any hub is stopped. */
function explicitPort(port: string | undefined): number | undefined {
  if (port === undefined) return undefined;
  const value = parseIntArg(port, "--port");
  if (value > 65_535) throw new Error(`Invalid --port "${port}": expected at most 65535`);
  return value;
}

/** A replacement hub keeps the old port unless `--port` asks for another. */
function hubPort(port: number | undefined, replaced: RemoteHubStateRecord | undefined): number {
  return port ?? replaced?.port ?? DEFAULT_REMOTE_PORT;
}

async function startDetachedHub(port: number, env: EnvLike = process.env): Promise<RemoteHubStateRecord> {
  const cliEntry = process.argv[1];
  if (cliEntry === undefined) {
    throw new Error("CLI entry point unavailable");
  }
  const logDir = path.join(pickforgeHome(env), "logs");
  await fsp.mkdir(logDir, { recursive: true, mode: 0o700 });
  const daemon = await startDaemon(
    process.execPath,
    [cliEntry, "internal", "remote-hub", "--port", String(port)],
    {
      logDir,
      name: "remote-hub",
      env,
      cleanEnv: false,
      owned: true,
    },
  );
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const live = await probeLiveHub(env);
    if (live !== undefined) {
      daemon.release();
      return live;
    }
    await sleep(100);
  }
  throw new Error("Brontes Remote Hub did not become ready in time");
}

export async function runRemoteHubInternal(opts: { port?: string }, env: EnvLike = process.env): Promise<number> {
  const port = opts.port === undefined ? DEFAULT_REMOTE_PORT : parseIntArg(opts.port, "--port");
  const token = randomBytes(32).toString("base64url");
  const hub = await startRemoteHub({ port, token, registryEnv: env });
  await writeRemoteStateFile(hub.port, token, env);
  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await removeRemoteStateFile(env);
    await hub.close();
  };
  await new Promise<void>((resolve) => {
    const onSig = (): void => {
      void shutdown().finally(resolve);
    };
    process.once("SIGTERM", onSig);
    process.once("SIGINT", onSig);
  });
  return 0;
}

export async function runRemoteStart(opts: RemoteStartOptions, env: EnvLike = process.env): Promise<number> {
  return runReported(opts, async () => {
    const port = explicitPort(opts.port);
    const { live: existing, replaced } = await liveCurrentHub(env);
    if (existing !== undefined) {
      const baseUrl = `http://${REMOTE_HOST}:${existing.port}/`;
      return {
        data: { reused: true, pid: existing.pid, port: existing.port, baseUrl },
        lines: [`Brontes Remote Hub em execução em ${baseUrl} (pid ${existing.pid})`],
      };
    }
    const desiredPort = hubPort(port, replaced);
    const replacedPid = replaced?.pid ?? null;
    if (opts.daemon === false) {
      const token = randomBytes(32).toString("base64url");
      const hub = await startRemoteHub({ port: desiredPort, token, registryEnv: env });
      await writeRemoteStateFile(hub.port, token, env);
      const baseUrl = `http://${REMOTE_HOST}:${hub.port}/`;
      if (opts.json === true) {
        console.log(JSON.stringify({ ok: true, reused: false, replacedPid, pid: process.pid, port: hub.port, baseUrl }));
      } else {
        console.log(`Brontes Remote Hub ativo em ${baseUrl} (Ctrl+C para encerrar)`);
      }
      await new Promise<void>((resolve) => {
        const stop = (): void => {
          void removeRemoteStateFile(env)
            .then(() => hub.close())
            .finally(resolve);
        };
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
      });
      return { data: { reused: false, replacedPid, pid: process.pid, port: hub.port, baseUrl }, lines: [] };
    }
    const live = await startDetachedHub(desiredPort, env);
    const baseUrl = `http://${REMOTE_HOST}:${live.port}/`;
    return {
      data: { reused: false, replacedPid, pid: live.pid, port: live.port, baseUrl },
      lines: [
        replaced === undefined
          ? `Brontes Remote Hub iniciado em ${baseUrl} (pid ${live.pid})`
          : `Brontes Remote Hub reiniciado na build instalada em ${baseUrl} (pid ${replaced.pid} → ${live.pid})`,
      ],
    };
  });
}

export async function runRemoteStop(opts: RemoteStopOptions, env: EnvLike = process.env): Promise<number> {
  return runReported(opts, async () => {
    if (opts.ifStale === true) return stopStaleHub(env);
    const state = readRawRemoteState(env);
    if (state === undefined) {
      await removeRemoteStateFile(env);
      return {
        data: { stopped: false },
        lines: ["Brontes Remote Hub não estava em execução."],
      };
    }
    const outcome = await stopHub(state, env);
    return {
      data: { stopped: true, pid: state.pid, port: state.port, outcome },
      lines: [`Brontes Remote Hub parado (pid ${state.pid}).`],
    };
  });
}

/** For updates: stop only a live hub from another build that holds no human control. */
async function stopStaleHub(env: EnvLike): Promise<{ data: Record<string, unknown>; lines: string[] }> {
  const live = await probeLiveHub(env);
  if (live === undefined) {
    return { data: { stopped: false, reason: "not-running" }, lines: ["Brontes Remote Hub não estava em execução."] };
  }
  if (isSameRemoteBuild(live.build, currentRemoteBuild())) {
    return { data: { stopped: false, reason: "current-build", pid: live.pid }, lines: ["Brontes Remote Hub já usa a build instalada."] };
  }
  const held = await hubHumanControlSessions(live, env);
  if (held.length > 0) {
    return {
      data: { stopped: false, reason: "human-control", pid: live.pid, sessions: held },
      lines: [`Brontes Remote Hub mantido (pid ${live.pid}): controle humano ativo em ${held.join(", ")}.`],
    };
  }
  const outcome = await stopHub(live, env);
  return {
    data: { stopped: true, reason: "other-build", pid: live.pid, port: live.port, outcome },
    lines: [`Brontes Remote Hub de outra build parado (pid ${live.pid}).`],
  };
}

export async function runRemoteStatus(opts: BaseCliOptions, env: EnvLike = process.env): Promise<number> {
  return runReported(opts, async () => {
    const state = await probeLiveHub(env);
    const installedBuild = currentRemoteBuild();
    if (state === undefined) {
      return {
        data: { running: false, port: null, pid: null, sessions: [], hubBuild: null, installedBuild, sameBuild: null },
        lines: ["Brontes Remote Hub inativo."],
      };
    }
    const listRes = await hubHttpRequest(state, "GET", "/api/sessions").catch(() => undefined);
    const sessions = Array.isArray(listRes?.json?.sessions) ? listRes.json.sessions : [];
    const baseUrl = `http://${REMOTE_HOST}:${state.port}/`;
    const sameBuild = isSameRemoteBuild(state.build, installedBuild);
    return {
      data: { running: true, pid: state.pid, port: state.port, baseUrl, sessions, hubBuild: state.build ?? null, installedBuild, sameBuild },
      lines: [
        `Brontes Remote Hub ativo em ${baseUrl} (${sessions.length} sessões)`,
        sameBuild
          ? `Build: ${buildLabel(state.build)}`
          : `Build do Hub: ${buildLabel(state.build)}; instalada: ${buildLabel(installedBuild)}. ` +
            "Rode `brontes-lab remote start` para reiniciar.",
      ],
    };
  });
}

function resolveRemoteEmbedMode(raw: string | undefined, env: EnvLike): "t3" | "direct" {
  const mode = raw ?? "auto";
  if (!REMOTE_EMBED_MODES.includes(mode as RemoteEmbedMode)) {
    throw new Error(`Invalid --embed mode "${mode}". Expected: ${REMOTE_EMBED_MODES.join(", ")}`);
  }
  if (mode === "auto") return detectT3Environment(env) ? "t3" : "direct";
  return mode as "t3" | "direct";
}

function formatLaunchPath(
  session: string | undefined,
  code: string,
  embed: "t3" | "direct",
  explicitEmbed: boolean,
  autoControl: boolean,
): string {
  const basePath = session === undefined ? "/" : `/s/${encodeURIComponent(session)}`;
  const hashParts = [`code=${code}`];
  if (embed === "t3" || explicitEmbed) hashParts.push(`embed=${embed}`);
  if (autoControl) hashParts.push("control=1");
  return `${basePath}#${hashParts.join("&")}`;
}

export async function runRemoteUrl(opts: RemoteUrlOptions, env: EnvLike = process.env): Promise<number> {
  return runReported(opts, async () => {
    if (opts.session !== undefined && !SESSION_ID_RE.test(opts.session)) {
      throw new Error("Invalid --session id");
    }
    const resolvedEmbed = resolveRemoteEmbedMode(opts.embed, env);
    const explicitEmbed = opts.embed === "t3" || opts.embed === "direct";
    const autoControl = opts.control === true;
    const port = explicitPort(opts.port);
    let { live: state, replaced } = await liveCurrentHub(env);
    if (state === undefined && (opts.ensure !== false || replaced !== undefined)) {
      state = await startDetachedHub(hubPort(port, replaced), env);
    }
    if (state === undefined) {
      throw new Error("Brontes Remote Hub não está em execução. Rode `brontes-lab remote start`.");
    }
    const minted = await hubHttpRequest(
      state,
      "POST",
      "/api/launch",
      opts.session === undefined ? {} : { sessionId: opts.session },
    );
    if (minted.status !== 200 || typeof minted.json?.code !== "string") {
      throw new Error("Falha ao emitir código temporário de acesso ao Hub.");
    }
    const pathWithFragment = formatLaunchPath(opts.session, minted.json.code, resolvedEmbed, explicitEmbed, autoControl);
    const url = `http://${REMOTE_HOST}:${state.port}${pathWithFragment}`;
    return {
      data: {
        port: state.port,
        path: pathWithFragment,
        url,
        expiresAt: minted.json.expiresAt,
        sessionId: opts.session ?? null,
        embed: resolvedEmbed,
        autoControl,
      },
      lines: [url],
    };
  });
}
