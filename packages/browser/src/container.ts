import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand, type EnvLike, type SessionRecord } from "@pickforge/lab-core";
import { findOnPath } from "@pickforge/lab-desktop-linux";

/**
 * Container isolation for browser sessions (#621). The host keeps the
 * session's Xvfb, x11vnc, native viewer, human lease and browser supervisor.
 * The container sees one X socket, the session profile, the read-only
 * extension and native host, and an ICC-disabled bridge network.
 *
 * `seccomp.json` is moby/profiles seccomp v0.3.0 `default.json` with one
 * added rule that allows `clone`, `unshare` and `chroot`. Chrome needs them
 * for its user-namespace sandbox, so it never runs with `--no-sandbox`.
 */

export const CONTAINER_SESSION_LABEL = "dev.pickforge.lab.session";
/** Set at record creation, so cleanup finds containers before the browser info exists. */
export const BROWSER_ISOLATION_META_KEY = "browserIsolation";
/** The Docker daemon the session's containers run on, so cleanup reaches the same one. */
export const BROWSER_DOCKER_META_KEY = "browserDocker";
export const CONTAINER_PROFILE_DIR = "/data/profile";
export const CONTAINER_NETWORK = "pickforge-lab-browser";
const IMAGE_REPOSITORY = "pickforge/lab-browser";
const CONTEXT_FILES = ["Dockerfile", "pickforge-chrome", "seccomp.json"] as const;
/** The files the image is built from. The seccomp profile is applied at run time. */
const IMAGE_FILES = ["Dockerfile", "pickforge-chrome"] as const;
const DOCKER_TIMEOUT_MS = 30_000;
const DEFAULT_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
/** Chrome switches that turn its sandbox off. The container keeps it on. */
const SANDBOX_OFF_SWITCHES = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-namespace-sandbox",
  "--disable-seccomp-filter-sandbox",
  "--no-zygote-sandbox",
] as const;

/**
 * One Docker daemon, pinned at session creation: the CLI binary and the
 * variables that select the daemon. Later `docker context use` or another
 * shell's `DOCKER_CONTEXT` cannot point cleanup at a different daemon.
 */
export interface DockerTarget {
  binary: string;
  env: Record<string, string>;
}
const IMAGE_BUILD_TIMEOUT_MS = 15 * 60_000;

/** What the supervisor needs to start one browser container. */
export interface BrowserContainerSpec {
  /** Prefix for the session container name. */
  namePrefix: string;
  /** `key=value` label on every container of the session; the supervisor finds them by it. */
  label: string;
  /** Host profile directory, mounted at {@link CONTAINER_PROFILE_DIR}. */
  profileDir: string;
  /** `docker run` options after `run --rm --name <name>`, ending with the image. */
  runArgs: string[];
}

/** Directory with the Dockerfile, entrypoint and seccomp profile. */
export function resolveBrowserContainerContext(moduleUrl: string = import.meta.url): string {
  const dir = path.join(path.dirname(fileURLToPath(moduleUrl)), "browser-container");
  for (const name of CONTEXT_FILES) {
    if (!fs.existsSync(path.join(dir, name))) {
      throw new Error(`Browser container file is missing: ${path.join(dir, name)}`);
    }
  }
  return dir;
}

/** The image tag follows the build context, so a changed Dockerfile builds a new image. */
export function browserContainerImage(contextDir: string): string {
  const hash = crypto.createHash("sha256");
  for (const name of IMAGE_FILES) {
    hash.update(name).update("\0").update(fs.readFileSync(path.join(contextDir, name))).update("\0");
  }
  return `${IMAGE_REPOSITORY}:${hash.digest("hex").slice(0, 16)}`;
}

export function requireDockerBinary(env: EnvLike): string {
  const docker = findOnPath("docker", env);
  if (docker === null) {
    throw new Error("Container isolation needs Docker. Install it and make sure `docker` is on PATH.");
  }
  return docker;
}

function commandError(what: string, result: { stderr: string; stdout: string }): Error {
  const detail = (result.stderr.trim() || result.stdout.trim()).slice(-2000);
  return new Error(detail === "" ? what : `${what}: ${detail}`);
}

