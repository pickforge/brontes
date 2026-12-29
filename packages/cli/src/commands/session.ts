import { setTimeout as delay } from "node:timers/promises";
import {
  createAndroidSession,
  createPhoneSession,
  destroyAndroidSession,
  destroyPhoneSession,
  getAndroidSessionStatus,
  getPhoneSessionStatus,
  parseAndroidBackend,
  teardownAndroidSession,
  teardownPhoneSession,
} from "@pickforge/lab-android";
import {
  createBrowserSession,
  destroyBrowserSession,
  getBrowserSessionStatus,
  teardownBrowserSession,
  type BrowserEngine,
} from "@pickforge/lab-browser";
import {
  autoCloseStatus,
  choosePlace,
  createLocalSessions,
  destroyLocalSessions,
  getSession,
  isSessionInputClosed,
  listSessions,
  loadAutoClosePolicy,
  loadConfig,
  loadGlobalConfig,
  localSessionStatusEntry,
  parseEgressCliSpec,
  parseSessionTitle,
  reapDeadRunningSessions,
  setSessionTitle,
  pruneSessionLogs,
  usePc,
  parseSessionRetentionDuration,
  type ChosenPlace,
  type EgressConfig,
  type LocalSessionCreateRuntime,
  type LocalSessionDestroyRuntime,
  type LocalSessionRecipe,
  type LocalSessionStatusEntry,
  type LocalSessionStatusRuntime,
  type LocalSessionSummary,
  type LocalSessionTeardownRuntime,
  type Place,
  type PlaceTask,
  type SessionRecord,
} from "@pickforge/lab-core";
import {
  createDesktopSession,
  destroyDesktopSession,
  getDesktopSessionStatus,
  teardownDesktopSession,
} from "@pickforge/lab-desktop-linux";
import {
  parseIntArg,
  resolveProjectDir,
  runReported,
  type BaseCliOptions,
} from "./shared.js";
import { applyAutoClose } from "./session-watch.js";
import { watchDesktopSession } from "./watch.js";

export interface SessionCreateOptions extends BaseCliOptions {
  type: LocalSessionRecipe;
  /** Set when `use` chose the type, so the answer names the place. */
  place?: Place;
  profile?: string;
  identity?: string;
  engine?: BrowserEngine;
  egress?: string;
  url?: string;
  proxyAuthFile?: string;
  isolation?: "host" | "sandbox" | "container";
  offline?: boolean;
  /** Commander sets `true` unless `--no-passkeys` is given. */
  passkeys?: boolean;
  width?: string;
  height?: string;
  vnc?: boolean;
  vncControl?: boolean;
  inheritHome?: boolean;
  avdName?: string;
  backend?: string;
  coldBoot?: boolean;
  readOnly?: boolean;
  viewer?: boolean;
  title?: string;
  keep?: boolean;
}

function createRuntime(opts: SessionCreateOptions): LocalSessionCreateRuntime {
  const projectDir = resolveProjectDir(opts);
  const title = opts.title === undefined ? undefined : parseSessionTitle(opts.title);
  const titled = title === undefined ? {} : { title };
  return {
    desktop: {
      create: () =>
        createDesktopSession({
          projectDir,
          width:
            opts.width === undefined
              ? undefined
              : parseIntArg(opts.width, "--width"),
          height:
            opts.height === undefined
              ? undefined
              : parseIntArg(opts.height, "--height"),
          vnc: opts.vnc,
          vncControl: opts.vncControl,
          inheritHome: opts.inheritHome,
          ...titled,
        }),
      destroy: (id) => destroyDesktopSession(id),
    },
    browser: {
      create: () => {
        const egress: EgressConfig | undefined =
          opts.egress === undefined
            ? undefined
            : parseEgressCliSpec(
                opts.egress,
                opts.proxyAuthFile === undefined ? {} : { proxyAuthFile: opts.proxyAuthFile },
              );
        return createBrowserSession({
          projectDir,
          profile: opts.profile,
          ...(opts.identity === undefined ? {} : { identity: opts.identity }),
          ...(opts.engine === undefined ? {} : { engine: opts.engine }),
          ...(egress === undefined ? {} : { egress }),
          ...(opts.url === undefined ? {} : { startUrl: opts.url }),
          ...(opts.isolation === undefined ? {} : { isolation: opts.isolation }),
          ...(opts.offline === true ? { sandboxNetwork: "none" as const } : {}),
          ...(opts.passkeys === false ? { passkeys: false } : {}),
          width:
            opts.width === undefined
              ? undefined
              : parseIntArg(opts.width, "--width"),
          height:
            opts.height === undefined
              ? undefined
              : parseIntArg(opts.height, "--height"),
          ...titled,
        });
      },
    },
    android: {
      create: async () => {
        const config = await loadConfig(projectDir);
        const avdName = opts.avdName ?? config.android?.avdName;
        return createAndroidSession({
          projectDir,
          ...titled,
          ...(avdName === undefined ? {} : { avdName }),
          ...(opts.backend === undefined ? {} : { backend: parseAndroidBackend(opts.backend, "--backend") }),
          configBackend: config.android?.backend,
          ...(opts.coldBoot === true ? { coldBoot: true } : {}),
          ...(opts.readOnly === true ? { readOnly: true } : {}),
        });
      },
    },
    phone: { create: () => createPhoneSession({ projectDir, ...titled }) },
  };
}

