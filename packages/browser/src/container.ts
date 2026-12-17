import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand, type EnvLike, type SessionRecord } from "@pickforge/lab-core";
import { findOnPath } from "@pickforge/lab-desktop-linux";

/**
 * Container isolation for browser sessions (#621). The host keeps the
 * session's Xvfb, x11vnc, native viewer, human lease and DevTools supervisor.
 * Only Chrome runs in a container. The container sees one X socket, the
 * session profile and an ICC-disabled bridge network.
 *
 * `seccomp.json` is moby/profiles seccomp v0.3.0 `default.json` with one
 * added rule that allows `clone`, `unshare` and `chroot`. Chrome needs them
 * for its user-namespace sandbox, so it never runs with `--no-sandbox`.
 */

export const CONTAINER_SESSION_LABEL = "dev.pickforge.lab.session";
/** Set at record creation, so cleanup finds containers before the browser info exists. */
export const BROWSER_ISOLATION_META_KEY = "browserIsolation";
export const CONTAINER_PROFILE_DIR = "/data/profile";
export const CONTAINER_NETWORK = "pickforge-lab-browser";
const IMAGE_REPOSITORY = "pickforge/lab-browser";
const CONTEXT_FILES = ["Dockerfile", "pickforge-chrome", "seccomp.json"] as const;
const DOCKER_TIMEOUT_MS = 30_000;
const IMAGE_BUILD_TIMEOUT_MS = 15 * 60_000;

/** What the supervisor needs to start one browser container. */
export interface BrowserContainerSpec {
  /** Each launch is named `<namePrefix>-<n>`, so a killed client's container can be removed. */
  namePrefix: string;
  /** Host profile directory, mounted at {@link CONTAINER_PROFILE_DIR}. */
  profileDir: string;
  /** `docker run` options after `run --rm [-i] --name <name>`, ending with the image. */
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
  for (const name of CONTEXT_FILES) {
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

/** Build the browser image once per context hash. */
export async function ensureBrowserContainerImage(
  docker: string,
  contextDir: string,
  env: EnvLike,
  signal?: AbortSignal,
): Promise<string> {
  const image = browserContainerImage(contextDir);
  const inspect = await runCommand(docker, ["image", "inspect", "--format", "{{.Id}}", image], {
    env,
    timeoutMs: DOCKER_TIMEOUT_MS,
    ...(signal === undefined ? {} : { signal }),
  });
  if (inspect.ok) return image;
  console.error(`Building the browser container image ${image}; this runs once.`);
  const build = await runCommand(docker, ["build", "--tag", image, contextDir], {
    env,
    timeoutMs: IMAGE_BUILD_TIMEOUT_MS,
    maxOutputBytes: 1024 * 1024,
    ...(signal === undefined ? {} : { signal }),
  });
  if (!build.ok) throw commandError(`Failed to build the browser container image ${image}`, build);
  return image;
}

/** An ICC-disabled bridge: browser containers reach the internet, not each other. */
export async function ensureBrowserContainerNetwork(docker: string, env: EnvLike): Promise<string> {
  const inspect = await runCommand(docker, ["network", "inspect", "--format", "{{.Name}}", CONTAINER_NETWORK], {
    env,
    timeoutMs: DOCKER_TIMEOUT_MS,
  });
  if (inspect.ok) return CONTAINER_NETWORK;
  const create = await runCommand(docker, [
    "network",
    "create",
    "--driver",
    "bridge",
    "--opt",
    "com.docker.network.bridge.enable_icc=false",
    CONTAINER_NETWORK,
  ], { env, timeoutMs: DOCKER_TIMEOUT_MS });
  if (create.ok) return CONTAINER_NETWORK;
  // Another session may have created it in the meantime.
  const again = await runCommand(docker, ["network", "inspect", "--format", "{{.Name}}", CONTAINER_NETWORK], {
    env,
    timeoutMs: DOCKER_TIMEOUT_MS,
  });
  if (again.ok) return CONTAINER_NETWORK;
  throw commandError(`Failed to create the Docker network ${CONTAINER_NETWORK}`, create);
}

/** The host Unix socket of an X display such as `:203`. */
export function xDisplaySocket(display: string): string {
  const match = /^:(\d+)$/.exec(display);
  if (match === null) throw new Error(`Container isolation needs a local display like :200, got ${display}`);
  return `/tmp/.X11-unix/X${match[1]}`;
}

function bindMount(source: string, target: string): string {
  // `--mount` splits on commas and `=`; refuse paths it would misread.
  if (!path.isAbsolute(source) || /[,=\n]/.test(source)) {
    throw new Error(`Container isolation cannot mount this path: ${JSON.stringify(source)}`);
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
    opts.image,
  ];
  return { namePrefix: `pickforge-${opts.sessionId}`, profileDir: opts.profileDir, runArgs };
}

/**
 * Remove every container of a session, running or not. Teardown and the
 * reaper call it even when the supervisor died and could not clean up.
 */
export async function removeBrowserContainers(
  sessionId: string,
  env: EnvLike,
): Promise<Error | undefined> {
  const docker = findOnPath("docker", env);
  if (docker === null) return new Error(`Docker is gone; containers of session ${sessionId} may remain`);
  const list = await runCommand(docker, [
    "ps",
    "--all",
    "--quiet",
    "--filter",
    `label=${CONTAINER_SESSION_LABEL}=${sessionId}`,
  ], { env, timeoutMs: DOCKER_TIMEOUT_MS });
  if (!list.ok) return commandError(`Failed to list containers of session ${sessionId}`, list);
  const ids = list.stdout.split(/\s+/).filter((id) => /^[0-9a-f]{12,64}$/.test(id));
  if (ids.length === 0) return undefined;
  const removed = await runCommand(docker, ["rm", "--force", ...ids], { env, timeoutMs: DOCKER_TIMEOUT_MS });
  return removed.ok ? undefined : commandError(`Failed to remove containers of session ${sessionId}`, removed);
}

export function isContainerIsolated(record: SessionRecord): boolean {
  return record.browser?.isolation === "container" || record.meta?.[BROWSER_ISOLATION_META_KEY] === "container";
}