/** Refuse Chrome switches that would turn the container's sandbox off. */
export function assertContainerSandboxArgs(extraArgs: readonly string[] | undefined): void {
  // Chromium on Linux takes switches with one or two leading dashes.
  const off = extraArgs?.find((arg) => {
    if (!arg.startsWith("-")) return false;
    const name = `--${arg.replace(/^--?/, "").split("=")[0]}`;
    return (SANDBOX_OFF_SWITCHES as readonly string[]).includes(name);
  });
  if (off !== undefined) throw new Error(`Container sessions keep Chrome's sandbox on; remove ${off}`);
}

/** Run one Docker CLI command against the pinned daemon only. */
function docker(
  target: DockerTarget,
  args: string[],
  opts: { timeoutMs?: number; maxOutputBytes?: number; signal?: AbortSignal | undefined } = {},
) {
  return runCommand(target.binary, args, {
    env: target.env,
    cleanEnv: true,
    timeoutMs: opts.timeoutMs ?? DOCKER_TIMEOUT_MS,
    ...(opts.maxOutputBytes === undefined ? {} : { maxOutputBytes: opts.maxOutputBytes }),
    ...(opts.signal === undefined ? {} : { signal: opts.signal }),
  });
}

/** The process env for the Docker CLI: the pinned daemon plus a home and PATH. */
function dockerProcessEnv(pinned: Record<string, string>, source: EnvLike): Record<string, string> {
  return { PATH: source.PATH ?? DEFAULT_PATH, HOME: source.HOME ?? os.homedir(), ...pinned };
}

/**
 * Pin the daemon the user's environment selects now, in the order the
 * Docker CLI uses: `DOCKER_HOST` with its TLS settings wins over any
 * context, then `DOCKER_CONTEXT`, then the current context. A context with a local socket is pinned to that socket,
 * so a later `docker context update` cannot move it. Other contexts keep
 * their TLS material in the context store and stay pinned by name.
 */
export async function resolveDockerTarget(source: EnvLike, signal?: AbortSignal): Promise<DockerTarget> {
  const binary = requireDockerBinary(source);
  const home = source.HOME ?? os.homedir();
  const config = { DOCKER_CONFIG: source.DOCKER_CONFIG ?? path.join(home, ".docker") };
  const named = source.DOCKER_CONTEXT;
  const host = source.DOCKER_HOST;
  if (host !== undefined && host !== "") {
    const pinned: Record<string, string> = { ...config, DOCKER_HOST: host };
    for (const name of ["DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"]) {
      const value = source[name];
      if (value !== undefined && value !== "") pinned[name] = value;
    }
    return { binary, env: dockerProcessEnv(pinned, source) };
  }
  const probe = { binary, env: dockerProcessEnv(config, source) };
  const context = named !== undefined && named !== "" ? named : await dockerOutput(probe, ["context", "show"], signal);
  const endpoint = await dockerOutput(
    probe,
    ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}", "--", context],
    signal,
  );
  const pinned = endpoint.startsWith("unix://")
    ? { ...config, DOCKER_HOST: endpoint }
    : { ...config, DOCKER_CONTEXT: context };
  return { binary, env: dockerProcessEnv(pinned, source) };
}

async function dockerOutput(target: DockerTarget, args: string[], signal?: AbortSignal): Promise<string> {
  const result = await docker(target, args, { signal });
  signal?.throwIfAborted();
  const out = result.stdout.trim();
  if (!result.ok || out === "") throw commandError(`Failed to run docker ${args.slice(0, 2).join(" ")}`, result);
  return out;
}

/** The pinned daemon variables to store in a session record and pass to the supervisor. */
export function dockerSelection(target: DockerTarget): Record<string, string> {
  return Object.fromEntries(Object.entries(target.env).filter(([name]) => name.startsWith("DOCKER_")));
}