const statusRuntime: LocalSessionStatusRuntime = {
  desktop: { status: (id) => getDesktopSessionStatus(id) },
  browser: { status: (id) => getBrowserSessionStatus(id) },
  android: { status: (id) => getAndroidSessionStatus(id) },
  phone: { status: (id) => getPhoneSessionStatus(id) },
};

function destroyRuntime(onNote: (note: string) => void): LocalSessionDestroyRuntime {
  return {
    desktop: { destroy: (id) => destroyDesktopSession(id) },
    browser: { destroy: (id) => destroyBrowserSession(id) },
    android: { destroy: (id) => destroyAndroidSession(id) },
    phone: { destroy: (id) => destroyPhoneSession(id, process.env, { onNote }) },
  };
}

const reaperRuntime: LocalSessionTeardownRuntime = {
  desktop: {
    teardown: (id, finalize, options) =>
      teardownDesktopSession(id, process.env, finalize, options),
  },
  browser: {
    teardown: (id, finalize, options) =>
      teardownBrowserSession(id, process.env, finalize, options),
  },
  android: {
    teardown: (id, finalize, options) =>
      teardownAndroidSession(id, process.env, {}, finalize, options),
  },
  phone: {
    teardown: (id, finalize, options) =>
      teardownPhoneSession(id, process.env, {}, finalize, options),
  },
};

function describeCreated(summary: LocalSessionSummary): string {
  if (summary.type === "desktop") {
    const vnc =
      summary.vncPort === undefined ? "" : `, vnc port ${summary.vncPort}`;
    return `created desktop session ${summary.id} (display ${summary.display}${vnc})`;
  }
  if (summary.type === "browser") {
    return `created browser session ${summary.id} (display ${summary.display})`;
  }
  if (summary.type === "phone") return `took the phone ${summary.device} in session ${summary.id}`;
  return `created android session ${summary.id} (serial ${summary.serial})`;
}

const BROWSER_ONLY_KEYS: ReadonlyArray<[keyof SessionCreateOptions, string]> = [
  ["profile", "--profile"],
  ["identity", "--identity"],
  ["engine", "--engine"],
  ["egress", "--egress"],
  ["url", "--url"],
  ["proxyAuthFile", "--proxy-auth-file"],
  ["isolation", "--isolation"],
];

function assertBrowserOnlyFlagsAbsent(opts: SessionCreateOptions): void {
  for (const [key, flag] of BROWSER_ONLY_KEYS) {
    if (opts[key] !== undefined) throw new Error(`${flag} requires --type browser`);
  }
  if (opts.offline === true) {
    throw new Error("--offline requires --isolation sandbox");
  }
  if (opts.passkeys === false) {
    throw new Error("--no-passkeys requires --type browser");
  }
}

