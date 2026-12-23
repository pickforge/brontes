import { createRequire } from "node:module";

/**
 * Parse a fixed set of `--flag value` and boolean flags from `args`.
 * Returns `undefined` for any unknown flag, help flag, missing value, or
 * duplicate option so the full Commander program handles edge cases and
 * error formatting identically.
 */
function parseFixedFlags(
  args: readonly string[],
  valueFlags: readonly string[],
  boolFlags: readonly string[] = [],
): Record<string, string | true> | undefined {
  const values = new Set(valueFlags);
  const bools = new Set(boolFlags);
  const parsed: Record<string, string | true> = Object.create(null);
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i]!;
    if (values.has(flag)) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("-") || flag in parsed) {
        return undefined;
      }
      parsed[flag] = value;
      i += 1;
      continue;
    }
    if (bools.has(flag)) {
      if (flag in parsed) return undefined;
      parsed[flag] = true;
      continue;
    }
    return undefined;
  }
  return parsed;
}

async function dispatchBridge(rest: readonly string[]): Promise<number | undefined> {
  const opts = parseFixedFlags(rest, ["--session"]);
  const session = opts?.["--session"];
  if (typeof session !== "string") return undefined;
  const { runViewerBridge } = await import("./commands/viewer-bridge.js");
  return runViewerBridge({ session });
}

async function dispatchSessionWatch(rest: readonly string[]): Promise<number | undefined> {
  const session = parseFixedFlags(rest, ["--session"])?.["--session"];
  if (typeof session !== "string") return undefined;
  const { runSessionWatch } = await import("./commands/session-watch.js");
  return runSessionWatch({ session });
}

async function dispatchHost(rest: readonly string[]): Promise<number | undefined> {
  const opts = parseFixedFlags(rest, ["--session", "--binary", "--viewer-version"], ["--control"]);
  const session = opts?.["--session"];
  const binary = opts?.["--binary"];
  const viewerVersion = opts?.["--viewer-version"];
  if (typeof session !== "string" || typeof binary !== "string" || typeof viewerVersion !== "string") {
    return undefined;
  }
  const { runViewerHost } = await import("./commands/viewer-host.js");
  return runViewerHost({
    session,
    binary,
    viewerVersion,
    ...(opts?.["--control"] === true ? { control: true } : {}),
  });
}

async function dispatchWatchdog(rest: readonly string[]): Promise<number | undefined> {
  const opts = parseFixedFlags(rest, [
    "--session", "--lease", "--interval", "--vnc-pid", "--vnc-start-ticks", "--vnc-port",
  ]);
  const session = opts?.["--session"];
  const lease = opts?.["--lease"];
  if (typeof session !== "string" || typeof lease !== "string") return undefined;
  const { runTakeoverWatchdog } = await import("./commands/takeover.js");
  const interval = opts?.["--interval"];
  const vncPid = opts?.["--vnc-pid"];
  const vncStartTicks = opts?.["--vnc-start-ticks"];
  const vncPort = opts?.["--vnc-port"];
  return runTakeoverWatchdog({
    session,
    lease,
    ...(typeof interval === "string" ? { interval } : {}),
    ...(typeof vncPid === "string" ? { vncPid } : {}),
    ...(typeof vncStartTicks === "string" ? { vncStartTicks } : {}),
    ...(typeof vncPort === "string" ? { vncPort } : {}),
  });
}

function dispatchInternal(args: readonly string[]): Promise<number | undefined> {
  const [sub, ...rest] = args;
  if (sub === "viewer-bridge") return dispatchBridge(rest);
  if (sub === "viewer-host") return dispatchHost(rest);
  if (sub === "takeover-watchdog") return dispatchWatchdog(rest);
  if (sub === "session-watch") return dispatchSessionWatch(rest);
  return Promise.resolve(undefined);
}

interface ParsedDesktopArgs {
  flags: Record<string, string | true>;
  positionals: string[];
}

function consumeDesktopFlag(
  args: readonly string[],
  index: number,
  values: ReadonlySet<string>,
  bools: ReadonlySet<string>,
  flags: Record<string, string | true>,
): number | undefined {
  const arg = args[index]!;
  if (values.has(arg)) {
    const value = args[index + 1];
    if (value === undefined || value.startsWith("-") || arg in flags) return undefined;
    flags[arg] = value;
    return index + 1;
  }
  if (bools.has(arg) && !(arg in flags)) {
    flags[arg] = true;
    return index;
  }
  return undefined;
}

function parseDesktopFlags(
  args: readonly string[],
  valueFlags: readonly string[],
  boolFlags: readonly string[],
): ParsedDesktopArgs | undefined {
  const values = new Set(valueFlags);
  const bools = new Set(boolFlags);
  const flags: Record<string, string | true> = Object.create(null);
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-")) {
      positionals.push(arg);
      continue;
    }
    const nextIndex = consumeDesktopFlag(args, i, values, bools, flags);
    if (nextIndex === undefined) return undefined;
    i = nextIndex;
  }
  return { flags, positionals };
}

function baseDesktopOpts(flags: Record<string, string | true>): {
  session?: string;
  projectDir?: string;
  json?: boolean;
} {
  return {
    ...(typeof flags["--session"] === "string" ? { session: flags["--session"] } : {}),
    ...(typeof flags["--project-dir"] === "string" ? { projectDir: flags["--project-dir"] } : {}),
    ...(flags["--json"] === true ? { json: true } : {}),
  };
}