/** Build the browser image once per context hash. */
export async function ensureBrowserContainerImage(
  target: DockerTarget,
  contextDir: string,
  signal?: AbortSignal,
): Promise<string> {
  const image = browserContainerImage(contextDir);
  const inspect = await docker(target, ["image", "inspect", "--format", "{{.Id}}", image], { signal });
  signal?.throwIfAborted();
  if (inspect.ok) return image;
  // Build only for a missing image. A hung or unreachable daemon fails here.
  if (!/no such image/i.test(inspect.stderr)) throw commandError(`Failed to inspect the browser image ${image}`, inspect);
  console.error(`Building the browser container image ${image}; this runs once.`);
  const build = await docker(target, ["build", "--tag", image, contextDir], {
    timeoutMs: IMAGE_BUILD_TIMEOUT_MS,
    maxOutputBytes: 1024 * 1024,
    signal,
  });
  signal?.throwIfAborted();
  if (!build.ok) throw commandError(`Failed to build the browser container image ${image}`, build);
  return image;
}

const NETWORK_SHAPE = "{{.Driver}} {{index .Options \"com.docker.network.bridge.enable_icc\"}}";

/** Accept the network only as a bridge with inter-container traffic off. */
async function inspectBrowserNetwork(target: DockerTarget, signal?: AbortSignal): Promise<"ok" | "missing"> {
  const inspect = await docker(target, ["network", "inspect", "--format", NETWORK_SHAPE, CONTAINER_NETWORK], { signal });
  signal?.throwIfAborted();
  if (!inspect.ok) {
    if (/not found|no such network/i.test(inspect.stderr)) return "missing";
    throw commandError(`Failed to inspect the Docker network ${CONTAINER_NETWORK}`, inspect);
  }
  if (inspect.stdout.trim() !== "bridge false") {
    throw new Error(
      `The Docker network ${CONTAINER_NETWORK} exists but is not a bridge with inter-container traffic off ` +
        `(${inspect.stdout.trim()}); remove it and retry`,
    );
  }
  return "ok";
}

/** An ICC-disabled bridge: browser containers reach the internet, not each other. */
export async function ensureBrowserContainerNetwork(target: DockerTarget, signal?: AbortSignal): Promise<string> {
  if (await inspectBrowserNetwork(target, signal) === "ok") return CONTAINER_NETWORK;
  const create = await docker(target, [
    "network",
    "create",
    "--driver",
    "bridge",
    "--opt",
    "com.docker.network.bridge.enable_icc=false",
    CONTAINER_NETWORK,
  ], { signal });
  signal?.throwIfAborted();
  // Another session may have created it in the meantime; check it either way.
  if (await inspectBrowserNetwork(target, signal) === "ok") return CONTAINER_NETWORK;
  throw commandError(`Failed to create the Docker network ${CONTAINER_NETWORK}`, create);
}

/** The host Unix socket of an X display such as `:203`. */
export function xDisplaySocket(display: string): string {
  const match = /^:(\d+)$/.exec(display);
  if (match === null) throw new Error(`Container isolation needs a local display like :200, got ${display}`);
  return `/tmp/.X11-unix/X${match[1]}`;
}