function assertBrowserCreateFlags(opts: SessionCreateOptions): void {
  if (opts.type !== "browser") {
    assertBrowserOnlyFlagsAbsent(opts);
    return;
  }
  const egressTrimmed = opts.egress?.trim();
  if (opts.offline === true && opts.isolation !== "sandbox") {
    throw new Error("--offline requires --isolation sandbox");
  }
  if (egressTrimmed === "offline" && opts.isolation !== "sandbox") {
    throw new Error("--egress offline requires --isolation sandbox");
  }
  if (opts.offline === true && egressTrimmed !== undefined && egressTrimmed !== "offline") {
    throw new Error("--offline cannot be combined with a non-offline --egress policy");
  }
  if (opts.proxyAuthFile !== undefined && egressTrimmed?.startsWith("proxy:") !== true) {
    throw new Error("--proxy-auth-file requires --egress proxy:<scheme>://<host>:<port>");
  }
}

async function sessionCreateSettings(opts: SessionCreateOptions): Promise<{ projectDir: string; viewerMode: string }> {
  assertBrowserCreateFlags(opts);
  const projectDir = resolveProjectDir(opts);
  await loadAutoClosePolicy();
  // Only the user-owned global config may enable automatic viewer launch (#370).
  const globalConfig = await loadGlobalConfig();
  const viewerMode = globalConfig.viewer?.mode ?? "manual";
  if (viewerMode !== "manual" && viewerMode !== "auto") {
    throw new Error(
      `Invalid viewer.mode "${String(viewerMode)}": expected "manual" or "auto"`,
    );
  }
  if (opts.viewer === true && opts.vncControl === true) {
    throw new Error(
      "--viewer cannot be combined with --vnc-control because watch is read-only",
    );
  }
  if (opts.viewer === true && (opts.type === "android" || opts.type === "phone")) {
    throw new Error("--viewer requires a desktop-capable session type");
  }
  return { projectDir, viewerMode };
}

function sessionViewerPolicy(opts: SessionCreateOptions, viewerMode: string): { autoViewerSuppressed: boolean; wantsViewer: boolean } {
  const createsWatchable =
    opts.type === "desktop" ||
    opts.type === "desktop+android" ||
    opts.type === "browser";
  const createsWritableDesktop =
    opts.type === "desktop" || opts.type === "desktop+android";
  const autoViewerSuppressed =
    createsWritableDesktop &&
    opts.viewer === undefined &&
    viewerMode === "auto" &&
    opts.vncControl === true;
  const autoViewerEnabled = viewerMode === "auto" &&
    (!createsWritableDesktop || opts.vncControl !== true);
  const wantsViewer = createsWatchable && (opts.viewer ?? autoViewerEnabled);

  return { autoViewerSuppressed, wantsViewer };
}

export interface UsePlaceOptions extends Omit<SessionCreateOptions, "type"> {
  task?: PlaceTask;
}

/** One command for the phone, the PC and an isolated computer. */
export async function runUsePlace(place: Place, opts: UsePlaceOptions): Promise<number> {
  const { task, ...options } = opts;
  let chosen: ChosenPlace;
  try {
    chosen = choosePlace(place, task, options.url);
  } catch (error) {
    return runReported(opts, () => Promise.reject(error));
  }
  if (chosen.place !== "pc") return runSessionCreate({ ...options, type: chosen.type, place: chosen.place });
  const { mode } = chosen;
  return runReported(opts, async () => {
    const pc = await usePc(mode);
    return { data: { ...pc }, lines: ["using the place: pc", `drive it with: ${[pc.drive.command, ...pc.drive.args].join(" ")} <command>`] };
  });
}