function optionalStringFlag(flags: Record<string, string | true>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

const DESKTOP_BASE_VALUES = ["--session", "--project-dir"] as const;
const DESKTOP_BASE_BOOLS = ["--json"] as const;

async function dispatchDesktopClick(rest: readonly string[]): Promise<number | undefined> {
  const parsed = parseDesktopFlags(rest, [...DESKTOP_BASE_VALUES, "--button"], DESKTOP_BASE_BOOLS);
  if (parsed === undefined || parsed.positionals.length !== 2) return undefined;
  const { runDesktopClick } = await import("./commands/desktop.js");
  const button = optionalStringFlag(parsed.flags, "--button");
  return runDesktopClick(parsed.positionals[0]!, parsed.positionals[1]!, {
    ...baseDesktopOpts(parsed.flags),
    ...(button === undefined ? {} : { button }),
  });
}

async function dispatchDesktopScroll(rest: readonly string[]): Promise<number | undefined> {
  const parsed = parseDesktopFlags(rest, [...DESKTOP_BASE_VALUES, "--at"], DESKTOP_BASE_BOOLS);
  if (parsed === undefined || parsed.positionals.length !== 2) return undefined;
  const { runDesktopScroll } = await import("./commands/desktop.js");
  const at = optionalStringFlag(parsed.flags, "--at");
  return runDesktopScroll(parsed.positionals[0]!, parsed.positionals[1]!, {
    ...baseDesktopOpts(parsed.flags),
    ...(at === undefined ? {} : { at }),
  });
}

async function dispatchDesktopPointer(
  sub: "click" | "move" | "scroll",
  rest: readonly string[],
): Promise<number | undefined> {
  if (sub === "click") return dispatchDesktopClick(rest);
  if (sub === "scroll") return dispatchDesktopScroll(rest);
  const parsed = parseDesktopFlags(rest, DESKTOP_BASE_VALUES, DESKTOP_BASE_BOOLS);
  if (parsed === undefined || parsed.positionals.length !== 2) return undefined;
  const { runDesktopMove } = await import("./commands/desktop.js");
  return runDesktopMove(parsed.positionals[0]!, parsed.positionals[1]!, baseDesktopOpts(parsed.flags));
}

async function dispatchDesktopScreenshot(rest: readonly string[]): Promise<number | undefined> {
  const parsed = parseDesktopFlags(
    rest,
    [...DESKTOP_BASE_VALUES, "--out", "--run"],
    DESKTOP_BASE_BOOLS,
  );
  if (parsed === undefined || parsed.positionals.length !== 0) return undefined;
  const { runDesktopScreenshot } = await import("./commands/desktop.js");
  const out = optionalStringFlag(parsed.flags, "--out");
  const run = optionalStringFlag(parsed.flags, "--run");
  return runDesktopScreenshot({
    ...baseDesktopOpts(parsed.flags),
    ...(out === undefined ? {} : { out }),
    ...(run === undefined ? {} : { run }),
  });
}

async function dispatchDesktopText(
  sub: "type" | "key",
  rest: readonly string[],
): Promise<number | undefined> {
  const parsed = parseDesktopFlags(rest, DESKTOP_BASE_VALUES, DESKTOP_BASE_BOOLS);
  if (parsed === undefined || parsed.positionals.length !== 1) return undefined;
  const commands = await import("./commands/desktop.js");
  const opts = baseDesktopOpts(parsed.flags);
  return sub === "type"
    ? commands.runDesktopType(parsed.positionals[0]!, opts)
    : commands.runDesktopKey(parsed.positionals[0]!, opts);
}

async function dispatchDesktop(args: readonly string[]): Promise<number | undefined> {
  const [sub, ...rest] = args;
  if (sub === "click" || sub === "move" || sub === "scroll") {
    return dispatchDesktopPointer(sub, rest);
  }
  if (sub === "type" || sub === "key") {
    return dispatchDesktopText(sub, rest);
  }
  if (sub === "screenshot") {
    return dispatchDesktopScreenshot(rest);
  }
  if (sub === "windows") {
    const parsed = parseDesktopFlags(rest, DESKTOP_BASE_VALUES, DESKTOP_BASE_BOOLS);
    if (parsed === undefined || parsed.positionals.length !== 0) return undefined;
    const { runDesktopWindows } = await import("./commands/desktop.js");
    return runDesktopWindows(baseDesktopOpts(parsed.flags));
  }
  return undefined;
}

/**
 * Handle `--version`, detached internal daemons, and hot-path desktop actions
 * without importing Commander, `program.ts`, MCP server, or unrelated CLI
 * commands (#226, #527, #656).
 * Returns an exit code when handled, or `undefined` to fall through.
 */
export async function tryFastDispatch(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number | undefined> {
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-V")) {
    const require = createRequire(import.meta.url);
    const { version } = require("../package.json") as { version: string };
    console.log(version);
    return 0;
  }
  if (argv[0] === "internal") {
    return dispatchInternal(argv.slice(1));
  }
  if (argv[0] === "desktop") {
    return dispatchDesktop(argv.slice(1));
  }
  return undefined;
}