function bindMount(source: string, target: string): string {
  // `--mount` is CSV split on commas and `=`; refuse paths it would misread.
  for (const value of [source, target]) {
    if (!path.isAbsolute(value) || /[,="\n]/.test(value)) {
      throw new Error(`Container isolation cannot mount this path: ${JSON.stringify(value)}`);
    }
  }
  return `type=bind,source=${source},target=${target}`;
}

export interface BrowserContainerSpecOptions {
  sessionId: string;
  display: string;
  profileDir: string;
  contextDir: string;
  image: string;
  network: string;
  /** Session extension and native messaging host, mounted read-only. */
  extraBinds?: readonly { source: string; target: string }[];
  uid?: number;
  gid?: number;
}

export function buildBrowserContainerSpec(opts: BrowserContainerSpecOptions): BrowserContainerSpec {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(opts.sessionId)) {
    throw new Error(`Invalid session id for a container name: ${opts.sessionId}`);
  }
  const uid = opts.uid ?? os.userInfo().uid;
  const gid = opts.gid ?? os.userInfo().gid;
  const runArgs = [
    "--init",
    // Keep browser diagnostics out of Docker's logs.
    "--log-driver=none",
    "--label",
    `${CONTAINER_SESSION_LABEL}=${opts.sessionId}`,
    "--user",
    `${uid}:${gid}`,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--security-opt",
    `seccomp=${path.join(opts.contextDir, "seccomp.json")}`,
    "--read-only",
    "--ipc=private",
    "--pids-limit=1024",
    "--memory=4g",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,size=512m",
    "--env",
    "HOME=/tmp",
    "--env",
    "DISPLAY=:0",
    "--network",
    opts.network,
    "--mount",
    bindMount(xDisplaySocket(opts.display), "/tmp/.X11-unix/X0"),
    "--mount",
    bindMount(opts.profileDir, CONTAINER_PROFILE_DIR),
    ...(opts.extraBinds ?? []).flatMap(({ source, target }) => ["--mount", `${bindMount(source, target)},readonly`]),
    opts.image,
  ];
  return {
    namePrefix: `pickforge-${opts.sessionId}`,
    label: `${CONTAINER_SESSION_LABEL}=${opts.sessionId}`,
    profileDir: opts.profileDir,
    runArgs,
  };
}

/** The pinned daemon of a session record, or the current environment's for older records. */
export function sessionDockerTarget(record: SessionRecord): DockerTarget | undefined {
  const stored = record.meta?.[BROWSER_DOCKER_META_KEY];
  if (typeof stored === "object" && stored !== null) {
    const { binary, env } = stored as { binary?: unknown; env?: unknown };
    if (typeof binary === "string" && typeof env === "object" && env !== null &&
        Object.values(env).every((value) => typeof value === "string")) {
      return { binary, env: dockerProcessEnv(env as Record<string, string>, process.env) };
    }
  }
  const binary = findOnPath("docker", process.env);
  return binary === null ? undefined : { binary, env: { ...process.env } as Record<string, string> };
}

async function listSessionContainers(
  target: DockerTarget,
  sessionId: string,
  signal?: AbortSignal,
): Promise<string[] | Error> {
  const list = await docker(target, [
    "ps",
    "--all",
    "--quiet",
    "--filter",
    `label=${CONTAINER_SESSION_LABEL}=${sessionId}`,
  ], { signal });
  if (!list.ok) return commandError(`Failed to list containers of session ${sessionId}`, list);
  return list.stdout.split(/\s+/).filter((id) => /^[0-9a-f]{12,64}$/.test(id));
}

/**
 * Remove every container of a session, running or not. Teardown and the
 * reaper call it even when the supervisor died and could not clean up.
 */
export async function removeBrowserContainers(
  record: SessionRecord,
  signal?: AbortSignal,
): Promise<Error | undefined> {
  try {
    return await removeSessionContainers(record, signal);
  } catch (error) {
    // A pinned binary that is gone throws ENOENT; teardown must still finish.
    return error instanceof Error ? error : new Error(String(error));
  }
}

async function removeSessionContainers(record: SessionRecord, signal?: AbortSignal): Promise<Error | undefined> {
  const target = sessionDockerTarget(record);
  if (target === undefined) return new Error(`Docker is gone; containers of session ${record.id} may remain`);
  const ids = await listSessionContainers(target, record.id, signal);
  if (ids instanceof Error || ids.length === 0) return ids instanceof Error ? ids : undefined;
  const removed = await docker(target, ["rm", "--force", ...ids], { signal });
  if (removed.ok) return undefined;
  // `docker run --rm` may have removed them in the meantime.
  const left = await listSessionContainers(target, record.id, signal);
  if (Array.isArray(left) && left.length === 0) return undefined;
  return commandError(`Failed to remove containers of session ${record.id}`, removed);
}

export function isContainerIsolated(record: SessionRecord): boolean {
  return record.browser?.isolation === "container" || record.meta?.[BROWSER_ISOLATION_META_KEY] === "container";
}