export async function runSessionCreate(
  opts: SessionCreateOptions,
): Promise<number> {
  return runReported(opts, async () => {
    const { projectDir, viewerMode } = await sessionCreateSettings(opts);
    const { autoViewerSuppressed, wantsViewer } = sessionViewerPolicy(opts, viewerMode);

    await reapDeadRunningSessions(process.env, reaperRuntime);
    const sessions = await createLocalSessions(opts.type, createRuntime(opts));

    const lines = [...(opts.place === undefined ? [] : [`using the place: ${opts.place}`]), ...sessions.map(describeCreated)];
    const data: Record<string, unknown> = { ...(opts.place === undefined ? {} : { place: opts.place }), sessions };
    const errors: string[] = [];
    await applyAutoClose(sessions.map((created) => created.id), opts.keep === true ? "keep" : "auto")
      .catch((error: unknown) => {
        errors.push(`Automatic closing is off for this session: ${error instanceof Error ? error.message : String(error)}`);
      });
    const watchable = sessions.find((session) => session.type === "desktop" || session.type === "browser");
    if (autoViewerSuppressed) {
      const reason =
        "viewer.mode=auto was suppressed because --vnc-control creates writable VNC";
      data.viewer = { opened: false, suppressed: true, reason };
      lines.push(reason);
    } else if (wantsViewer && watchable !== undefined) {
      try {
        const watched = await watchDesktopSession({
          session: watchable.id,
          projectDir,
          waitForViewerExit: false,
        });
        data.viewer = watched.data;
        lines.push(...(watched.lines ?? []));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const viewerError =
          `Viewer failed after creating session ${watchable.id}: ${message}`;
        data.viewer = {
          sessionId: watchable.id,
          opened: false,
          error: message,
        };
        errors.push(viewerError);
      }
    }
    return { data, lines, errors };
  });
}

function titleParts(entry: LocalSessionStatusEntry): string[] {
  return entry.title === undefined ? [] : [JSON.stringify(entry.title)];
}

function browserParts(browser: Record<string, unknown> | undefined): string[] {
  if (browser === undefined) return [];
  const parts = [`browser=${browser.browserAlive === true ? "alive" : "dead"}`];
  if (browser.egressBridgeAlive !== undefined) {
    parts.push(`egress-bridge=${browser.egressBridgeAlive === true ? "alive" : "dead"}`);
  }
  return parts;
}

function phoneParts(phone: Record<string, unknown> | undefined): string[] {
  if (phone === undefined) return [];
  const parts = [`phone=${JSON.stringify(phone.device)}`];
  if (phone.reachable === false) parts.push(`reachable=no (${phone.error})`);
  if (phone.reachable === true) parts.push(`control=${phone.control}`);
  return parts;
}

function autoClosePart({ mode, idleMinutes }: { mode: string; idleMinutes?: number }): string {
  return `auto-close=${idleMinutes === undefined ? mode : `${idleMinutes}m`}`;
}

function statusLine(entry: LocalSessionStatusEntry): string {
  const parts = [`${entry.id}  ${entry.type}  ${entry.status}`, ...titleParts(entry)];
  const desktop = entry.desktop as Record<string, unknown> | undefined;
  if (desktop !== undefined) {
    parts.push(
      `display=${desktop.display}`,
      `xvfb=${desktop.xvfbAlive === true ? "alive" : "dead"}`,
    );
    if (desktop.homePolicy !== undefined) parts.push(`home=${desktop.homePolicy}`);
    if (desktop.vncPort !== undefined) {
      parts.push(`vnc=${desktop.vncAlive === true ? "alive" : "dead"}`);
    }
  }
  parts.push(...browserParts(entry.browser as Record<string, unknown> | undefined));
  const android = entry.android as Record<string, unknown> | undefined;
  if (android !== undefined) {
    parts.push(
      `serial=${android.serial ?? "unknown"}`,
      `emulator=${android.emulatorAlive === true ? "alive" : "dead"}`,
      `device=${android.deviceState ?? "unknown"}`,
    );
  }
  parts.push(...phoneParts(entry.phone));
  parts.push(autoClosePart(entry.autoClose as { mode: string; idleMinutes?: number }));
  return parts.join("  ");
}

export async function runSessionStatus(
  id: string | undefined,
  opts: BaseCliOptions,
): Promise<number> {
  return runReported(opts, async () => {
    let records: SessionRecord[];
    if (id !== undefined) {
      const record = await getSession(id);
      if (record === undefined) {
        throw new Error(`Session not found: ${id}`);
      }
      records = [record];
    } else {
      records = await listSessions();
    }
    const sessions: LocalSessionStatusEntry[] = [];
    for (const record of records) {
      sessions.push({ ...await localSessionStatusEntry(record, statusRuntime), autoClose: await autoCloseStatus(record.id) });
    }
    return {
      data: { sessions },
      lines: sessions.length === 0 ? ["no sessions"] : sessions.map(statusLine),
    };
  });
}

