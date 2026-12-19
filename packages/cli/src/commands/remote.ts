import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  pickforgeHome,
  processIdentityMatches,
  startDaemon,
  stopProcessGroupVerified,
  type EnvLike,
} from "@pickforge/lab-core";
import {
  DEFAULT_REMOTE_PORT,
  REMOTE_HOST,
  remoteStatePath,
  SESSION_ID_RE,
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

export interface RemoteUrlOptions extends BaseCliOptions {
  session?: string;
  ensure?: boolean;
  port?: string;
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
    return isValidRemoteState(parsed) ? parsed : undefined;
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
    const existing = await probeLiveHub(env);
    if (existing !== undefined) {
      const baseUrl = `http://${REMOTE_HOST}:${existing.port}/`;
      return {
        data: { reused: true, pid: existing.pid, port: existing.port, baseUrl },
        lines: [`Brontes Remote Hub em execução em ${baseUrl} (pid ${existing.pid})`],
      };
    }
    const desiredPort = opts.port === undefined ? DEFAULT_REMOTE_PORT : parseIntArg(opts.port, "--port");
    if (opts.daemon === false) {
      const token = randomBytes(32).toString("base64url");
      const hub = await startRemoteHub({ port: desiredPort, token, registryEnv: env });
      await writeRemoteStateFile(hub.port, token, env);
      const baseUrl = `http://${REMOTE_HOST}:${hub.port}/`;
      if (opts.json === true) {
        console.log(JSON.stringify({ ok: true, reused: false, pid: process.pid, port: hub.port, baseUrl }));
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
      return { data: { reused: false, pid: process.pid, port: hub.port, baseUrl }, lines: [] };
    }
    const live = await startDetachedHub(desiredPort, env);
    const baseUrl = `http://${REMOTE_HOST}:${live.port}/`;
    return {
      data: { reused: false, pid: live.pid, port: live.port, baseUrl },
      lines: [`Brontes Remote Hub iniciado em ${baseUrl} (pid ${live.pid})`],
    };
  });
}

export async function runRemoteStop(opts: BaseCliOptions, env: EnvLike = process.env): Promise<number> {
  return runReported(opts, async () => {
    const state = readRawRemoteState(env);
    if (state === undefined) {
      await removeRemoteStateFile(env);
      return {
        data: { stopped: false },
        lines: ["Brontes Remote Hub não estava em execução."],
      };
    }
    const stopRes = await stopProcessGroupVerified({ pid: state.pid, startTicks: state.startTicks });
    if (stopRes.outcome !== "terminated" && stopRes.outcome !== "already-dead") {
      throw new Error(`Não foi possível confirmar a parada do Brontes Remote Hub (pid ${state.pid}, status ${stopRes.outcome}).`);
    }
    await removeRemoteStateFile(env);
    return {
      data: { stopped: true, pid: state.pid, port: state.port, outcome: stopRes.outcome },
      lines: [`Brontes Remote Hub parado (pid ${state.pid}).`],
    };
  });
}

export async function runRemoteStatus(opts: BaseCliOptions, env: EnvLike = process.env): Promise<number> {
  return runReported(opts, async () => {
    const state = await probeLiveHub(env);
    if (state === undefined) {
      return {
        data: { running: false, port: null, pid: null, sessions: [] },
        lines: ["Brontes Remote Hub inativo."],
      };
    }
    const listRes = await hubHttpRequest(state, "GET", "/api/sessions").catch(() => undefined);
    const sessions = Array.isArray(listRes?.json?.sessions) ? listRes.json.sessions : [];
    const baseUrl = `http://${REMOTE_HOST}:${state.port}/`;
    return {
      data: { running: true, pid: state.pid, port: state.port, baseUrl, sessions },
      lines: [`Brontes Remote Hub ativo em ${baseUrl} (${sessions.length} sessões)`],
    };
  });
}

export async function runRemoteUrl(opts: RemoteUrlOptions, env: EnvLike = process.env): Promise<number> {
  return runReported(opts, async () => {
    if (opts.session !== undefined && !SESSION_ID_RE.test(opts.session)) {
      throw new Error("Invalid --session id");
    }
    let state = await probeLiveHub(env);
    if (state === undefined && opts.ensure !== false) {
      const desiredPort = opts.port === undefined ? DEFAULT_REMOTE_PORT : parseIntArg(opts.port, "--port");
      state = await startDetachedHub(desiredPort, env);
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
    const basePath = opts.session === undefined ? "/" : `/s/${encodeURIComponent(opts.session)}`;
    const pathWithFragment = `${basePath}#code=${minted.json.code}`;
    const url = `http://${REMOTE_HOST}:${state.port}${pathWithFragment}`;
    return {
      data: {
        port: state.port,
        path: pathWithFragment,
        url,
        expiresAt: minted.json.expiresAt,
        sessionId: opts.session ?? null,
      },
      lines: [url],
    };
  });
}