export interface SessionTitleOptions extends BaseCliOptions {
  clear?: boolean;
}

/** Sets or clears the activity title that viewers show for a session. */
export async function runSessionTitle(
  id: string,
  title: string | undefined,
  opts: SessionTitleOptions,
): Promise<number> {
  return runReported(opts, async () => {
    if ((opts.clear === true) === (title !== undefined)) {
      throw new Error("Pass either a title or --clear");
    }
    if (await getSession(id) === undefined) throw new Error(`Session not found: ${id}`);
    const record = await setSessionTitle(id, title ?? "");
    return {
      data: { sessionId: record.id, title: record.title ?? null },
      lines: [record.title === undefined ? `cleared title of session ${record.id}` : `session ${record.id} title: ${record.title}`],
    };
  });
}

/** An automatic close that is still deciding sees the new mode and reopens the session. */
async function assertStaysOpen(id: string): Promise<void> {
  for (let attempt = 0; attempt < 50 && await isSessionInputClosed(id, process.env); attempt += 1) await delay(100);
  if (await getSession(id) === undefined || await isSessionInputClosed(id, process.env)) {
    throw new Error(`Session ${id} is already closing`);
  }
}

/** Opts a running session out of automatic closing, or back in. */
export async function runSessionKeep(id: string, opts: BaseCliOptions & { off?: boolean }): Promise<number> {
  return runReported(opts, async () => {
    if (await getSession(id) === undefined) throw new Error(`Session not found: ${id}`);
    const mode = await applyAutoClose([id], opts.off === true ? "auto" : "keep");
    if (mode === "keep") await assertStaysOpen(id);
    if (opts.off === true && mode === "off") throw new Error("session.autoClose is false in the global config");
    return {
      data: { sessionId: id, autoClose: await autoCloseStatus(id) },
      lines: [mode === "keep" ? `session ${id} stays open until it is destroyed` : `session ${id} can close automatically`],
    };
  });
}

export interface SessionPruneOptions extends BaseCliOptions {
  allStopped?: boolean;
  olderThan?: string;
}

export async function runSessionPrune(opts: SessionPruneOptions): Promise<number> {
  return runReported(opts, async () => {
    if ((opts.allStopped === true) === (opts.olderThan !== undefined)) {
      throw new Error("Pass either --older-than <duration> or --all-stopped");
    }
    const age = opts.olderThan === undefined ? 0 : parseSessionRetentionDuration(opts.olderThan);
    const pruned = await pruneSessionLogs(age);
    return {
      data: { pruned },
      lines: pruned.length === 0 ? ["no session logs pruned"] : pruned.map((id) => `pruned session logs ${id}`),
    };
  });
}

export interface SessionDestroyOptions extends BaseCliOptions {
  all?: boolean;
}

export async function runSessionDestroy(
  id: string | undefined,
  opts: SessionDestroyOptions,
): Promise<number> {
  return runReported(opts, async () => {
    if (id !== undefined && opts.all === true) {
      throw new Error("Pass either a session id or --all, not both");
    }
    if (id === undefined && opts.all !== true) {
      throw new Error("Pass a session id or --all");
    }
    const records: SessionRecord[] = [];
    if (id !== undefined) {
      const record = await getSession(id);
      if (record === undefined) {
        throw new Error(`Session not found: ${id}`);
      }
      records.push(record);
    } else {
      records.push(...(await listSessions()));
    }
    const notes: string[] = [];
    const { destroyed, errors } = await destroyLocalSessions(
      records,
      destroyRuntime((note) => notes.push(note)),
    );
    return {
      data: { destroyed, ...(notes.length === 0 ? {} : { notes }) },
      lines: [
        ...(destroyed.length === 0
          ? ["no sessions destroyed"]
          : destroyed.map((sessionId) => `destroyed session ${sessionId}`)),
        ...notes,
      ],
      errors,
    };
  });
}
